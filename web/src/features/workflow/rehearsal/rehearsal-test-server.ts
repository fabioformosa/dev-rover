import { buildRehearsalCatalog, buildRehearsalSimulation } from "../../../../../src/application/rehearsal/catalog.ts"
import { defaults } from "../../../../../src/config/defaults.ts"
import type {
  ConfigContext,
  ConfigLayer,
  ConfigPreviewResponse,
  ConfigPropertyEdit,
  RehearsalDraftIssue,
  RehearsalFixtureId,
  RehearsalSimulateBlocked,
  RehearsalSimulateRequest,
  WorkflowLoop,
  WorkflowModel,
  WorkflowResponse,
  WorkflowStep,
  WorkflowTab,
} from "../../../../../src/ui/contracts/index.ts"
import type { FetchLike } from "../../../api.ts"

export interface RecordedRequest {
  readonly kind: "catalog" | "simulate" | "workflow" | "workflow-preview" | "save" | "other"
  readonly url: string
  readonly method: string
  readonly body?: unknown
  readonly signal?: AbortSignal
}

export interface RehearsalTestServer {
  readonly fetchImpl: FetchLike
  readonly projectId: string
  readonly rehearsalRequests: RecordedRequest[]
  readonly workflowRequests: RecordedRequest[]
  readonly saveRequests: RecordedRequest[]
  readonly unexpected: RecordedRequest[]
  readonly calls: string[]
  readonly held: RecordedRequest[]
  release(): void
}

type HoldKind = "all" | "catalog" | "simulate"

function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T
}

function splitPath(path: string): string[] {
  return path.split(".")
}

function setPath(target: Record<string, unknown>, path: string, value: unknown): void {
  const parts = splitPath(path)
  let current: Record<string, unknown> = target
  for (let index = 0; index < parts.length - 1; index++) {
    const key = parts[index]!
    const next = current[key]
    if (!next || typeof next !== "object" || Array.isArray(next)) current[key] = {}
    current = current[key] as Record<string, unknown>
  }
  current[parts.at(-1)!] = value
}

function removePath(target: Record<string, unknown>, path: string): void {
  const parts = splitPath(path)
  let current: Record<string, unknown> | undefined = target
  for (let index = 0; index < parts.length - 1; index++) {
    const next = current?.[parts[index]!]
    if (!next || typeof next !== "object" || Array.isArray(next)) return
    current = next as Record<string, unknown>
  }
  delete current?.[parts.at(-1)!]
}

/** Applies candidate-draft edits in memory exactly like the config service (never on disk). */
export function effectiveFromEdits(edits: readonly ConfigPropertyEdit[]): Record<string, unknown> {
  const effective = clone(defaults())
  for (const edit of edits) {
    if (edit.kind === "set") setPath(effective, edit.path, edit.value)
    else removePath(effective, edit.path)
  }
  return effective
}

/** Mirrors src/config/workflow.ts so an invalid candidate draft blocks rehearsal with property issues. */
export function draftIssues(effective: Record<string, unknown>): RehearsalDraftIssue[] {
  const issues: RehearsalDraftIssue[] = []
  const vcs = effective["vcs"] as { push_branch?: unknown; merge?: { mode?: unknown } } | undefined
  const ci = effective["ci"] as { adapter?: unknown } | undefined
  const run = effective["run"] as { ci?: { run_on?: unknown }; max_dev_turns?: unknown; max_check_fixes?: unknown } | undefined
  const forge = effective["forge"] as { adapter?: unknown } | undefined
  const runOn = Array.isArray(run?.ci?.run_on) ? run.ci.run_on : []
  if (vcs?.merge?.mode === "pull-request" && vcs?.push_branch === false) {
    issues.push({ source: ".dev-rover/config.jsonc", path: "vcs.push_branch", message: "pull requests require vcs.push_branch: true" })
  }
  if (ci?.adapter !== "none" && runOn.includes("branch") && vcs?.push_branch === false) {
    issues.push({ source: ".dev-rover/config.jsonc", path: "vcs.push_branch", message: "branch CI requires vcs.push_branch: true; set policy.ci.run_on to [\"main\"] for a local-only branch" })
  }
  if (vcs?.merge?.mode === "pull-request" && forge?.adapter === "none") {
    issues.push({ source: ".dev-rover/config.jsonc", path: "forge.adapter", message: "pull-request mode requires a PR-capable forge adapter (for GitHub, set forge.adapter to \"github\")" })
  }
  if (typeof run?.max_dev_turns === "number" && run.max_dev_turns < 1) {
    issues.push({ source: ".dev-rover/config.jsonc", path: "run.max_dev_turns", message: "run.max_dev_turns must be at least 1" })
  }
  if (typeof run?.max_check_fixes === "number" && run.max_check_fixes < 0) {
    issues.push({ source: ".dev-rover/config.jsonc", path: "run.max_check_fixes", message: "run.max_check_fixes must be 0 or more" })
  }
  return issues
}

