import { readFileSync } from "node:fs"
import path from "node:path"
import { cleanup, configure, fireEvent, render, screen, waitFor, within } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type {
  ConfigPreviewRequest,
  ConfigPreviewResponse,
  ConfigPropertyEdit,
  ConfigResponse,
  ConfigSaveRequest,
  ConfigValidationIssue,
  ProjectEntry,
  TemplateFileEdit,
  TemplateInventory,
  TemplateInventoryEntry,
  TemplatePreview,
  TemplatePreviewRequest,
  WorkItemsLifecycle,
  WorkItemsLifecycleResponse,
} from "../../src/ui/contracts/index.ts"
import { LOGICAL_STATES } from "../../src/ui/contracts/index.ts"
import { App } from "./App.tsx"
import { useConfigDraftStore } from "./draftStore.ts"

const STATUS = {
  project: { name: "demo-project", directory: "C:\\work\\demo-project" },
  server: { version: "1.2.3" },
}

const PROJECT: ProjectEntry = {
  id: "p_work",
  name: "configured",
  path: "/home/u/configured",
  kind: "single",
  metadata: { repositoryCount: 1, maxDepth: 0, hasConfig: true },
}

function builtinTemplateContent(ref: string): string | undefined {
  const name = ref.slice("builtin:".length)
  if (!/^[a-z0-9-]+$/.test(name)) return undefined
  try {
    return readFileSync(path.resolve(process.cwd(), "templates", `${name}.md`), "utf8")
  } catch {
    return undefined
  }
}

const VALID_TEMPLATE = [
  "Whole item guidance.",
  "",
  "## Summary",
  "Summary guidance.",
  "",
  "## Acceptance criteria",
  "<!-- dev-rover: acceptance-criteria -->",
  "Acceptance guidance.",
  "",
  "## Route",
  "<!-- dev-rover: optional, route -->",
  "Route guidance.",
  "",
].join("\n")

const NO_ACCEPTANCE_TEMPLATE = [
  "Preamble guidance.",
  "",
  "## Summary",
  "Summary guidance.",
  "",
  "## Notes",
  "<!-- dev-rover: optional -->",
  "Notes guidance.",
  "",
].join("\n")

const TABS = [
  { id: "global" as const, label: "Global", layers: ["user" as const], description: "Global." },
  { id: "project" as const, label: "Project", layers: ["project" as const], description: "Project." },
  { id: "local" as const, label: "Local", layers: ["local" as const], description: "Local." },
  { id: "repo" as const, label: "Repo", layers: ["detected" as const, "hub" as const, "repo" as const], description: "Repo." },
]

function hashText(text: string): string {
  let a = 0x811c9dc5
  let b = 0x01000193
  for (let index = 0; index < text.length; index++) {
    a = (a ^ text.charCodeAt(index)) * 0x01000193 >>> 0
    b = (b + text.charCodeAt(index) * (index + 1)) >>> 0
  }
  const chunk = `${a.toString(16).padStart(8, "0")}${b.toString(16).padStart(8, "0")}`
  return chunk.repeat(4)
}

function response(body: unknown, status = 200): Response {
  const payload = JSON.stringify(body)
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => JSON.parse(payload) as unknown,
  } as Response
}

function errorResponse(status: number, code: string, message: string, details: Array<{ path: string; message: string }> = []): Response {
  return response({ error: { code, message, ...(details.length ? { details } : {}) } }, status)
}

function mapping(
  state: WorkItemsLifecycle["states"][number]["state"],
  label: string,
  effective: string | null,
  overrides: Partial<WorkItemsLifecycle["states"][number]> = {},
): WorkItemsLifecycle["states"][number] {
  const commentOnly = effective === null && overrides.kind === "comment-only"
  return {
    state,
    label,
    effective,
    kind: effective === null ? "unmapped" : "mapped",
    commentOnly,
    source: "default",
    configured: false,
    explicitInProject: false,
    origin: "default",
    ...overrides,
  }
}

function baseLifecycle(): WorkItemsLifecycle {
  return {
    states: [
      mapping("draft", "Draft", "Backlog", { kind: "mapped", source: ".dev-rover/config.jsonc", configured: true, explicitInProject: true, origin: "explicit" }),
      mapping("ready", "Ready", "Ready for work", { kind: "mapped", source: ".dev-rover/config.local.jsonc", configured: true, explicitInProject: false, origin: "inherited" }),
      mapping("in_progress", "In progress", null),
      mapping("in_review", "In review", null, { kind: "comment-only", commentOnly: true, source: ".dev-rover/config.jsonc", configured: true, explicitInProject: true, origin: "explicit" }),
      mapping("done", "Done", "Done"),
      mapping("blocked", "Blocked", "Blocked"),
    ],
    suggestions: ["Backlog", "Ready for work", "Done", "Blocked"],
    trackerEntryStates: {
      path: "tracker.entry_states",
      label: "Run entry states",
      value: ["ready", "in_progress"],
      allowedValues: [...LOGICAL_STATES],
      source: "default",
      explicitlyConfigured: false,
      explicitInProject: false,
    },
    trackerFinishedStates: {
      path: "tracker.finished_states",
      label: "Additional finished states",
      value: ["Closed"],
      source: "default",
      explicitlyConfigured: false,
      explicitInProject: false,
    },
    exploreTargetState: {
      path: "explore.target_state",
      label: "Explore target state",
      value: "draft",
      allowedValues: [...LOGICAL_STATES],
      source: "default",
      explicitlyConfigured: false,
      explicitInProject: false,
    },
    planEntryStates: {
      path: "plan.entry_states",
      label: "Plan entry states",
      value: ["draft", "ready", "blocked"],
      allowedValues: [...LOGICAL_STATES],
      source: "default",
      explicitlyConfigured: false,
      explicitInProject: false,
    },
    planTargetState: {
      path: "plan.target_state",
      label: "Plan target state",
      value: "ready",
      allowedValues: [...LOGICAL_STATES],
      source: "default",
      explicitlyConfigured: false,
      explicitInProject: false,
    },
    derived: {
      explored: {
        id: "explored",
        label: "explored (derived step)",
        description: "Read-only derived step: explore leaves written work items in explore.target_state, which must be accepted by plan.entry_states. explored is not a LogicalState.",
        targetPath: "explore.target_state",
        targetState: "draft",
        acceptedEntryPath: "plan.entry_states",
        acceptedEntryStates: ["draft", "ready", "blocked"],
        accepted: true,
      },
      planned: {
        id: "planned",
        label: "planned (derived step)",
        description: "Read-only derived step: plan leaves planned work items in plan.target_state, which must be accepted by tracker.entry_states. planned is not a LogicalState.",
        targetPath: "plan.target_state",
        targetState: "ready",
        acceptedEntryPath: "tracker.entry_states",
        acceptedEntryStates: ["ready", "in_progress"],
        accepted: true,
      },
    },
    integration: {
      adapter: "local-md",
      label: "Local Markdown",
      description: "Stores work items as Markdown files in the project.",
      source: "built-in",
      known: true,
      canEnumerateStatuses: false,
      statusesNote: "The selected integration cannot enumerate the tracker's available statuses. Enter tracker status names as free text; suggestions come from the tracker.states values currently configured in this project.",
      mutationNote: "This view only edits configuration. It never reads, creates or changes statuses in the tracker.",
      explanation: "Local Markdown (built-in adapter): Stores work items as Markdown files in the project. Adapter options: dir. No tracker adapter exposes a status-listing operation, so tracker state names stay free text and no tracker request is made from this view.",
      optionKeys: ["dir"],
    },
    unsupported: [
      { id: "extra-stages", label: "Additional lifecycle stages", reason: "dev-rover models exactly six logical states; extra stages have no schema or engine equivalent and are not written." },
      { id: "transition-automation", label: "Transition automation between statuses", reason: "dev-rover does not automate tracker status transitions." },
      { id: "status-creation", label: "Creating tracker statuses or boards", reason: "No tracker adapter exposes status listing or creation." },
    ],
  }
}

function recomputeDerived(lifecycle: WorkItemsLifecycle): void {
  const explored = lifecycle.derived.explored
  const planned = lifecycle.derived.planned
  explored.targetState = lifecycle.exploreTargetState.value
  explored.acceptedEntryStates = [...lifecycle.planEntryStates.value] as typeof explored.acceptedEntryStates
  explored.accepted = lifecycle.planEntryStates.value.includes(lifecycle.exploreTargetState.value as never)
  planned.targetState = lifecycle.planTargetState.value
  planned.acceptedEntryStates = [...lifecycle.trackerEntryStates.value] as typeof planned.acceptedEntryStates
  planned.accepted = lifecycle.trackerEntryStates.value.includes(lifecycle.planTargetState.value as never)
}

const LIST_CONTROL_KEYS: Record<string, "trackerEntryStates" | "trackerFinishedStates" | "planEntryStates" | "exploreTargetState" | "planTargetState"> = {
  "tracker.entry_states": "trackerEntryStates",
  "tracker.finished_states": "trackerFinishedStates",
  "plan.entry_states": "planEntryStates",
  "explore.target_state": "exploreTargetState",
  "plan.target_state": "planTargetState",
}

function applyStateEdit(base: WorkItemsLifecycle, lifecycle: WorkItemsLifecycle, edit: ConfigPropertyEdit): void {
  const stateName = edit.path.slice("tracker.states.".length)
  const state = lifecycle.states.find((entry) => entry.state === stateName)
  const original = base.states.find((entry) => entry.state === stateName)
  if (!state || !original) return
  if (edit.kind === "remove") {
    Object.assign(state, structuredClone(original))
    return
  }
  if (edit.value === null) {
    Object.assign(state, { effective: null, kind: "comment-only", commentOnly: true, source: ".dev-rover/config.jsonc", configured: true, explicitInProject: true, origin: "explicit" })
    return
  }
  if (typeof edit.value === "string") {
    Object.assign(state, { effective: edit.value, kind: edit.value.trim() === "" ? "unmapped" : "mapped", commentOnly: false, source: ".dev-rover/config.jsonc", configured: true, explicitInProject: true, origin: "explicit" })
  }
}

interface MutableControl {
  value: string[] | string
  source: string
  explicitlyConfigured: boolean
  explicitInProject: boolean
}

function applyListEdit(base: WorkItemsLifecycle, lifecycle: WorkItemsLifecycle, edit: ConfigPropertyEdit): void {
  const key = LIST_CONTROL_KEYS[edit.path]
  if (!key) return
  const target = lifecycle[key] as MutableControl
  const original = structuredClone(base[key]) as MutableControl
  if (edit.kind === "remove") {
    Object.assign(target, original)
    return
  }
  if (Array.isArray(edit.value)) {
    target.value = edit.value.filter((item): item is string => typeof item === "string")
  } else if (typeof edit.value === "string") {
    target.value = edit.value
  } else {
    return
  }
  target.source = ".dev-rover/config.jsonc"
  target.explicitlyConfigured = true
  target.explicitInProject = true
}

