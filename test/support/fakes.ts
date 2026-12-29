import { cpSync, existsSync, mkdirSync } from "node:fs"
import path from "node:path"
import { resolveWorktreeChecks, type CheckConfig, type DevRoverConfig } from "../../src/config/index.ts"
import { defaults } from "../../src/config/defaults.ts"
import type { CheckReadiness } from "../../src/engine/check-readiness.ts"
import type { EngineDeps } from "../../src/engine/engine.ts"
import type { ExploreDeps } from "../../src/engine/explore.ts"
import type { PlanDeps } from "../../src/engine/plan.ts"
import type {
  CheckResult, ChecksPort, CiPort, CiResult, CiRun, Commit, CreateInput, Finding, GateAction, GatePort, GitPort, Marker, MarkerComment, MergeResult,
  PlanEvent, Publication, PushResult, ReleaseInput, ReleasePort, RepoRef, RouteDecision, RouteRequest, RouterPort, RunEvent, RunState, SessionRecord, StorePort, Task,
  TrackerPort, WorkerInput, WorkerPort, WorkerRole, Workspace, PullCheckout, PullRecord, WorktreeHookPort,
} from "../../src/engine/types.ts"
import { DEFAULT_REPO, HookRejected } from "../../src/engine/types.ts"
import { acceptanceCriteria, loadTemplate, loadTemplates, type DescriptionFormat } from "../../src/template/index.ts"
import { tempDir } from "./temp.ts"

const WORK_ITEM = loadTemplate("builtin:work-item", ".")

/** Shared, ordered record of side effects across all fakes. */
export type Journal = string[]

export function testConfig(edit: (config: DevRoverConfig) => void = () => {}): DevRoverConfig {
  const config = defaults() as unknown as DevRoverConfig
  config.tracker.adapter = "fake"
  config.tracker.states = { draft: "Draft", ready: "Ready", in_progress: "In Progress", in_review: "In Review", done: "Done" }
  config.ci.adapter = "fake"
  // Existing scenarios exercise the explicit main-only workflow unless they opt in to branch CI.
  config.run.ci.run_on = ["main"]
  config.vcs.main_branch = "main"
  config.checks = [{ id: "test", run: "npm test" }]
  // The model of the session for every role: the tests of the drive modes map their own.
  config.drive_mode.default = "manual"
  edit(config)
  return config
}

export function testTask(edit: Partial<Task> = {}): Task {
  return {
    id: "ABC-1",
    title: "Export invoices as CSV",
    status: "Ready",
    description: "Users need a CSV export of the invoice list.",
    acceptanceCriteria: ["The invoice list has an Export CSV button", "The file contains one row per invoice"],
    ...edit,
  }
}

/** An in-memory tracker holding several work items. Share one between harnesses to play another machine. */
export class FakeTracker implements TrackerPort {
  /** The format the fake writes and reads: unset keeps the Markdown behavior of a coded adapter. */
  descriptionFormat?: DescriptionFormat
  items = new Map<string, Task>()
  /** Marker comments per work item, including those that were there before the test acted. */
  log = new Map<string, MarkerComment[]>()
  /** Comments written during the test, in order. */
  comments: Array<{ id: string; marker: Marker; body: string; data?: Record<string, unknown> }> = []
  transitions: string[] = []
  moves: Array<{ id: string; state: string }> = []
  created: Array<CreateInput & { id: string }> = []
  /** Warnings returned by the next `create` calls, in order. */
  createWarnings: string[][] = []
  updates: Array<{ id: string; title: string; description: string; parent?: string }> = []
  links: Array<[string, string]> = []
  journal: Journal
  private next = 0

  constructor(tasks: Task | Task[], journal: Journal, options: { planned?: boolean; descriptionFormat?: DescriptionFormat } = {}) {
    this.journal = journal
    if (options.descriptionFormat) this.descriptionFormat = options.descriptionFormat
    for (const task of [tasks].flat()) {
      this.items.set(task.id, structuredClone(task))
      if (options.planned ?? true) this.log.set(task.id, [{ marker: "Planned", body: "**[dev-rover] Planned**" }])
    }
  }

  async fetch(id: string): Promise<Task> {
    const task = this.items.get(id)
    if (!task) throw new Error(`no task ${id}`)
    return structuredClone(task)
  }

