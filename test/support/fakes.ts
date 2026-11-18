import type { CheckConfig, DevRoverConfig } from "../../src/config/index.ts"
import { defaults } from "../../src/config/defaults.ts"
import type {
  CheckResult, CiPort, CiResult, ChecksPort, Finding, GateAction, GatePort, GitPort, Marker, MergeResult,
  PushResult, RunEvent, RunState, StorePort, Task, TrackerPort, WorkerInput, WorkerPort, WorkerRole, Workspace,
} from "../../src/engine/types.ts"

/** Shared, ordered record of side effects across all fakes. */
export type Journal = string[]

export function testConfig(edit: (config: DevRoverConfig) => void = () => {}): DevRoverConfig {
  const config = defaults() as unknown as DevRoverConfig
  config.tracker.adapter = "fake"
  config.tracker.states = { ready: "Ready", in_progress: "In Progress", in_review: "In Review", done: "Done" }
  config.ci.adapter = "fake"
  config.vcs.main_branch = "main"
  config.checks = [{ id: "test", run: "npm test" }]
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

export class FakeTracker implements TrackerPort {
  transitions: string[] = []
  comments: Array<{ marker: Marker; body: string }> = []
  private task: Task
  private journal: Journal
  constructor(task: Task, journal: Journal) {
    this.task = task
    this.journal = journal
  }

  async fetch(id: string): Promise<Task> {
    if (id !== this.task.id) throw new Error(`no task ${id}`)
    return structuredClone(this.task)
  }

  async transition(_id: string, state: string): Promise<void> {
    this.transitions.push(state)
    this.task.status = state
    this.journal.push(`transition:${state}`)
  }

  async comment(_id: string, marker: Marker, body: string): Promise<{ url?: string }> {
    this.comments.push({ marker, body })
    this.journal.push(`comment:${marker}`)
    return { url: `https://tracker.test/ABC-1#comment-${this.comments.length}` }
  }

  markers(): Marker[] {
    return this.comments.map((c) => c.marker)
  }
}

export class FakeGit implements GitPort {
  workspaces = 0
  diffText = ""
  merges: MergeResult[] = []
  pushes: string[] = []
  cleanups: string[][] = []
  mergeQueue: MergeResult[] = []
  pushQueue: PushResult[] = []
  private sha = 0
  private journal: Journal
  constructor(journal: Journal) {
    this.journal = journal
  }

  async createWorkspace(input: { taskId: string; branch: string; mainBranch: string }): Promise<Workspace> {
    this.workspaces++
    this.journal.push("workspace")
    return { path: `/worktrees/${input.taskId}`, branch: input.branch, baseSha: "base0" }
  }

  async diff(): Promise<string> {
    return this.diffText
  }

  async merge(): Promise<MergeResult> {
    const result = this.mergeQueue.shift() ?? { kind: "fast-forward", sha: `merged${++this.sha}` }
    this.merges.push(result)
    this.journal.push(`merge:${result.kind}`)
    return result
  }

  async push(_workspace: Workspace, sha: string): Promise<PushResult> {
    const result = this.pushQueue.shift() ?? { ok: true }
    if (result.ok) this.pushes.push(sha)
    this.journal.push(`push:${result.ok ? "ok" : result.reason}`)
    return result
  }

  async cleanup(_workspace: Workspace, what: string[]): Promise<void> {
    this.cleanups.push(what)
    this.journal.push("cleanup")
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

  async run(_workspace: Workspace, checks: CheckConfig[]): Promise<CheckResult[]> {
    this.calls++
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
  private journal: Journal
  constructor(journal: Journal) {
    this.journal = journal
  }

  async waitFor(input: { sha: string }): Promise<CiResult> {
    this.calls.push(input.sha)
    const next = this.queue.shift() ?? { result: "success", url: `https://ci.test/${input.sha}` }
    if (next instanceof Error) throw next
    this.journal.push(`ci:${next.result}`)
    return next
  }
}

export class FakeGate implements GatePort {
  answers: boolean[] = []
  calls: GateAction[] = []
  private journal: Journal
  constructor(journal: Journal) {
    this.journal = journal
  }

  async approve(input: { action: GateAction }): Promise<boolean> {
    this.calls.push(input.action)
    const answer = this.answers.shift() ?? true
    this.journal.push(`gate:${input.action}:${answer ? "yes" : "no"}`)
    return answer
  }
}

export class MemoryStore implements StorePort {
  states = new Map<string, RunState>()

  async load(taskId: string): Promise<RunState | undefined> {
    const state = this.states.get(taskId)
    return state ? structuredClone(state) : undefined
  }

  async save(state: RunState): Promise<void> {
    this.states.set(state.taskId, structuredClone(state))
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
    this.calls.push(structuredClone(input))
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

export function harness(options: { config?: DevRoverConfig; task?: Task } = {}) {
  const journal: Journal = []
  const events: RunEvent[] = []
  const tracker = new FakeTracker(options.task ?? testTask(), journal)
  const git = new FakeGit(journal)
  const checks = new FakeChecks(journal)
  const ci = new FakeCi(journal)
  const gate = new FakeGate(journal)
  const store = new MemoryStore()
  const worker = new ScriptedWorker(journal)
  const config = options.config ?? testConfig()
  const deps = { config, tracker, git, checks, ci, gate, store, worker, observe: (event: RunEvent) => events.push(event) }
  return { deps, journal, events, tracker, git, checks, ci, gate, store, worker, config }
}
