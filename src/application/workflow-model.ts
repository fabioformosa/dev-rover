import { isPlainObject } from "../config/jsonc.ts"
import { redactConfiguredValue } from "../config/redact.ts"
import type { ConfigContext, ConfigProperty, ConfigPropertyEdit, ConfigStatus, ConfigValidationIssue, CreationShapeId, HumanReviewPoint, WritableConfigLayer, WorkflowCheckpoint, WorkflowCheckpointSlot, WorkflowCreation, WorkflowLane, WorkflowLegGate, WorkflowLensCounts, WorkflowLoop, WorkflowModel, WorkflowOrigin, WorkflowProvenance, WorkflowStep, WorkflowTab, WorkflowUnavailable } from "../ui/contracts/index.ts"

export interface WorkflowModelInput {
  readonly status: ConfigStatus
  readonly context: ConfigContext
  readonly effective: Record<string, unknown> | undefined
  readonly properties: ConfigProperty[]
  readonly valid: boolean
  readonly issues: ConfigValidationIssue[]
  readonly substitutions?: readonly string[]
}

const REPO_ONLY_PREFIXES = ["checks", "worktree"]
const ALL_CLEANUP = ["worktree", "local-branch", "remote-branch"] as const

/** Reads a dotted path from the effective configuration. */
export function valueAt(config: Record<string, unknown>, dotted: string): unknown {
  let current: unknown = config
  for (const key of dotted.split(".")) {
    if (!isPlainObject(current)) return undefined
    current = current[key]
  }
  return current
}

function text(value: unknown, fallback: string): string {
  return typeof value === "string" && value.length > 0 ? value : fallback
}

function bool(value: unknown, fallback: boolean): boolean {
  return typeof value === "boolean" ? value : fallback
}

function numberValue(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) ? value : fallback
}

function stringList(value: unknown, fallback: readonly string[]): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [...fallback]
}

function mapValue(value: unknown): Record<string, unknown> {
  return isPlainObject(value) ? value : {}
}

function formatValue(value: unknown): string {
  if (value === undefined) return "(unset)"
  if (value === null) return "null"
  if (typeof value === "string") return value
  return JSON.stringify(value) ?? String(value)
}

/** Derives the provenance lens class from the configuration service metadata, never from UI guesses. */
export function originOf(property: ConfigProperty): WorkflowOrigin {
  const effective = [...property.provenance].reverse().find((entry) => entry.isEffective)
  if (effective) {
    if (effective.layer === "detected" || property.source.startsWith("detected:")) return "detected"
    if (effective.layer === "user" || effective.layer === "local") return "inherited"
    return "explicit"
  }
  if (property.source.startsWith("detected:")) return "detected"
  if (property.source === "default" || property.source === "defaults") return "default"
  return property.explicitlyConfigured ? "explicit" : "default"
}

function isRepoOnly(path: string): boolean {
  return REPO_ONLY_PREFIXES.some((prefix) => path === prefix || path.startsWith(`${prefix}.`))
    || path === "vcs.main_branch" || path === "directions_group"
}

/** The writable layer a workflow control edits; repo-only keys live in the repository file. */
export function workflowLayerFor(property: ConfigProperty): WritableConfigLayer {
  if (isRepoOnly(property.path)) return "repo"
  const writable = [...property.provenance].reverse().find((entry) => entry.layer === "project" || entry.layer === "hub" || entry.layer === "repo")
  return writable ? writable.layer as WritableConfigLayer : "project"
}

function provenanceOf(properties: readonly ConfigProperty[]): WorkflowProvenance[] {
  return properties.map((property) => {
    const layer = workflowLayerFor(property)
    const resetAvailable = property.provenance.some((entry) => entry.layer === layer)
    return { path: property.path, origin: originOf(property), layer, resetAvailable }
  })
}

/** Adds the real nested capture fields key with metadata taken from the tracker options property. */
export function augmentWorkflowProperties(properties: ConfigProperty[], effective: Record<string, unknown>, substitutions: readonly string[] = []): ConfigProperty[] {
  if (properties.some((property) => property.path === "tracker.options.capture.fields")) return properties
  const base = properties.find((property) => property.path === "tracker.options")
  const redactedFields = base
    ? valueAt(mapValue(base.value), "capture.fields")
    : redactConfiguredValue(valueAt(effective, "tracker.options.capture.fields"), "tracker.options.capture.fields", substitutions)
  const valuePresent = Array.isArray(redactedFields)
  const redacted = valuePresent && JSON.stringify(redactedFields).includes("[redacted]")
  const provenance = base?.provenance.map((entry) => ({
    ...entry,
    value: valuePresent ? redactedFields : entry.value,
  })) ?? []
  const synthetic: ConfigProperty = {
    path: "tracker.options.capture.fields",
    label: "Capture fields",
    group: "tracker",
    groupLabel: "Task tracker",
    description: "Placement questions asked before creating a work item; each field declares key, prompt and optional required, default, values and pattern.",
    consequences: "Changes the form fields a capture answer may fill and the defaults of explore containers.",
    control: "list",
    type: "array<object>",
    constraints: {},
    defaultValue: null,
    hasDefault: false,
    value: valuePresent ? redactedFields : null,
    valuePresent,
    source: base?.source ?? "default",
    explicitlyConfigured: base?.explicitlyConfigured ?? false,
    explicitlySetToDefault: false,
    provenance,
    overridden: base?.overridden ?? false,
    deprecated: false,
    examples: ["[{\"key\":\"sprint\",\"prompt\":\"Which sprint?\",\"required\":false}]"],
    conditional: { visible: true },
    workflow: { elements: ["Capture"] },
    dynamic: false,
    redacted,
    commandInfluencing: false,
  }
  return [...properties, synthetic]
}

function fixedStep(input: { id: string; lane: string; label: string; summary: string; explanation: string }): WorkflowStep {
  return {
    id: input.id,
    lane: input.lane,
    label: input.label,
    summary: input.summary,
    description: input.explanation,
    state: "on",
    keys: [],
    configured: true,
    source: "fixed",
    readOnlyExplanation: input.explanation,
  }
}

interface TabContext {
  readonly config: Record<string, unknown>
  readonly byPath: ReadonlyMap<string, ConfigProperty>
}

function stepConfigured(ctx: TabContext, keys: readonly string[]): boolean {
  return keys.some((key) => {
    const property = ctx.byPath.get(key)
    return property !== undefined && originOf(property) !== "default"
  })
}

function configStep(ctx: TabContext, input: {
  id: string
  lane: string
  label: string
  summary: string
  description: string
  state: WorkflowStep["state"]
  reason?: string
  keys: string[]
}): WorkflowStep {
  const base = {
    id: input.id,
    lane: input.lane,
    label: input.label,
    summary: input.summary,
    description: input.description,
    state: input.state,
    keys: input.keys,
    configured: stepConfigured(ctx, input.keys),
  }
  const step: WorkflowStep = { ...base, source: "configuration" }
  return input.reason ? { ...step, reason: input.reason } : step
}