  async children(id: string): Promise<Task[]> {
    return [...this.items.values()].filter((task) => task.parent === id).map((task) => structuredClone(task))
  }

  async create(input: CreateInput): Promise<{ id: string; status: string; url?: string; warnings?: string[] }> {
    const id = `NEW-${++this.next}`
    this.created.push({ id, ...input })
    this.items.set(id, { id, title: input.title, status: "Backlog", description: input.description, acceptanceCriteria: [], ...(input.type ? { type: input.type } : {}), ...(input.parent ? { parent: input.parent } : {}) })
    this.journal.push(`create:${id}`)
    const warnings = this.createWarnings.shift() ?? []
    return { id, status: "Backlog", url: `https://tracker.test/${id}`, ...(warnings.length > 0 ? { warnings } : {}) }
  }

  async update(id: string, input: { title: string; description: string; parent?: string }): Promise<void> {
    const task = this.items.get(id)!
    this.updates.push({ id, ...input })
    task.title = input.title
    task.description = input.description
    // Like a real adapter: the criteria are read back from the description's section.
    const criteria = acceptanceCriteria(WORK_ITEM, input.description, this.descriptionFormat)
    if (criteria.length > 0) task.acceptanceCriteria = criteria
    if (input.parent) task.parent = input.parent
    this.journal.push(`update:${id}`)
  }

  async link(from: string, to: string): Promise<void> {
    this.links.push([from, to])
    const target = this.items.get(to)!
    target.blockedBy = [...(target.blockedBy ?? []), from]
    this.journal.push(`link:${from}>${to}`)
  }

  async transition(id: string, state: string): Promise<void> {
    this.transitions.push(state)
    this.moves.push({ id, state })
    this.items.get(id)!.status = state
    this.journal.push(`transition:${state}`)
  }

  async comment(id: string, marker: Marker, body: string, data?: Record<string, unknown>): Promise<{ url?: string }> {
    const entry = { marker, body, ...(data ? { data: structuredClone(data) } : {}) }
    this.log.set(id, [...(this.log.get(id) ?? []), entry])
    this.comments.push({ id, ...entry })
    this.journal.push(`comment:${marker}`)
    return { url: `https://tracker.test/${id}#comment-${this.comments.length}` }
  }

  async markers(id: string): Promise<MarkerComment[]> {
    return structuredClone(this.log.get(id) ?? [])
  }

  /** Markers written during the test, in order. */
  written(): Marker[] {
    return this.comments.map((c) => c.marker)
  }
}

export class FakeGit implements GitPort {
  workspaces = 0
  created: string[] = []
  /** The target branch each workspace was created with, by repository. */
  mainBranches: Record<string, string> = {}
  /** The target branch each merge was prepared against, by repository. */
  mergeBranches: Record<string, string> = {}
  /** Default branches by repository; unlisted ones answer "main". */
  defaultBranches: Record<string, string> = {}
  /** Repositories whose default branch cannot be read. */
  unreadableDefaultBranches: string[] = []
  /** Repositories whose worktree cannot be created: the run stops during setup. */
  failWorkspace: string[] = []
  restored: Workspace[] = []
  published = 0
  diffText = ""
  /** Diffs that differ by base: the alignment delta reads another commit than the integrity guard. */
  diffTexts: Record<string, string> = {}
  /** Answers consumed in order by `diff`, for a test that plays different content over time. */
  diffQueue: Array<string | Error> = []
  /** Every diff read, with the base it was asked for: a review delta must start at the remembered head. */
  diffQueries: Array<{ repo: string; from: string }> = []
  /** Diffs that fail, keyed by their `fromSha`: the review delta cannot be read. */
  diffErrors: Record<string, string> = {}
  merges: MergeResult[] = []
  pushes: string[] = []
  /** Every successful push with its repository, in order. */
  pushLog: Array<{ repo: string; sha: string }> = []
  cleanups: string[][] = []
  cleaned: string[] = []
  mergeQueue: MergeResult[] = []
  pushQueue: PushResult[] = []
  private sha = 0
  private readonly journal: Journal
  private readonly workspaceRoot: string | undefined
  constructor(journal: Journal, options: { workspaceRoot?: string } = {}) {
    this.journal = journal
    this.workspaceRoot = options.workspaceRoot
  }

