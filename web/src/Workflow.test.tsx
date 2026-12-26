import { cleanup, configure, fireEvent, render, screen, waitFor, within } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type {
  ConfigPreviewRequest,
  ConfigPreviewResponse,
  ConfigProperty,
  ConfigResponse,
  ConfigSaveRequest,
  ConfigSaveResponse,
  ConfigValidationIssue,
  ProjectEntry,
  WorkflowCreationShape,
  WorkflowLoop,
  WorkflowModel,
  WorkflowResponse,
  WorkflowStep,
  WorkflowTab,
} from "../../src/ui/contracts/index.ts"
import { App } from "./App.tsx"
import { useConfigDraftStore } from "./draftStore.ts"

const STATUS = { project: { name: "demo-project", directory: "C:\\work\\demo-project" }, server: { version: "1.2.3" } }
const PROJECT: ProjectEntry = { id: "p_single", name: "configured", path: "/home/u/configured", kind: "single", metadata: { repositoryCount: 1, maxDepth: 0, hasConfig: true } }
const OLD_REV = "a".repeat(64)
const NEW_REV = "b".repeat(64)
const CONFIG_TABS: ConfigResponse["tabs"] = [
  { id: "global", label: "Global", layers: ["user"], description: "Global." },
  { id: "project", label: "Project", layers: ["project"], description: "Project." },
  { id: "local", label: "Local", layers: ["local"], description: "Local." },
  { id: "repo", label: "Repo", layers: ["detected", "hub", "repo"], description: "Repo." },
]
const LAYERS: ConfigResponse["layers"] = [
  { id: "user", label: "Global", source: "/home/u/.config/dev-rover/config.jsonc", kind: "config", present: false },
  { id: "project", label: "Project", source: ".dev-rover/config.jsonc", kind: "config", present: true },
  { id: "local", label: "Local", source: ".dev-rover/config.local.jsonc", kind: "config", present: true },
  { id: "detected", label: "Detected checks", source: "detected: package.json", kind: "detected", present: true },
  { id: "hub", label: "Repository override", source: ".dev-rover/repos/<repository>.jsonc", kind: "repo", present: false },
  { id: "repo", label: "Repository", source: ".dev-rover/repo.jsonc", kind: "repo", present: false },
]
const CONTEXT: ConfigResponse["context"] = {
  kind: "single",
  repository: { name: "configured", selected: true },
  repositories: [{ name: "configured" }],
  repositoryPending: false,
}

type Origin = "explicit" | "inherited" | "detected" | "default"

interface PropSpec {
  readonly path: string
  readonly label: string
  readonly control?: ConfigProperty["control"]
  readonly type?: string
  readonly allowedValues?: unknown[]
  readonly defaultValue?: unknown
  readonly hasDefault?: boolean
  readonly description?: string
}

const PROP_SPECS: readonly PropSpec[] = [
  { path: "run.max_dev_turns", label: "Max development turns", control: "number", type: "integer", defaultValue: 3, description: "Maximum development turns." },
  { path: "run.turn_idle_timeout", label: "Stalled turn timeout", control: "duration", type: "string", defaultValue: "15m" },
  { path: "run.turn_ceiling", label: "Turn ceiling", control: "duration", type: "string", defaultValue: "6h" },
  { path: "run.reviewers", label: "Independent reviewers", control: "multi-select", type: "array<enum>", allowedValues: ["code", "security", "test"], defaultValue: ["code", "security", "test"] },
  { path: "run.review_gate", label: "Automated review gate", control: "select", type: "enum", allowedValues: ["must-fix", "all", "none"], defaultValue: "must-fix" },
  { path: "run.local_checks", label: "Local checks", control: "select", type: "enum", allowedValues: ["on", "off"], defaultValue: "on" },
  { path: "run.max_check_fixes", label: "Max check fixes", control: "number", type: "integer", defaultValue: 3 },
  { path: "vcs.branch", label: "Task branch pattern", control: "text", type: "string", defaultValue: "dev-rover/{id}-{slug}" },
  { path: "vcs.merge.mode", label: "Merge mode", control: "select", type: "enum", allowedValues: ["local-merge", "local-push", "pull-request"], defaultValue: "local-merge" },
  { path: "vcs.merge.strategy", label: "Merge strategy", control: "select", type: "enum", allowedValues: ["ff-or-merge", "squash", "rebase"], defaultValue: "ff-or-merge" },
  { path: "vcs.push_branch", label: "Publish task branch", control: "boolean", type: "boolean", defaultValue: true },
  { path: "vcs.cleanup", label: "Cleanup after merge", control: "multi-select", type: "array<enum>", allowedValues: ["worktree", "local-branch", "remote-branch"], defaultValue: ["worktree", "local-branch", "remote-branch"] },
  { path: "vcs.worktrees", label: "Worktree directory", control: "text", type: "string", defaultValue: "../worktrees" },
  { path: "forge.adapter", label: "Forge adapter", control: "text", type: "string", defaultValue: "none" },
  { path: "ci.adapter", label: "CI adapter", control: "text", type: "string", defaultValue: "none" },
  { path: "run.ci.run_on", label: "CI targets", control: "multi-select", type: "array<enum>", allowedValues: ["branch", "main"], defaultValue: ["branch", "main"] },
  { path: "run.ci.on_red_main", label: "When CI fails on main", control: "select", type: "enum", allowedValues: ["fix-forward", "revert", "stop"], defaultValue: "fix-forward" },
  { path: "run.ci.max_fix_turns", label: "Max CI fix turns", control: "number", type: "integer", defaultValue: 3 },
  { path: "release.adapter", label: "Release adapter", control: "text", type: "string", defaultValue: "none" },
  { path: "checks", label: "Checks", control: "list", type: "array<object>", defaultValue: [] },
  { path: "worktree.run", label: "Hook command", control: "text", type: "string", defaultValue: "" },
  { path: "run.human_review_point", label: "Human review point", control: "select", type: "enum", allowedValues: ["never", "before-merge", "before-push"], defaultValue: "before-merge" },
  { path: "run.legs", label: "Multi-leg approval", control: "select", type: "enum", allowedValues: ["halt", "nonstop"], defaultValue: "halt" },
  { path: "plan.templates", label: "Plan templates", control: "map", type: "object", defaultValue: { "*": "builtin:work-item" } },
  { path: "plan.entry_states", label: "Plan entry states", control: "multi-select", type: "array<enum>", allowedValues: ["draft", "ready", "in_progress", "in_review", "done", "blocked"], defaultValue: ["draft", "ready", "in_progress", "blocked"] },
  { path: "plan.target_state", label: "Plan target state", control: "select", type: "enum", allowedValues: ["draft", "ready", "in_progress", "in_review", "done", "blocked"], defaultValue: "ready" },
  { path: "explore.templates.container", label: "Explore container template", control: "text", type: "string", defaultValue: "builtin:initiative" },
  { path: "explore.templates.item", label: "Explore item template", control: "text", type: "string", defaultValue: "builtin:draft" },
  { path: "explore.target_state", label: "Explore target state", control: "select", type: "enum", allowedValues: ["draft", "ready", "in_progress", "in_review", "done", "blocked"], defaultValue: "draft" },
  { path: "tracker.adapter", label: "Tracker adapter", control: "text", type: "string", hasDefault: false, defaultValue: null },
  { path: "tracker.language", label: "Tracker language", control: "text", type: "string", defaultValue: "en" },
  { path: "tracker.states.draft", label: "Draft state", control: "text", type: "string", hasDefault: false, defaultValue: null },
  { path: "tracker.states.ready", label: "Ready state", control: "text", type: "string", hasDefault: false, defaultValue: null },
  { path: "tracker.states.in_progress", label: "In progress state", control: "text", type: "string", hasDefault: false, defaultValue: null },
  { path: "tracker.states.in_review", label: "In review state", control: "text", type: "string", hasDefault: false, defaultValue: null },
  { path: "tracker.states.done", label: "Done state", control: "text", type: "string", hasDefault: false, defaultValue: null },
  { path: "tracker.states.blocked", label: "Blocked state", control: "text", type: "string", hasDefault: false, defaultValue: null },
  { path: "tracker.options.capture.fields", label: "Capture fields", control: "list", type: "array<object>", hasDefault: false, defaultValue: null },
]

function defaults(): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  for (const spec of PROP_SPECS) out[spec.path] = spec.hasDefault === false ? undefined : spec.defaultValue
  out["tracker.adapter"] = "local-md"
  out["tracker.states.draft"] = "Draft"
  out["forge.adapter"] = "github"
  return out
}

function defaultFor(path: string): unknown {
  if (path === "tracker.adapter") return "local-md"
  const spec = PROP_SPECS.find((entry) => entry.path === path)
  return spec?.hasDefault === false ? undefined : spec?.defaultValue
}

function originFor(path: string, explicit: ReadonlySet<string>, baseOrigins: ReadonlyMap<string, Origin>): Origin {
  if (explicit.has(path)) return "explicit"
  return baseOrigins.get(path) ?? "default"
}