const BASE_REV = "a".repeat(64)

export function revisionFor(edits: readonly ConfigPropertyEdit[]): string {
  if (edits.length === 0) return BASE_REV
  const seed = JSON.stringify(edits)
  let hash = 0
  for (let index = 0; index < seed.length; index++) hash = (hash * 31 + seed.charCodeAt(index)) >>> 0
  return hash.toString(16).padStart(8, "0").repeat(8).slice(0, 64)
}

const CONTEXT: ConfigContext = {
  kind: "single",
  repository: { name: "fixture-repo", selected: true },
  repositories: [{ name: "fixture-repo" }],
  repositoryPending: false,
}

const LAYERS: ConfigLayer[] = [
  { id: "project", label: "Project", source: ".dev-rover/config.jsonc", kind: "config", present: true },
]

function step(id: string, lane: string, label: string, summary: string): WorkflowStep {
  return {
    id,
    lane,
    label,
    summary,
    description: `${label} description`,
    state: "on",
    keys: [],
    configured: true,
    source: "configuration",
  }
}

function loop(id: WorkflowLoop["kind"], from: string, to: string, label: string): WorkflowLoop {
  return { id, from, to, kind: id, label, active: true }
}

function runTab(): WorkflowTab {
  return {
    id: "run",
    label: "Run",
    command: "/dev-rover run",
    description: "The run workflow.",
    lanes: [
      { id: "task", label: "Task branch · own worktree", description: "Task work." },
      { id: "main", label: "Target branch · main", description: "Main work." },
    ],
    steps: [
      step("branch", "task", "Create branch & worktree", "Creates the task branch."),
      step("develop", "task", "Develop", "Development turns."),
      step("checks", "task", "Local checks", "Runs local checks."),
      step("review", "task", "Independent reviewers", "Runs reviewers."),
      step("push", "task", "Push branch", "Publishes the task branch."),
      step("branch-ci", "task", "Branch CI", "Watches branch CI."),
      step("checkpoint", "main", "Human checkpoint", "Asks a human."),
      step("merge", "main", "Merge", "Merges into target."),
      step("target-push", "main", "Push target branch", "Pushes target."),
      step("target-ci", "main", "Target CI", "Watches target CI."),
      step("release", "main", "Release", "Releases release legs."),
      step("cleanup", "main", "Clean up", "Cleans up."),
    ],
    loops: [
      loop("checks", "checks", "develop", "Failed local checks return to development"),
      loop("review", "review", "develop", "Reviewer findings return to development"),
      loop("branch-ci", "branch-ci", "develop", "Branch CI failure returns to development"),
      loop("target-ci", "target-ci", "develop", "Target CI recovery returns to a ci-fixer"),
    ],
  }
}