  async defaultBranch(repo: string): Promise<string> {
    if (this.unreadableDefaultBranches.includes(repo)) throw new Error(`git ls-remote failed: ${repo} names no default branch`)
    return this.defaultBranches[repo] ?? "main"
  }

  async createWorkspace(input: { taskId: string; repo: string; branch: string; mainBranch: string }): Promise<Workspace> {
    if (this.failWorkspace.includes(input.repo)) throw new Error(`git worktree failed: ${input.repo} is locked`)
    this.workspaces++
    this.created.push(input.repo)
    this.mainBranches[input.repo] = input.mainBranch
    this.journal.push("workspace")
    let workspacePath: string
    if (this.workspaceRoot) {
      const folder = input.repo === "." ? "app" : input.repo
      workspacePath = path.join(this.workspaceRoot, input.taskId, folder)
      mkdirSync(workspacePath, { recursive: true })
    } else {
      workspacePath = input.repo === "." ? `/worktrees/${input.taskId}` : `/worktrees/${input.taskId}/${input.repo}`
    }
    return { repo: input.repo, path: workspacePath, branch: input.branch, baseSha: "base0" }
  }

  async restoreWorkspace(workspace: Workspace): Promise<Workspace> {
    this.restored.push(workspace)
    this.journal.push("restore")
    if (!this.workspaceRoot) return { ...workspace, path: `/other-machine${workspace.path}` }
    const restored = path.join(this.workspaceRoot, "restored", path.basename(workspace.path))
    // The restored worktree holds the branch content of the original, including its check file.
    if (existsSync(workspace.path)) cpSync(workspace.path, restored, { recursive: true })
    else mkdirSync(restored, { recursive: true })
    return { ...workspace, path: restored }
  }

  /** Each entry refuses one publish of the task branch, as a pre-push hook does, with that output. */
  publishRefusals: string[] = []

  async publish(): Promise<string> {
    const refusal = this.publishRefusals.shift()
    if (refusal !== undefined) {
      this.journal.push("publish:hook")
      throw new HookRejected(refusal)
    }
    this.published++
    return "task1"
  }

  async diff(workspace: Workspace, fromSha: string): Promise<string> {
    this.diffQueries.push({ repo: workspace.repo, from: fromSha })
    const queued = this.diffQueue.shift()
    if (queued instanceof Error) throw queued
    if (queued !== undefined) return queued
    const error = this.diffErrors[fromSha]
    if (error !== undefined) throw new Error(error)
    return this.diffTexts[fromSha] ?? this.diffText
  }

  /** The head each repository reports; defaults to the commit its workspace started from. */
  heads: Record<string, string> = {}

  async head(workspace: Workspace): Promise<string> {
    return this.heads[workspace.repo] ?? workspace.baseSha
  }

  async merge(workspace: Workspace, mainBranch: string): Promise<MergeResult> {
    this.mergeBranches[workspace.repo] = mainBranch
    const result = this.mergeQueue.shift() ?? { kind: "fast-forward", sha: `merged${++this.sha}` }
    // A merge commit brings main's changes in: the content the checks see changes and HEAD moves.
    if (result.kind === "merge-commit") {
      this.trees[workspace.repo] = `tree-${result.sha}`
      this.heads[workspace.repo] = result.sha
    }
    this.merges.push(result)
    this.journal.push(`merge:${result.kind}`)
    return result
  }

  async push(workspace: Workspace, sha: string): Promise<PushResult> {
    const result = this.pushQueue.shift() ?? { ok: true }
    if (result.ok) {
      this.pushes.push(sha)
      this.pushLog.push({ repo: workspace.repo, sha })
    }
    this.journal.push(`push:${result.ok ? "ok" : result.reason}`)
    return result
  }

  async cleanup(workspace: Workspace, what: string[]): Promise<void> {
    this.cleanups.push(what)
    this.cleaned.push(workspace.repo)
    this.journal.push("cleanup")
  }

  /** The content fingerprint of each repository; a test changes it to play an edit. */
  trees: Record<string, string> = {}