function offReason(active: boolean, reason: string | undefined): string | undefined {
  return active ? undefined : reason ?? "Disabled by the current configuration."
}

function branchSummary(config: Record<string, unknown>): string {
  const branch = text(valueAt(config, "vcs.branch"), "dev-rover/{id}-{slug}")
  const worktrees = text(valueAt(config, "vcs.worktrees"), "../worktrees")
  const hook = text(valueAt(config, "worktree.run"), "")
  return `${branch} · worktrees: ${worktrees}${hook ? " · worktree hook configured" : " · no worktree hook"}`
}

function developSummary(config: Record<string, unknown>): string {
  const turns = numberValue(valueAt(config, "run.max_dev_turns"), 3)
  const idle = text(valueAt(config, "run.turn_idle_timeout"), "15m")
  const ceiling = text(valueAt(config, "run.turn_ceiling"), "6h")
  const drive = text(valueAt(config, "drive_mode.default"), "eco")
  const items = numberValue(valueAt(config, "run.parallel.work_items"), 1)
  const legs = numberValue(valueAt(config, "run.parallel.legs"), 1)
  const repos = numberValue(valueAt(config, "run.parallel.repos"), 1)
  return `Budget ${turns} turns · idle ${idle} · ceiling ${ceiling} · drive ${drive} · parallel ${items}/${legs}/${repos}`
}

function checksState(ctx: TabContext): { active: boolean; summary: string; reason?: string } {
  const mode = text(valueAt(ctx.config, "run.local_checks"), "on")
  const checks = Array.isArray(ctx.config.checks) ? ctx.config.checks : []
  const fixes = numberValue(valueAt(ctx.config, "run.max_check_fixes"), 3)
  const timeout = text(valueAt(ctx.config, "run.check_timeout"), "30m")
  if (mode === "off") {
    return { active: false, summary: "Off — local checks do not run", reason: "Local checks are off (run.local_checks: off): CI is the only verification." }
  }
  const ids = checks.map((check) => isPlainObject(check) && typeof check.id === "string" ? check.id : undefined).filter(Boolean)
  const label = ids.length > 0 ? ids.join(", ") : "checks derived from the repository"
  return { active: true, summary: `${label} · max fixes ${fixes} · timeout ${timeout}` }
}

function reviewState(ctx: TabContext): { state: WorkflowStep["state"]; summary: string; reason?: string; reviewers: string[]; gate: string } {
  const reviewers = stringList(valueAt(ctx.config, "run.reviewers"), [])
  const gate = text(valueAt(ctx.config, "run.review_gate"), "must-fix")
  if (reviewers.length === 0) {
    return { state: "off", summary: "No reviewers", reason: "No independent reviewers configured (run.reviewers is empty).", reviewers, gate }
  }
  const summary = `${reviewers.length} reviewers (${reviewers.join(", ")}) · gate ${gate}`
  if (gate === "none") {
    return { state: "conditional", summary, reason: "Review gate is none: reviewer findings are reported only and do not send work back.", reviewers, gate }
  }
  return { state: "on", summary, reviewers, gate }
}

interface CiState {
  adapter: string
  runOn: string[]
  branchActive: boolean
  targetActive: boolean
  branchReason?: string
  targetReason?: string
  pushBranch: boolean
}

function branchCiReasonFor(adapter: string, pushBranch: boolean, runOn: readonly string[]): string | undefined {
  if (adapter === "none") return "No CI adapter configured (ci.adapter: none)."
  if (!pushBranch) return "Branch CI requires vcs.push_branch: true; the task branch is not published."
  if (!runOn.includes("branch")) return "Branch CI is not watched (run.ci.run_on omits \"branch\")."
  return undefined
}

function targetCiReasonFor(adapter: string, runOn: readonly string[]): string | undefined {
  if (adapter === "none") return "No CI adapter configured (ci.adapter: none)."
  if (!runOn.includes("main")) return "Target CI is not watched (run.ci.run_on omits \"main\")."
  return undefined
}

function ciState(ctx: TabContext): CiState {
  const adapter = text(valueAt(ctx.config, "ci.adapter"), "none")
  const runOn = stringList(valueAt(ctx.config, "run.ci.run_on"), ["branch", "main"])
  const pushBranch = bool(valueAt(ctx.config, "vcs.push_branch"), true)
  const branchReason = branchCiReasonFor(adapter, pushBranch, runOn)
  const targetReason = targetCiReasonFor(adapter, runOn)
  return {
    adapter,
    runOn,
    branchActive: branchReason === undefined,
    targetActive: targetReason === undefined,
    ...(branchReason ? { branchReason } : {}),
    ...(targetReason ? { targetReason } : {}),
    pushBranch,
  }
}

function branchCiSummary(ctx: TabContext, ci: CiState): string {
  if (!ci.branchActive) return "Not watched"
  const queue = text(valueAt(ctx.config, "run.ci.queue_timeout"), "10m")
  const run = text(valueAt(ctx.config, "run.ci.run_timeout"), "60m")
  return `Watches branch pipeline on ${ci.adapter} · queue ${queue} · run ${run}`
}

function targetCiSummary(ctx: TabContext, ci: CiState, mainBranch: string): string {
  if (!ci.targetActive) return "Not watched"
  const onRed = text(valueAt(ctx.config, "run.ci.on_red_main"), "fix-forward")
  const fixes = numberValue(valueAt(ctx.config, "run.ci.max_fix_turns"), 3)
  return `Watches ${mainBranch} pipeline · if red: ${onRed} (max ${fixes} fix turns)`
}

interface CheckpointInputs {
  readonly point: HumanReviewPoint
  readonly legs: string
  readonly mergeMode: string
  readonly pushBranch: boolean
  readonly reviewers: string[]
  readonly reviewGate: string
  readonly forge: string
  readonly mainBranch: string
  readonly ci: CiState
}

function checkpointInputs(ctx: TabContext): CheckpointInputs {
  const config = ctx.config
  return {
    point: text(valueAt(config, "run.human_review_point"), "before-merge") as HumanReviewPoint,
    legs: text(valueAt(config, "run.legs"), "halt"),
    mergeMode: text(valueAt(config, "vcs.merge.mode"), "local-merge"),
    pushBranch: bool(valueAt(config, "vcs.push_branch"), true),
    reviewers: stringList(valueAt(config, "run.reviewers"), []),
    reviewGate: text(valueAt(config, "run.review_gate"), "must-fix"),
    forge: text(valueAt(config, "forge.adapter"), "none"),
    mainBranch: text(valueAt(config, "vcs.main_branch"), "target branch"),
    ci: ciState(ctx),
  }
}