/** Minimal but schema-valid WorkflowResponse for the Workflow screen, computed from the candidate draft. */
export function buildWorkflowResponse(edits: readonly ConfigPropertyEdit[]): WorkflowResponse {
  const effective = effectiveFromEdits(edits)
  const issues = draftIssues(effective).map((issue) => ({ source: issue.source, path: issue.path, message: issue.message }))
  const valid = issues.length === 0
  const revision = revisionFor(edits)
  const preview: ConfigPreviewResponse = {
    status: "ok",
    context: CONTEXT,
    layers: LAYERS,
    properties: [],
    warnings: [],
    valid,
    issues,
    revisions: { project: revision, hub: null, repo: null, gitignore: null },
    affectedFiles: edits.length === 0 ? [] : [{
      layer: "project",
      source: ".dev-rover/config.jsonc",
      operation: "update",
      editable: true,
      previousRevision: BASE_REV,
      revision,
      diff: "--- .dev-rover/config.jsonc\n+++ .dev-rover/config.jsonc\n",
    }],
    sensitiveChanges: [],
  }
  const model: WorkflowModel = {
    status: "ok",
    context: CONTEXT,
    validation: { valid, issues },
    tabs: valid ? [runTab()] : [],
    provenance: [],
    lensCounts: { explicit: 0, inherited: 0, detected: 0, default: 0 },
    creation: { available: false, shapes: [] },
    unavailable: [],
  }
  return { model, preview }
}

function jsonResponse(body: unknown, status = 200): Response {
  const payload = JSON.stringify(body)
  return { ok: status >= 200 && status < 300, status, json: async () => JSON.parse(payload) as unknown } as Response
}

function parseBody(init?: RequestInit): unknown {
  return typeof init?.body === "string" ? JSON.parse(init.body) as unknown : undefined
}

interface MockServerState {
  readonly projectId: string
  readonly rehearsalRequests: RecordedRequest[]
  readonly workflowRequests: RecordedRequest[]
  readonly saveRequests: RecordedRequest[]
  readonly unexpected: RecordedRequest[]
  readonly calls: string[]
  readonly held: RecordedRequest[]
  readonly heldResolvers: Array<() => void>
  hold: HoldKind | undefined
}

function recordedRequest(
  kind: RecordedRequest["kind"],
  url: string,
  method: string,
  body: unknown,
  signal: AbortSignal | undefined,
): RecordedRequest {
  const base: { kind: RecordedRequest["kind"]; url: string; method: string; body?: unknown; signal?: AbortSignal } = { kind, url, method }
  if (body !== undefined) base.body = body
  if (signal !== undefined) base.signal = signal
  return base
}

function editsOf(body: unknown): readonly ConfigPropertyEdit[] {
  const edits = (body as { edits?: ConfigPropertyEdit[] } | undefined)?.edits
  return edits ?? []
}

async function maybeHold(state: MockServerState, request: RecordedRequest, kind: "catalog" | "simulate", payload: unknown): Promise<Response> {
  if (state.hold !== "all" && state.hold !== kind) return jsonResponse(payload)
  state.held.push(request)
  return await new Promise<Response>((resolve, reject) => {
    const signal = request.signal
    if (signal?.aborted) {
      reject(new DOMException("Aborted", "AbortError"))
      return
    }
    signal?.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")), { once: true })
    state.heldResolvers.push(() => resolve(jsonResponse(payload)))
  })
}

function catalogPayload(body: unknown) {
  const edits = editsOf(body)
  const fixtureId = (body as { fixtureId?: RehearsalFixtureId } | undefined)?.fixtureId
  const effective = effectiveFromEdits(edits)
  const issues = draftIssues(effective)
  const selectedFixture = fixtureId ? { selectedFixtureId: fixtureId } : {}
  if (issues.length > 0) return buildRehearsalCatalog({ effective: undefined, valid: false, issues, ...selectedFixture })
  return buildRehearsalCatalog({ effective, valid: true, issues: [], ...selectedFixture })
}