  async fingerprint(workspace: Workspace): Promise<string> {
    return this.trees[workspace.repo] ?? "tree0"
  }

  /** Every log() question, and what it answers: one commit per question unless told otherwise. */
  logQueries: Array<{ repo: string; to: string; from?: string }> = []
  logAnswers: Array<Commit[] | Error> = []

  async log(workspace: Workspace, to: string, from?: string): Promise<Commit[]> {
    this.logQueries.push({ repo: workspace.repo, to, ...(from ? { from } : {}) })
    const answer = this.logAnswers.shift() ?? [{ sha: to, subject: `change of ${workspace.repo}` }]
    if (answer instanceof Error) throw answer
    return answer
  }

  /** Files of the task branches by repository and path, as commitFile left them. */
  files: Record<string, Record<string, string>> = {}
  commits: Array<{ repo: string; file: string; message: string }> = []

  /** Every pull-request checkout opened, in order. */
  pullCheckouts: Array<{ number: number; repo: string; mainBranch: string; headSha: string; headRef: string; fork: boolean }> = []
  /** Every pull-request worktree removed, in order. */
  released: Workspace[] = []
  /** The next fetchPull refuses with this message. */
  pullFailure: string | undefined
  /** Commits the pull-request worktree contains; anything else was dropped by a force-push. */
  reachable: string[] = []

  async fetchPull(input: { number: number; repo: string; mainBranch: string; headSha: string; headRef: string; fork: boolean }): Promise<PullCheckout> {
    if (this.pullFailure !== undefined) throw new Error(this.pullFailure)
    this.pullCheckouts.push(input)
    this.journal.push(`pull:${input.number}`)
    const repo = input.repo === "." ? "repo" : input.repo
    return {
      workspace: { repo: input.repo, path: `/worktrees/pr-${input.number}/${repo}`, branch: `pull/${input.number}/head`, baseSha: "base0" },
      refs: [`refs/dev-rover/pulls/${input.number}/pull`],
    }
  }

  async releasePull(checkout: PullCheckout): Promise<void> {
    this.released.push(checkout.workspace)
    this.journal.push(`release:${checkout.workspace.path}`)
  }

  async contains(_workspace: Workspace, sha: string): Promise<boolean> {
    return this.reachable.includes(sha)
  }

  /** The target tip each pull request was opened on, by repository; "base0" when unlisted. */
  remoteTips: Record<string, string> = {}
  remoteTipCalls: Array<{ repo: string; branch: string }> = []

  async remoteTip(repo: string, branch: string): Promise<string> {
    this.remoteTipCalls.push({ repo, branch })
    return this.remoteTips[repo] ?? "base0"
  }

  /** Each entry answers one integrated-commit resolution; an Error refuses it, as an ambiguous landing does. */
  integrated: Array<string | Error> = []
  integratedCalls: Array<{ repo: string; mainBranch: string; baseSha: string; headSha: string }> = []

  async integratedCommit(input: { repo: string; mainBranch: string; baseSha: string; headSha: string }): Promise<string> {
    this.integratedCalls.push(input)
    const next = this.integrated.shift()
    if (next instanceof Error) throw next
    return next ?? input.headSha
  }

  async commitFile(workspace: Workspace, file: string, update: (current: string | undefined) => string, message: string): Promise<void> {
    const files = (this.files[workspace.repo] ??= {})
    const next = update(files[file])
    if (next === files[file]) return
    files[file] = next
    this.commits.push({ repo: workspace.repo, file, message })
    this.journal.push(`commit:${file}`)
  }
}


export class FakeChecks implements ChecksPort {
  calls = 0
  /** Each entry answers one run; ids listed are failing. Afterwards everything passes. */
  failing: string[][] = []
  /** Checks killed at their ceiling, by id. */
  timedOut: string[] = []
  /** The ceiling of a timed-out check, in milliseconds. */
  timeoutMs: number | undefined
  /** How long each check took, when a test plays the clock; omitted by default. */
  durationMs: number | undefined
  /** The per-check ceilings the engine resolved, one entry per run. */
  timeouts: Array<Readonly<Record<string, number>> | undefined> = []
  private readonly journal: Journal
  constructor(journal: Journal) {
    this.journal = journal
  }

  /** The checks of each run, in order. */
  lists: CheckConfig[][] = []