function beforeMergeAfter(input: CheckpointInputs): string {
  if (input.ci.branchActive) return "branch-ci"
  if (input.pushBranch) return "push"
  return input.reviewers.length > 0 ? "review" : "develop"
}

function checkpointReviewNote(input: CheckpointInputs): string {
  if (input.reviewers.length === 0) return "No reviewers are configured; the gate still pauses before merge."
  return `${input.reviewers.length} independent reviewer(s) (${input.reviewers.join(", ")}) run before the gate with gate ${input.reviewGate}.`
}

function mergeSlotFor(input: CheckpointInputs): WorkflowCheckpointSlot {
  const ciNote = input.ci.branchActive ? "Branch CI is watched before the gate." : "Branch CI is not watched before the gate."
  const context = `${checkpointReviewNote(input)} ${ciNote}`
  const isPr = input.mergeMode === "pull-request"
  return {
    value: "before-merge",
    label: isPr ? "Before opening the pull request" : "Before merge",
    description: isPr
      ? `Pauses after branch CI and before opening the pull request on ${input.forge}. ${context}`
      : `Pauses after branch CI and before merging into ${input.mainBranch}. ${context}`,
    valid: true,
    afterStepId: beforeMergeAfter(input),
  }
}

function pushSlotFor(input: CheckpointInputs): WorkflowCheckpointSlot {
  if (input.mergeMode === "pull-request") {
    return {
      value: "before-push",
      label: "Before pushing the target branch",
      description: "Unavailable in pull-request mode.",
      valid: false,
      reason: "Pull-request mode has no direct target push: the human gate pauses before opening the pull request instead.",
      afterStepId: "merge",
    }
  }
  const localNote = input.pushBranch ? "" : " The task branch itself stays local because vcs.push_branch is false."
  return {
    value: "before-push",
    label: "Before pushing the target branch",
    description: `Pauses after the merge into ${input.mainBranch} and before pushing ${input.mainBranch} to origin.${localNote}`,
    valid: true,
    afterStepId: "merge",
  }
}

function derivedGateExplanation(input: CheckpointInputs): string {
  if (input.legs !== "halt") return `Multi-leg route (run.legs: nonstop): only the first leg uses ${input.point}; its answer covers every later leg.`
  if (input.point === "never") return "Multi-leg route (run.legs: halt): every leg still receives a gate at before-merge even though run.human_review_point is never."
  return `Multi-leg route (run.legs: halt): every leg stops at ${input.point}.`
}

function checkpointSlotFor(input: CheckpointInputs, mergeSlot: WorkflowCheckpointSlot, pushSlot: WorkflowCheckpointSlot): WorkflowCheckpointSlot | undefined {
  if (input.point === "before-merge") return mergeSlot
  if (input.point === "before-push") return pushSlot.valid ? pushSlot : mergeSlot
  return undefined
}

function checkpointSummary(input: CheckpointInputs, label: string): string {
  if (input.point !== "never") return `You approve ${label.toLowerCase()} (${input.point})`
  if (input.legs === "halt") return "No checkpoint on a single leg; multi-leg routes still stop at before-merge (legs: halt)."
  return "No human checkpoint (never)."
}

function checkpointNotes(input: CheckpointInputs, derivedExplanation: string): string[] {
  const publishing = input.pushBranch ? "on" : "off"
  const reviewerText = input.reviewers.length > 1 || input.reviewers.length === 1
    ? `${input.reviewers.join(", ")} (gate ${input.reviewGate})`
    : "none"
  const ciText = input.ci.branchActive ? `watched on ${input.ci.adapter}` : "not watched"
  return [
    `Merge mode: ${input.mergeMode}; branch publishing: ${publishing}.`,
    `Reviewers: ${reviewerText}.`,
    `Branch CI: ${ciText}.`,
    derivedExplanation,
  ]
}

function buildRunCheckpoint(ctx: TabContext): WorkflowCheckpoint {
  const input = checkpointInputs(ctx)
  const mergeSlot = mergeSlotFor(input)
  const pushSlot = pushSlotFor(input)
  const legGates = legGatesFor(input.point, input.legs)
  const derivedExplanation = derivedGateExplanation(input)
  const slot = checkpointSlotFor(input, mergeSlot, pushSlot)
  const label = input.point === "never" ? "No checkpoint" : slot!.label
  const singleLegNote = "The run never pauses for a human on a single-leg run."
  return {
    value: input.point,
    active: input.point !== "never",
    label,
    summary: checkpointSummary(input, label),
    explanation: `run.human_review_point is ${input.point}. ${slot?.description ?? singleLegNote} ${derivedExplanation}`,
    slots: [mergeSlot, pushSlot],
    legGates,
    notes: checkpointNotes(input, derivedExplanation),
  }
}

function legGatesFor(point: HumanReviewPoint, legs: string): WorkflowLegGate[] {
  if (legs === "nonstop") {
    return [
      {
        leg: "first",
        point,
        derived: false,
        explanation: point === "never"
          ? "With run.legs: nonstop no leg stops because run.human_review_point is never."
          : `The first leg stops at ${point}; its answer covers the rest of the route.`,
      },
      {
        leg: "later",
        point: "never",
        derived: false,
        explanation: "Later legs do not stop again: the first leg's answer covers the rest of the route.",
      },
    ]
  }
  const effectivePoint: HumanReviewPoint = point === "never" ? "before-merge" : point
  return [{
    leg: "every",
    point: effectivePoint,
    derived: point === "never",
    explanation: point === "never"
      ? "With run.legs: halt every leg stops at before-merge even though run.human_review_point is never."
      : `With run.legs: halt every leg stops at ${effectivePoint}.`,
  }]
}

function checksLoop(ctx: TabContext): WorkflowLoop {
  const content = checksState(ctx)
  const maxFixes = numberValue(valueAt(ctx.config, "run.max_check_fixes"), 3)
  const activeFields = content.active ? { limit: `max_check_fixes: ${maxFixes}`, budgetKey: "run.max_check_fixes" } : {}
  return {
    id: "checks",
    from: "checks",
    to: "develop",
    kind: "checks",
    label: content.active ? "Failed local checks return to development" : "Local check fixes are off",
    active: content.active,
    ...(content.reason ? { reason: content.reason } : {}),
    ...activeFields,
  }
}

function reviewLoop(review: ReturnType<typeof reviewState>, maxDev: number): WorkflowLoop {
  const active = review.reviewers.length > 0 && review.gate !== "none"
  const reason = review.reviewers.length === 0 ? "No independent reviewers configured (run.reviewers is empty)." : "Review gate is none: findings are reported only."
  const activeFields = active ? { limit: `max_dev_turns: ${maxDev} · gate: ${review.gate}`, budgetKey: "run.max_dev_turns" } : { reason }
  return {
    id: "review",
    from: "review",
    to: "develop",
    kind: "review",
    label: active ? "Reviewer findings return to development" : "Reviewer findings do not send work back",
    active,
    ...activeFields,
  }
}