function suggestionsOf(lifecycle: WorkItemsLifecycle): string[] {
  const suggestions: string[] = []
  for (const state of lifecycle.states) {
    const value = typeof state.effective === "string" ? state.effective.trim() : ""
    if (value && !suggestions.includes(value)) suggestions.push(value)
  }
  return suggestions
}

function applyLifecycleEdits(base: WorkItemsLifecycle, edits: readonly ConfigPropertyEdit[]): WorkItemsLifecycle {
  const lifecycle = structuredClone(base)
  for (const edit of edits) {
    if (edit.layer !== "project") continue
    if (edit.path.startsWith("tracker.states.")) applyStateEdit(base, lifecycle, edit)
    else applyListEdit(base, lifecycle, edit)
  }
  lifecycle.suggestions = suggestionsOf(lifecycle)
  recomputeDerived(lifecycle)
  return lifecycle
}

function lifecycleIssues(lifecycle: WorkItemsLifecycle): ConfigValidationIssue[] {
  const issues: ConfigValidationIssue[] = []
  const trackerEntry = lifecycle.trackerEntryStates.value
  const planEntry = lifecycle.planEntryStates.value
  if (!trackerEntry.includes(lifecycle.planTargetState.value)) {
    issues.push({
      source: ".dev-rover/config.jsonc",
      path: "plan.target_state",
      message: `"${lifecycle.planTargetState.value}" is not one of tracker.entry_states (${trackerEntry.join(", ")}): run would refuse every planned work item`,
    })
  }
  if (!planEntry.includes(lifecycle.exploreTargetState.value)) {
    issues.push({
      source: ".dev-rover/config.jsonc",
      path: "explore.target_state",
      message: `"${lifecycle.exploreTargetState.value}" is not one of plan.entry_states (${planEntry.join(", ")}): plan would refuse every explored work item`,
    })
  }
  const done = lifecycle.states.find((state) => state.state === "done")
  const doneBlank = !done || done.commentOnly || done.effective === null || done.effective.trim() === ""
  const hasFinished = lifecycle.trackerFinishedStates.value.some((state) => state.trim() !== "")
  if (done && typeof done.effective === "string" && done.effective.trim() === "") {
    issues.push({ source: ".dev-rover/config.jsonc", path: "tracker.states.done", message: "tracker.states.done is blank: name the tracker state a run writes when it finishes, or set it to null and list the finished states in tracker.finished_states" })
  }
  if (doneBlank && !hasFinished) {
    issues.push({ source: ".dev-rover/config.jsonc", path: "tracker.finished_states", message: "nothing would ever count as finished: tracker.states.done is null or blank and tracker.finished_states lists no state; map a done state or list at least one finished state" })
  }
  return issues
}

interface FakeAssignment {
  readonly path: string
  readonly type?: string
  effective: string | null
  explicitInProject: boolean
  explicitValue?: string | null
  source: string
  required?: boolean
}

interface FakeAssignments {
  readonly plan: FakeAssignment[]
  readonly explore: { container: FakeAssignment; item: FakeAssignment }
}

const DEFAULT_PLAN: Record<string, string> = { "*": "builtin:work-item", bug: "builtin:bug" }
const DEFAULT_EXPLORE: Record<"container" | "item", string> = { container: "builtin:initiative", item: "builtin:draft" }

function applyPlanTemplateEdit(plan: Map<string, string>, planExplicit: Map<string, string | null>, edit: ConfigPropertyEdit): void {
  const type = edit.path.slice("plan.templates.".length)
  if (edit.kind === "remove") {
    planExplicit.delete(type)
    if (DEFAULT_PLAN[type] !== undefined) plan.set(type, DEFAULT_PLAN[type]!)
    else plan.delete(type)
    return
  }
  if (edit.value === null) {
    plan.delete(type)
    planExplicit.set(type, null)
    return
  }
  if (typeof edit.value === "string") {
    plan.set(type, edit.value)
    planExplicit.set(type, edit.value)
  }
}

function applyExploreTemplateEdit(
  explore: Map<"container" | "item", string>,
  exploreExplicit: Map<"container" | "item", string>,
  edit: ConfigPropertyEdit,
): void {
  const key = edit.path.endsWith("container") ? "container" : "item"
  if (edit.kind === "set" && typeof edit.value === "string") {
    explore.set(key, edit.value)
    exploreExplicit.set(key, edit.value)
    return
  }
  if (edit.kind === "remove") {
    exploreExplicit.delete(key)
    explore.set(key, DEFAULT_EXPLORE[key])
  }
}

function sortPlanTypes(planTypes: Set<string>): string[] {
  return [...planTypes].sort((left, right) => {
    if (left === "*") return -1
    if (right === "*") return 1
    return left.localeCompare(right)
  })
}

function buildPlanAssignments(plan: Map<string, string>, planExplicit: Map<string, string | null>): FakeAssignment[] {
  const planTypes = new Set<string>([...Object.keys(DEFAULT_PLAN), ...plan.keys(), ...planExplicit.keys()])
  return sortPlanTypes(planTypes).map((type) => {
    const explicit = planExplicit.has(type)
    const explicitValue = explicit ? planExplicit.get(type)! : undefined
    return {
      path: `plan.templates.${type}`,
      type,
      effective: plan.get(type) ?? null,
      explicitInProject: explicit,
      ...(explicit ? { explicitValue: explicitValue ?? null } : {}),
      source: explicit ? ".dev-rover/config.jsonc" : "default",
      required: type === "*",
    }
  })
}

function buildExploreAssignment(explore: Map<"container" | "item", string>, exploreExplicit: Map<"container" | "item", string>, key: "container" | "item"): FakeAssignment {
  const explicit = exploreExplicit.has(key)
  return {
    path: `explore.templates.${key}`,
    effective: explore.get(key)!,
    explicitInProject: explicit,
    ...(explicit ? { explicitValue: exploreExplicit.get(key)! } : {}),
    source: explicit ? ".dev-rover/config.jsonc" : "default",
  }
}

function effectiveAssignments(edits: readonly ConfigPropertyEdit[]): FakeAssignments {
  const plan = new Map<string, string>(Object.entries(DEFAULT_PLAN))
  const planExplicit = new Map<string, string | null>()
  const explore = new Map<"container" | "item", string>(Object.entries(DEFAULT_EXPLORE) as Array<["container" | "item", string]>)
  const exploreExplicit = new Map<"container" | "item", string>()
  for (const edit of edits) {
    if (edit.layer !== "project") continue
    if (edit.path.startsWith("plan.templates.")) applyPlanTemplateEdit(plan, planExplicit, edit)
    else if (edit.path === "explore.templates.container" || edit.path === "explore.templates.item") applyExploreTemplateEdit(explore, exploreExplicit, edit)
  }
  return {
    plan: buildPlanAssignments(plan, planExplicit),
    explore: {
      container: buildExploreAssignment(explore, exploreExplicit, "container"),
      item: buildExploreAssignment(explore, exploreExplicit, "item"),
    },
  }
}

function referencesOf(assignments: FakeAssignments): Array<{ key: string; scope: "plan" | "explore"; type?: string; value: string }> {
  const references: Array<{ key: string; scope: "plan" | "explore"; type?: string; value: string }> = []
  for (const entry of assignments.plan) {
    if (typeof entry.effective === "string") references.push({ key: entry.path, scope: "plan", type: entry.type, value: entry.effective })
  }
  for (const key of ["container", "item"] as const) {
    const entry = assignments.explore[key]
    if (typeof entry.effective === "string" && entry.effective !== "") references.push({ key: entry.path, scope: "explore", value: entry.effective })
  }
  return references
}

function requireAcceptance(edits: readonly ConfigPropertyEdit[]): boolean {
  let value = true
  for (const edit of edits) {
    if (edit.layer === "project" && edit.path === "tracker.require_acceptance_criteria" && edit.kind === "set" && typeof edit.value === "boolean") value = edit.value
    if (edit.layer === "project" && edit.path === "tracker.require_acceptance_criteria" && edit.kind === "remove") value = true
  }
  return value
}

interface FakeState {
  configRevision: string
  configGetCount: number
  inventoryGetCount: number
  persistedEdits: ConfigPropertyEdit[]
  diskTemplates: Record<string, string>
  templateRevisions: Record<string, string | null>
  previewRequests: ConfigPreviewRequest[]
  saveRequests: ConfigSaveRequest[]
  lifecycleRequests: ConfigPreviewRequest[]
  inventoryRequests: ConfigPreviewRequest[]
  templatePreviewRequests: TemplatePreviewRequest[]
  overrideRequests: Array<{ ref: string }>
  resetRequests: Array<{ path: string }>
  removeRequests: Array<{ path: string }>
  resetKept: Record<string, Array<{ key: string; scope: "plan" | "explore"; type?: string; value: string }>> | undefined
  calledPaths: string[]
}

interface FakeServerOptions {
  readonly persistedEdits?: ConfigPropertyEdit[]
  readonly diskTemplates?: Record<string, string>
  readonly resetKept?: ResetKeptMap
}

type ResetKeptMap = Record<string, Array<{ key: string; scope: "plan" | "explore"; type?: string; value: string }>>

const BUILTIN_REFS = [
  "builtin:bug",
  "builtin:bug-html",
  "builtin:draft",
  "builtin:draft-html",
  "builtin:initiative",
  "builtin:initiative-html",
  "builtin:work-item",
  "builtin:work-item-html",
]

function effectiveAll(state: FakeState, draftEdits: readonly ConfigPropertyEdit[] = []): ConfigPropertyEdit[] {
  return [...state.persistedEdits, ...draftEdits]
}

function lifecycleFor(state: FakeState, draftEdits: readonly ConfigPropertyEdit[] = []): WorkItemsLifecycle {
  const base = applyLifecycleEdits(baseLifecycle(), state.persistedEdits)
  return applyLifecycleEdits(base, draftEdits)
}

function touchedTemplatePaths(request: ConfigPreviewRequest): string[] {
  const paths: string[] = []
  for (const op of request.templateFiles ?? []) {
    if (!paths.includes(op.path)) paths.push(op.path)
  }
  return paths
}

function lastOpsByPath(ops: readonly TemplateFileEdit[] | undefined): Map<string, TemplateFileEdit> {
  const map = new Map<string, TemplateFileEdit>()
  for (const op of ops ?? []) map.set(op.path, op)
  return map
}