function sourceForOrigin(origin: Origin): string {
  if (origin === "explicit") return ".dev-rover/config.jsonc"
  if (origin === "inherited") return ".dev-rover/config.local.jsonc"
  if (origin === "detected") return "detected: package.json"
  return "default"
}

function provenanceLayer(origin: Origin): "project" | "local" | "detected" {
  if (origin === "explicit") return "project"
  if (origin === "inherited") return "local"
  return "detected"
}

function provenanceFor(origin: Origin, value: unknown): ConfigProperty["provenance"] {
  if (origin === "default") return []
  return [{ layer: provenanceLayer(origin), source: sourceForOrigin(origin), value, removed: false, isEffective: true }]
}

function propertyGroup(path: string): string {
  return path.startsWith("plan") ? "plan-explore" : "run"
}

function propertyForSpec(spec: PropSpec, value: unknown, origin: Origin): ConfigProperty {
  const allowed = spec.allowedValues
  const group = propertyGroup(spec.path)
  return {
    path: spec.path,
    label: spec.label,
    group,
    groupLabel: group === "plan-explore" ? "Plan and explore" : "Run and review",
    description: spec.description ?? `${spec.label} description`,
    consequences: `${spec.label} consequences`,
    control: spec.control ?? "text",
    type: spec.type ?? "string",
    ...(allowed ? { allowedValues: allowed } : {}),
    constraints: { ...(allowed ? { allowedValues: allowed } : {}) },
    defaultValue: spec.hasDefault === false ? null : spec.defaultValue,
    hasDefault: spec.hasDefault !== false,
    value: value ?? null,
    valuePresent: value !== undefined,
    source: sourceForOrigin(origin),
    explicitlyConfigured: origin !== "default",
    explicitlySetToDefault: false,
    provenance: provenanceFor(origin, value ?? null),
    overridden: false,
    deprecated: false,
    examples: [],
    conditional: { visible: true },
    workflow: { elements: [] },
    dynamic: false,
    redacted: false,
    commandInfluencing: false,
  } as ConfigProperty
}

function buildProperties(values: Record<string, unknown>, explicit: ReadonlySet<string>, baseOrigins: ReadonlyMap<string, Origin>): ConfigProperty[] {
  return PROP_SPECS.map((spec) => propertyForSpec(spec, values[spec.path], originFor(spec.path, explicit, baseOrigins)))
}

function step(id: string, lane: string, label: string, summary: string, state: WorkflowStep["state"], keys: string[], reason?: string): WorkflowStep {
  return { id, lane, label, summary, description: `${label} description`, state, ...(reason ? { reason } : {}), keys, configured: keys.length > 0, source: "configuration" }
}

function fixedStep(id: string, lane: string, label: string, summary: string): WorkflowStep {
  const explanation = `${label} is a fixed conversation phase: no configuration key controls it.`
  return { id, lane, label, summary, description: explanation, state: "on", keys: [], configured: true, source: "fixed", readOnlyExplanation: explanation }
}

function listValue(values: Record<string, unknown>, key: string): string[] {
  const value = values[key]
  return Array.isArray(value) ? value as string[] : []
}

function checkpointReviewNote(reviewers: string[], gate: string): string {
  if (reviewers.length === 0) return "No reviewers are configured; the gate still pauses before merge."
  return `${reviewers.length} independent reviewer(s) (${reviewers.join(", ")}) run before the gate with gate ${gate}.`
}

function fixtureMergeSlot(values: Record<string, unknown>, reviewNote: string, branchCi: boolean): NonNullable<WorkflowTab["checkpoint"]>["slots"][number] {
  const mode = String(values["vcs.merge.mode"] ?? "local-merge")
  const ciText = branchCi ? "watched" : "not watched"
  const isPr = mode === "pull-request"
  const description = isPr
    ? `Pauses after branch CI and before opening the pull request on ${String(values["forge.adapter"] ?? "none")}. ${reviewNote} Branch CI is ${ciText} before the gate.`
    : `Pauses after branch CI and before merging into target branch. ${reviewNote} Branch CI is ${ciText} before the gate.`
  return {
    value: "before-merge",
    label: isPr ? "Before opening the pull request" : "Before merge",
    description,
    valid: true,
    afterStepId: branchCi ? "branch-ci" : "push",
  }
}

function fixturePushSlot(values: Record<string, unknown>): NonNullable<WorkflowTab["checkpoint"]>["slots"][number] {
  const isPr = String(values["vcs.merge.mode"] ?? "local-merge") === "pull-request"
  if (isPr) {
    return { value: "before-push", label: "Before pushing the target branch", description: "Unavailable.", valid: false, reason: "Pull-request mode has no direct target push: the human gate pauses before opening the pull request instead.", afterStepId: "merge" }
  }
  return { value: "before-push", label: "Before pushing the target branch", description: "Pauses after the merge into target branch and before pushing target branch to origin.", valid: true, afterStepId: "merge" }
}

function fixtureLegGates(point: string, legs: string): NonNullable<WorkflowTab["checkpoint"]>["legGates"] {
  if (legs === "nonstop") {
    return [
      { leg: "first", point: point as never, derived: false, explanation: `The first leg stops at ${point}; its answer covers the rest of the route.` },
      { leg: "later", point: "never", derived: false, explanation: "Later legs do not stop again: the first leg's answer covers the rest of the route." },
    ]
  }
  const effective = point === "never" ? "before-merge" : point
  const explanation = point === "never"
    ? "With run.legs: halt every leg stops at before-merge even though run.human_review_point is never."
    : `With run.legs: halt every leg stops at ${point}.`
  return [{ leg: "every", point: effective as never, derived: point === "never", explanation }]
}

function fixtureSlotFor(point: string, mergeSlot: NonNullable<WorkflowTab["checkpoint"]>["slots"][number], pushSlot: NonNullable<WorkflowTab["checkpoint"]>["slots"][number]) {
  if (point === "before-merge") return mergeSlot
  if (point === "before-push") return pushSlot.valid ? pushSlot : mergeSlot
  return undefined
}

function fixtureCheckpointSummary(point: string, legs: string, label: string): string {
  if (point !== "never") return `You approve ${label.toLowerCase()} (${point})`
  if (legs === "halt") return "No checkpoint on a single leg; multi-leg routes still stop at before-merge (legs: halt)."
  return "No human checkpoint (never)."
}

function checkpointFor(values: Record<string, unknown>): NonNullable<WorkflowTab["checkpoint"]> {
  const point = String(values["run.human_review_point"] ?? "before-merge")
  const legs = String(values["run.legs"] ?? "halt")
  const mode = String(values["vcs.merge.mode"] ?? "local-merge")
  const push = values["vcs.push_branch"] === true
  const reviewers = listValue(values, "run.reviewers")
  const gate = String(values["run.review_gate"] ?? "must-fix")
  const ciAdapter = String(values["ci.adapter"] ?? "none")
  const runOn = listValue(values, "run.ci.run_on")
  const branchCi = ciAdapter !== "none" && runOn.includes("branch") && push
  const reviewNote = checkpointReviewNote(reviewers, gate)
  const mergeSlot = fixtureMergeSlot(values, reviewNote, branchCi)
  const pushSlot = fixturePushSlot(values)
  const slot = fixtureSlotFor(point, mergeSlot, pushSlot)
  const label = point === "never" ? "No checkpoint" : slot!.label
  const singleLegNote = "The run never pauses for a human on a single-leg run."
  const ciWatch = branchCi ? `watched on ${ciAdapter}` : "not watched"
  const publishState = push ? "on" : "off"
  return {
    value: point as never,
    active: point !== "never",
    label,
    summary: fixtureCheckpointSummary(point, legs, label),
    explanation: `run.human_review_point is ${point}. ${slot?.description ?? singleLegNote}`,
    slots: [mergeSlot, pushSlot],
    legGates: fixtureLegGates(point, legs),
    notes: [`Merge mode: ${mode}; branch publishing: ${publishState}.`, `Reviewers: ${reviewers.length}.`, `Branch CI: ${ciWatch}.`],
  }
}

function issuesFor(values: Record<string, unknown>): ConfigValidationIssue[] {
  const issues: ConfigValidationIssue[] = []
  if (!values["tracker.adapter"]) issues.push({ source: ".dev-rover/config.jsonc", path: "tracker.adapter", message: "no tracker configured: run /dev-rover setup" })
  const mode = String(values["vcs.merge.mode"] ?? "local-merge")
  const push = values["vcs.push_branch"] === true
  const forge = String(values["forge.adapter"] ?? "none")
  const ciAdapter = String(values["ci.adapter"] ?? "none")
  const runOn = Array.isArray(values["run.ci.run_on"]) ? values["run.ci.run_on"] as string[] : []
  if (mode === "pull-request" && !push) issues.push({ source: "vcs.push_branch", path: "vcs.push_branch", message: "pull requests require vcs.push_branch: true" })
  if (ciAdapter !== "none" && runOn.includes("branch") && !push) issues.push({ source: "vcs.push_branch", path: "vcs.push_branch", message: "branch CI requires vcs.push_branch: true; set policy.ci.run_on to [\"main\"] for a local-only branch" })
  if (mode === "pull-request" && forge === "none") issues.push({ source: "forge.adapter", path: "forge.adapter", message: "pull-request mode requires a PR-capable forge adapter (for GitHub, set forge.adapter to \"github\")" })
  return issues
}