  async run(_workspace: Workspace, checks: CheckConfig[], timeouts?: Readonly<Record<string, number>>): Promise<CheckResult[]> {
    this.calls++
    this.lists.push(checks)
    this.timeouts.push(timeouts)
    const failing = this.failing.shift() ?? []
    this.journal.push(failing.length ? `checks:red(${failing.join(",")})` : "checks:green")
    return checks.map((check) => {
      const timedOut = this.timedOut.includes(check.id)
      return {
        id: check.id,
        ok: !failing.includes(check.id) && !timedOut,
        blocking: check.blocking ?? true,
        tail: checkTail(check.id, failing.includes(check.id), timedOut, this.timeoutMs ?? 60_000),
        logPath: `/logs/${check.id}.log`,
        ...(this.durationMs !== undefined ? { durationMs: this.durationMs } : {}),
        ...(timedOut ? { timedOut: true as const, timeoutMs: this.timeoutMs ?? 60_000 } : {}),
      }
    })
  }
}

function checkTail(id: string, failed: boolean, timedOut: boolean, timeoutMs: number): string {
  if (timedOut) return `${id} timed out after ${Math.round(timeoutMs / 60_000)}m and was killed`
  if (failed) return `${id} failed: expected 3, got 2`
  return `${id} passed`
}

export class FakeCi implements CiPort {
  queue: Array<CiResult | Error> = []
  calls: string[] = []
  repos: string[] = []
  private readonly journal: Journal
  constructor(journal: Journal) {
    this.journal = journal
  }

  /** The pipelines each wait was given, undefined when none. */
  pipelines: Array<string[] | undefined> = []
  /** Runs announced through onRun before each answer, by default one with the answer's link. */
  runs: CiRun[][] = []

  async waitFor(input: { repo: string; sha: string; pipelines?: string[]; onRun?: (run: CiRun) => void }): Promise<CiResult> {
    this.calls.push(input.sha)
    this.pipelines.push(input.pipelines)
    this.repos.push(input.repo)
    const next = this.queue.shift() ?? { result: "success", url: `https://ci.test/${input.sha}` }
    for (const run of this.runs.shift() ?? (next instanceof Error ? [] : [{ name: "build", ...(next.url ? { url: next.url } : {}) }])) input.onRun?.(run)
    if (next instanceof Error) throw next
    this.journal.push(`ci:${next.result}`)
    return next
  }
}

/** Release logic that records what it is asked; it publishes `<repo> 1.0.0-SNAPSHOT` unless told otherwise. */
export class FakeRelease implements ReleasePort {
  published: Array<{ repo: string; sha: string; leg: number; params: Record<string, unknown> }> = []
  queue: Publication[] = []
  /** Answers of check(), by repository: a reason to refuse. */
  refuse: Record<string, string> = {}
  checked: Array<{ repo: string; params: Record<string, unknown> }> = []
  previews: string[] = []
  preview?: NonNullable<ReleasePort["preview"]>
  private readonly journal: Journal
  constructor(journal: Journal, options: { preview?: boolean } = {}) {
    this.journal = journal
    if (options.preview) {
      this.preview = async (input) => {
        this.previews.push(input.repo)
        return `${input.repo} 1.4.0 — changelog: currency added`
      }
    }
  }

  async check(input: { repo: string; params: Record<string, unknown> }): Promise<string | undefined> {
    this.checked.push({ repo: input.repo, params: input.params })
    return this.refuse[input.repo]
  }

  async publish(input: ReleaseInput & { sha: string }): Promise<Publication> {
    this.published.push({ repo: input.repo, sha: input.sha, leg: input.leg, params: input.params })
    const next = this.queue.shift() ?? { status: "published", summary: "published", artifacts: [{ name: input.repo, version: "1.0.0-SNAPSHOT" }] }
    this.journal.push(`release:${input.repo}:${next.status}`)
    return next
  }
}

export class FakeGate implements GatePort {
  answers: boolean[] = []
  calls: GateAction[] = []
  summaries: string[] = []
  private readonly journal: Journal
  constructor(journal: Journal) {
    this.journal = journal
  }