function templateFileIssues(ref: string, op: TemplateFileEdit, refs: ReturnType<typeof referencesOf>, require: boolean): ConfigValidationIssue[] {
  const source = `.dev-rover/${ref}`
  if (op.content === null) {
    const matching = refs.filter((reference) => reference.value === ref)
    if (matching.length === 0) return []
    return [{ source, path: source, message: `Cannot delete ${source}: it is still referenced by ${matching.map((reference) => reference.key).join(", ")}.` }]
  }
  const planReferenced = refs.some((reference) => reference.scope === "plan" && reference.value === ref)
  const parsed = parseTemplateContent(op.content, ref, require && planReferenced)
  if (parsed.valid) return []
  return parsed.errors.map((error) => ({ source, path: source, message: error }))
}

function deletedReferenceIssues(refs: ReturnType<typeof referencesOf>, lastByPath: Map<string, TemplateFileEdit>): ConfigValidationIssue[] {
  const issues: ConfigValidationIssue[] = []
  for (const reference of refs) {
    if (lastByPath.get(reference.value)?.content !== null) continue
    if (!lastByPath.has(reference.value)) continue
    issues.push({
      source: ".dev-rover/config.jsonc",
      path: reference.key,
      message: `${reference.value}: file not found: /home/u/configured/.dev-rover/${reference.value}`,
    })
  }
  return issues
}

function templateIssuesFor(state: FakeState, request: ConfigPreviewRequest): ConfigValidationIssue[] {
  const refs = referencesOf(effectiveAssignments(effectiveAll(state, request.edits)))
  const require = requireAcceptance(effectiveAll(state, request.edits))
  const lastByPath = lastOpsByPath(request.templateFiles)
  const issues: ConfigValidationIssue[] = []
  for (const [ref, op] of lastByPath) issues.push(...templateFileIssues(ref, op, refs, require))
  issues.push(...deletedReferenceIssues(refs, lastByPath))
  return issues
}

function configChangeFor(state: FakeState, edits: readonly ConfigPropertyEdit[]): ConfigPreviewResponse["affectedFiles"][number] | undefined {
  if (edits.length === 0) return undefined
  const diff = [
    "--- .dev-rover/config.jsonc",
    "+++ .dev-rover/config.jsonc",
    " // keep me",
    ...edits.map((edit) => edit.kind === "set" ? `+ ${edit.path}: ${JSON.stringify(edit.value)}` : `- ${edit.path}`),
  ].join("\n")
  return {
    layer: "project",
    source: ".dev-rover/config.jsonc",
    operation: "update",
    editable: true,
    previousRevision: state.configRevision,
    revision: hashText(`${state.configRevision}:${JSON.stringify(edits)}`),
    diff,
  }
}

function templateChangeFor(state: FakeState, ref: string, op: TemplateFileEdit): ConfigPreviewResponse["affectedFiles"][number] | undefined {
  const original = state.diskTemplates[ref]
  const source = `.dev-rover/${ref}`
  if (op.content === null) {
    if (original === undefined) return undefined
    return {
      layer: "template",
      source,
      operation: "delete",
      editable: true,
      previousRevision: state.templateRevisions[ref] ?? hashText(original),
      revision: null,
      diff: `--- ${source}\n+++ ${source} (removed)\n-${original.split("\n")[0] ?? ""}`,
    }
  }
  if (original === undefined) {
    return {
      layer: "template",
      source,
      operation: "create",
      editable: true,
      previousRevision: null,
      revision: hashText(op.content),
      diff: `--- ${source} (missing)\n+++ ${source}\n+${op.content.split("\n")[0] ?? ""}`,
    }
  }
  return {
    layer: "template",
    source,
    operation: "update",
    editable: true,
    previousRevision: state.templateRevisions[ref] ?? hashText(original),
    revision: hashText(op.content),
    diff: `--- ${source}\n+++ ${source}\n-${original.split("\n")[0] ?? ""}\n+${op.content.split("\n")[0] ?? ""}`,
  }
}

function currentTemplateRevision(state: FakeState, ref: string): string | null {
  const content = state.diskTemplates[ref]
  if (content === undefined) return null
  return state.templateRevisions[ref] ?? hashText(content)
}

function templateRevisionsFor(state: FakeState, request: ConfigPreviewRequest): Record<string, string | null> {
  const templates: Record<string, string | null> = {}
  for (const ref of touchedTemplatePaths(request)) templates[`.dev-rover/${ref}`] = currentTemplateRevision(state, ref)
  return templates
}

function previewIssues(state: FakeState, request: ConfigPreviewRequest): ConfigValidationIssue[] {
  const lifecycle = lifecycleFor(state, request.edits)
  const assignments = effectiveAssignments(effectiveAll(state, request.edits))
  const issues: ConfigValidationIssue[] = [...lifecycleIssues(lifecycle)]
  if (assignments.plan.find((entry) => entry.type === "*")?.effective == null) {
    issues.push({ source: ".dev-rover/config.jsonc", path: "plan.templates", message: "needs a \"*\" entry: the template of every work item type without its own" })
  }
  issues.push(...templateIssuesFor(state, request))
  return issues
}

function buildPreview(state: FakeState, request: ConfigPreviewRequest): ConfigPreviewResponse {
  const issues = previewIssues(state, request)
  const affectedFiles: ConfigPreviewResponse["affectedFiles"] = []
  const configChange = configChangeFor(state, request.edits)
  if (configChange) affectedFiles.push(configChange)
  for (const [ref, op] of lastOpsByPath(request.templateFiles)) {
    const change = templateChangeFor(state, ref, op)
    if (change) affectedFiles.push(change)
  }
  const templates = templateRevisionsFor(state, request)
  return {
    status: "ok",
    context: { kind: "single", repository: { name: "configured", selected: true }, repositories: [{ name: "configured" }], repositoryPending: false },
    layers: [],
    properties: [],
    warnings: [],
    valid: issues.length === 0,
    issues,
    revisions: { project: state.configRevision, hub: null, repo: null, gitignore: null, ...(Object.keys(templates).length ? { templates } : {}) },
    affectedFiles,
    sensitiveChanges: [],
  }
}

function usageFilter(refs: ReturnType<typeof referencesOf>, ref: string) {
  return refs.filter((entry) => entry.value === ref).map((entry) => ({ ...entry }))
}

function builtinInventoryEntries(refs: ReturnType<typeof referencesOf>): TemplateInventoryEntry[] {
  return BUILTIN_REFS.map((ref) => {
    const content = builtinTemplateContent(ref) ?? ""
    const usage = usageFilter(refs, ref)
    return {
      ref,
      name: ref.slice("builtin:".length),
      kind: "builtin",
      source: ref,
      editable: false,
      exists: true,
      canonical: true,
      builtinOrigin: null,
      active: usage.length > 0,
      usage,
      content,
      revision: hashText(content),
      draftOperation: null,
    }
  })
}

interface DraftProjectEntry {
  ref: string
  exists: boolean
  content: string
  revision: string | null
  draftOperation: TemplateInventoryEntry["draftOperation"]
  original: string | undefined
}

function applyProjectDraftOp(projectMap: Map<string, DraftProjectEntry>, op: TemplateFileEdit): void {
  const existing = projectMap.get(op.path)
  if (op.content === null) {
    if (existing && existing.exists) existing.draftOperation = "delete"
    else projectMap.delete(op.path)
    return
  }
  if (existing) {
    existing.content = op.content
    existing.draftOperation = existing.exists ? "update" : "create"
    return
  }
  projectMap.set(op.path, { ref: op.path, exists: false, content: op.content, revision: null, draftOperation: "create", original: undefined })
}

function projectDraftMap(state: FakeState, request: ConfigPreviewRequest | undefined): Map<string, DraftProjectEntry> {
  const projectMap = new Map<string, DraftProjectEntry>()
  for (const [ref, content] of Object.entries(state.diskTemplates)) {
    projectMap.set(ref, { ref, exists: true, content, revision: state.templateRevisions[ref] ?? hashText(content), draftOperation: null, original: content })
  }
  for (const op of request?.templateFiles ?? []) applyProjectDraftOp(projectMap, op)
  return projectMap
}

function projectInventoryEntry(entry: DraftProjectEntry, refs: ReturnType<typeof referencesOf>): TemplateInventoryEntry {
  const usage = usageFilter(refs, entry.ref)
  const stem = entry.ref.includes("/") ? entry.ref.slice(entry.ref.lastIndexOf("/") + 1).replace(/\.md$/i, "") : entry.ref.replace(/\.md$/i, "")
  const builtinOrigin = /^templates\/([a-z0-9][a-z0-9-]*)\.md$/.exec(entry.ref)?.[1]
  const knownOrigin = builtinOrigin && BUILTIN_REFS.includes(`builtin:${builtinOrigin}`) ? `builtin:${builtinOrigin}` : null
  return {
    ref: entry.ref,
    name: stem,
    kind: "project",
    source: `.dev-rover/${entry.ref}`,
    editable: true,
    exists: entry.exists,
    canonical: /^templates\/[a-z0-9][a-z0-9-]*\.md$/.test(entry.ref),
    builtinOrigin: knownOrigin,
    active: usage.length > 0,
    usage,
    content: entry.content,
    revision: entry.revision,
    draftOperation: entry.draftOperation,
  }
}

function planAssignmentDto(entry: FakeAssignment) {
  return {
    type: entry.type!,
    path: entry.path,
    effective: entry.effective,
    explicitInProject: entry.explicitInProject,
    ...(entry.explicitInProject ? { explicitValue: entry.explicitValue ?? null } : {}),
    source: entry.source,
    required: entry.required === true,
  }
}

function exploreAssignmentDto(entry: FakeAssignment) {
  return {
    path: entry.path,
    effective: entry.effective ?? "",
    explicitInProject: entry.explicitInProject,
    ...(entry.explicitInProject ? { explicitValue: entry.explicitValue ?? undefined } : {}),
    source: entry.source,
  }
}

function inventoryAssignments(assignments: FakeAssignments): TemplateInventory["assignments"] {
  return {
    plan: assignments.plan.map(planAssignmentDto),
    explore: {
      container: exploreAssignmentDto(assignments.explore.container),
      item: exploreAssignmentDto(assignments.explore.item),
    },
  }
}

function inventoryFor(state: FakeState, request?: ConfigPreviewRequest): TemplateInventory {
  const draftEdits = request?.edits ?? []
  const assignments = effectiveAssignments(effectiveAll(state, draftEdits))
  const refs = referencesOf(assignments)
  const projectMap = projectDraftMap(state, request)
  const entries = [
    ...builtinInventoryEntries(refs),
    ...[...projectMap.values()]
      .sort((left, right) => left.ref.localeCompare(right.ref))
      .map((entry) => projectInventoryEntry(entry, refs)),
  ]
  return {
    templates: entries,
    availableTemplates: entries.map((entry) => entry.ref),
    assignments: inventoryAssignments(assignments),
    requireAcceptanceCriteria: requireAcceptance(effectiveAll(state, draftEdits)),
  }
}