interface FixtureValues {
  readonly raw: Record<string, unknown>
  readonly maxTurns: number
  readonly idle: string
  readonly ceiling: string
  readonly reviewers: string[]
  readonly gate: string
  readonly mode: string
  readonly strategy: string
  readonly push: boolean
  readonly forge: string
  readonly ciAdapter: string
  readonly runOn: string[]
  readonly localChecks: string
  readonly maxFixes: number
  readonly branchCiReason: string | undefined
  readonly branchCiActive: boolean
  readonly targetCiReason: string | undefined
  readonly targetCiActive: boolean
  readonly reviewState: WorkflowStep["state"]
  readonly reviewReason: string | undefined
  readonly checkpoint: NonNullable<WorkflowTab["checkpoint"]>
}

function fixtureBranchCiReason(ciAdapter: string, push: boolean, runOn: string[]): string | undefined {
  if (ciAdapter === "none") return "No CI adapter configured (ci.adapter: none)."
  if (!push) return "Branch CI requires vcs.push_branch: true; the task branch is not published."
  if (!runOn.includes("branch")) return "Branch CI is not watched (run.ci.run_on omits \"branch\")."
  return undefined
}

function fixtureTargetCiReason(ciAdapter: string, runOn: string[]): string | undefined {
  if (ciAdapter === "none") return "No CI adapter configured (ci.adapter: none)."
  if (!runOn.includes("main")) return "Target CI is not watched (run.ci.run_on omits \"main\")."
  return undefined
}

function fixtureReviewVisibility(reviewers: string[], gate: string): { state: WorkflowStep["state"]; reason?: string } {
  if (reviewers.length === 0) return { state: "off", reason: "No independent reviewers configured (run.reviewers is empty)." }
  if (gate === "none") return { state: "conditional", reason: "Review gate is none: reviewer findings are reported only and do not send work back." }
  return { state: "on" }
}

function fixtureValues(values: Record<string, unknown>): FixtureValues {
  const reviewers = listValue(values, "run.reviewers")
  const gate = String(values["run.review_gate"] ?? "must-fix")
  const push = values["vcs.push_branch"] === true
  const ciAdapter = String(values["ci.adapter"] ?? "none")
  const runOn = listValue(values, "run.ci.run_on")
  const branchCiReason = fixtureBranchCiReason(ciAdapter, push, runOn)
  const targetCiReason = fixtureTargetCiReason(ciAdapter, runOn)
  const review = fixtureReviewVisibility(reviewers, gate)
  return {
    raw: values,
    maxTurns: Number(values["run.max_dev_turns"] ?? 3),
    idle: String(values["run.turn_idle_timeout"] ?? "15m"),
    ceiling: String(values["run.turn_ceiling"] ?? "6h"),
    reviewers,
    gate,
    mode: String(values["vcs.merge.mode"] ?? "local-merge"),
    strategy: String(values["vcs.merge.strategy"] ?? "ff-or-merge"),
    push,
    forge: String(values["forge.adapter"] ?? "none"),
    ciAdapter,
    runOn,
    localChecks: String(values["run.local_checks"] ?? "on"),
    maxFixes: Number(values["run.max_check_fixes"] ?? 3),
    branchCiReason,
    branchCiActive: branchCiReason === undefined,
    targetCiReason,
    targetCiActive: targetCiReason === undefined,
    reviewState: review.state,
    reviewReason: review.reason,
    checkpoint: checkpointFor(values),
  }
}

function fixtureChecksStep(v: FixtureValues): WorkflowStep {
  if (v.localChecks === "off") {
    return step("checks", "task", "Local checks", "Off - local checks do not run", "off", ["run.local_checks", "checks", "run.max_check_fixes"], "Local checks are off (run.local_checks: off): CI is the only verification.")
  }
  return step("checks", "task", "Local checks", `max fixes ${v.maxFixes}`, "on", ["run.local_checks", "checks", "run.max_check_fixes"])
}

function fixtureReviewStep(v: FixtureValues): WorkflowStep {
  const summary = v.reviewers.length > 0 ? `${v.reviewers.length} reviewers (${v.reviewers.join(", ")}) · gate ${v.gate}` : "No reviewers"
  return step("review", "task", "Independent reviewers", summary, v.reviewState, ["run.reviewers", "run.review_gate", "run.max_dev_turns"], v.reviewReason)
}

function fixturePushStep(v: FixtureValues): WorkflowStep {
  if (!v.push) return step("push", "task", "Push branch", "Branch stays local", "off", ["vcs.push_branch", "vcs.branch", "forge.adapter"], "Branch publishing is off (vcs.push_branch: false): the task branch stays local.")
  return step("push", "task", "Push branch", `Pushes the task branch to origin · forge: ${v.forge}`, "on", ["vcs.push_branch", "vcs.branch", "forge.adapter"])
}

function fixtureCheckpointStep(v: FixtureValues): WorkflowStep {
  const legs = String(v.raw["run.legs"] ?? "halt")
  if (v.checkpoint.value !== "never") return step("checkpoint", "main", "Human checkpoint", v.checkpoint.summary, "on", ["run.human_review_point", "run.legs"])
  if (legs === "halt") return step("checkpoint", "main", "Human checkpoint", v.checkpoint.summary, "conditional", ["run.human_review_point", "run.legs"])
  return step("checkpoint", "main", "Human checkpoint", v.checkpoint.summary, "off", ["run.human_review_point", "run.legs"])
}

function fixtureMergeStep(v: FixtureValues): WorkflowStep {
  if (v.mode === "pull-request") return step("merge", "main", "Pull request", `Opens a pull request on ${v.forge}`, "on", ["vcs.merge.mode", "vcs.merge.strategy", "forge.adapter"])
  return step("merge", "main", "Merge", `Merges with ${v.strategy} into target branch`, "on", ["vcs.merge.mode", "vcs.merge.strategy", "forge.adapter"])
}

function fixtureTargetPushStep(v: FixtureValues): WorkflowStep {
  if (v.mode === "pull-request") return step("target-push", "main", "Push target branch", "Handled by the forge", "off", ["vcs.merge.mode"], "Pull-request mode: the forge merges the pull request; no direct target push.")
  return step("target-push", "main", "Push target branch", "Pushes target branch to origin", "on", ["vcs.merge.mode"])
}

function fixtureTargetCiStep(v: FixtureValues): WorkflowStep {
  const keys = ["ci.adapter", "run.ci.run_on", "run.ci.on_red_main", "run.ci.max_fix_turns"]
  if (!v.targetCiActive) return step("target-ci", "main", "Target CI", "Not watched", "off", keys, v.targetCiReason)
  const onRed = String(v.raw["run.ci.on_red_main"] ?? "fix-forward")
  return step("target-ci", "main", "Target CI", `Watches target pipeline · if red: ${onRed}`, "on", keys)
}

function fixtureReleaseStep(v: FixtureValues): WorkflowStep {
  const adapter = String(v.raw["release.adapter"] ?? "none")
  if (adapter === "none") return step("release", "main", "Release", "No release", "off", ["release.adapter"], "No release adapter configured (release.adapter: none).")
  return step("release", "main", "Release", `Publishes [release] legs with ${adapter}`, "on", ["release.adapter"])
}

function fixtureRunSteps(v: FixtureValues): WorkflowStep[] {
  const branch = step("branch", "task", "Create branch & worktree", `${String(v.raw["vcs.branch"] ?? "dev-rover/{id}-{slug}")} · worktrees: ${String(v.raw["vcs.worktrees"] ?? "../worktrees")}`, "on", ["vcs.branch", "vcs.worktrees", "worktree.run"])
  const develop = step("develop", "task", "Develop", `Budget ${v.maxTurns} turns · idle ${v.idle} · ceiling ${v.ceiling}`, "on", ["run.max_dev_turns", "run.turn_idle_timeout", "run.turn_ceiling"])
  const branchCi = step("branch-ci", "task", "Branch CI", v.branchCiActive ? `Watches branch pipeline on ${v.ciAdapter}` : "Not watched", v.branchCiActive ? "on" : "off", ["ci.adapter", "run.ci.run_on"], v.branchCiReason)
  const cleanup = step("cleanup", "main", "Clean up", `Removes ${listValue(v.raw, "vcs.cleanup").join(", ")}`, "on", ["vcs.cleanup"])
  return [branch, develop, fixtureChecksStep(v), fixtureReviewStep(v), fixturePushStep(v), branchCi, fixtureCheckpointStep(v), fixtureMergeStep(v), fixtureTargetPushStep(v), fixtureTargetCiStep(v), fixtureReleaseStep(v), cleanup]
}