  async approve(input: { action: GateAction; summary: string }): Promise<boolean> {
    this.calls.push(input.action)
    this.summaries.push(input.summary)
    const answer = this.answers.shift() ?? true
    this.journal.push(`gate:${input.action}:${answer ? "yes" : "no"}`)
    return answer
  }
}

export class MemoryStore implements StorePort {
  states = new Map<string, RunState>()
  sessions = new Map<string, SessionRecord>()
  pulls = new Map<string, PullRecord>()

  async load(taskId: string): Promise<RunState | undefined> {
    const state = this.states.get(taskId)
    return state ? structuredClone(state) : undefined
  }

  async save(state: RunState): Promise<void> {
    this.states.set(state.taskId, structuredClone(state))
  }

  async loadSession(sessionId: string): Promise<SessionRecord | undefined> {
    const record = this.sessions.get(sessionId)
    return record ? structuredClone(record) : undefined
  }

  async saveSession(record: SessionRecord): Promise<void> {
    this.sessions.set(record.sessionId, structuredClone(record))
  }

  async loadPull(repository: string, number: number): Promise<PullRecord | undefined> {
    const record = this.pulls.get(`${repository.toLowerCase()}/${number}`)
    return record ? structuredClone(record) : undefined
  }

  /** Every record a review saved: a test proves that a path wrote none. */
  pullSaves: PullRecord[] = []

  async savePull(record: PullRecord): Promise<void> {
    this.pullSaves.push(structuredClone(record))
    this.pulls.set(`${record.repository.toLowerCase()}/${record.number}`, structuredClone(record))
  }
}

type Script = (input: WorkerInput) => unknown

export const done = (summary = "done"): unknown => ({ status: "DONE", summary })
export const go = (): unknown => ({ status: "DONE", summary: "looks good", verdict: "GO", findings: [] })
export const findings = (...list: Finding[]): unknown => ({
  status: "DONE",
  summary: "changes needed",
  verdict: list.some((f) => f.severity === "MUST-FIX") ? "NO-GO" : "GO",
  findings: list,
})
export const mustFix = (title: string): Finding => ({ severity: "MUST-FIX", title, location: "src/export.ts:12" })
export const note = (title: string): Finding => ({ severity: "NOTE-SMALL", title, location: "src/export.ts:20" })

/** A router that records each request; by default it picks the lowest layer it is offered. */
export class FakeRouter implements RouterPort {
  calls: RouteRequest[] = []
  private readonly answer: (request: RouteRequest) => RouteDecision | Error

  constructor(answer?: (request: RouteRequest) => RouteDecision | Error) {
    this.answer = answer ?? ((request) => ({ layer: request.layers[0]!.layer, reason: "the lowest layer" }))
  }

  async route(request: RouteRequest): Promise<RouteDecision> {
    this.calls.push(structuredClone(request))
    const answer = this.answer(request)
    if (answer instanceof Error) throw answer
    return answer
  }
}

/** Worker that answers from per-role scripts; without a script it reports success. */
export class ScriptedWorker implements WorkerPort {
  calls: WorkerInput[] = []
  scripts: Partial<Record<WorkerRole, Script[]>> = {}
  private readonly journal: Journal
  constructor(journal: Journal) {
    this.journal = journal
  }

  script(role: WorkerRole, ...answers: unknown[]): this {
    this.scripts[role] = answers.map((answer) => (typeof answer === "function" ? (answer as Script) : () => answer))
    return this
  }

  async run(input: WorkerInput): Promise<unknown> {
    // eslint-disable-next-line sonarjs/no-unused-vars -- The ledger contains functions and must not be cloned into the recorded call.
    const { ledger: _ledger, ...recorded } = input
    this.calls.push(structuredClone(recorded))
    this.journal.push(`worker:${input.role}`)
    const script = this.scripts[input.role]?.shift()
    if (script) return script(input)
    return input.role.startsWith("reviewer") || input.role === "coordinator" ? go() : done()
  }

  roles(): WorkerRole[] {
    return this.calls.map((call) => call.role)
  }

  callsOf(role: WorkerRole): WorkerInput[] {
    return this.calls.filter((call) => call.role === role)
  }
}