function saveConflictFiles(state: FakeState, request: ConfigSaveRequest): string[] {
  const conflicts: string[] = []
  if (request.edits.length > 0 && request.expectedRevisions.project !== state.configRevision) conflicts.push(".dev-rover/config.jsonc")
  for (const ref of touchedTemplatePaths(request)) {
    const source = `.dev-rover/${ref}`
    const expected = request.expectedRevisions.templates?.[source]
    if (expected === undefined || expected !== currentTemplateRevision(state, ref)) conflicts.push(source)
  }
  return conflicts
}

function savedFileResults(preview: ConfigPreviewResponse) {
  return preview.affectedFiles.map((file) => ({
    layer: file.layer,
    source: file.source,
    status: file.operation === "delete" ? "deleted" as const : "replaced" as const,
    editable: file.editable,
    previousRevision: file.previousRevision,
    revision: file.revision,
  }))
}

function applySavedTemplateOps(state: FakeState, request: ConfigSaveRequest): void {
  for (const [ref, op] of lastOpsByPath(request.templateFiles)) {
    if (op.content === null) {
      delete state.diskTemplates[ref]
      delete state.templateRevisions[ref]
      continue
    }
    state.diskTemplates[ref] = op.content
    state.templateRevisions[ref] = hashText(op.content)
  }
}

function handleSave(state: FakeState, request: ConfigSaveRequest): Response {
  state.saveRequests.push(request)
  const preview = buildPreview(state, request)
  const conflicts = saveConflictFiles(state, request)
  if (conflicts.length > 0) {
    return errorResponse(409, "CONFIG_CONFLICT", `Configuration changed on disk for ${conflicts.join(", ")}. Reload the latest files, review the updated changes and confirm saving again.`, conflicts.map((file) => ({ path: file, message: `${file} changed on disk.` })))
  }
  if (!preview.valid) {
    return errorResponse(422, "CONFIG_INVALID", "The configuration is invalid. Fix the reported settings and reload.", preview.issues.map((issue) => ({ path: issue.path ?? "config", message: issue.message })))
  }
  const files = savedFileResults(preview)
  state.persistedEdits = [...state.persistedEdits, ...request.edits]
  applySavedTemplateOps(state, request)
  state.configRevision = hashText(`saved:${state.configRevision}:${JSON.stringify(request.edits)}:${state.saveRequests.length}`)
  const touched = touchedTemplatePaths(request)
  const revisionTemplates: Record<string, string | null> = {}
  for (const ref of touched) revisionTemplates[`.dev-rover/${ref}`] = currentTemplateRevision(state, ref)
  return response({
    status: "saved",
    files,
    revisions: { project: state.configRevision, hub: null, repo: null, gitignore: null, ...(touched.length ? { templates: revisionTemplates } : {}) },
    doctor: {
      lines: ["doctor ok"],
      findings: [{ severity: "warning", area: "tracker", action: "Review tracker state mapping." }],
    },
  })
}

function handleTemplatePreview(state: FakeState, request: TemplatePreviewRequest): Response {
  state.templatePreviewRequests.push(request)
  const ref = request.ref
  const builtin = /^builtin:[a-z0-9-]+$/.test(ref)
  const safePath = !ref.includes("..") && !ref.includes("\\") && !ref.startsWith("/") && ref.endsWith(".md")
  if (!builtin && !safePath) return errorResponse(400, "VALIDATION_ERROR", "Invalid template reference.", [{ path: "ref", message: "Invalid template reference." }])
  const draftEdits = request.draft?.edits ?? []
  const assignments = effectiveAssignments(effectiveAll(state, draftEdits))
  const planReferenced = referencesOf(assignments).some((reference) => reference.scope === "plan" && reference.value === ref)
  const require = requireAcceptance(effectiveAll(state, draftEdits)) && planReferenced
  return response(parseTemplateContent(request.content, ref, require))
}

function handleOverride(state: FakeState, body: { ref: string; draft?: ConfigPreviewRequest }): Response {
  state.overrideRequests.push({ ref: body.ref })
  const content = builtinTemplateContent(body.ref)
  if (content === undefined) return errorResponse(400, "VALIDATION_ERROR", `Unknown built-in template "${body.ref}".`, [{ path: "ref", message: "Unknown built-in template." }])
  const name = body.ref.slice("builtin:".length)
  const targetRef = `templates/${name}.md`
  const draftTouches = (body.draft?.templateFiles ?? []).some((op) => op.path === targetRef && op.content !== null)
  if (state.diskTemplates[targetRef] !== undefined || draftTouches) {
    return errorResponse(409, "CONFIG_CONFLICT", `Template .dev-rover/${targetRef} already exists. Choose another name.`, [{ path: `.dev-rover/${targetRef}`, message: `.dev-rover/${targetRef} already exists.` }])
  }
  const assignments = effectiveAssignments(effectiveAll(state, body.draft?.edits ?? []))
  const references = referencesOf(assignments).filter((reference) => reference.value === body.ref)
  const edits: ConfigPropertyEdit[] = references.map((reference) => ({ kind: "set", layer: "project", path: reference.key, value: targetRef }))
  return response({ edits, templateFile: { path: targetRef, content, create: true } })
}

function handleReset(state: FakeState, body: { path: string; draft?: ConfigPreviewRequest }): Response {
  state.resetRequests.push({ path: body.path })
  const match = /^templates\/([a-z0-9][a-z0-9-]*)\.md$/.exec(body.path)
  if (!match) return errorResponse(400, "VALIDATION_ERROR", "Only a canonical project override of a built-in template can be reset.", [{ path: "path", message: "Invalid path." }])
  const builtinRef = `builtin:${match[1]}`
  const assignments = effectiveAssignments(effectiveAll(state, body.draft?.edits ?? []))
  const references = referencesOf(assignments).filter((reference) => reference.value === body.path)
  const edits: ConfigPropertyEdit[] = references.map((reference) => ({ kind: "set", layer: "project", path: reference.key, value: builtinRef }))
  const keptReferences = state.resetKept?.[body.path] ?? []
  if (keptReferences.length > 0) return response({ edits, templateFile: null, kept: true, remainingReferences: keptReferences })
  return response({ edits, templateFile: { path: body.path, content: null }, kept: false, remainingReferences: [] })
}

function handleRemove(state: FakeState, body: { path: string; draft?: ConfigPreviewRequest }): Response {
  state.removeRequests.push({ path: body.path })
  const assignments = effectiveAssignments(effectiveAll(state, body.draft?.edits ?? []))
  const references = referencesOf(assignments).filter((reference) => reference.value === body.path)
  if (references.length > 0) return response({ templateFile: null, kept: true, remainingReferences: references })
  return response({ templateFile: { path: body.path, content: null }, kept: false, remainingReferences: [] })
}

function publicRouteResponse(pathname: string, method: string): Response | undefined {
  if (pathname === "/api/session") return response({ authenticated: true })
  if (pathname === "/api/status") return response(STATUS)
  if (pathname === "/api/projects" && method === "GET") return response({ projects: [PROJECT], active: { state: "usable", project: PROJECT } })
  if (pathname === "/api/folders/suggestions") return response({ suggestions: [] })
  return undefined
}

function configResponseFor(state: FakeState): ConfigResponse {
  return {
    status: "ok",
    context: { kind: "single", repository: { name: "configured", selected: true }, repositories: [{ name: "configured" }], repositoryPending: false },
    tabs: TABS,
    layers: [],
    properties: [],
    warnings: [],
    revisions: { project: state.configRevision, hub: null, repo: null, gitignore: null },
  }
}

function makeServer(options: FakeServerOptions = {}) {
  const diskTemplates = options.diskTemplates ?? {
    "templates/existing.md": VALID_TEMPLATE,
    "other-notes.md": VALID_TEMPLATE,
  }
  const templateRevisions: Record<string, string | null> = {}
  for (const [ref, content] of Object.entries(diskTemplates)) templateRevisions[ref] = hashText(content)
  const state: FakeState = {
    configRevision: hashText("initial-config"),
    configGetCount: 0,
    inventoryGetCount: 0,
    persistedEdits: [...(options.persistedEdits ?? [])],
    diskTemplates: { ...diskTemplates },
    templateRevisions,
    previewRequests: [],
    saveRequests: [],
    lifecycleRequests: [],
    inventoryRequests: [],
    templatePreviewRequests: [],
    overrideRequests: [],
    resetRequests: [],
    removeRequests: [],
    resetKept: options.resetKept,
    calledPaths: [],
  }
  const routes: Record<string, (body: Record<string, unknown> | undefined) => Response> = {
    "GET /config": () => {
      state.configGetCount++
      return response(configResponseFor(state))
    },
    "POST /config/preview": (body) => {
      const request = body as unknown as ConfigPreviewRequest
      state.previewRequests.push(request)
      return response(buildPreview(state, request))
    },
    "POST /config/save": (body) => handleSave(state, body as unknown as ConfigSaveRequest),
    "GET /work-items/lifecycle": () => response({ lifecycle: lifecycleFor(state), preview: buildPreview(state, { edits: [] }) } satisfies WorkItemsLifecycleResponse),
    "POST /work-items/lifecycle/preview": (body) => {
      const request = body as unknown as ConfigPreviewRequest
      state.lifecycleRequests.push(request)
      return response({ lifecycle: lifecycleFor(state, request.edits), preview: buildPreview(state, request) } satisfies WorkItemsLifecycleResponse)
    },
    "GET /work-items/templates": () => {
      state.inventoryGetCount++
      return response(inventoryFor(state))
    },
    "POST /work-items/templates": (body) => {
      const request = body as unknown as ConfigPreviewRequest
      state.inventoryRequests.push(request)
      return response(inventoryFor(state, request))
    },
    "POST /work-items/templates/preview": (body) => handleTemplatePreview(state, body as unknown as TemplatePreviewRequest),
    "POST /work-items/templates/override": (body) => handleOverride(state, body as unknown as { ref: string; draft?: ConfigPreviewRequest }),
    "POST /work-items/templates/reset": (body) => handleReset(state, body as unknown as { path: string; draft?: ConfigPreviewRequest }),
    "POST /work-items/templates/remove": (body) => handleRemove(state, body as unknown as { path: string; draft?: ConfigPreviewRequest }),
  }
  const fetchImpl = vi.fn(async (url: string, init?: RequestInit) => {
    const parsed = new URL(url, "http://127.0.0.1")
    const pathname = parsed.pathname
    state.calledPaths.push(pathname)
    const method = (init?.method ?? "GET").toUpperCase()
    const body = typeof init?.body === "string" ? JSON.parse(init.body) as Record<string, unknown> : undefined
    const publicResult = publicRouteResponse(pathname, method)
    if (publicResult) return publicResult
    const prefix = `/api/projects/${PROJECT.id}`
    if (!pathname.startsWith(prefix)) return errorResponse(404, "NOT_FOUND", "Not found.")
    const handler = routes[`${method} ${pathname.slice(prefix.length)}`]
    if (handler) return handler(body)
    return errorResponse(404, "NOT_FOUND", "Not found.")
  })
  return { fetchImpl, state }
}