function fixtureRunLoops(v: FixtureValues): WorkflowLoop[] {
  const checksActive = v.localChecks !== "off"
  const checksLoop: WorkflowLoop = {
    id: "checks", from: "checks", to: "develop", kind: "checks",
    label: checksActive ? "Failed local checks return to development" : "Local check fixes are off",
    active: checksActive,
    ...(checksActive ? { limit: `max_check_fixes: ${v.maxFixes}` } : { reason: "Local checks are off (run.local_checks: off): CI is the only verification." }),
  }
  const reviewActive = v.reviewers.length > 0 && v.gate !== "none"
  const reviewReason = v.reviewers.length === 0 ? "No independent reviewers configured." : "Review gate is none: findings are reported only."
  const reviewLoop: WorkflowLoop = {
    id: "review", from: "review", to: "develop", kind: "review",
    label: reviewActive ? "Reviewer findings return to development" : "Reviewer findings do not send work back",
    active: reviewActive,
    ...(reviewActive ? { limit: `max_dev_turns: ${v.maxTurns} · gate: ${v.gate}` } : { reason: reviewReason }),
  }
  const branchCiLoop: WorkflowLoop = {
    id: "branch-ci", from: "branch-ci", to: "develop", kind: "branch-ci",
    label: v.branchCiActive ? "Branch CI failure returns to development" : "Branch CI fixes are off",
    active: v.branchCiActive,
    ...(v.branchCiActive ? { limit: `max_dev_turns: ${v.maxTurns}` } : { reason: v.branchCiReason }),
  }
  const onRed = String(v.raw["run.ci.on_red_main"] ?? "fix-forward")
  const targetCiLoop: WorkflowLoop = {
    id: "target-ci", from: "target-ci", to: onRed === "fix-forward" ? "develop" : null, kind: "target-ci",
    label: v.targetCiActive ? "Target CI recovery returns to a ci-fixer" : "Target CI recovery is off",
    active: v.targetCiActive,
    ...(v.targetCiActive ? {} : { reason: v.targetCiReason }),
  }
  return [checksLoop, reviewLoop, branchCiLoop, targetCiLoop]
}

function fixtureRunTab(v: FixtureValues): WorkflowTab {
  return {
    id: "run",
    label: "Run",
    command: "/dev-rover run",
    description: "The run workflow.",
    lanes: [
      { id: "task", label: "Task branch · own worktree", description: "Task work." },
      { id: "main", label: "Target branch · target branch", description: "Main work." },
    ],
    steps: fixtureRunSteps(v),
    loops: fixtureRunLoops(v),
    checkpoint: v.checkpoint,
  }
}

function fixtureReviewSteps(v: FixtureValues): WorkflowStep[] {
  const forgeReason = "No forge adapter configured (forge.adapter: none)."
  const forgeActive = v.forge !== "none"
  const addressActive = v.mode === "pull-request" && v.push && forgeActive
  const addressReason = `Address needs a run pull request: vcs.merge.mode is ${v.mode}.`
  const pick = forgeActive
    ? step("pr-pick", "pr", "Pick pull request", `Reads pull requests from ${v.forge}`, "on", ["forge.adapter"])
    : step("pr-pick", "pr", "Pick pull request", `Reads pull requests from ${v.forge}`, "off", ["forge.adapter"], forgeReason)
  const review = forgeActive
    ? step("pr-review", "task", "Agentic review", `${v.reviewers.length} reviewers`, v.reviewState, ["run.reviewers", "run.review_gate"], v.reviewReason)
    : step("pr-review", "task", "Agentic review", `${v.reviewers.length} reviewers`, "off", ["run.reviewers", "run.review_gate"], forgeReason)
  const publish = forgeActive
    ? step("pr-publish", "task", "Publish the findings", "Publishes unpublished findings", "on", ["run.review_gate"])
    : step("pr-publish", "task", "Publish the findings", "Publishes unpublished findings", "off", ["run.review_gate"], forgeReason)
  const address = addressActive
    ? step("pr-address", "task", "Address", "Commits follow-up changes", "on", ["vcs.merge.mode", "vcs.push_branch", "forge.adapter"])
    : step("pr-address", "task", "Address", "Unavailable", "off", ["vcs.merge.mode", "vcs.push_branch", "forge.adapter"], addressReason)
  const decide = forgeActive
    ? step("pr-decide", "pr", "Decide", "Your verdict", "on", ["forge.adapter"])
    : step("pr-decide", "pr", "Decide", "Your verdict", "off", ["forge.adapter"], forgeReason)
  return [
    pick,
    fixedStep("pr-explain", "main", "Explain", "Deterministic explanation · no writes"),
    review,
    publish,
    step("pr-reply", "task", "Reply", "Drafts replies", "on", ["tracker.language"]),
    address,
    decide,
  ]
}

function fixtureReviewTab(v: FixtureValues): WorkflowTab {
  const active = v.forge !== "none"
  return {
    id: "review",
    label: "PR review",
    command: "/dev-rover pr",
    description: "Pull-request review.",
    lanes: [{ id: "main", label: "Target branch", description: "" }, { id: "pr", label: `Pull request · ${v.forge}`, description: "" }, { id: "task", label: "Local review and follow-up", description: "" }],
    steps: fixtureReviewSteps(v),
    loops: [
      { id: "pr-comments", from: "pr-decide", to: "pr-reply", kind: "review-comments", label: "New pull-request comments return to Reply", active },
      { id: "pr-head", from: "pr-decide", to: "pr-explain", kind: "review-head", label: "A new head returns to Explain", active },
    ],
  }
}

function fixturePlanTab(values: Record<string, unknown>): WorkflowTab {
  const adapter = String(values["tracker.adapter"] ?? "unconfigured")
  return {
    id: "plan",
    label: "Plan",
    command: "/dev-rover plan",
    description: "Planning work items.",
    lanes: [{ id: "main", label: "Your session · tracker work items · no code changes", description: "" }],
    steps: [
      step("pl-pick", "main", "Pick work item", `From ${adapter}`, "on", ["tracker.adapter", "plan.entry_states"]),
      fixedStep("pl-draft", "main", "Draft the plan", "Conversation with you"),
      step("pl-write", "main", "Write plan", "Template \"*\" builtin:work-item", "on", ["plan.templates", "plan.entry_states"]),
      step("pl-mark", "main", "Mark planned", `Leaves the item in ${String(values["plan.target_state"] ?? "ready")}`, "on", ["plan.target_state"]),
    ],
    loops: [],
  }
}

function fixtureCaptureTab(values: Record<string, unknown>): WorkflowTab {
  const adapter = String(values["tracker.adapter"] ?? "unconfigured")
  return {
    id: "capture",
    label: "Capture",
    command: "/dev-rover capture",
    description: "Capture work items.",
    lanes: [{ id: "main", label: "Your session · tracker work items · no code changes", description: "" }],
    steps: [
      step("cp-new", "main", "Create work item", `Creates on ${adapter}`, "on", ["tracker.adapter"]),
      step("cp-fields", "main", "Capture fields", "Capture placement questions", "on", ["tracker.options.capture.fields"]),
      step("cp-language", "main", "Write in tracker language", `Tracker language: ${String(values["tracker.language"] ?? "en")}`, "on", ["tracker.language"]),
      step("cp-mark", "main", "Mark draft", `Draft state: ${String(values["tracker.states.draft"] ?? "comments only")}`, "on", ["tracker.states.draft", "tracker.states.ready"]),
      step("cp-handoff", "main", "Hand off to Explore", `Explored items land in ${String(values["explore.target_state"] ?? "draft")}`, "on", ["explore.target_state"]),
    ],
    loops: [],
  }
}

function fixtureExploreTab(values: Record<string, unknown>): WorkflowTab {
  const adapter = String(values["tracker.adapter"] ?? "unconfigured")
  return {
    id: "explore",
    label: "Explore",
    command: "/dev-rover explore",
    description: "Explore ideas.",
    lanes: [{ id: "main", label: "Your session · tracker work items · no code changes", description: "" }],
    steps: [
      step("ex-pick", "main", "Pick or start an idea", `From ${adapter}`, "on", ["tracker.adapter"]),
      fixedStep("ex-talk", "main", "Explore", "Conversation with you"),
      step("ex-split", "main", "Split into work items", "Container builtin:initiative · item builtin:draft", "on", ["explore.templates.container", "explore.templates.item"]),
      step("ex-mark", "main", "Mark explored", `Leaves items in ${String(values["explore.target_state"] ?? "draft")}`, "on", ["explore.target_state"]),
    ],
    loops: [],
  }
}

