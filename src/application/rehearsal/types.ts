import { isPlainObject } from "../../config/jsonc.ts"
import type { HumanReviewPoint, RehearsalFixtureId, RehearsalFixtureLeg, RehearsalScenarioId } from "../../ui/contracts/index.ts"

export type ReviewGate = "none" | "must-fix" | "all"
export type MergeMode = "local-merge" | "pull-request"
export type OnRedMain = "fix-forward" | "revert" | "stop"

/** The effective draft settings that decide rehearsal rules; never a second configuration model. */
export interface RehearsalSettings {
  readonly localChecks: boolean
  readonly maxCheckFixes: number
  readonly reviewers: string[]
  readonly reviewGate: ReviewGate
  readonly maxDevTurns: number
  readonly humanReviewPoint: HumanReviewPoint
  readonly legs: "halt" | "nonstop"
  readonly parallelLegs: number
  readonly parallelRepos: number
  readonly mergeMode: MergeMode
  readonly mergeStrategy: string
  readonly pushBranch: boolean
  readonly forgeAdapter: string
  readonly ciAdapter: string
  readonly ciRunOn: string[]
  readonly onRedMain: OnRedMain
  readonly maxFixTurns: number
  readonly releaseAdapter: string
  readonly mainBranch: string
  readonly branchPattern: string
  readonly limits: Record<string, unknown>
}

export interface RehearsalFixtureDefinition {
  readonly id: RehearsalFixtureId
  readonly label: string
  readonly description: string
  readonly legs: readonly RehearsalFixtureLeg[]
}

export interface RehearsalFaultTarget {
  readonly legIndex: number
  readonly repoIndex: number
  readonly repo: string
}

export interface RehearsalSimulationInput {
  readonly settings: RehearsalSettings
  readonly fixture: RehearsalFixtureDefinition
  readonly scenarioId: RehearsalScenarioId
  readonly faultTarget?: RehearsalFaultTarget
  readonly taskId?: string
  readonly slug?: string
}

export function dottedValue(source: Record<string, unknown>, path: string): unknown {
  let current: unknown = source
  for (const key of path.split(".")) {
    if (!isPlainObject(current)) return undefined
    current = current[key]
  }
  return current
}

function stringValue(value: unknown, fallback: string): string {
  return typeof value === "string" && value.length > 0 ? value : fallback
}

function numberValue(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) ? value : fallback
}

function booleanValue(value: unknown, fallback: boolean): boolean {
  return typeof value === "boolean" ? value : fallback
}

function stringList(value: unknown, fallback: readonly string[]): string[] {
  return Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === "string") : [...fallback]
}

function reviewGateOf(value: unknown): ReviewGate {
  if (value === "none" || value === "all" || value === "must-fix") return value
  return "must-fix"
}

function humanReviewPointOf(value: unknown): HumanReviewPoint {
  if (value === "never" || value === "before-push" || value === "before-merge") return value
  return "before-merge"
}

function mergeModeOf(value: unknown): MergeMode {
  if (value === "pull-request") return "pull-request"
  // The deprecated local-push alias merges locally and pushes the target branch directly.
  return "local-merge"
}

function onRedMainOf(value: unknown): OnRedMain {
  if (value === "revert" || value === "stop" || value === "fix-forward") return value
  return "fix-forward"
}

function nonNegativeInteger(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isInteger(value) && value >= 0 ? value : fallback
}

function positiveInteger(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isInteger(value) && value >= 1 ? value : fallback
}

/** Reads rehearsal settings from the resolved effective configuration of the candidate draft. */
export function settingsFromEffective(effective: Record<string, unknown>): RehearsalSettings {
  const limits = dottedValue(effective, "limits")
  return {
    localChecks: stringValue(dottedValue(effective, "run.local_checks"), "on") !== "off",
    maxCheckFixes: nonNegativeInteger(dottedValue(effective, "run.max_check_fixes"), 3),
    reviewers: stringList(dottedValue(effective, "run.reviewers"), []),
    reviewGate: reviewGateOf(dottedValue(effective, "run.review_gate")),
    maxDevTurns: positiveInteger(dottedValue(effective, "run.max_dev_turns"), 3),
    humanReviewPoint: humanReviewPointOf(dottedValue(effective, "run.human_review_point")),
    legs: stringValue(dottedValue(effective, "run.legs"), "halt") === "nonstop" ? "nonstop" : "halt",
    parallelLegs: positiveInteger(dottedValue(effective, "run.parallel.legs"), 1),
    parallelRepos: positiveInteger(dottedValue(effective, "run.parallel.repos"), 1),
    mergeMode: mergeModeOf(dottedValue(effective, "vcs.merge.mode")),
    mergeStrategy: stringValue(dottedValue(effective, "vcs.merge.strategy"), "ff-or-merge"),
    pushBranch: booleanValue(dottedValue(effective, "vcs.push_branch"), true),
    forgeAdapter: stringValue(dottedValue(effective, "forge.adapter"), "none"),
    ciAdapter: stringValue(dottedValue(effective, "ci.adapter"), "none"),
    ciRunOn: stringList(dottedValue(effective, "run.ci.run_on"), ["branch", "main"]),
    onRedMain: onRedMainOf(dottedValue(effective, "run.ci.on_red_main")),
    maxFixTurns: nonNegativeInteger(dottedValue(effective, "run.ci.max_fix_turns"), 3),
    releaseAdapter: stringValue(dottedValue(effective, "release.adapter"), "none"),
    mainBranch: stringValue(dottedValue(effective, "vcs.main_branch"), "main"),
    branchPattern: stringValue(dottedValue(effective, "vcs.branch"), "dev-rover/{id}-{slug}"),
    limits: isPlainObject(limits) ? limits : {},
  }
}

export function branchCiActive(settings: RehearsalSettings): boolean {
  return settings.ciAdapter !== "none" && settings.ciRunOn.includes("branch") && settings.pushBranch
}

export function targetCiActive(settings: RehearsalSettings): boolean {
  return settings.ciAdapter !== "none" && settings.ciRunOn.includes("main")
}

/** Mirrors the engine gatePoint() for one leg of a route. */
export function effectiveGatePoint(legIndex: number, legCount: number, settings: RehearsalSettings): HumanReviewPoint {
  if (legCount <= 1) return settings.humanReviewPoint
  if (settings.legs === "nonstop") return legIndex === 0 ? settings.humanReviewPoint : "never"
  return settings.humanReviewPoint === "never" ? "before-merge" : settings.humanReviewPoint
}

export function branchNameFor(pattern: string, taskId: string, slug: string): string {
  return pattern.replaceAll("{id}", taskId).replaceAll("{slug}", slug)
}

export function devBudgetMessage(taskId: string, spent: number, limits: Record<string, unknown>): string {
  const next = spent + 1
  const rule = limits["run.max_dev_turns"]
  if (isPlainObject(rule) && typeof rule.max === "number" && next > rule.max) {
    return `the development budget is spent, and the project limit limits["run.max_dev_turns"] forbids ${next} (maximum ${rule.max}): raise that limit, then resume`
  }
  return `the development budget is spent: continue with \`/dev-rover resume ${taskId} --max-dev-turns=${next}\``
}