function branchCiLoop(ci: CiState, maxDev: number): WorkflowLoop {
  const activeFields = ci.branchActive ? { limit: `max_dev_turns: ${maxDev}`, budgetKey: "run.max_dev_turns" } : {}
  return {
    id: "branch-ci",
    from: "branch-ci",
    to: "develop",
    kind: "branch-ci",
    label: ci.branchActive ? "Branch CI failure returns to development" : "Branch CI fixes are off",
    active: ci.branchActive,
    ...(ci.branchReason ? { reason: ci.branchReason } : {}),
    ...activeFields,
  }
}

function buildRunLoops(ctx: TabContext, ci: CiState, review: ReturnType<typeof reviewState>): WorkflowLoop[] {
  const maxDev = numberValue(valueAt(ctx.config, "run.max_dev_turns"), 3)
  const onRed = text(valueAt(ctx.config, "run.ci.on_red_main"), "fix-forward")
  const maxCiFixes = numberValue(valueAt(ctx.config, "run.ci.max_fix_turns"), 3)
  return [
    checksLoop(ctx),
    reviewLoop(review, maxDev),
    branchCiLoop(ci, maxDev),
    targetCiLoop(ci, onRed, maxCiFixes),
  ]
}

function targetCiLoop(ci: CiState, onRed: string, maxCiFixes: number): WorkflowLoop {
  if (!ci.targetActive) {
    return {
      id: "target-ci",
      from: "target-ci",
      to: null,
      kind: "target-ci",
      label: "Target CI recovery is off",
      active: false,
      ...(ci.targetReason ? { reason: ci.targetReason } : {}),
    }
  }
  if (onRed === "fix-forward") {
    return {
      id: "target-ci",
      from: "target-ci",
      to: "develop",
      kind: "target-ci",
      label: "Target CI recovery returns to a ci-fixer",
      active: true,
      limit: `max_fix_turns: ${maxCiFixes}`,
      budgetKey: "run.ci.max_fix_turns",
    }
  }
  return {
    id: "target-ci",
    from: "target-ci",
    to: null,
    kind: "target-ci",
    label: onRed === "revert" ? "Target CI red: revert the merge" : "Target CI red: stop for a human",
    active: true,
  }
}

function branchStep(ctx: TabContext): WorkflowStep {
  return configStep(ctx, {
    id: "branch",
    lane: "task",
    label: "Create branch & worktree",
    summary: branchSummary(ctx.config),
    description: "Creates the task branch and its worktree; a repository worktree hook runs prepare and cleanup around task worktrees.",
    state: "on",
    keys: ["vcs.branch", "vcs.worktrees", "worktree.run", "worktree.watch", "worktree.timeout"],
  })
}

function developStep(ctx: TabContext): WorkflowStep {
  return configStep(ctx, {
    id: "develop",
    lane: "task",
    label: "Develop",
    summary: developSummary(ctx.config),
    description: "Development turns include review-driven rework and share the development budget, turn timeouts, parallel limits, drive mode and escalation.",
    state: "on",
    keys: ["run.max_dev_turns", "run.turn_idle_timeout", "run.turn_ceiling", "vcs.commit_message", "run.parallel.work_items", "run.parallel.legs", "run.parallel.repos", "drive_mode.default", "drive_mode.eco", "drive_mode.cruise", "drive_mode.expedition", "router.model", "escalation.enabled", "escalation.after_failed_turns"],
  })
}

function checksStep(ctx: TabContext): WorkflowStep {
  const content = checksState(ctx)
  return configStep(ctx, {
    id: "checks",
    lane: "task",
    label: "Local checks",
    summary: content.summary,
    description: "Runs the configured and derived repository checks with the configured check-fix budget and timeout.",
    state: content.active ? "on" : "off",
    ...(content.reason ? { reason: content.reason } : {}),
    keys: ["run.local_checks", "checks", "run.max_check_fixes", "run.check_timeout"],
  })
}

function reviewStep(ctx: TabContext): WorkflowStep {
  const review = reviewState(ctx)
  return configStep(ctx, {
    id: "review",
    lane: "task",
    label: "Independent reviewers",
    summary: review.summary,
    description: "Each reviewer role runs in its own session; run.review_gate decides which findings send work back to development.",
    state: review.state,
    ...(review.reason ? { reason: review.reason } : {}),
    keys: ["run.reviewers", "run.review_gate", "run.max_dev_turns"],
  })
}

function pushStep(ctx: TabContext): WorkflowStep {
  const pushBranch = bool(valueAt(ctx.config, "vcs.push_branch"), true)
  const forge = text(valueAt(ctx.config, "forge.adapter"), "none")
  const reason = "Branch publishing is off (vcs.push_branch: false): the task branch stays local."
  return configStep(ctx, {
    id: "push",
    lane: "task",
    label: "Push branch",
    summary: pushBranch ? `Pushes the task branch to origin · forge: ${forge}` : "Branch stays local",
    description: "Publishes the task branch to origin; vcs.push_branch controls whether it leaves this machine.",
    state: pushBranch ? "on" : "off",
    ...(pushBranch ? {} : { reason }),
    keys: ["vcs.push_branch", "vcs.branch", "forge.adapter"],
  })
}

function branchCiStep(ctx: TabContext, ci: CiState): WorkflowStep {
  return configStep(ctx, {
    id: "branch-ci",
    lane: "task",
    label: "Branch CI",
    summary: branchCiSummary(ctx, ci),
    description: "Watches the pushed task branch pipeline; a red branch pipeline sends work back to development within the development budget.",
    state: ci.branchActive ? "on" : "off",
    ...(ci.branchReason ? { reason: ci.branchReason } : {}),
    keys: ["ci.adapter", "run.ci.run_on", "run.ci.queue_timeout", "run.ci.run_timeout", "run.max_dev_turns"],
  })
}

function checkpointStepState(point: HumanReviewPoint, legs: string): { state: WorkflowStep["state"]; reason?: string } {
  if (point !== "never") return { state: "on" }
  if (legs === "halt") {
    return { state: "conditional", reason: "No gate on a single-leg run; with run.legs: halt every leg still stops at before-merge." }
  }
  return { state: "off", reason: "Human review is never requested (run.human_review_point: never)." }
}

function checkpointStep(ctx: TabContext, checkpoint: WorkflowCheckpoint): WorkflowStep {
  const legs = text(valueAt(ctx.config, "run.legs"), "halt")
  const visibility = checkpointStepState(checkpoint.value, legs)
  return configStep(ctx, {
    id: "checkpoint",
    lane: "main",
    label: "Human checkpoint",
    summary: checkpoint.summary,
    description: checkpoint.explanation,
    state: visibility.state,
    ...(visibility.reason ? { reason: visibility.reason } : {}),
    keys: ["run.human_review_point", "run.legs"],
  })
}