function buildModel(state: FakeState, values: Record<string, unknown>, properties: ConfigProperty[], status: WorkflowModel["status"], valid: boolean, issues: ConfigValidationIssue[]): WorkflowModel {
  const explicit = new Set(properties.filter((property) => property.provenance.some((entry) => entry.layer === "project")).map((property) => property.path))
  const origins = new Map(PROP_SPECS.map((spec) => [spec.path, originFor(spec.path, explicit, state.baseOrigins)]))
  const v = fixtureValues(values)
  const tabs = status === "unconfigured" ? [] : [fixtureRunTab(v), fixtureReviewTab(v), fixturePlanTab(values), fixtureCaptureTab(values), fixtureExploreTab(values)]
  const keys = new Set(tabs.flatMap((tab) => tab.steps.flatMap((entry) => entry.keys)))
  const counts: WorkflowModel["lensCounts"] = { explicit: 0, inherited: 0, detected: 0, default: 0 }
  for (const key of keys) counts[origins.get(key) ?? "default"] += 1
  const creation: WorkflowModel["creation"] = status === "unconfigured"
    ? { available: true, shapes: CREATION_SHAPES, guidance: "Choose a shape, review its draft preview and save it." }
    : { available: false, shapes: [] }
  return {
    status,
    context: CONTEXT,
    validation: { valid, issues },
    tabs,
    provenance: PROP_SPECS.map((spec) => ({
      path: spec.path,
      origin: origins.get(spec.path) ?? "default",
      layer: spec.path === "checks" || spec.path === "worktree.run" ? "repo" as const : "project" as const,
      resetAvailable: origins.get(spec.path) === "explicit",
    })),
    lensCounts: counts,
    creation,
    unavailable: [
      { id: "rehearsal", label: "Rehearse a run", reason: "Rehearsal simulation is out of scope in this slice." },
      { id: "blank-clears-defaults", label: "Blank workflow clearing engine defaults", reason: "Blank writes only an empty configuration with $schema; engine defaults are never cleared." },
    ],
  }
}

const CREATION_SHAPES: WorkflowCreationShape[] = [
  { id: "local-branch", label: "Local branch", description: "Merge locally; branch stays local.", keys: ["vcs.merge.mode", "vcs.push_branch"], edits: [{ kind: "set", layer: "project", path: "vcs.merge.mode", value: "local-merge" }, { kind: "set", layer: "project", path: "vcs.push_branch", value: false }], saveable: true },
  { id: "pushed-branch", label: "Pushed branch", description: "Merge locally and publish the branch.", keys: ["vcs.merge.mode", "vcs.push_branch"], edits: [{ kind: "set", layer: "project", path: "vcs.merge.mode", value: "local-merge" }, { kind: "set", layer: "project", path: "vcs.push_branch", value: true }], saveable: true },
  { id: "pull-request", label: "Pull request", description: "Open a pull request through the GitHub forge preset.", keys: ["vcs.merge.mode", "vcs.push_branch", "forge.adapter"], edits: [{ kind: "set", layer: "project", path: "vcs.merge.mode", value: "pull-request" }, { kind: "set", layer: "project", path: "vcs.push_branch", value: true }, { kind: "set", layer: "project", path: "forge.adapter", value: "github" }], saveable: true },
  { id: "defaults", label: "Start from defaults", description: "Keep every workflow value inherited; only $schema is written and tracker.adapter must be configured.", keys: [], edits: [], saveable: false, reason: "Set tracker.adapter before this configuration can validate and be saved." },
  { id: "blank", label: "Blank workflow", description: "Start from an empty configuration with only $schema.", keys: ["tracker.adapter"], edits: [], saveable: false, reason: "Set tracker.adapter before this configuration can validate and be saved." },
]

interface FakeState {
  configured: boolean
  values: Record<string, unknown>
  explicit: Set<string>
  baseOrigins: Map<string, Origin>
  workflowPreviewRequests: ConfigPreviewRequest[]
  configPreviewRequests: ConfigPreviewRequest[]
  saveRequests: ConfigSaveRequest[]
  revision: string
  projectConfig: Record<string, unknown> | null
}

interface Computed {
  values: Record<string, unknown>
  explicit: Set<string>
  properties: ConfigProperty[]
  valid: boolean
  issues: ConfigValidationIssue[]
  model: WorkflowModel
  preview: ConfigPreviewResponse
}

function initialState(configured = true): FakeState {
  const baseOrigins = new Map<string, Origin>([
    ["run.review_gate", "inherited"],
    ["checks", "detected"],
  ])
  return {
    configured,
    values: defaults(),
    explicit: new Set(configured ? ["run.max_dev_turns", "tracker.options.capture.fields"] : []),
    baseOrigins,
    workflowPreviewRequests: [],
    configPreviewRequests: [],
    saveRequests: [],
    revision: OLD_REV,
    projectConfig: configured ? { tracker: { adapter: "local-md" }, run: { max_dev_turns: 5 } } : null,
  }
}

function initialFixtureValues(state: FakeState, request: ConfigPreviewRequest | undefined, creating: boolean): Record<string, unknown> {
  if (!creating) return { ...state.values }
  const initial = { ...defaults() }
  if (request?.creationShape === "blank" || request?.creationShape === "defaults") initial["tracker.adapter"] = undefined
  return initial
}

function applyFixtureEdits(values: Record<string, unknown>, explicit: Set<string>, edits: ConfigPreviewRequest["edits"] | undefined): void {
  for (const edit of edits ?? []) {
    if (edit.kind === "set") {
      values[edit.path] = edit.value
      explicit.add(edit.path)
    } else {
      values[edit.path] = defaultFor(edit.path)
      explicit.delete(edit.path)
    }
  }
}

function fixtureStatus(state: FakeState, creating: boolean): WorkflowModel["status"] {
  if (creating || state.configured) return "ok"
  return "unconfigured"
}

function fixtureDiffLine(edit: ConfigPreviewRequest["edits"][number]): string {
  if (edit.kind === "set") {
    const leaf = edit.path.split(".").at(-1)
    return `+    "${leaf}": ${JSON.stringify(edit.value)}`
  }
  return `- "${edit.path}"`
}

function fixtureAffectedFiles(state: FakeState, request: ConfigPreviewRequest | undefined, creating: boolean): ConfigPreviewResponse["affectedFiles"] {
  const edits = request?.edits ?? []
  if (!creating && edits.length === 0) return []
  const diffLines = edits.map(fixtureDiffLine).join("\n")
  return [{
    layer: "project",
    source: ".dev-rover/config.jsonc",
    operation: creating ? "create" : "update",
    editable: true,
    previousRevision: creating ? null : state.revision,
    revision: NEW_REV,
    diff: `--- .dev-rover/config.jsonc\n+++ .dev-rover/config.jsonc\n${diffLines}`,
  }]
}

function compute(state: FakeState, request: ConfigPreviewRequest | undefined): Computed {
  const creating = request?.createInitial === true
  const values = initialFixtureValues(state, request, creating)
  const explicit = new Set(creating ? [] : state.explicit)
  applyFixtureEdits(values, explicit, request?.edits)
  if (creating && request?.creationShape && request.creationShape !== "defaults" && request.creationShape !== "blank") {
    values["tracker.adapter"] = "local-md"
  }
  const properties = buildProperties(values, explicit, state.baseOrigins)
  const issues = issuesFor(values)
  const valid = issues.length === 0
  const status = fixtureStatus(state, creating)
  const model = buildModel(state, values, properties, status, valid, issues)
  const affected = fixtureAffectedFiles(state, request, creating)
  const preview: ConfigPreviewResponse = {
    status,
    context: CONTEXT,
    layers: LAYERS,
    properties,
    warnings: [],
    valid,
    issues,
    revisions: { project: affected.length > 0 ? NEW_REV : state.revision, hub: null, repo: null, gitignore: null },
    affectedFiles: affected,
    sensitiveChanges: [],
    ...(status === "unconfigured" ? { guidance: "This project has no config yet." } : {}),
  }
  return { values, explicit, properties, valid, issues, model, preview }
}

function buildResponse(state: FakeState, request?: ConfigPreviewRequest): WorkflowResponse {
  const computed = compute(state, request)
  const baseComputed = compute(state, undefined)
  const responsePreview = request ? computed.preview : baseComputed.preview
  const responseModel = request ? computed.model : baseComputed.model
  return { model: responseModel, preview: responsePreview }
}

function configResponseFor(state: FakeState): ConfigResponse {
  const computed = compute(state, undefined)
  return {
    status: state.configured ? "ok" : "unconfigured",
    context: CONTEXT,
    tabs: CONFIG_TABS,
    layers: LAYERS,
    properties: computed.properties,
    warnings: [],
    revisions: { project: state.revision, hub: null, repo: null, gitignore: null },
  }
}

function response(body: unknown, status = 200): Response {
  const payload = JSON.stringify(body)
  return { ok: status >= 200 && status < 300, status, json: async () => JSON.parse(payload) as unknown } as Response
}