/** A plan that fits the built-in work item template. */
export const refined = {
  title: "Export invoices as CSV",
  repos: ["."],
  sections: {
    Summary: "Accountants copy the invoice list by hand. A CSV export saves them the work.",
    Context: "The invoice list page already loads every invoice of the period.",
    "Acceptance criteria": "- The invoice list has an Export CSV button\n- The file contains one row per invoice",
    Tasks: "- [ ] Add the export endpoint\n- [ ] Add the button",
    Testability: "**Preconditions**\n- two invoices _(revert)_\n\n**Steps**\n1. Export\n\n**Cleanup**\n- delete the invoices",
  },
}

interface HarnessOptions {
  config?: DevRoverConfig
  task?: Task
  /** Seed a "Planned" record on the task (default true for runs). */
  planned?: boolean
  /** Share these between harnesses: same tracker = same team, other store = other machine. */
  tracker?: FakeTracker
  store?: MemoryStore
  sessionId?: string
  /** Effective configuration per repository of a route. */
  repoConfig?: (repo: string) => DevRoverConfig
  /** Check readiness per repository: a blocking result stops before the worktree. */
  readiness?: (repo: string) => CheckReadiness
  /** Worktree check resolution; defaults to the real layering with the harness configuration as the main checkout. */
  worktreeChecks?: NonNullable<EngineDeps["worktreeChecks"]>
  /** The project/hub root the recon role reads. */
  directory?: string
  /** A workspace hub: a work item without a route discovers its repositories. */
  hub?: boolean
  /** The repositories discovery found: what a route can name. */
  repos?: Array<string | RepoRef>
  /** Offer a release preview at the gate. */
  releasePreview?: boolean
  /** Runs repository worktree hooks; the process-wide manager by default. */
  worktreeHooks?: WorktreeHookPort
  /** The repository's main checkout, handed to its worktree hook context. */
  mainWorktree?: (repo: string) => string
  /** When set, fake worktrees are real directories under this root. */
  workspaceRoot?: string
}

function repoRefs(repos: Array<string | RepoRef> | undefined): RepoRef[] {
  return (repos ?? []).map((repo) => (typeof repo === "string" ? { name: repo } : repo))
}

let harnessProjectDir: string | undefined

/** A synthetic main project directory for the harness resolver: nothing is read from the repository running the tests. */
function syntheticProjectDir(): string {
  harnessProjectDir ??= tempDir("dev-rover-harness-project-")
  return harnessProjectDir
}

/** The harness configuration as a project layer: effective-only repository keys do not belong there. */
function projectConfigText(config: DevRoverConfig): string {
  const project = structuredClone(config) as unknown as Record<string, unknown>
  delete project.checks
  delete project.checks_mode
  delete project.worktree
  delete project.directions_group
  const vcs = project.vcs as Record<string, unknown>
  delete vcs.main_branch
  return JSON.stringify(project)
}

/**
 * The harness's real worktree check resolver. The configured checks are modeled as the worktree's
 * own `.dev-rover/repo.jsonc` layer when the fake worktree has no check-declaring files (so tests
 * without a real workspace still have the configured checks), never as a lower layer of the
 * resolution. A worktree on disk with `.dev-rover/repo.jsonc` or `package.json` resolves through the
 * normal layering untouched, as production does.
 */
function harnessWorktreeChecks(base: DevRoverConfig, repoConfig: ((repo: string) => DevRoverConfig) | undefined): NonNullable<EngineDeps["worktreeChecks"]> {
  const projectDir = syntheticProjectDir()
  const projectText = projectConfigText(base)
  const checksFor = (repo: string) => ((repo !== DEFAULT_REPO ? repoConfig?.(repo) : undefined) ?? base).checks
  return (repo, worktree) => {
    const fileContents = new Map<string, string>([[path.join(projectDir, ".dev-rover", "config.jsonc"), projectText]])
    const baseline = checksFor(repo)
    const repoFile = path.join(worktree, ".dev-rover", "repo.jsonc")
    const hasWorktreeChecks = existsSync(repoFile) || existsSync(path.join(worktree, "package.json"))
    if (baseline.length > 0 && !hasWorktreeChecks) fileContents.set(repoFile, JSON.stringify({ checks: baseline }))
    return resolveWorktreeChecks({
      projectDir,
      worktree,
      ...(repo !== DEFAULT_REPO ? { repoName: repo } : {}),
      env: {},
      userConfigPath: path.join(projectDir, "no-user-config.jsonc"),
      fileContents,
    })
  }
}