function mergeStep(ctx: TabContext): WorkflowStep {
  const mergeMode = text(valueAt(ctx.config, "vcs.merge.mode"), "local-merge")
  const strategy = text(valueAt(ctx.config, "vcs.merge.strategy"), "ff-or-merge")
  const forge = text(valueAt(ctx.config, "forge.adapter"), "none")
  const mainBranch = text(valueAt(ctx.config, "vcs.main_branch"), "target branch")
  const isPr = mergeMode === "pull-request"
  return configStep(ctx, {
    id: "merge",
    lane: "main",
    label: isPr ? "Pull request" : "Merge",
    summary: isPr ? `Opens a pull request on ${forge} · a human merges it on the forge` : `Merges with ${strategy} into ${mainBranch}`,
    description: "How finished work reaches the target branch: a local merge with the configured strategy, or a pull request on the configured forge.",
    state: "on",
    keys: ["vcs.merge.mode", "vcs.merge.strategy", "forge.adapter"],
  })
}

function targetPushStep(ctx: TabContext): WorkflowStep {
  const mergeMode = text(valueAt(ctx.config, "vcs.merge.mode"), "local-merge")
  const mainBranch = text(valueAt(ctx.config, "vcs.main_branch"), "target branch")
  const active = mergeMode !== "pull-request"
  return configStep(ctx, {
    id: "target-push",
    lane: "main",
    label: "Push target branch",
    summary: active ? `Pushes ${mainBranch} to origin` : "Handled by the forge",
    description: "Pushes the merged target branch to origin in local-merge mode; pull-request mode leaves the merge to the forge.",
    state: active ? "on" : "off",
    ...(active ? {} : { reason: "Pull-request mode: the forge merges the pull request; no direct target push." }),
    keys: ["vcs.merge.mode", "vcs.main_branch"],
  })
}

function targetCiStep(ctx: TabContext, ci: CiState, mainBranch: string): WorkflowStep {
  return configStep(ctx, {
    id: "target-ci",
    lane: "main",
    label: "Target CI",
    summary: targetCiSummary(ctx, ci, mainBranch),
    description: "Watches the target branch pipeline after the push; on_red_main decides whether a red target is fixed forward, reverted or stopped.",
    state: ci.targetActive ? "on" : "off",
    ...(ci.targetReason ? { reason: ci.targetReason } : {}),
    keys: ["ci.adapter", "run.ci.run_on", "run.ci.on_red_main", "run.ci.max_fix_turns", "run.ci.queue_timeout", "run.ci.run_timeout"],
  })
}

function releaseStep(ctx: TabContext): WorkflowStep {
  const releaseAdapter = text(valueAt(ctx.config, "release.adapter"), "none")
  const active = releaseAdapter !== "none"
  return configStep(ctx, {
    id: "release",
    lane: "main",
    label: "Release",
    summary: active ? `Publishes [release] legs with ${releaseAdapter}` : "No release",
    description: "Publishes repositories of a leg marked [release] with the configured release adapter.",
    state: active ? "on" : "off",
    ...(active ? {} : { reason: "No release adapter configured (release.adapter: none)." }),
    keys: ["release.adapter", "release.options", "release.params"],
  })
}

function cleanupInfo(cleanup: string[]): { state: WorkflowStep["state"]; reason?: string } {
  if (cleanup.length === 0) {
    return { state: "off", reason: "Cleanup is empty (vcs.cleanup): worktrees and branches are kept." }
  }
  const missing = ALL_CLEANUP.filter((item) => !cleanup.includes(item))
  if (missing.length > 0) return { state: "conditional", reason: `Cleanup is partial: ${missing.join(", ")} are kept.` }
  return { state: "on" }
}

function cleanupStep(ctx: TabContext): WorkflowStep {
  const cleanup = stringList(valueAt(ctx.config, "vcs.cleanup"), [...ALL_CLEANUP])
  const info = cleanupInfo(cleanup)
  return configStep(ctx, {
    id: "cleanup",
    lane: "main",
    label: "Clean up",
    summary: cleanup.length === 0 ? "Keeps worktrees and branches" : `Removes ${cleanup.join(", ")}`,
    description: "Deletes the selected task resources after a successful merge.",
    state: info.state,
    ...(info.reason ? { reason: info.reason } : {}),
    keys: ["vcs.cleanup", "vcs.worktrees", "worktree.run", "worktree.timeout"],
  })
}

function buildRunTab(ctx: TabContext): WorkflowTab {
  const mainBranch = text(valueAt(ctx.config, "vcs.main_branch"), "target branch")
  const laneMain: WorkflowLane = { id: "main", label: `Target branch · ${mainBranch}`, description: "Merging, publishing the target, target CI, release and cleanup." }
  const laneTask: WorkflowLane = { id: "task", label: "Task branch · own worktree", description: "Branch creation, development, local checks, review, push and branch CI." }
  const ci = ciState(ctx)
  const review = reviewState(ctx)
  const checkpoint = buildRunCheckpoint(ctx)
  const steps: WorkflowStep[] = [
    branchStep(ctx),
    developStep(ctx),
    checksStep(ctx),
    reviewStep(ctx),
    pushStep(ctx),
    branchCiStep(ctx, ci),
    checkpointStep(ctx, checkpoint),
    mergeStep(ctx),
    targetPushStep(ctx),
    targetCiStep(ctx, ci, mainBranch),
    releaseStep(ctx),
    cleanupStep(ctx),
  ]
  return {
    id: "run",
    label: "Run",
    command: "/dev-rover run",
    description: "The run workflow: branch, development, checks, review, push, branch CI, human checkpoint, merge or pull request, target push, target CI, release and cleanup.",
    lanes: [laneTask, laneMain],
    steps,
    loops: buildRunLoops(ctx, ci, review),
    checkpoint,
  }
}

function prAddressReason(mergeMode: string, pushBranch: boolean, forgeActive: boolean, forgeReason: string): string | undefined {
  if (mergeMode !== "pull-request") return `Address needs a pull request opened by a run: vcs.merge.mode is ${mergeMode}, not pull-request.`
  if (!pushBranch) return "Address needs a published branch: vcs.push_branch is false."
  if (!forgeActive) return forgeReason
  return undefined
}

function prReviewVisibility(forgeActive: boolean, review: ReturnType<typeof reviewState>, forgeReason: string): { state: WorkflowStep["state"]; reason?: string } {
  if (!forgeActive) return { state: "off", reason: forgeReason }
  if (review.reason) return { state: review.state, reason: review.reason }
  return { state: review.state }
}

function prPublishVisibility(forgeActive: boolean, review: ReturnType<typeof reviewState>, forgeReason: string): { state: WorkflowStep["state"]; reason?: string } {
  if (!forgeActive) return { state: "off", reason: forgeReason }
  if (review.reviewers.length === 0) return { state: "conditional", reason: "No independent reviewers configured: only findings you add are published." }
  return { state: "on" }
}