interface RawTemplateSection {
  title: string
  lines: string[]
}

function splitRawSections(content: string): { preamble: string[]; rawSections: RawTemplateSection[] } {
  const lines = content.replace(/\r\n?/g, "\n").split("\n")
  const preamble: string[] = []
  const rawSections: RawTemplateSection[] = []
  for (const line of lines) {
    if (line.startsWith("## ")) rawSections.push({ title: line.slice(3).trim(), lines: [] })
    else (rawSections.at(-1)?.lines ?? preamble).push(line)
  }
  return { preamble, rawSections }
}

type ParsedSection = { title: string; required: boolean; acceptanceCriteria: boolean; route: boolean; guidance: string }

function parseSection(raw: RawTemplateSection, ref: string, errors: string[], seen: Set<string>): ParsedSection | undefined {
  const key = raw.title.trim().replace(/\s+/g, " ").toLowerCase()
  if (seen.has(key)) {
    errors.push(`${ref}: section "${raw.title}" appears twice`)
    return undefined
  }
  seen.add(key)
  const first = raw.lines[0]?.trim() ?? ""
  const directive = /^<!--\s*dev-rover:(.*?)-->$/.exec(first)
  const flags = directive ? directive[1]!.split(/[\s,]+/).filter(Boolean) : []
  const unknown = flags.filter((flag) => !["optional", "acceptance-criteria", "route"].includes(flag))
  if (unknown.length > 0) {
    errors.push(`${ref}: section "${raw.title}": unknown directive ${unknown.join(", ")}; known: optional, acceptance-criteria, route`)
    return undefined
  }
  return {
    title: raw.title,
    required: !flags.includes("optional"),
    acceptanceCriteria: flags.includes("acceptance-criteria"),
    route: flags.includes("route"),
    guidance: (directive ? raw.lines.slice(1) : raw.lines).join("\n").trim(),
  }
}

function parseTemplateContent(content: string, ref: string, requireAcceptanceCriteria: boolean): TemplatePreview {
  const { preamble, rawSections } = splitRawSections(content)
  if (rawSections.length === 0) {
    return {
      ref,
      valid: false,
      acceptanceCriteriaRequired: requireAcceptanceCriteria,
      template: null,
      errors: [`${ref}: has no sections: each "## " heading is a section`],
    }
  }
  const errors: string[] = []
  const seen = new Set<string>()
  const sections: ParsedSection[] = []
  for (const raw of rawSections) {
    const section = parseSection(raw, ref, errors, seen)
    if (section) sections.push(section)
  }
  if (sections.filter((section) => section.acceptanceCriteria).length > 1) errors.push(`${ref}: only one section can hold the acceptance criteria`)
  if (sections.filter((section) => section.route).length > 1) errors.push(`${ref}: only one section can hold the route`)
  if (requireAcceptanceCriteria && !sections.some((section) => section.required && section.acceptanceCriteria)) {
    errors.push(`${ref}: needs a required section marked "<!-- dev-rover: acceptance-criteria -->": tracker.require_acceptance_criteria is true`)
  }
  return {
    ref,
    valid: errors.length === 0,
    acceptanceCriteriaRequired: requireAcceptanceCriteria,
    template: { name: ref, guidance: preamble.join("\n").trim(), sections },
    errors,
  }
}

async function openWorkItems(fetchImpl: ReturnType<typeof makeServer>["fetchImpl"]) {
  const user = userEvent.setup()
  render(<App fetchImpl={fetchImpl} />)
  const nav = await screen.findByRole("navigation", { name: "Main navigation" })
  await user.click(within(nav).getByRole("button", { name: "Work items" }))
  await screen.findByRole("tab", { name: "Lifecycle" })
  return user
}

async function openTemplates(fetchImpl: ReturnType<typeof makeServer>["fetchImpl"]) {
  const user = await openWorkItems(fetchImpl)
  await user.click(screen.getByRole("tab", { name: "Templates" }))
  await screen.findByRole("heading", { name: "Shipped built-in templates" })
  return user
}

beforeEach(() => {
  configure({ asyncUtilTimeout: 30_000 })
  useConfigDraftStore.getState().reset()
})

afterEach(() => {
  cleanup()
  useConfigDraftStore.getState().reset()
})