function makeServer(state: FakeState, project: ProjectEntry = PROJECT) {
  const fetchImpl = vi.fn(async (url: string, init?: RequestInit) => {
    if (url === "/api/session") return response({ authenticated: true })
    if (url === "/api/status") return response(STATUS)
    if (url === "/api/projects") return response({ projects: [project], active: { state: "usable", project } })
    if (url === "/api/folders/suggestions") return response({ suggestions: [] })
    if (url.startsWith(`/api/projects/${project.id}/workflow/preview`)) {
      const request = JSON.parse(String(init?.body)) as ConfigPreviewRequest
      state.workflowPreviewRequests.push(request)
      return response(buildResponse(state, request))
    }
    if (url.startsWith(`/api/projects/${project.id}/workflow`)) {
      return response(buildResponse(state))
    }
    if (url.startsWith(`/api/projects/${project.id}/config/preview`)) {
      const request = JSON.parse(String(init?.body)) as ConfigPreviewRequest
      state.configPreviewRequests.push(request)
      return response(compute(state, request).preview)
    }
    if (url.startsWith(`/api/projects/${project.id}/config/save`)) {
      const request = JSON.parse(String(init?.body)) as ConfigSaveRequest
      state.saveRequests.push(request)
      const computed = compute(state, request)
      if (!computed.valid) return response({ error: { code: "CONFIG_INVALID", message: "The configuration is invalid.", details: computed.issues } }, 422)
      state.values = computed.values
      state.explicit = computed.explicit
      state.configured = true
      state.revision = NEW_REV
      state.projectConfig = { $schema: "schema/config.schema.json", ...(request.creationShape ? {} : { tracker: { adapter: "local-md" } }), edits: request.edits }
      const saved: ConfigSaveResponse = {
        status: "saved",
        files: [{ layer: "project", source: ".dev-rover/config.jsonc", status: "replaced", editable: true, previousRevision: request.expectedRevisions.project ?? null, revision: NEW_REV }],
        revisions: { project: NEW_REV, hub: null, repo: null, gitignore: null },
        doctor: { lines: ["ok"], findings: [] },
      }
      return response(saved)
    }
    if (url.startsWith(`/api/projects/${project.id}/config`)) return response(configResponseFor(state))
    return response({ error: { code: "NOT_FOUND", message: "Not found." } }, 404)
  })
  return { state, fetchImpl }
}

async function openWorkflow(fetchImpl: ReturnType<typeof vi.fn>) {
  const user = userEvent.setup()
  render(<App fetchImpl={fetchImpl} />)
  const nav = await screen.findByRole("navigation", { name: "Main navigation" })
  await user.click(within(nav).getByRole("button", { name: "Workflow" }))
  return { user, nav }
}

beforeEach(() => {
  configure({ asyncUtilTimeout: 30_000 })
  useConfigDraftStore.getState().reset()
})

afterEach(() => {
  cleanup()
  useConfigDraftStore.getState().reset()
})