function prReviewStep(ctx: TabContext, forgeActive: boolean, forgeReason: string): WorkflowStep {
  const review = reviewState(ctx)
  const visibility = prReviewVisibility(forgeActive, review, forgeReason)
  const summary = review.reviewers.length > 0 ? `${review.summary} · read-only worktree` : "No reviewers"
  return configStep(ctx, {
    id: "pr-review",
    lane: "task",
    label: "Agentic review",
    summary,
    description: "Each configured reviewer inspects the pull request in a fresh read-only session.",
    state: visibility.state,
    ...(visibility.reason ? { reason: visibility.reason } : {}),
    keys: ["run.reviewers", "run.review_gate"],
  })
}

function prPublishStep(ctx: TabContext, forgeActive: boolean, forgeReason: string): WorkflowStep {
  const review = reviewState(ctx)
  const visibility = prPublishVisibility(forgeActive, review, forgeReason)
  return configStep(ctx, {
    id: "pr-publish",
    lane: "task",
    label: "Publish the findings",
    summary: "Publishes unpublished findings on the pull request",
    description: "Publishes the findings that are not already on the pull request.",
    state: visibility.state,
    ...(visibility.reason ? { reason: visibility.reason } : {}),
    keys: ["run.review_gate", "run.reviewers"],
  })
}

function reviewDecisionLoop(id: string, to: string, kind: "review-comments" | "review-head", activeLabel: string, offLabel: string, forgeActive: boolean, forgeReason: string): WorkflowLoop {
  return {
    id,
    from: "pr-decide",
    to,
    kind,
    label: forgeActive ? activeLabel : offLabel,
    active: forgeActive,
    ...(forgeActive ? {} : { reason: forgeReason }),
  }
}

function buildReviewTab(ctx: TabContext): WorkflowTab {
  const config = ctx.config
  const forge = text(valueAt(config, "forge.adapter"), "none")
  const forgeActive = forge !== "none"
  const forgeReason = "No forge adapter configured (forge.adapter: none)."
  const mergeMode = text(valueAt(config, "vcs.merge.mode"), "local-merge")
  const pushBranch = bool(valueAt(config, "vcs.push_branch"), true)
  const prLanguage = text(valueAt(config, "pr.language"), "en")
  const signature = text(valueAt(config, "pr.dev-rover-signature"), "dev-rover")
  const addressReason = prAddressReason(mergeMode, pushBranch, forgeActive, forgeReason)
  const addressActive = addressReason === undefined
  const lanes: WorkflowLane[] = [
    { id: "main", label: "Target branch", description: "Explain and publish read the change without writing to the target branch." },
    { id: "pr", label: `Pull request · ${forge}`, description: "The forge hosting the pull request: pick and decide." },
    { id: "task", label: "Local review and follow-up", description: "Read-only review worktree, publish, reply and address steps." },
  ]
  const steps: WorkflowStep[] = [
    configStep(ctx, {
      id: "pr-pick",
      lane: "pr",
      label: "Pick pull request",
      summary: forgeActive ? `Reads pull requests from ${forge}` : "Unavailable",
      description: "Resolves the pull request by number or URL through the configured forge adapter.",
      state: forgeActive ? "on" : "off",
      ...(forgeActive ? {} : { reason: forgeReason }),
      keys: ["forge.adapter", "forge.options", "vcs.main_branch"],
    }),
    fixedStep({
      id: "pr-explain",
      lane: "main",
      label: "Explain",
      summary: "Deterministic explanation · no writes",
      explanation: "Explain is a deterministic command phase: no configuration key controls it.",
    }),
    prReviewStep(ctx, forgeActive, forgeReason),
    prPublishStep(ctx, forgeActive, forgeReason),
    configStep(ctx, {
      id: "pr-reply",
      lane: "task",
      label: "Reply",
      summary: `Drafts replies in ${prLanguage} · signed ${signature}`,
      description: "Drafts replies to new comments using the pull-request language and signature.",
      state: "on",
      keys: ["pr.language", "pr.dev-rover-signature"],
    }),
    configStep(ctx, {
      id: "pr-address",
      lane: "task",
      label: "Address",
      summary: addressActive ? "Commits follow-up changes to the run's pull request" : "Unavailable",
      description: "Addresses findings on a pull request opened by a dev-rover run, which needs pull-request mode with a published branch and a forge.",
      state: addressActive ? "on" : "off",
      ...(addressReason ? { reason: addressReason } : {}),
      keys: ["vcs.merge.mode", "vcs.push_branch", "forge.adapter"],
    }),
    configStep(ctx, {
      id: "pr-decide",
      lane: "pr",
      label: "Decide",
      summary: forgeActive ? `Your verdict through ${forge}` : "Unavailable",
      description: "Records your verdict on the pull request: approve, request changes, comment, merge or close.",
      state: forgeActive ? "on" : "off",
      ...(forgeActive ? {} : { reason: forgeReason }),
      keys: ["forge.adapter", "forge.options"],
    }),
  ]
  const loops: WorkflowLoop[] = [
    reviewDecisionLoop("pr-comments", "pr-reply", "review-comments", "New pull-request comments return to Reply", "Pull-request comment replies are off", forgeActive, forgeReason),
    reviewDecisionLoop("pr-head", "pr-explain", "review-head", "A new head returns to Explain", "Pull-request head re-explanation is off", forgeActive, forgeReason),
  ]
  return {
    id: "review",
    label: "PR review",
    command: "/dev-rover pr",
    description: "Pull-request review driven by forge, merge mode, CI and reviewer configuration.",
    lanes,
    steps,
    loops,
  }
}