export function harness(options: HarnessOptions = {}) {
  const tracker = options.tracker ?? new FakeTracker(options.task ?? testTask(), [], { planned: options.planned ?? true })
  const journal = tracker.journal
  const events: RunEvent[] = []
  const git = new FakeGit(journal, options.workspaceRoot ? { workspaceRoot: options.workspaceRoot } : {})
  const checks = new FakeChecks(journal)
  const ci = new FakeCi(journal)
  const gate = new FakeGate(journal)
  const release = new FakeRelease(journal, { preview: options.releasePreview ?? false })
  const store = options.store ?? new MemoryStore()
  const worker = new ScriptedWorker(journal)
  // A worker that edits changes the content of the repositories it works in.
  const run = worker.run.bind(worker)
  let edits = 0
  worker.run = async (input) => {
    if (["dev", "check-fixer", "ci-fixer"].includes(input.role)) for (const workspace of input.workspaces) git.trees[workspace.repo] = `edit${++edits}`
    return run(input)
  }
  const config = options.config ?? testConfig()
  const sessionId = options.sessionId ?? "ses_run"
  const templates = loadTemplates(config.plan.templates, { projectDir: ".", requireAcceptanceCriteria: config.tracker.require_acceptance_criteria })
  const deps: EngineDeps = {
    config, tracker, git, checks, ci, gate, store, worker, sessionId, directory: options.directory ?? ".", hub: options.hub ?? false, templates, release,
    repos: repoRefs(options.repos),
    ...(options.repoConfig ? { repoConfig: options.repoConfig } : {}),
    worktreeChecks: options.worktreeChecks ?? harnessWorktreeChecks(config, options.repoConfig),
    ...(options.readiness ? { readiness: options.readiness } : {}),
    ...(options.worktreeHooks ? { worktreeHooks: options.worktreeHooks } : {}),
    ...(options.mainWorktree ? { mainWorktree: options.mainWorktree } : {}),
    observe: (event: RunEvent) => events.push(event),
  }
  return { deps, journal, events, tracker, git, checks, ci, gate, release, store, worker, config }
}

/** Plan dependencies over the same kind of fakes, with the built-in templates. */
export function planHarness(options: HarnessOptions = {}) {
  const config = options.config ?? testConfig()
  const tracker = options.tracker
    ?? new FakeTracker(options.task ?? testTask({ status: "Draft", description: "Export invoices.", acceptanceCriteria: [] }), [], { planned: options.planned ?? false })
  const journal = tracker.journal
  const events: PlanEvent[] = []
  const gate = new FakeGate(journal)
  const store = options.store ?? new MemoryStore()
  const templates = loadTemplates(config.plan.templates, { projectDir: ".", requireAcceptanceCriteria: config.tracker.require_acceptance_criteria })
  const deps: PlanDeps = {
    config, templates, tracker, gate, store,
    repos: repoRefs(options.repos),
    ...(options.readiness ? { readiness: options.readiness } : {}),
    sessionId: options.sessionId ?? "ses_plan",
    observe: (event: PlanEvent) => events.push(event),
  }
  return { deps, journal, events, tracker, gate, store, config }
}

/** Explore dependencies with the built-in templates; the tracker starts empty unless a task is given. */
export function exploreHarness(options: HarnessOptions & { tasks?: Task[] } = {}) {
  const config = options.config ?? testConfig()
  const tracker = options.tracker ?? new FakeTracker(options.tasks ?? (options.task ? [options.task] : []), [], { planned: false })
  const journal = tracker.journal
  const events: PlanEvent[] = []
  const gate = new FakeGate(journal)
  const store = options.store ?? new MemoryStore()
  const templates = { container: loadTemplate(config.explore.templates.container, "."), item: loadTemplate(config.explore.templates.item, ".") }
  const deps: ExploreDeps = {
    config, templates, tracker, gate, store,
    sessionId: options.sessionId ?? "ses_explore",
    observe: (event: PlanEvent) => events.push(event),
  }
  return { deps, journal, events, tracker, gate, store, config }
}
