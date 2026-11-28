import type { CheckConfig, DevRoverConfig } from "../../src/config/index.ts"
import { defaults } from "../../src/config/defaults.ts"
import type { CheckReadiness } from "../../src/engine/check-readiness.ts"
import type { ExploreDeps } from "../../src/engine/explore.ts"
import type { PlanDeps } from "../../src/engine/plan.ts"
import type {
  CheckResult, ChecksPort, CiPort, CiResult, CiRun, Commit, CreateInput, Finding, GateAction, GatePort, GitPort, Marker, MarkerComment, MergeResult,
  PlanEvent, Publication, PushResult, ReleaseInput, ReleasePort, RepoRef, RouteDecision, RouteRequest, RouterPort, RunEvent, RunState, SessionRecord, StorePort, Task,
  TrackerPort, WorkerInput, WorkerPort, WorkerRole, Workspace,
} from "../../src/engine/types.ts"
import { HookRejected } from "../../src/engine/types.ts"
import { acceptanceCriteria, loadTemplate, loadTemplates } from "../../src/template/index.ts"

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

  constructor(tasks: Task | Task[], journal: Journal, options: { planned?: boolean } = {}) {
    this.journal = journal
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
    const criteria = acceptanceCriteria(WORK_ITEM, input.description)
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
  merges: MergeResult[] = []
  pushes: string[] = []
  /** Every successful push with its repository, in order. */
  pushLog: Array<{ repo: string; sha: string }> = []
  cleanups: string[][] = []
  cleaned: string[] = []
  mergeQueue: MergeResult[] = []
  pushQueue: PushResult[] = []
  private sha = 0
  private journal: Journal
  constructor(journal: Journal) {
    this.journal = journal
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
    const path = input.repo === "." ? `/worktrees/${input.taskId}` : `/worktrees/${input.taskId}/${input.repo}`
    return { repo: input.repo, path, branch: input.branch, baseSha: "base0" }
  }

  async restoreWorkspace(workspace: Workspace): Promise<Workspace> {
    this.restored.push(workspace)
    this.journal.push("restore")
    return { ...workspace, path: `/other-machine${workspace.path}` }
  }

  /** Each entry refuses one publish of the task branch, as a pre-push hook does, with that output. */
  publishRefusals: string[] = []
  /** The head of the project's branch after the last commit or reword: what a repository with no head of its own publishes. */
  taskHead = "task1"
  /** The head each repository's branch has after its last commit or reword. */
  private branchHeads: Record<string, string> = {}
  /** The head `head()` reports; defaults to the commit the workspace started from. */
  heads: Record<string, string> = {}
  /** The message each repository's branch was last reworded to. */
  messages: Record<string, string> = {}
  rewords: Array<{ repo: string; message: string; head: string }> = []
  publishLog: Array<{ repo: string; sha: string }> = []
  /** The head the remote holds per repository: a later push must contain it, as a non-forced push does. */
  publishedHeads: Record<string, string> = {}
  /** The head the last reword produced per repository: a commit after it makes another rewrite due. */
  private shapedHeads: Record<string, string> = {}
  /** Heads a non-fast-forward publish may replace: the adapter leases the push after a reword. */
  private leased = new Set<string>()
  /** The head each merge was told to expect, by repository. */
  mergeHeads: Record<string, string | undefined> = {}
  /** The commit each head of the fake branch was made on top of. */
  private parent = new Map<string, string>()
  private newHeads = 0

  /** A new head on top of what the repository's branch holds. */
  private advance(repo: string): string {
    const from = this.branchHeads[repo] ?? this.taskHead
    const head = `head${++this.newHeads}`
    this.parent.set(head, from)
    this.branchHeads[repo] = head
    this.taskHead = head
    return head
  }

  private contains(head: string, ancestor: string): boolean {
    for (let cursor: string | undefined = head; cursor !== undefined; cursor = this.parent.get(cursor)) {
      if (cursor === ancestor) return true
    }
    return false
  }

  async reword(workspace: Workspace, message: string, _mainBranch: string): Promise<string> {
    // Idempotent, as the port promises: a head already shaped with this message and no commit since
    // stays as it is.
    const known = this.branchHeads[workspace.repo]
    if (known !== undefined && known === this.shapedHeads[workspace.repo] && this.messages[workspace.repo] === message) return known
    const head = this.advance(workspace.repo)
    this.shapedHeads[workspace.repo] = head
    // The rewrite may have replaced commits already on the remote: the adapter leases that push.
    if (this.publishedHeads[workspace.repo] !== undefined) this.leased.add(head)
    this.messages[workspace.repo] = message
    this.rewords.push({ repo: workspace.repo, message, head })
    this.journal.push("reword")
    return head
  }

  async publish(workspace: Workspace): Promise<string> {
    const refusal = this.publishRefusals.shift()
    if (refusal !== undefined) {
      this.journal.push("publish:hook")
      throw new HookRejected(refusal)
    }
    const sha = this.branchHeads[workspace.repo] ?? this.taskHead
    const published = this.publishedHeads[workspace.repo]
    // A push that does not carry what the remote holds is refused, as git refuses it, unless the
    // reword produced this head and the adapter leases the push to the head it read.
    if (published !== undefined && !this.contains(sha, published)) {
      if (!this.leased.delete(sha)) throw new Error(`git push rejected: ${sha} does not contain the published ${published} of ${workspace.branch}`)
    }
    this.published++
    this.publishedHeads[workspace.repo] = sha
    this.publishLog.push({ repo: workspace.repo, sha })
    return sha
  }

  async diff(): Promise<string> {
    return this.diffText
  }

  /** The head each repository reports; defaults to the commit its workspace started from. */
  async head(workspace: Workspace): Promise<string> {
    return this.heads[workspace.repo] ?? workspace.baseSha
  }

  async merge(workspace: Workspace, mainBranch: string, expectedHead?: string): Promise<MergeResult> {
    this.mergeBranches[workspace.repo] = mainBranch
    // The head branch CI verified: a test asserts the merge got the reworded/published one.
    this.mergeHeads[workspace.repo] = expectedHead
    const result = this.mergeQueue.shift() ?? { kind: "fast-forward", sha: `merged${++this.sha}` }
    // A merge commit brings main's changes in: the content the checks see changes.
    if (result.kind === "merge-commit") this.trees[workspace.repo] = `tree-${result.sha}`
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

  async commitFile(workspace: Workspace, file: string, update: (current: string | undefined) => string, message: string): Promise<void> {
    const files = (this.files[workspace.repo] ??= {})
    const next = update(files[file])
    if (next === files[file]) return
    files[file] = next
    this.commits.push({ repo: workspace.repo, file, message })
    this.journal.push(`commit:${file}`)
    // A commit moves the branch: the next publish must carry it, and a reword is due again.
    this.advance(workspace.repo)
  }
}


export class FakeChecks implements ChecksPort {
  calls = 0
  /** Each entry answers one run; ids listed are failing. Afterwards everything passes. */
  failing: string[][] = []
  private journal: Journal
  constructor(journal: Journal) {
    this.journal = journal
  }

  /** The checks of each run, in order. */
  lists: CheckConfig[][] = []

  async run(_workspace: Workspace, checks: CheckConfig[]): Promise<CheckResult[]> {
    this.calls++
    this.lists.push(checks)
    const failing = this.failing.shift() ?? []
    this.journal.push(failing.length ? `checks:red(${failing.join(",")})` : "checks:green")
    return checks.map((check) => ({
      id: check.id,
      ok: !failing.includes(check.id),
      blocking: check.blocking ?? true,
      ...(failing.includes(check.id) ? { tail: `${check.id} failed: expected 3, got 2` } : {}),
    }))
  }
}

export class FakeCi implements CiPort {
  queue: Array<CiResult | Error> = []
  calls: string[] = []
  repos: string[] = []
  private journal: Journal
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
  preview?: ReleasePort["preview"]
  private journal: Journal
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
  private journal: Journal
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
  private answer: (request: RouteRequest) => RouteDecision | Error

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
  private journal: Journal
  constructor(journal: Journal) {
    this.journal = journal
  }

  script(role: WorkerRole, ...answers: Array<Script | unknown>): this {
    this.scripts[role] = answers.map((answer) => (typeof answer === "function" ? (answer as Script) : () => answer))
    return this
  }

  async run(input: WorkerInput): Promise<unknown> {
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
  /** The project/hub root the recon role reads. */
  directory?: string
  /** A workspace hub: a work item without a route discovers its repositories. */
  hub?: boolean
  /** The repositories discovery found: what a route can name. */
  repos?: Array<string | RepoRef>
  /** Offer a release preview at the gate. */
  releasePreview?: boolean
}

function repoRefs(repos: Array<string | RepoRef> | undefined): RepoRef[] {
  return (repos ?? []).map((repo) => (typeof repo === "string" ? { name: repo } : repo))
}

export function harness(options: HarnessOptions = {}) {
  const tracker = options.tracker ?? new FakeTracker(options.task ?? testTask(), [], { planned: options.planned ?? true })
  const journal = tracker.journal
  const events: RunEvent[] = []
  const git = new FakeGit(journal)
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
  const deps = {
    config, tracker, git, checks, ci, gate, store, worker, sessionId, directory: options.directory ?? ".", hub: options.hub ?? false, templates, release,
    repos: repoRefs(options.repos),
    ...(options.repoConfig ? { repoConfig: options.repoConfig } : {}),
    ...(options.readiness ? { readiness: options.readiness } : {}),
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