function buildPlanTab(ctx: TabContext): WorkflowTab {
  const config = ctx.config
  const adapter = typeof valueAt(config, "tracker.adapter") === "string" ? valueAt(config, "tracker.adapter") as string : ""
  const adapterActive = adapter.length > 0
  const entryStates = stringList(valueAt(config, "plan.entry_states"), ["draft", "ready", "in_progress", "blocked"])
  const targetState = text(valueAt(config, "plan.target_state"), "ready")
  const templates = mapValue(valueAt(config, "plan.templates"))
  const wildcard = typeof templates["*"] === "string" ? templates["*"] as string : ""
  const templateNames = Object.entries(templates).map(([key, value]) => `${key}=${typeof value === "string" ? value : formatValue(value)}`)
  const lanes: WorkflowLane[] = [{ id: "main", label: `Your session · tracker (${adapter || "unconfigured"}) · no code changes`, description: "Planning reads and updates tracker work items only." }]
  const steps: WorkflowStep[] = [
    configStep(ctx, {
      id: "pl-pick",
      lane: "main",
      label: "Pick work item",
      summary: adapterActive ? `From ${adapter} · accepts ${entryStates.join(", ")}` : "No tracker adapter configured",
      description: "Selects a work item through the tracker adapter in one of plan.entry_states.",
      state: adapterActive ? "on" : "off",
      ...(!adapterActive ? { reason: "No tracker adapter configured: set tracker.adapter before planning." } : {}),
      keys: ["tracker.adapter", "plan.entry_states"],
    }),
    fixedStep({
      id: "pl-draft",
      lane: "main",
      label: "Draft the plan",
      summary: "Conversation with you",
      explanation: "Drafting the plan is a fixed conversation phase: no configuration key controls it.",
    }),
    configStep(ctx, {
      id: "pl-write",
      lane: "main",
      label: "Write plan",
      summary: wildcard ? `Template "*" ${wildcard} · ${templateNames.length} template(s)` : "No \"*\" template configured",
      description: "Writes the plan with the template mapped to the work-item type; \"*\" is the template for types without their own entry.",
      state: wildcard ? "on" : "conditional",
      ...(!wildcard ? { reason: "plan.templates has no \"*\" entry: plan refuses to write a work item." } : {}),
      keys: ["plan.templates", "plan.entry_states"],
    }),
    configStep(ctx, {
      id: "pl-mark",
      lane: "main",
      label: "Mark planned",
      summary: `Leaves the item in ${targetState}`,
      description: "Moves the work item to plan.target_state, which must be one of tracker.entry_states.",
      state: "on",
      keys: ["plan.target_state"],
    }),
  ]
  return {
    id: "plan",
    label: "Plan",
    command: "/dev-rover plan",
    description: "Planning work items: templates, accepted entry states and the target state.",
    lanes,
    steps,
    loops: [],
  }
}

function captureFieldsOf(ctx: TabContext): { count: number; names: string[] } {
  const fields = valueAt(ctx.config, "tracker.options.capture.fields")
  if (!Array.isArray(fields)) return { count: 0, names: [] }
  const names = fields.map((field) => isPlainObject(field) && typeof field.key === "string" ? field.key : undefined).filter(Boolean) as string[]
  return { count: fields.length, names }
}

function stateSummary(config: Record<string, unknown>): string {
  const states = mapValue(valueAt(config, "tracker.states"))
  if (!("draft" in states) || states.draft === null) return "Draft state is null or unset: comments only"
  return `Moves to ${formatValue(states.draft)}`
}

function buildCaptureTab(ctx: TabContext): WorkflowTab {
  const config = ctx.config
  const adapter = typeof valueAt(config, "tracker.adapter") === "string" ? valueAt(config, "tracker.adapter") as string : ""
  const adapterActive = adapter.length > 0
  const language = text(valueAt(config, "tracker.language"), "en")
  const fields = captureFieldsOf(ctx)
  const exploredTarget = text(valueAt(config, "explore.target_state"), "draft")
  const draftMapped = stateMappedGood(config)
  const lanes: WorkflowLane[] = [{ id: "main", label: `Your session · tracker (${adapter || "unconfigured"}) · no code changes`, description: "Capture creates a work item through the tracker adapter." }]
  const stateKeys = ["tracker.states", "tracker.states.draft", "tracker.states.ready", "tracker.states.in_progress", "tracker.states.in_review", "tracker.states.done", "tracker.states.blocked"]
  const steps: WorkflowStep[] = [
    configStep(ctx, {
      id: "cp-new",
      lane: "main",
      label: "Create work item",
      summary: adapterActive ? `Creates on ${adapter}` : "No tracker adapter configured",
      description: "Creates the work item through the configured tracker adapter.",
      state: adapterActive ? "on" : "off",
      ...(!adapterActive ? { reason: "No tracker adapter configured: set tracker.adapter before capturing." } : {}),
      keys: ["tracker.adapter", "tracker.options"],
    }),
    configStep(ctx, {
      id: "cp-fields",
      lane: "main",
      label: "Capture fields",
      summary: fields.count > 0 ? `${fields.count} capture field(s): ${fields.names.join(", ")}` : "No capture fields declared",
      description: "Asks the placement questions declared in tracker.options.capture.fields before creating the work item.",
      state: fields.count > 0 ? "on" : "conditional",
      ...(fields.count > 0 ? {} : { reason: "No capture fields are declared: capture asks no placement questions." }),
      keys: ["tracker.options.capture.fields"],
    }),
    configStep(ctx, {
      id: "cp-language",
      lane: "main",
      label: "Write in tracker language",
      summary: `Tracker language: ${language}`,
      description: "Writes the work item title, description and tracker content in tracker.language.",
      state: "on",
      keys: ["tracker.language"],
    }),
    configStep(ctx, {
      id: "cp-mark",
      lane: "main",
      label: "Mark draft",
      summary: stateSummary(config),
      description: "Maps logical states to tracker states; null comments without transitioning.",
      state: draftMapped ? "on" : "conditional",
      ...(draftMapped ? {} : { reason: "tracker.states.draft is null or unset: capture comments without transitioning." }),
      keys: stateKeys,
    }),
    configStep(ctx, {
      id: "cp-handoff",
      lane: "main",
      label: "Hand off to Explore",
      summary: `Explored items land in ${exploredTarget}`,
      description: "Explored work items are left in explore.target_state, which must be one of plan.entry_states.",
      state: "on",
      keys: ["explore.target_state"],
    }),
  ]
  return {
    id: "capture",
    label: "Capture",
    command: "/dev-rover capture",
    description: "Capture creates a work item with the configured states, language and capture fields.",
    lanes,
    steps,
    loops: [],
  }
}

function stateMappedGood(config: Record<string, unknown>): boolean {
  const states = mapValue(valueAt(config, "tracker.states"))
  return "draft" in states && states.draft !== null && (typeof states.draft !== "string" || states.draft.trim() !== "")
}