describe("Workflow view", () => {
  it("renders all five tabs with lanes, steps, loops and updates the diagram live from a side-panel edit with undo and redo", async () => {
    const server = makeServer(initialState())
    const { user } = await openWorkflow(server.fetchImpl)
    const tabs = await screen.findByRole("tablist", { name: "Workflows" })
    expect(within(tabs).getAllByRole("tab").map((tab) => tab.textContent?.replace(/\/dev-rover.*/, ""))).toEqual(["Run", "PR review", "Plan", "Capture", "Explore"])
    expect(within(tabs).getByRole("tab", { name: /Run/ })).toHaveAttribute("aria-selected", "true")
    expect(await screen.findByRole("region", { name: "Lane Task branch · own worktree" })).toBeInTheDocument()
    expect(screen.getByRole("button", { name: /Develop\. Budget 3 turns/ })).toBeInTheDocument()
    expect(screen.getByText("Failed local checks return to development")).toBeInTheDocument()
    expect(screen.getByText("Reviewer findings return to development")).toBeInTheDocument()
    expect(screen.getByRole("heading", { name: "Human checkpoint" })).toBeInTheDocument()

    await user.click(screen.getByRole("button", { name: /Develop\. Budget 3 turns/ }))
    expect(screen.getByRole("heading", { name: "Develop" })).toBeInTheDocument()
    const turns = screen.getByLabelText("Max development turns value")
    await user.clear(turns)
    await user.type(turns, "7")
    await waitFor(() => expect(server.state.workflowPreviewRequests.length).toBeGreaterThan(0))
    await waitFor(() => {
      expect(server.state.workflowPreviewRequests.at(-1)?.edits).toContainEqual({ kind: "set", layer: "project", path: "run.max_dev_turns", value: 7 })
    })
    expect(await screen.findByRole("button", { name: /Develop\. Budget 7 turns/ })).toBeInTheDocument()
    expect(server.state.saveRequests).toHaveLength(0)
    expect(screen.getByText("1 pending edit")).toBeInTheDocument()

    await user.click(screen.getByRole("button", { name: "Undo" }))
    expect(await screen.findByRole("button", { name: /Develop\. Budget 3 turns/ })).toBeInTheDocument()
    await user.click(screen.getByRole("button", { name: "Redo" }))
    expect(await screen.findByRole("button", { name: /Develop\. Budget 7 turns/ })).toBeInTheDocument()
    expect(server.state.saveRequests).toHaveLength(0)
  })

  it("shares the draft with All settings: editing there updates the workflow diagram when returning", async () => {
    const server = makeServer(initialState())
    const { user, nav } = await openWorkflow(server.fetchImpl)
    await screen.findByRole("heading", { name: "Human checkpoint" })
    await user.click(screen.getByRole("button", { name: /Develop\. Budget 3 turns/ }))
    const turns = screen.getByLabelText("Max development turns value")
    await user.clear(turns)
    await user.type(turns, "7")
    expect(await screen.findByRole("button", { name: /Develop\. Budget 7 turns/ })).toBeInTheDocument()

    await user.click(within(nav).getByRole("button", { name: "All settings" }))
    const row = await screen.findByRole("article", { name: "Max development turns" })
    const settingsInput = within(row).getByLabelText("Max development turns value")
    await user.clear(settingsInput)
    await user.type(settingsInput, "9")
    await waitFor(() => expect(useConfigDraftStore.getState().edits).toContainEqual({ kind: "set", layer: "project", path: "run.max_dev_turns", value: 9 }))

    await user.click(within(nav).getByRole("button", { name: "Workflow" }))
    expect(await screen.findByRole("button", { name: /Develop\. Budget 9 turns/ })).toBeInTheDocument()
    expect(useConfigDraftStore.getState().edits).toHaveLength(1)
  })

  it("exposes real Plan, Explore and Capture controls and shows read-only explanations only for fixed phases", async () => {
    const server = makeServer(initialState())
    const { user } = await openWorkflow(server.fetchImpl)
    const tabs = await screen.findByRole("tablist", { name: "Workflows" })

    await user.click(within(tabs).getByRole("tab", { name: /Plan/ }))
    await user.click(screen.getByRole("button", { name: /Write plan\./ }))
    expect(screen.getByRole("article", { name: "Plan templates" })).toBeInTheDocument()
    expect(screen.getByRole("article", { name: "Plan entry states" })).toBeInTheDocument()
    await user.click(screen.getByRole("button", { name: /Mark planned\./ }))
    expect(screen.getByRole("article", { name: "Plan target state" })).toBeInTheDocument()
    await user.selectOptions(screen.getByLabelText("Plan target state value"), "in_progress")
    await waitFor(() => expect(server.state.workflowPreviewRequests.at(-1)?.edits).toContainEqual({ kind: "set", layer: "project", path: "plan.target_state", value: "in_progress" }))
    await user.click(screen.getByRole("button", { name: /Draft the plan\./ }))
    const inspector = screen.getByRole("complementary", { name: "Step details" })
    expect(within(inspector).getByText("Read-only step")).toBeInTheDocument()
    expect(within(inspector).getAllByText(/is a fixed conversation phase: no configuration key controls it\./).length).toBeGreaterThan(0)
    expect(within(inspector).queryByRole("button", { name: /Reset to inherited/ })).not.toBeInTheDocument()

    await user.click(within(tabs).getByRole("tab", { name: /Explore/ }))
    await user.click(screen.getByRole("button", { name: /Split into work items\./ }))
    expect(screen.getByRole("article", { name: "Explore container template" })).toBeInTheDocument()
    expect(screen.getByRole("article", { name: "Explore item template" })).toBeInTheDocument()
    await user.click(screen.getByRole("button", { name: /Mark explored\./ }))
    await user.selectOptions(screen.getByLabelText("Explore target state value"), "ready")
    await waitFor(() => expect(server.state.workflowPreviewRequests.at(-1)?.edits).toContainEqual({ kind: "set", layer: "project", path: "explore.target_state", value: "ready" }))
    await user.click(screen.getByRole("button", { name: /^Explore\./ }))
    expect(within(screen.getByRole("complementary", { name: "Step details" })).getByText("Read-only step")).toBeInTheDocument()

    await user.click(within(tabs).getByRole("tab", { name: /Capture/ }))
    await user.click(screen.getByRole("button", { name: /Capture fields\./ }))
    const fieldsInput = screen.getByLabelText("Capture fields JSON value")
    fireEvent.change(fieldsInput, { target: { value: "[{\"key\":\"sprint\",\"prompt\":\"Which sprint?\"}]" } })
    await waitFor(() => expect(server.state.workflowPreviewRequests.at(-1)?.edits).toContainEqual({ kind: "set", layer: "project", path: "tracker.options.capture.fields", value: [{ key: "sprint", prompt: "Which sprint?" }] }))
    await user.click(screen.getByRole("button", { name: /Write in tracker language\./ }))
    const language = screen.getByLabelText("Tracker language value")
    await user.clear(language)
    await user.type(language, "it")
    await waitFor(() => expect(server.state.workflowPreviewRequests.at(-1)?.edits).toContainEqual({ kind: "set", layer: "project", path: "tracker.language", value: "it" }))
    await user.click(screen.getByRole("button", { name: /Mark draft\./ }))
    expect(screen.getByRole("article", { name: "Draft state" })).toBeInTheDocument()
    const draftState = screen.getByLabelText("Draft state value")
    await user.clear(draftState)
    await user.type(draftState, "Backlog")
    await waitFor(() => expect(server.state.workflowPreviewRequests.at(-1)?.edits).toContainEqual({ kind: "set", layer: "project", path: "tracker.states.draft", value: "Backlog" }))

    const knownPaths = new Set(PROP_SPECS.map((spec) => spec.path))
    for (const request of server.state.workflowPreviewRequests) {
      for (const edit of request.edits) expect(knownPaths.has(edit.path)).toBe(true)
    }
    expect(screen.getByRole("heading", { name: "Unavailable controls in this slice" })).toBeInTheDocument()
    expect(screen.getByText("Rehearsal simulation is out of scope in this slice.")).toBeInTheDocument()
  })

  it("adds, removes and moves the checkpoint only among valid positions and shows multi-leg rules", async () => {
    const server = makeServer(initialState())
    const { user } = await openWorkflow(server.fetchImpl)
    const checkpoint = await screen.findByRole("region", { name: "Human checkpoint" })
    expect(within(checkpoint).getByText("run.human_review_point: before-merge")).toBeInTheDocument()
    expect(within(checkpoint).getByText(/With run\.legs: halt every leg stops at before-merge/)).toBeInTheDocument()

    await user.click(within(checkpoint).getByRole("button", { name: "Remove human checkpoint" }))
    await waitFor(() => expect(server.state.workflowPreviewRequests.at(-1)?.edits).toContainEqual({ kind: "set", layer: "project", path: "run.human_review_point", value: "never" }))
    expect(await within(checkpoint).findByText(/multi-leg routes still stop at before-merge/)).toBeInTheDocument()

    const mergeSlot = document.querySelector('[data-slot="before-merge"]') as HTMLElement
    const moveButton = within(mergeSlot).getByRole("button", { name: "Move checkpoint to Before merge" })
    await user.click(moveButton)
    await waitFor(() => expect(server.state.workflowPreviewRequests.at(-1)?.edits).toContainEqual({ kind: "set", layer: "project", path: "run.human_review_point", value: "before-merge" }))

    await user.click(screen.getByRole("button", { name: /Human checkpoint\./ }))
    await user.selectOptions(screen.getByLabelText("Human review point value"), "before-push")
    await waitFor(() => expect(server.state.workflowPreviewRequests.at(-1)?.edits).toContainEqual({ kind: "set", layer: "project", path: "run.human_review_point", value: "before-push" }))
    await user.selectOptions(screen.getByLabelText("Multi-leg approval value"), "nonstop")
    await waitFor(() => expect(screen.getByText(/The first leg stops at before-push/)).toBeInTheDocument())
    expect(screen.getByText(/Later legs do not stop again/)).toBeInTheDocument()

    await user.click(screen.getByRole("button", { name: /Merge\. / }))
    await user.selectOptions(screen.getByLabelText("Merge mode value"), "pull-request")
    await waitFor(() => expect(screen.getByRole("button", { name: /Pull request\. / })).toBeInTheDocument())
    const pushSlot = document.querySelector('[data-slot="before-push"]') as HTMLElement
    expect(pushSlot).toHaveAttribute("data-slot-valid", "false")
    expect(within(pushSlot).getByText(/Pull-request mode has no direct target push/)).toBeInTheDocument()
  })

  it("rejects an invalid pull-request checkpoint drop without writing before-push from a before-merge checkpoint", async () => {
    const server = makeServer(initialState())
    const { user } = await openWorkflow(server.fetchImpl)
    const checkpoint = await screen.findByRole("region", { name: "Human checkpoint" })
    expect(within(checkpoint).getByText("run.human_review_point: before-merge")).toBeInTheDocument()

    await user.click(screen.getByRole("button", { name: /Merge\. / }))
    await user.selectOptions(screen.getByLabelText("Merge mode value"), "pull-request")
    await waitFor(() => expect(screen.getByRole("button", { name: /Pull request\. / })).toBeInTheDocument())
    const pushSlot = document.querySelector('[data-slot="before-push"]') as HTMLElement
    expect(pushSlot).toHaveAttribute("data-slot-valid", "false")
    fireEvent.dragStart(within(checkpoint).getByLabelText("Human checkpoint drag handle"))
    fireEvent.drop(pushSlot)
    await waitFor(() => expect(screen.getAllByText(/Cannot move the human checkpoint to Before pushing the target branch: Pull-request mode has no direct target push/).length).toBeGreaterThan(0))
    for (const request of server.state.workflowPreviewRequests) {
      expect(request.edits.some((edit) => edit.path === "run.human_review_point" && edit.kind === "set" && edit.value === "before-push")).toBe(false)
    }
    await waitFor(() => expect(screen.getByRole("region", { name: "Human checkpoint" })).toHaveAttribute("data-checkpoint-value", "before-merge"))
    expect(within(screen.getByRole("region", { name: "Human checkpoint" })).getByText("run.human_review_point: before-merge")).toBeInTheDocument()
  })

  it("distinguishes provenance lenses from server metadata and resets a project override to inherited/default", async () => {
    const server = makeServer(initialState())
    const { user } = await openWorkflow(server.fetchImpl)
    const lens = await screen.findByRole("group", { name: "Where values come from" })
    expect(within(lens).getByRole("button", { name: /Explicit/ })).toBeInTheDocument()
    expect(within(lens).getByRole("button", { name: /Inherited/ })).toBeInTheDocument()
    expect(within(lens).getByRole("button", { name: /Detected/ })).toBeInTheDocument()
    expect(within(lens).getByRole("button", { name: /Default/ })).toBeInTheDocument()

    await user.click(within(lens).getByRole("button", { name: /Explicit/ }))
    expect(screen.getByRole("button", { name: /Develop\. Budget 3 turns/ })).toHaveAttribute("data-lens-match", "true")
    expect(screen.getByRole("button", { name: /Local checks\./ })).toHaveAttribute("data-lens-match", "false")
    await user.click(within(lens).getByRole("button", { name: /Default/ }))
    expect(screen.getByRole("button", { name: /Local checks\./ })).toHaveAttribute("data-lens-match", "true")

    await user.click(within(lens).getByRole("button", { name: /All/ }))
    await user.click(screen.getByRole("button", { name: /Develop\. Budget 3 turns/ }))
    const turnsControl = screen.getByRole("article", { name: "Max development turns" })
    expect(turnsControl).toHaveTextContent("Explicit")
    await user.click(within(turnsControl).getByRole("button", { name: "Reset to inherited/default" }))
    await waitFor(() => expect(server.state.workflowPreviewRequests.at(-1)?.edits).toContainEqual({ kind: "remove", layer: "project", path: "run.max_dev_turns" }))
    expect(await screen.findByRole("button", { name: /Develop\. Budget 3 turns/ })).toBeInTheDocument()
    expect(screen.getByRole("article", { name: "Max development turns" })).toHaveTextContent("Default")
  })

  it("offers the creation shapes, blocks blank save until tracker.adapter is set and saves through preview", async () => {
    const server = makeServer(initialState(false))
    const { user } = await openWorkflow(server.fetchImpl)
    expect(await screen.findByRole("heading", { name: "Create a workflow" })).toBeInTheDocument()
    const shapes = screen.getByRole("list", { name: "Creation shapes" })
    expect(within(shapes).getAllByRole("button")).toHaveLength(5)
    for (const label of ["Choose Local branch", "Choose Pushed branch", "Choose Pull request", "Choose Start from defaults", "Choose Blank workflow"]) {
      expect(within(shapes).getByRole("button", { name: label })).toBeInTheDocument()
    }
    for (const label of ["Choose Start from defaults", "Choose Blank workflow"]) {
      expect(within(within(shapes).getByRole("button", { name: label })).getByText("Set tracker.adapter before this configuration can validate and be saved.")).toBeInTheDocument()
    }

    await user.click(within(shapes).getByRole("button", { name: "Choose Blank workflow" }))
    expect(await screen.findByText("Creation draft: Blank workflow")).toBeInTheDocument()
    await waitFor(() => expect(server.state.workflowPreviewRequests.length).toBeGreaterThan(0))
    expect(screen.getByText(/Validation failed: save is blocked/)).toBeInTheDocument()
    expect(screen.getByRole("button", { name: "Review and save" })).toBeDisabled()

    await user.type(screen.getByLabelText("Tracker adapter"), "local-md")
    await waitFor(() => expect(server.state.workflowPreviewRequests.at(-1)?.edits).toContainEqual({ kind: "set", layer: "project", path: "tracker.adapter", value: "local-md" }))
    await waitFor(() => expect(screen.getByRole("button", { name: "Review and save" })).toBeEnabled())
    await user.click(screen.getByRole("button", { name: "Review and save" }))
    const dialog = await screen.findByRole("dialog", { name: "Review and save configuration" })
    await user.click(within(dialog).getByRole("checkbox", { name: /I reviewed the affected files/ }))
    await user.click(within(dialog).getByRole("button", { name: "Save changes" }))
    await waitFor(() => expect(server.state.saveRequests).toHaveLength(1))
    expect(server.state.saveRequests[0]).toMatchObject({ createInitial: true, creationShape: "blank", edits: expect.arrayContaining([{ kind: "set", layer: "project", path: "tracker.adapter", value: "local-md" }]) })
    await waitFor(() => expect(screen.getAllByText(/Configuration saved/).length).toBeGreaterThan(0))
  })

  it("previews and saves a non-blank pull-request creation shape with its real key edits", async () => {
    const server = makeServer(initialState(false))
    const { user } = await openWorkflow(server.fetchImpl)
    const shapes = await screen.findByRole("list", { name: "Creation shapes" })
    await user.click(within(shapes).getByRole("button", { name: "Choose Pull request" }))
    expect(await screen.findByText("Creation draft: Pull request")).toBeInTheDocument()
    await waitFor(() => {
      const request = server.state.workflowPreviewRequests.at(-1)
      expect(request).toMatchObject({ createInitial: true, creationShape: "pull-request" })
      expect(request?.edits).toEqual(expect.arrayContaining([
        { kind: "set", layer: "project", path: "vcs.merge.mode", value: "pull-request" },
        { kind: "set", layer: "project", path: "vcs.push_branch", value: true },
        { kind: "set", layer: "project", path: "forge.adapter", value: "github" },
      ]))
    })
    const review = screen.getByRole("button", { name: "Review and save" })
    await waitFor(() => expect(review).toBeEnabled())
    await user.click(review)
    const dialog = await screen.findByRole("dialog", { name: "Review and save configuration" })
    await user.click(within(dialog).getByRole("checkbox", { name: /I reviewed the affected files/ }))
    await user.click(within(dialog).getByRole("button", { name: "Save changes" }))
    await waitFor(() => expect(server.state.saveRequests).toHaveLength(1))
    expect(server.state.saveRequests[0]).toMatchObject({ createInitial: true, creationShape: "pull-request" })
    expect(server.state.saveRequests[0]?.edits).toEqual(expect.arrayContaining([
      { kind: "set", layer: "project", path: "vcs.merge.mode", value: "pull-request" },
      { kind: "set", layer: "project", path: "vcs.push_branch", value: true },
      { kind: "set", layer: "project", path: "forge.adapter", value: "github" },
    ]))
    await waitFor(() => expect(screen.getAllByText(/Configuration saved/).length).toBeGreaterThan(0))
  })

  it("forwards the chosen creation shape when All settings previews and saves the creation draft", async () => {
    const server = makeServer(initialState(false))
    const { user, nav } = await openWorkflow(server.fetchImpl)
    const shapes = await screen.findByRole("list", { name: "Creation shapes" })
    await user.click(within(shapes).getByRole("button", { name: "Choose Blank workflow" }))
    expect(await screen.findByText("Creation draft: Blank workflow")).toBeInTheDocument()

    await user.click(within(nav).getByRole("button", { name: "All settings" }))
    await waitFor(() => expect(server.state.configPreviewRequests.length).toBeGreaterThan(0))
    expect(server.state.configPreviewRequests[0]).toMatchObject({ edits: [], createInitial: true, creationShape: "blank" })
    expect(await screen.findByText(/Validation failed: save is blocked/)).toBeInTheDocument()
    expect(screen.getByRole("button", { name: "Review and save" })).toBeDisabled()

    const adapterRow = await screen.findByRole("article", { name: "Tracker adapter" })
    const adapterInput = within(adapterRow).getByLabelText("Tracker adapter value")
    await user.clear(adapterInput)
    await user.type(adapterInput, "local-md")
    await waitFor(() => {
      const request = server.state.configPreviewRequests.at(-1)
      expect(request).toMatchObject({ createInitial: true, creationShape: "blank" })
      expect(request?.edits).toContainEqual({ kind: "set", layer: "project", path: "tracker.adapter", value: "local-md" })
    })
    const review = screen.getByRole("button", { name: "Review and save" })
    await waitFor(() => expect(review).toBeEnabled())
    await user.click(review)
    const dialog = await screen.findByRole("dialog", { name: "Review and save configuration" })
    await user.click(within(dialog).getByRole("checkbox", { name: /I reviewed the affected files/ }))
    await user.click(within(dialog).getByRole("button", { name: "Save changes" }))
    await waitFor(() => expect(server.state.saveRequests).toHaveLength(1))
    expect(server.state.saveRequests[0]).toMatchObject({ createInitial: true, creationShape: "blank" })
    expect(server.state.saveRequests[0]?.edits).toContainEqual({ kind: "set", layer: "project", path: "tracker.adapter", value: "local-md" })
  })

  it("supports keyboard-only tab navigation and announces checkpoint and lens changes", async () => {
    const server = makeServer(initialState())
    const { user } = await openWorkflow(server.fetchImpl)
    const tabs = await screen.findByRole("tablist", { name: "Workflows" })
    const runTab = within(tabs).getByRole("tab", { name: /Run/ })
    runTab.focus()
    await user.keyboard("{ArrowRight}")
    expect(within(tabs).getByRole("tab", { name: /PR review/ })).toHaveAttribute("aria-selected", "true")
    expect(within(tabs).getByRole("tab", { name: /PR review/ })).toHaveFocus()
    await user.keyboard("{End}")
    expect(within(tabs).getByRole("tab", { name: /Explore/ })).toHaveAttribute("aria-selected", "true")
    await user.keyboard("{Home}")
    expect(within(tabs).getByRole("tab", { name: /Run/ })).toHaveAttribute("aria-selected", "true")

    const step = screen.getByRole("button", { name: /^Develop\. Budget 3 turns/ })
    expect(step).toHaveAttribute("aria-pressed", "false")
    step.focus()
    await user.keyboard("{Enter}")
    expect(step).toHaveAttribute("aria-pressed", "true")

    const checkpoint = screen.getByRole("region", { name: "Human checkpoint" })
    await user.click(within(checkpoint).getByRole("button", { name: "Remove human checkpoint" }))
    await waitFor(() => expect(screen.getAllByRole("status").some((element) => /Human checkpoint removed/.test(element.textContent ?? ""))).toBe(true))
    expect(document.querySelector('.workflow-slot-rejection')).toBeNull()
  })

  it("includes shared draft template files in workflow preview, undo/redo and save", async () => {
    const server = makeServer(initialState())
    const templateFile = {
      path: "templates/story.md",
      content: "Guidance.\n\n## Summary\nBody.\n",
      create: true,
    }
    useConfigDraftStore.getState().resetForProject(PROJECT.id)
    useConfigDraftStore.getState().appendTemplateFile(templateFile)
    const { user } = await openWorkflow(server.fetchImpl)
    await waitFor(() => {
      expect(server.state.workflowPreviewRequests.at(-1)?.templateFiles).toEqual([templateFile])
    })
    const undo = screen.getByRole("button", { name: "Undo" })
    const redo = screen.getByRole("button", { name: "Redo" })
    expect(undo).toBeEnabled()
    await user.click(undo)
    expect(useConfigDraftStore.getState().templateFiles).toEqual([])
    expect(redo).toBeEnabled()
    await user.click(redo)
    expect(useConfigDraftStore.getState().templateFiles).toEqual([templateFile])
    await waitFor(() => {
      expect(server.state.workflowPreviewRequests.at(-1)?.templateFiles).toEqual([templateFile])
    })

    await user.click(await screen.findByRole("button", { name: /Develop\. Budget 3 turns/ }))
    const turns = screen.getByLabelText("Max development turns value")
    await user.clear(turns)
    await user.type(turns, "7")
    await waitFor(() => {
      const last = server.state.workflowPreviewRequests.at(-1)
      expect(last?.templateFiles).toEqual([templateFile])
      expect(last?.edits).toContainEqual({ kind: "set", layer: "project", path: "run.max_dev_turns", value: 7 })
    })
    await waitFor(() => expect(screen.getByRole("button", { name: "Review and save" })).toBeEnabled())
    await user.click(screen.getByRole("button", { name: "Review and save" }))
    const dialog = await screen.findByRole("dialog", { name: "Review and save configuration" })
    await user.click(within(dialog).getByRole("checkbox", { name: /I reviewed the affected files/ }))
    await user.click(within(dialog).getByRole("button", { name: "Save changes" }))
    await waitFor(() => expect(server.state.saveRequests).toHaveLength(1))
    expect(server.state.saveRequests[0]?.templateFiles).toEqual([templateFile])
    expect(useConfigDraftStore.getState().templateFiles).toEqual([])
  })
})