function simulatePayload(body: unknown) {
  const effective = effectiveFromEdits(editsOf(body))
  const issues = draftIssues(effective)
  const simulateBody = body as RehearsalSimulateRequest
  if (issues.length === 0) return buildRehearsalSimulation({ effective, valid: true, issues: [], request: simulateBody })
  const blocked: RehearsalSimulateBlocked = {
    status: "blocked",
    reason: "invalid-draft",
    fixtureId: simulateBody.fixtureId,
    scenarioId: simulateBody.scenarioId,
    issues,
    blockers: [],
  }
  return blocked
}

async function handleCatalogRoute(state: MockServerState, url: string, method: string, body: unknown, signal: AbortSignal | undefined): Promise<Response> {
  const request = recordedRequest("catalog", url, method, body, signal)
  state.rehearsalRequests.push(request)
  return maybeHold(state, request, "catalog", catalogPayload(body))
}

async function handleSimulateRoute(state: MockServerState, url: string, method: string, body: unknown, signal: AbortSignal | undefined): Promise<Response> {
  const request = recordedRequest("simulate", url, method, body, signal)
  state.rehearsalRequests.push(request)
  return maybeHold(state, request, "simulate", simulatePayload(body))
}

function handleWorkflowRoute(state: MockServerState, url: string, method: string, body: unknown, signal: AbortSignal | undefined): Response {
  if (url.split("?")[0] === `/api/projects/${state.projectId}/workflow/preview`) {
    state.workflowRequests.push(recordedRequest("workflow-preview", url, method, body, signal))
    return jsonResponse(buildWorkflowResponse(editsOf(body)))
  }
  state.workflowRequests.push(recordedRequest("workflow", url, method, undefined, signal))
  return jsonResponse(buildWorkflowResponse([]))
}

async function handleRequest(state: MockServerState, url: string, init?: RequestInit): Promise<Response> {
  state.calls.push(url)
  const method = init?.method ?? "GET"
  const body = parseBody(init)
  const signal = init?.signal ?? undefined
  const path = url.split("?")[0]!
  if (path === `/api/projects/${state.projectId}/rehearsal/catalog`) return handleCatalogRoute(state, url, method, body, signal)
  if (path === `/api/projects/${state.projectId}/rehearsal/simulate`) return handleSimulateRoute(state, url, method, body, signal)
  if (path.startsWith(`/api/projects/${state.projectId}/workflow`)) return handleWorkflowRoute(state, url, method, body, signal)
  if (path === `/api/projects/${state.projectId}/config/save`) {
    state.saveRequests.push(recordedRequest("save", url, method, body, signal))
    return jsonResponse({ error: { code: "UNEXPECTED_SAVE", message: "Rehearsal must never save." } }, 500)
  }
  state.unexpected.push(recordedRequest("other", url, method, body, signal))
  return jsonResponse({ error: { code: "NOT_FOUND", message: "Not found." } }, 404)
}

/**
 * In-memory local-server double for rehearsal and workflow endpoints. It reuses the real pure
 * rehearsal catalog/simulator builders and records every call so tests can prove the frontend
 * never saves the draft, calls the tracker or reaches external services.
 */
export function makeRehearsalTestServer(options: { projectId?: string; hold?: HoldKind } = {}): RehearsalTestServer {
  const projectId = options.projectId ?? "p_single"
  const state: MockServerState = {
    projectId,
    rehearsalRequests: [],
    workflowRequests: [],
    saveRequests: [],
    unexpected: [],
    calls: [],
    held: [],
    heldResolvers: [],
    hold: options.hold,
  }
  const fetchImpl: FetchLike = (url, init) => handleRequest(state, url, init)
  return {
    fetchImpl,
    projectId,
    rehearsalRequests: state.rehearsalRequests,
    workflowRequests: state.workflowRequests,
    saveRequests: state.saveRequests,
    unexpected: state.unexpected,
    calls: state.calls,
    held: state.held,
    release() {
      state.hold = undefined
      for (const resolve of state.heldResolvers.splice(0)) resolve()
    },
  }
}