function buildExploreTab(ctx: TabContext): WorkflowTab {
  const config = ctx.config
  const adapter = typeof valueAt(config, "tracker.adapter") === "string" ? valueAt(config, "tracker.adapter") as string : ""
  const adapterActive = adapter.length > 0
  const container = text(valueAt(config, "explore.templates.container"), "builtin:initiative")
  const item = text(valueAt(config, "explore.templates.item"), "builtin:draft")
  const targetState = text(valueAt(config, "explore.target_state"), "draft")
  const planEntries = stringList(valueAt(config, "plan.entry_states"), ["draft", "ready", "in_progress", "blocked"])
  const lanes: WorkflowLane[] = [{ id: "main", label: `Your session · tracker (${adapter || "unconfigured"}) · no code changes`, description: "Explore shapes ideas and writes work items only to the tracker." }]
  const steps: WorkflowStep[] = [
    configStep(ctx, {
      id: "ex-pick",
      lane: "main",
      label: "Pick or start an idea",
      summary: adapterActive ? `From ${adapter}` : "No tracker adapter configured",
      description: "Picks an existing work item or starts a new idea through the tracker adapter.",
      state: adapterActive ? "on" : "off",
      ...(!adapterActive ? { reason: "No tracker adapter configured: set tracker.adapter before exploring." } : {}),
      keys: ["tracker.adapter"],
    }),
    fixedStep({
      id: "ex-talk",
      lane: "main",
      label: "Explore",
      summary: "Conversation with you",
      explanation: "Exploring is a fixed conversation phase: no configuration key controls it.",
    }),
    configStep(ctx, {
      id: "ex-split",
      lane: "main",
      label: "Split into work items",
      summary: `Container template ${container} · item template ${item}`,
      description: "Creates the container work item with explore.templates.container and each child with explore.templates.item.",
      state: "on",
      keys: ["explore.templates.container", "explore.templates.item"],
    }),
    configStep(ctx, {
      id: "ex-mark",
      lane: "main",
      label: "Mark explored",
      summary: `Leaves items in ${targetState} · plan accepts ${planEntries.join(", ")}`,
      description: "Leaves explored items in explore.target_state, which must be one of plan.entry_states.",
      state: planEntries.includes(targetState) ? "on" : "conditional",
      ...(planEntries.includes(targetState) ? {} : { reason: `explore.target_state "${targetState}" is not one of plan.entry_states (${planEntries.join(", ")}).` }),
      keys: ["explore.target_state"],
    }),
  ]
  return {
    id: "explore",
    label: "Explore",
    command: "/dev-rover explore",
    description: "Exploring shapes ideas into work items with the configured templates and target state.",
    lanes,
    steps,
    loops: [],
  }
}

function creationShapes(): WorkflowCreation["shapes"] {
  const set = (path: string, value: string | boolean): ConfigPropertyEdit => ({ kind: "set", layer: "project", path, value })
  return [
    {
      id: "local-branch",
      label: "Local branch",
      description: "Merge locally on the task branch; the branch stays on this machine.",
      keys: ["vcs.merge.mode", "vcs.push_branch"],
      edits: [set("vcs.merge.mode", "local-merge"), set("vcs.push_branch", false)],
      saveable: true,
    },
    {
      id: "pushed-branch",
      label: "Pushed branch",
      description: "Merge locally and publish the task branch so branch CI can watch it.",
      keys: ["vcs.merge.mode", "vcs.push_branch"],
      edits: [set("vcs.merge.mode", "local-merge"), set("vcs.push_branch", true)],
      saveable: true,
    },
    {
      id: "pull-request",
      label: "Pull request",
      description: "Publish the branch and open a pull request through the GitHub forge preset.",
      keys: ["vcs.merge.mode", "vcs.push_branch", "forge.adapter"],
      edits: [set("vcs.merge.mode", "pull-request"), set("vcs.push_branch", true), set("forge.adapter", "github")],
      saveable: true,
    },
    {
      id: "defaults",
      label: "Start from defaults",
      description: "Keep every workflow value inherited from the engine defaults; only $schema is written and tracker.adapter must be configured before saving.",
      keys: [],
      edits: [],
      saveable: false,
      reason: "Set tracker.adapter before this configuration can validate and be saved.",
    },
    {
      id: "blank",
      label: "Blank workflow",
      description: "Start from an empty project configuration with only $schema; add tracker.adapter before saving.",
      keys: ["tracker.adapter"],
      edits: [],
      saveable: false,
      reason: "Set tracker.adapter before this configuration can validate and be saved.",
    },
  ]
}

function unavailableControls(): WorkflowUnavailable[] {
  return [
    { id: "rehearsal", label: "Rehearse a run", reason: "Rehearsal simulation is out of scope in this slice: the view shows the real configuration without playing a scenario." },
    { id: "tracker-state-modes", label: "Tracker state modes (labels, project field, open/closed)", reason: "dev-rover maps logical states to tracker states (tracker.states); mockup-only state modes have no configuration key." },
    { id: "review-rounds", label: "Review rounds budget", reason: "No review-round key exists; run.max_dev_turns bounds all development and review-fix turns." },
    { id: "per-check-attempts", label: "Per-check fix attempts", reason: "No per-check fix budget exists; run.max_check_fixes is shared by every local check." },
    { id: "blank-clears-defaults", label: "Blank workflow clearing engine defaults", reason: "Blank writes only an empty configuration with $schema; engine defaults are never cleared." },
  ]
}

function lensCountsFor(tabs: readonly WorkflowTab[], provenance: readonly WorkflowProvenance[]): WorkflowLensCounts {
  const originByPath = new Map(provenance.map((entry) => [entry.path, entry.origin]))
  const candidates = new Set<string>()
  for (const tab of tabs) {
    for (const step of tab.steps) {
      if (step.source === "fixed") continue
      for (const key of step.keys) candidates.add(key)
    }
  }
  const counts: WorkflowLensCounts = { explicit: 0, inherited: 0, detected: 0, default: 0 }
  for (const key of candidates) {
    const origin = originByPath.get(key) ?? "default"
    counts[origin] += 1
  }
  return counts
}

function creationFor(status: ConfigStatus): WorkflowCreation {
  if (status !== "unconfigured") return { available: false, shapes: [] }
  return {
    available: true,
    shapes: creationShapes(),
    guidance: "This project has no .dev-rover/config.jsonc yet. Choose a shape, review its draft preview and save it; every shape writes only real configuration keys.",
  }
}

/** Builds the five-tab workflow model from the effective draft configuration and server metadata. */
export function buildWorkflowModel(input: WorkflowModelInput): WorkflowModel {
  const base = {
    status: input.status,
    context: input.context,
    validation: { valid: input.valid, issues: input.issues },
    creation: creationFor(input.status),
    unavailable: unavailableControls(),
  }
  if (!input.effective) {
    return {
      ...base,
      tabs: [],
      provenance: [],
      lensCounts: { explicit: 0, inherited: 0, detected: 0, default: 0 },
    }
  }
  const substitutions = input.substitutions ?? []
  const redacted = redactConfiguredValue(input.effective, "", substitutions)
  const config = isPlainObject(redacted) ? redacted : input.effective
  const properties = augmentWorkflowProperties(input.properties, config, substitutions)
  const byPath = new Map(properties.map((property) => [property.path, property]))
  const ctx: TabContext = { config, byPath }
  const tabs = [buildRunTab(ctx), buildReviewTab(ctx), buildPlanTab(ctx), buildCaptureTab(ctx), buildExploreTab(ctx)]
  const provenance = provenanceOf(properties)
  return {
    ...base,
    tabs,
    provenance,
    lensCounts: lensCountsFor(tabs, provenance),
  }
}

/** Whether a shape id is a known creation shape written by the server. */
export function isCreationShapeId(value: unknown): value is CreationShapeId {
  return typeof value === "string" && ["local-branch", "pushed-branch", "pull-request", "defaults", "blank"].includes(value)
}