describe("Work items lifecycle UI", () => {
  it("renders editable Run and Plan entry-state controls, emits real set edits and shows loader validation", async () => {
    const server = makeServer()
    const user = await openWorkItems(server.fetchImpl)
    await screen.findByRole("article", { name: "Draft state mapping" })

    const runEntry = screen.getByRole("group", { name: "Run entry states" })
    expect(within(runEntry).getByText("tracker.entry_states")).toBeInTheDocument()
    expect(within(runEntry).getByRole("checkbox", { name: "ready" })).toBeChecked()
    expect(within(runEntry).getByRole("checkbox", { name: "in_progress" })).toBeChecked()
    expect(within(runEntry).getByRole("checkbox", { name: "blocked" })).not.toBeChecked()
    const planEntry = screen.getByRole("group", { name: "Plan entry states" })
    expect(within(planEntry).getByText("plan.entry_states")).toBeInTheDocument()
    expect(within(planEntry).getByRole("checkbox", { name: "draft" })).toBeChecked()
    expect(within(planEntry).getByRole("checkbox", { name: "ready" })).toBeChecked()
    expect(within(planEntry).getByRole("checkbox", { name: "blocked" })).toBeChecked()
    expect(within(planEntry).getByRole("checkbox", { name: "in_review" })).not.toBeChecked()

    await user.click(within(runEntry).getByRole("checkbox", { name: "ready" }))
    await waitFor(() => {
      expect(useConfigDraftStore.getState().edits).toContainEqual({ kind: "set", layer: "project", path: "tracker.entry_states", value: ["in_progress"] })
      const alert = screen.getByText(/Validation failed: save is blocked/).closest("[role='alert']")
      expect(alert?.textContent).toMatch(/plan\.target_state/)
      expect(alert?.textContent).toMatch(/not one of tracker\.entry_states/)
    })
    expect(screen.getByRole("button", { name: "Review and save" })).toBeDisabled()

    await user.click(within(planEntry).getByRole("checkbox", { name: "draft" }))
    await waitFor(() => {
      expect(useConfigDraftStore.getState().edits).toContainEqual({ kind: "set", layer: "project", path: "plan.entry_states", value: ["ready", "blocked"] })
      const alert = screen.getByText(/Validation failed: save is blocked/).closest("[role='alert']")
      expect(alert?.textContent).toMatch(/explore\.target_state/)
      expect(alert?.textContent).toMatch(/not one of plan\.entry_states/)
    })

    await user.click(within(runEntry).getByRole("checkbox", { name: "ready" }))
    await user.click(within(planEntry).getByRole("checkbox", { name: "draft" }))
    await waitFor(() => {
      expect(screen.queryByText(/Validation failed: save is blocked/)).not.toBeInTheDocument()
    })
    await waitFor(() => expect(screen.getByRole("button", { name: "Review and save" })).toBeEnabled())
  })

  it("renders six state mappings, derived steps, suggestions, integration guidance and disabled mockup-only modes", async () => {
    const server = makeServer()
    await openWorkItems(server.fetchImpl)

    for (const label of ["Draft", "Ready", "In progress", "In review", "Done", "Blocked"]) {
      expect(await screen.findByRole("article", { name: `${label} state mapping` })).toBeInTheDocument()
    }
    const draftRow = screen.getByRole("article", { name: "Draft state mapping" })
    expect(within(draftRow).getByLabelText("Draft tracker state")).toHaveValue("Backlog")
    expect(within(draftRow).getByText(/explicit/i)).toBeInTheDocument()
    const readyRow = screen.getByRole("article", { name: "Ready state mapping" })
    expect(within(readyRow).getByLabelText("Ready tracker state")).toHaveValue("Ready for work")
    expect(within(readyRow).getByText(/inherited from \.dev-rover\/config\.local\.jsonc/i)).toBeInTheDocument()
    const reviewRow = screen.getByRole("article", { name: "In review state mapping" })
    expect(within(reviewRow).getByLabelText("In review tracker state")).toHaveValue("")
    expect(within(reviewRow).getByLabelText("In review: comment only (null)")).toBeChecked()
    expect(within(reviewRow).getByText(/Comment-only \(null\)/)).toBeInTheDocument()
    expect(within(screen.getByRole("article", { name: "Blocked state mapping" })).queryByText(/Comment-only/)).not.toBeInTheDocument()

    const suggestions = [...document.querySelectorAll("#tracker-state-suggestions option")].map((option) => (option as HTMLOptionElement).value)
    expect(suggestions).toEqual(["Backlog", "Ready for work", "Done", "Blocked"])
    expect(screen.getByText(/Configured tracker\.states suggestions: Backlog, Ready for work, Done, Blocked/)).toBeInTheDocument()

    const explored = screen.getByRole("article", { name: "explored derived step" })
    expect(within(explored).getByText("explored (derived step)")).toBeInTheDocument()
    expect(within(explored).getByText("explore.target_state")).toBeInTheDocument()
    expect(within(explored).getAllByText("draft").length).toBeGreaterThan(0)
    expect(within(explored).getByText("Accepted by the entry states")).toBeInTheDocument()
    const planned = screen.getByRole("article", { name: "planned derived step" })
    expect(within(planned).getByText("planned (derived step)")).toBeInTheDocument()
    expect(within(planned).getByText("plan.target_state")).toBeInTheDocument()
    expect(within(planned).getAllByText("ready").length).toBeGreaterThan(0)

    expect(screen.getByText(/cannot enumerate the tracker's available statuses/i)).toBeInTheDocument()
    expect(screen.getByText(/never reads, creates or changes statuses/i)).toBeInTheDocument()
    expect(screen.getAllByText(/Local Markdown/).length).toBeGreaterThan(0)
    expect(screen.getByText(/No tracker adapter exposes a status-listing operation/i)).toBeInTheDocument()
    expect(screen.getByLabelText("Additional lifecycle stages")).toBeDisabled()
    expect(screen.getByLabelText("Transition automation between statuses")).toBeDisabled()
    expect(screen.getByLabelText("Creating tracker statuses or boards")).toBeDisabled()
    expect(screen.getByText(/extra stages have no schema or engine equivalent/i)).toBeInTheDocument()
    expect(document.body.textContent).not.toMatch(/transition automation enabled/)
    expect(useConfigDraftStore.getState().edits).toEqual([])
    expect(server.state.saveRequests).toHaveLength(0)
  })

  it("validates candidate lifecycle settings with loader property errors, blocks save and preserves the draft until fixed", async () => {
    const server = makeServer()
    const user = await openWorkItems(server.fetchImpl)
    await screen.findByRole("article", { name: "Draft state mapping" })

    const planTarget = screen.getByLabelText("Plan target state")
    const exploreTarget = screen.getByLabelText("Explore target state")
    await user.selectOptions(planTarget, "blocked")
    await user.selectOptions(exploreTarget, "in_review")
    await waitFor(() => {
      const alert = screen.getByText(/Validation failed: save is blocked/).closest("[role='alert']")
      expect(alert?.textContent).toMatch(/plan\.target_state/)
      expect(alert?.textContent).toMatch(/not one of tracker\.entry_states/)
      expect(alert?.textContent).toMatch(/explore\.target_state/)
      expect(alert?.textContent).toMatch(/not one of plan\.entry_states/)
    })
    expect(screen.getByRole("button", { name: "Review and save" })).toBeDisabled()
    expect(useConfigDraftStore.getState().edits).toEqual(expect.arrayContaining([
      { kind: "set", layer: "project", path: "plan.target_state", value: "blocked" },
      { kind: "set", layer: "project", path: "explore.target_state", value: "in_review" },
    ]))
    expect(planTarget).toHaveValue("blocked")
    expect(exploreTarget).toHaveValue("in_review")

    // Done comment-only plus no finished states also reports the loader rule.
    await user.click(screen.getByLabelText("Done: comment only (null)"))
    const finished = screen.getByLabelText("Additional finished states")
    await user.clear(finished)
    await waitFor(() => {
      expect(screen.getAllByText(/nothing would ever count as finished/).length).toBeGreaterThan(0)
    })
    expect(screen.getByRole("button", { name: "Review and save" })).toBeDisabled()

    await user.selectOptions(planTarget, "ready")
    await user.selectOptions(exploreTarget, "draft")
    await user.type(finished, "Closed")
    await waitFor(() => {
      expect(screen.queryByText(/Validation failed: save is blocked/)).not.toBeInTheDocument()
    })
    await waitFor(() => expect(screen.getByRole("button", { name: "Review and save" })).toBeEnabled())

    // Free-text entry writes only real tracker.states paths.
    const draftInput = screen.getByLabelText("Draft tracker state")
    await user.type(draftInput, " 2")
    await waitFor(() => {
      expect(useConfigDraftStore.getState().edits).toContainEqual({ kind: "set", layer: "project", path: "tracker.states.draft", value: "Backlog 2" })
    })
    const paths = useConfigDraftStore.getState().edits.map((edit) => edit.path)
    expect(paths.every((path) => /^(tracker|plan|explore)\./.test(path))).toBe(true)
  })
})

describe("Work items templates UI", () => {
  it("lists eight built-ins read-only and every project file with paths and usage, rejects unsafe or colliding names and drafts new files safely", async () => {
    const server = makeServer({
      persistedEdits: [
        { kind: "set", layer: "project", path: "plan.templates.story", value: "templates/existing.md" },
        { kind: "set", layer: "project", path: "explore.templates.item", value: "other-notes.md" },
      ],
    })
    const user = await openTemplates(server.fetchImpl)

    const sidebar = screen.getByRole("complementary", { name: "Template inventory" })
    expect(within(sidebar).getAllByRole("button", { name: /^Override builtin:/ })).toHaveLength(8)
    expect(within(sidebar).getByText("builtin:draft")).toBeInTheDocument()
    expect(within(sidebar).getByText("builtin:work-item-html")).toBeInTheDocument()
    expect(within(sidebar).getByText(".dev-rover/templates/existing.md")).toBeInTheDocument()
    expect(within(sidebar).getByText(".dev-rover/other-notes.md")).toBeInTheDocument()
    expect(within(sidebar).getByText("Used by plan.templates.story")).toBeInTheDocument()
    expect(within(sidebar).getByText("Used by explore.templates.item")).toBeInTheDocument()
    expect(within(sidebar).getAllByText("read-only")).toHaveLength(8)

    const nameInput = screen.getByLabelText("New template name")
    await user.type(nameInput, "../escape")
    await user.click(screen.getByRole("button", { name: "Create template" }))
    expect(await screen.findByText(/safe lowercase slug/)).toBeInTheDocument()
    expect(useConfigDraftStore.getState().templateFiles).toEqual([])

    await user.clear(nameInput)
    await user.type(nameInput, "existing")
    await user.click(screen.getByRole("button", { name: "Create template" }))
    expect(await screen.findByText(/already exists at \.dev-rover\/templates\/existing\.md/)).toBeInTheDocument()
    expect(useConfigDraftStore.getState().templateFiles).toEqual([])

    await user.clear(nameInput)
    await user.type(nameInput, "story")
    await user.click(screen.getByRole("button", { name: "Create template" }))
    await waitFor(() => {
      expect(useConfigDraftStore.getState().templateFiles).toEqual([{ path: "templates/story.md", content: "", create: true }])
    })
    expect(screen.getByText(/Draft targets \.dev-rover\/templates\/story\.md/)).toBeInTheDocument()
    expect(within(sidebar).getByText(".dev-rover/templates/story.md")).toBeInTheDocument()
    expect(server.state.diskTemplates["templates/story.md"]).toBeUndefined()
    expect(server.state.saveRequests).toHaveLength(0)
    expect(screen.getByRole("button", { name: "Review and save" })).toBeDisabled()

    // Existing project files outside templates/ remain editable.
    const otherButton = within(sidebar).getByRole("button", { name: /^other-notes / })
    await user.click(otherButton)
    const editor = await screen.findByLabelText("Template Markdown for other-notes.md")
    expect(editor).toBeEnabled()
    expect(editor).toHaveValue(VALID_TEMPLATE)
    fireEvent.change(editor, { target: { value: `${VALID_TEMPLATE}\nExtra note.` } })
    await waitFor(() => {
      expect(useConfigDraftStore.getState().templateFiles).toContainEqual({
        path: "other-notes.md",
        content: `${VALID_TEMPLATE}\nExtra note.`,
      })
    })
    expect(server.state.diskTemplates["other-notes.md"]).toBe(VALID_TEMPLATE)
  })

  it("shows server-side parse and plan-scoped acceptance-criteria errors in live preview, blocks save while invalid and renders only the real preview structure", async () => {
    const server = makeServer()
    const user = await openTemplates(server.fetchImpl)
    await user.type(screen.getByLabelText("New template name"), "story")
    await user.click(screen.getByRole("button", { name: "Create template" }))
    const editor = await screen.findByLabelText("Template Markdown for templates/story.md")
    await waitFor(() => {
      expect(screen.getAllByText(/Template invalid: save is blocked/).length).toBeGreaterThan(0)
      expect(screen.getAllByText(/templates\/story\.md: has no sections/).length).toBeGreaterThan(0)
    })
    expect(screen.getByRole("button", { name: "Review and save" })).toBeDisabled()

    // An unreferenced project template (or one used only by explore.templates) does not need acceptance criteria.
    fireEvent.change(editor, { target: { value: NO_ACCEPTANCE_TEMPLATE } })
    await waitFor(() => {
      expect(screen.getByText(/Template parsed successfully\./)).toBeInTheDocument()
    })
    expect(screen.queryByText(/tracker\.require_acceptance_criteria is true/)).not.toBeInTheDocument()
    expect(screen.queryByText(/Template invalid: save is blocked/)).not.toBeInTheDocument()

    // Assigning it to plan.templates applies the loader acceptance-criteria rule.
    await user.type(screen.getByLabelText("New work item type"), "story")
    await user.selectOptions(screen.getByLabelText("Template for new type"), "templates/story.md")
    await user.click(screen.getByRole("button", { name: "Add type assignment" }))
    await waitFor(() => {
      expect(screen.getAllByText(/Template invalid: save is blocked/).length).toBeGreaterThan(0)
      expect(screen.getAllByText(/acceptance-criteria/).length).toBeGreaterThan(0)
      expect(screen.getAllByText(/tracker\.require_acceptance_criteria is true/).length).toBeGreaterThan(0)
    })
    expect(screen.getByRole("button", { name: "Review and save" })).toBeDisabled()
    expect(server.state.templatePreviewRequests.length).toBeGreaterThan(0)
    expect(server.state.saveRequests).toHaveLength(0)

    fireEvent.change(editor, { target: { value: VALID_TEMPLATE } })
    await waitFor(() => {
      expect(screen.getByText(/Template parsed successfully/)).toBeInTheDocument()
    })
    const previewBody = document.querySelector(".wi-template-preview") as HTMLElement
    expect(previewBody).not.toBeNull()
    expect(within(previewBody).getAllByRole("heading", { level: 3 }).map((heading) => heading.textContent)).toEqual(["Preamble guidance", "Sections in order"])
    expect(within(previewBody).getAllByRole("heading", { level: 4 }).map((heading) => heading.textContent)).toEqual(["Summary", "Acceptance criteria", "Route"])
    const sectionItems = within(previewBody).getAllByRole("listitem")
    expect(sectionItems).toHaveLength(3)
    expect(within(sectionItems[0]!).getByText("required")).toBeInTheDocument()
    expect(within(sectionItems[1]!).getByText("required")).toBeInTheDocument()
    expect(within(sectionItems[1]!).getByText("acceptance-criteria")).toBeInTheDocument()
    expect(within(sectionItems[2]!).getByText("optional")).toBeInTheDocument()
    expect(within(sectionItems[2]!).getByText("route")).toBeInTheDocument()
    expect([...previewBody.querySelectorAll("p")].map((element) => element.textContent)).toEqual([
      "Whole item guidance.",
      "Summary guidance.",
      "Acceptance guidance.",
      "Route guidance.",
    ])
    expect(previewBody.textContent).toBe(
      "Preamble guidanceWhole item guidance.Sections in orderSummaryrequiredSummary guidance.Acceptance criteriarequiredacceptance-criteriaAcceptance guidance.RouteoptionalrouteRoute guidance.",
    )
    expect(within(previewBody).queryByRole("textbox")).not.toBeInTheDocument()
    expect(within(previewBody).queryByRole("button")).not.toBeInTheDocument()
    expect(screen.queryByLabelText(/Assignee|Work item title|Sample work item/i)).not.toBeInTheDocument()
    expect(document.body.textContent).not.toMatch(/synthetic work item description/i)
    await waitFor(() => expect(screen.getByRole("button", { name: "Review and save" })).toBeEnabled())
  })

  it("allows overriding builtin:draft and builtin:initiative and editing an explore template without acceptance criteria", async () => {
    const server = makeServer()
    const user = await openTemplates(server.fetchImpl)

    await user.click(screen.getByRole("button", { name: "Override builtin:draft" }))
    await waitFor(() => {
      expect(useConfigDraftStore.getState().edits).toContainEqual({ kind: "set", layer: "project", path: "explore.templates.item", value: "templates/draft.md" })
      expect(useConfigDraftStore.getState().templateFiles).toEqual([{ path: "templates/draft.md", content: builtinTemplateContent("builtin:draft"), create: true }])
    })
    await waitFor(() => expect(screen.getByRole("button", { name: "Review and save" })).toBeEnabled())
    expect(screen.queryByText(/Template invalid: save is blocked/)).not.toBeInTheDocument()
    await user.click(screen.getByRole("button", { name: "Undo" }))

    await user.click(screen.getByRole("button", { name: "Override builtin:initiative" }))
    await waitFor(() => {
      expect(useConfigDraftStore.getState().edits).toContainEqual({ kind: "set", layer: "project", path: "explore.templates.container", value: "templates/initiative.md" })
      expect(useConfigDraftStore.getState().templateFiles).toEqual([{ path: "templates/initiative.md", content: builtinTemplateContent("builtin:initiative"), create: true }])
    })
    await waitFor(() => expect(screen.getByRole("button", { name: "Review and save" })).toBeEnabled())
    expect(screen.queryByText(/Template invalid: save is blocked/)).not.toBeInTheDocument()
    await user.click(screen.getByRole("button", { name: "Undo" }))

    await user.selectOptions(screen.getByLabelText("Explore item template"), "other-notes.md")
    const sidebar = screen.getByRole("complementary", { name: "Template inventory" })
    await user.click(within(sidebar).getByRole("button", { name: /^other-notes / }))
    const editor = await screen.findByLabelText("Template Markdown for other-notes.md")
    fireEvent.change(editor, { target: { value: NO_ACCEPTANCE_TEMPLATE } })
    await waitFor(() => {
      expect(screen.getByText(/Template parsed successfully\./)).toBeInTheDocument()
      expect(screen.getByRole("button", { name: "Review and save" })).toBeEnabled()
    })
    expect(screen.queryByText(/Template invalid: save is blocked/)).not.toBeInTheDocument()
    expect(screen.queryByText(/tracker\.require_acceptance_criteria is true/)).not.toBeInTheDocument()
  })

  it("removes ghost draft entries after create-then-delete and override-then-reset", async () => {
    const server = makeServer()
    const user = await openTemplates(server.fetchImpl)
    const sidebar = screen.getByRole("complementary", { name: "Template inventory" })

    await user.type(screen.getByLabelText("New template name"), "story")
    await user.click(screen.getByRole("button", { name: "Create template" }))
    await waitFor(() => expect(within(sidebar).getByText(".dev-rover/templates/story.md")).toBeInTheDocument())
    await user.click(screen.getByRole("button", { name: "Delete templates/story.md" }))
    await waitFor(() => {
      expect(useConfigDraftStore.getState().templateFiles).toEqual([
        { path: "templates/story.md", content: "", create: true },
        { path: "templates/story.md", content: null },
      ])
    })
    expect(within(sidebar).queryByText(".dev-rover/templates/story.md")).not.toBeInTheDocument()
    expect(within(sidebar).queryByText("create pending")).not.toBeInTheDocument()
    expect(screen.getByText("Select a template to view or edit it.")).toBeInTheDocument()

    await user.click(screen.getByRole("button", { name: "Override builtin:work-item" }))
    await waitFor(() => expect(useConfigDraftStore.getState().templateFiles.at(-1)).toEqual({
      path: "templates/work-item.md",
      content: builtinTemplateContent("builtin:work-item"),
      create: true,
    }))
    await waitFor(() => expect(screen.getByRole("button", { name: "Reset templates/work-item.md" })).toBeEnabled())
    await user.click(screen.getByRole("button", { name: "Reset templates/work-item.md" }))
    await waitFor(() => {
      expect(useConfigDraftStore.getState().templateFiles.at(-1)).toEqual({ path: "templates/work-item.md", content: null })
    })
    expect(within(sidebar).queryByText(".dev-rover/templates/work-item.md")).not.toBeInTheDocument()
    expect(within(sidebar).queryByText("create pending")).not.toBeInTheDocument()
    expect(within(sidebar).queryByRole("button", { name: "Reset templates/work-item.md" })).not.toBeInTheDocument()
    expect(screen.getByText("Select a template to view or edit it.")).toBeInTheDocument()
  })

  it("creates an atomic override, resets with delete only when unreferenced and reports kept references", async () => {
    const server = makeServer({
      persistedEdits: [{ kind: "set", layer: "project", path: "plan.templates.story", value: "other-notes.md" }],
    })
    const user = await openTemplates(server.fetchImpl)
    await user.click(screen.getByRole("button", { name: "Override builtin:work-item" }))
    await waitFor(() => {
      expect(useConfigDraftStore.getState().edits).toContainEqual({ kind: "set", layer: "project", path: "plan.templates.*", value: "templates/work-item.md" })
      expect(useConfigDraftStore.getState().templateFiles).toEqual([{ path: "templates/work-item.md", content: builtinTemplateContent("builtin:work-item"), create: true }])
    })
    expect(server.state.overrideRequests).toEqual([{ ref: "builtin:work-item" }])
    expect(server.state.diskTemplates["templates/work-item.md"]).toBeUndefined()
    await waitFor(() => {
      expect(screen.getByRole("button", { name: "Review and save" })).toBeEnabled()
    })

    // Override is one undoable action across config edits and template files.
    await user.click(screen.getByRole("button", { name: "Undo" }))
    expect(useConfigDraftStore.getState().edits).toEqual([])
    expect(useConfigDraftStore.getState().templateFiles).toEqual([])
    await user.click(screen.getByRole("button", { name: "Redo" }))
    expect(useConfigDraftStore.getState().edits).toHaveLength(1)
    expect(useConfigDraftStore.getState().templateFiles).toHaveLength(1)

    await waitFor(() => {
      expect(screen.getByRole("button", { name: "Reset templates/work-item.md" })).toBeEnabled()
    })
    await user.click(screen.getByRole("button", { name: "Reset templates/work-item.md" }))
    await waitFor(() => {
      expect(screen.getByText(/Reset templates\/work-item\.md to builtin:work-item/)).toBeInTheDocument()
    })
    expect(server.state.resetRequests).toEqual([{ path: "templates/work-item.md" }])
    const resetEdits = useConfigDraftStore.getState().edits
    expect(resetEdits.at(-1)).toEqual({ kind: "set", layer: "project", path: "plan.templates.*", value: "builtin:work-item" })
    expect(useConfigDraftStore.getState().templateFiles.at(-1)).toEqual({ path: "templates/work-item.md", content: null })

    // Undo the reset to restore the override, then report remaining references without scheduling a delete.
    await user.click(screen.getByRole("button", { name: "Undo" }))
    const templateFilesAfterUndo = useConfigDraftStore.getState().templateFiles
    expect(templateFilesAfterUndo.some((file) => file.path === "templates/work-item.md" && file.content === null)).toBe(false)
    server.state.resetKept = { "templates/work-item.md": [{ key: "plan.templates.custom", scope: "plan", type: "custom", value: "templates/work-item.md" }] }
    await waitFor(() => expect(screen.getByRole("button", { name: "Reset templates/work-item.md" })).toBeEnabled())
    await user.click(screen.getByRole("button", { name: "Reset templates/work-item.md" }))
    await waitFor(() => {
      expect(screen.getByText(/Kept \.dev-rover\/templates\/work-item\.md: it is still referenced by plan\.templates\.custom/)).toBeInTheDocument()
    })
    const filesAfterKept = useConfigDraftStore.getState().templateFiles
    expect(filesAfterKept.some((file) => file.path === "templates/work-item.md" && file.content === null)).toBe(false)

    // Custom removal reports remaining references instead of scheduling a delete.
    const sidebar = screen.getByRole("complementary", { name: "Template inventory" })
    const otherButton = within(sidebar).getByRole("button", { name: /^other-notes / })
    await user.click(otherButton)
    await user.click(screen.getByRole("button", { name: "Delete other-notes.md" }))
    await waitFor(() => {
      expect(screen.getByText(/Kept \.dev-rover\/other-notes\.md: it is still referenced by plan\.templates\.story/)).toBeInTheDocument()
    })
    expect(useConfigDraftStore.getState().templateFiles.some((file) => file.path === "other-notes.md")).toBe(false)
  })

  it("removes an unreferenced custom template in the draft", async () => {
    const server = makeServer()
    const user = await openTemplates(server.fetchImpl)
    const sidebar = screen.getByRole("complementary", { name: "Template inventory" })
    await user.click(within(sidebar).getByRole("button", { name: /^other-notes / }))
    await user.click(screen.getByRole("button", { name: "Delete other-notes.md" }))
    await waitFor(() => {
      expect(useConfigDraftStore.getState().templateFiles).toEqual([{ path: "other-notes.md", content: null }])
    })
    expect(server.state.removeRequests).toEqual([{ path: "other-notes.md" }])
    expect(screen.getByText(/Scheduled deleting \.dev-rover\/other-notes\.md/)).toBeInTheDocument()
  })

  it("edits real assignment keys with reset and null semantics while preserving the required * fallback", async () => {
    const server = makeServer()
    const user = await openTemplates(server.fetchImpl)

    const fallback = screen.getByLabelText("Plan template for *")
    expect(fallback).toHaveValue("builtin:work-item")
    expect(screen.queryByRole("button", { name: "Reset plan template for *" })).not.toBeInTheDocument()
    expect(within(fallback).queryByRole("option", { name: /null/ })).not.toBeInTheDocument()

    const bug = screen.getByLabelText("Plan template for bug")
    await user.selectOptions(bug, "__null__")
    await waitFor(() => {
      expect(useConfigDraftStore.getState().edits).toContainEqual({ kind: "set", layer: "project", path: "plan.templates.bug", value: null })
    })
    await user.click(screen.getByRole("button", { name: "Reset plan template for bug" }))
    await waitFor(() => {
      expect(useConfigDraftStore.getState().edits.at(-1)).toEqual({ kind: "remove", layer: "project", path: "plan.templates.bug" })
    })

    await user.type(screen.getByLabelText("New work item type"), "story")
    await user.selectOptions(screen.getByLabelText("Template for new type"), "templates/existing.md")
    await user.click(screen.getByRole("button", { name: "Add type assignment" }))
    await waitFor(() => {
      expect(useConfigDraftStore.getState().edits).toContainEqual({ kind: "set", layer: "project", path: "plan.templates.story", value: "templates/existing.md" })
    })
    await waitFor(() => {
      expect(screen.getByLabelText("Plan template for story")).toHaveValue("templates/existing.md")
    })

    const exploreContainer = screen.getByLabelText("Explore container template")
    expect(exploreContainer).toHaveValue("builtin:initiative")
    await user.selectOptions(exploreContainer, "templates/existing.md")
    await waitFor(() => {
      expect(useConfigDraftStore.getState().edits).toContainEqual({ kind: "set", layer: "project", path: "explore.templates.container", value: "templates/existing.md" })
    })
    await user.click(screen.getByRole("button", { name: "Reset Explore container template" }))
    await waitFor(() => {
      expect(useConfigDraftStore.getState().edits.at(-1)).toEqual({ kind: "remove", layer: "project", path: "explore.templates.container" })
    })

    const exploreItem = screen.getByLabelText("Explore item template")
    expect(exploreItem).toHaveValue("builtin:draft")
    await user.selectOptions(exploreItem, "templates/existing.md")
    await waitFor(() => {
      expect(useConfigDraftStore.getState().edits).toContainEqual({ kind: "set", layer: "project", path: "explore.templates.item", value: "templates/existing.md" })
    })
    await user.click(screen.getByRole("button", { name: "Reset Explore item template" }))
    await waitFor(() => {
      expect(useConfigDraftStore.getState().edits.at(-1)).toEqual({ kind: "remove", layer: "project", path: "explore.templates.item" })
    })
    // The required fallback is never removed or nulled.
    const editPaths = useConfigDraftStore.getState().edits
    expect(editPaths.some((edit) => edit.path === "plan.templates.*" && (edit.kind === "remove" || edit.value === null))).toBe(false)
    expect(screen.getByLabelText("Plan template for *")).toHaveValue("builtin:work-item")
    expect(server.state.saveRequests).toHaveLength(0)
  })

  it("review lists config and template files with diffs and revisions, requires confirmation, saves both and reloads config and doctor", async () => {
    const server = makeServer()
    const user = await openTemplates(server.fetchImpl)
    await user.type(screen.getByLabelText("New template name"), "story")
    await user.click(screen.getByRole("button", { name: "Create template" }))
    const editor = await screen.findByLabelText("Template Markdown for templates/story.md")
    fireEvent.change(editor, { target: { value: VALID_TEMPLATE } })
    await user.selectOptions(screen.getByLabelText("Plan template for *"), "templates/story.md")
    await waitFor(() => expect(screen.getByRole("button", { name: "Review and save" })).toBeEnabled())

    const configGetsBefore = server.state.configGetCount
    await user.click(screen.getByRole("button", { name: "Review and save" }))
    const dialog = await screen.findByRole("dialog", { name: "Review and save configuration" })
    expect(within(dialog).getByLabelText("Changes to .dev-rover/config.jsonc")).toBeInTheDocument()
    const templateFileBlock = within(dialog).getByLabelText("Changes to .dev-rover/templates/story.md")
    expect(within(templateFileBlock).getByText("create")).toBeInTheDocument()
    expect(templateFileBlock.textContent).toMatch(/base: missing/)
    expect(templateFileBlock.textContent).toMatch(/new: [0-9a-f]{64}/)
    expect(within(templateFileBlock).getByLabelText("Diff of .dev-rover/templates/story.md").textContent).toMatch(/\+Whole item guidance\./)
    const saveButton = within(dialog).getByRole("button", { name: "Save changes" })
    expect(saveButton).toBeDisabled()
    const confirm = within(dialog).getByRole("checkbox", { name: /I reviewed the affected files/ })
    await user.click(confirm)
    expect(saveButton).toBeEnabled()
    await user.click(saveButton)
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument())

    expect(server.state.saveRequests).toHaveLength(1)
    const savedRequest = server.state.saveRequests[0]!
    expect(savedRequest.templateFiles).toEqual([{ path: "templates/story.md", content: VALID_TEMPLATE, create: true }])
    expect(savedRequest.edits).toContainEqual({ kind: "set", layer: "project", path: "plan.templates.*", value: "templates/story.md" })
    expect(savedRequest.expectedRevisions.project).toBe(hashText("initial-config"))
    expect(savedRequest.expectedRevisions.templates).toEqual({ ".dev-rover/templates/story.md": null })
    expect(server.state.diskTemplates["templates/story.md"]).toBe(VALID_TEMPLATE)
    await waitFor(() => expect(server.state.configGetCount).toBeGreaterThan(configGetsBefore))
    expect(await screen.findByText("Doctor findings after the last save")).toBeInTheDocument()
    expect(screen.getByText(/Review tracker state mapping\./)).toBeInTheDocument()
    expect(useConfigDraftStore.getState().edits).toEqual([])
    expect(useConfigDraftStore.getState().templateFiles).toEqual([])
  })

  it("keeps the draft on a 409 conflict naming the changed template file, reloads latest files and requires reconfirmation to reapply", async () => {
    const server = makeServer({
      persistedEdits: [{ kind: "set", layer: "project", path: "plan.templates.story", value: "templates/story.md" }],
      diskTemplates: { "templates/story.md": VALID_TEMPLATE },
    })
    const user = await openTemplates(server.fetchImpl)
    const sidebar = screen.getByRole("complementary", { name: "Template inventory" })
    await user.click(within(sidebar).getByRole("button", { name: /^story / }))
    const editor = await screen.findByLabelText("Template Markdown for templates/story.md")
    fireEvent.change(editor, { target: { value: `${VALID_TEMPLATE}\nDraft extra guidance.` } })
    await waitFor(() => expect(screen.getByRole("button", { name: "Review and save" })).toBeEnabled())

    await user.click(screen.getByRole("button", { name: "Review and save" }))
    const dialog = await screen.findByRole("dialog", { name: "Review and save configuration" })
    await user.click(within(dialog).getByRole("checkbox", { name: /I reviewed the affected files/ }))
    // Simulate an external edit after the preview was taken.
    const external = `${VALID_TEMPLATE}\nExternal edit.\n`
    server.state.diskTemplates["templates/story.md"] = external
    server.state.templateRevisions["templates/story.md"] = hashText(external)
    await user.click(within(dialog).getByRole("button", { name: "Save changes" }))

    await waitFor(() => {
      expect(within(dialog).getByText("Configuration changed on disk")).toBeInTheDocument()
      expect(within(dialog).getAllByText(".dev-rover/templates/story.md").length).toBeGreaterThan(0)
    })
    expect(useConfigDraftStore.getState().templateFiles).toHaveLength(1)
    expect(useConfigDraftStore.getState().templateFiles[0]?.content).toMatch(/Draft extra guidance\./)
    expect(useConfigDraftStore.getState().edits).toEqual([])
    expect(server.state.diskTemplates["templates/story.md"]).toBe(external)

    await user.click(within(dialog).getByRole("button", { name: "Reload latest files" }))
    await waitFor(() => expect(useConfigDraftStore.getState().reapplyNotice).toBe(true))
    expect(useConfigDraftStore.getState().templateFiles).toHaveLength(1)
    const confirm = within(dialog).getByRole("checkbox", { name: /I reviewed the affected files/ })
    await waitFor(() => expect(confirm).toBeEnabled())
    expect(confirm).not.toBeChecked()
    expect(within(dialog).getByRole("button", { name: "Save changes" })).toBeDisabled()
    await user.click(confirm)
    await user.click(within(dialog).getByRole("button", { name: "Save changes" }))
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument())
    expect(server.state.saveRequests).toHaveLength(2)
    const second = server.state.saveRequests[1]!
    expect(second.expectedRevisions.templates?.[".dev-rover/templates/story.md"]).toBe(hashText(external))
    expect(server.state.diskTemplates["templates/story.md"]).toBe(`${VALID_TEMPLATE}\nDraft extra guidance.`)
  })

  it("carries Work items template edits into All settings for preview, undo/redo, review and save", async () => {
    const server = makeServer()
    const user = await openTemplates(server.fetchImpl)
    await user.type(screen.getByLabelText("New template name"), "story")
    await user.click(screen.getByRole("button", { name: "Create template" }))
    const editor = await screen.findByLabelText("Template Markdown for templates/story.md")
    fireEvent.change(editor, { target: { value: VALID_TEMPLATE } })
    await waitFor(() => {
      expect(useConfigDraftStore.getState().templateFiles).toEqual([{ path: "templates/story.md", content: VALID_TEMPLATE, create: true }])
    })

    const nav = screen.getByRole("navigation", { name: "Main navigation" })
    await user.click(within(nav).getByRole("button", { name: "All settings" }))
    await screen.findByRole("toolbar", { name: "Configuration draft" })
    await waitFor(() => {
      const last = server.state.previewRequests.at(-1)
      expect(last?.templateFiles).toEqual([{ path: "templates/story.md", content: VALID_TEMPLATE, create: true }])
    })
    const toolbar = screen.getByRole("toolbar", { name: "Configuration draft" })
    const undo = within(toolbar).getByRole("button", { name: "Undo" })
    const redo = within(toolbar).getByRole("button", { name: "Redo" })
    expect(undo).toBeEnabled()
    await user.click(undo)
    expect(useConfigDraftStore.getState().templateFiles).toEqual([])
    expect(redo).toBeEnabled()
    await user.click(redo)
    expect(useConfigDraftStore.getState().templateFiles).toHaveLength(1)

    await waitFor(() => expect(screen.getByRole("button", { name: "Review and save" })).toBeEnabled())
    await user.click(screen.getByRole("button", { name: "Review and save" }))
    const dialog = await screen.findByRole("dialog", { name: "Review and save configuration" })
    expect(within(dialog).getByLabelText("Changes to .dev-rover/templates/story.md")).toBeInTheDocument()
    expect(within(dialog).getByLabelText("Diff of .dev-rover/templates/story.md").textContent).toMatch(/\+Whole item guidance\./)
    await user.click(within(dialog).getByRole("checkbox", { name: /I reviewed the affected files/ }))
    await user.click(within(dialog).getByRole("button", { name: "Save changes" }))
    await waitFor(() => expect(server.state.saveRequests).toHaveLength(1))
    expect(server.state.saveRequests[0]?.templateFiles).toEqual([{ path: "templates/story.md", content: VALID_TEMPLATE, create: true }])
    expect(useConfigDraftStore.getState().templateFiles).toEqual([])
  })
})
