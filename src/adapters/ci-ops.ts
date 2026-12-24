import type { CiPort, CiResult } from "../engine/types.ts"
import { duration } from "../config/duration.ts"
import { runOperation, type Invoker, type Operation } from "./operations.ts"

type CiInput = Parameters<CiPort["waitFor"]>[0]
/** What the operations see of a wait: everything but the engine's callback. */
type Scope = Omit<CiInput, "onRun">
type Announce = (run: RunInfo, pipeline?: string) => void

/**
 * Tells the engine of every run once, as soon as it is found; once more when a run found without a
 * link gets one (a queued build has no page yet).
 */
function announcer(onRun: CiInput["onRun"]): Announce {
  const told = new Map<string, boolean>()
  return (run, pipeline) => {
    if (!onRun) return
    const fallback = typeof run.url === "string" ? run.url : pipeline ?? ""
    const key = typeof run.id === "string" || typeof run.id === "number" ? String(run.id) : fallback
    const link = typeof run.url === "string" && run.url.length > 0
    if (told.has(key) && (told.get(key) || !link)) return
    told.set(key, link)
    const name = typeof run.name === "string" && run.name ? run.name : pipeline || undefined
    onRun({ ...(name ? { name } : {}), ...(link ? { url: run.url as string } : {}) })
  }
}

/** A CI run as the operations answer it, after select/map. */
interface RunInfo {
  id?: unknown
  sha?: unknown
  /** queued | running | completed (any other value counts as running). */
  status?: unknown
  /** success | failure | cancelled | … */
  result?: unknown
  url?: unknown
  /** The pipeline of the run, when the CI tells it: names it in a log of several. */
  name?: unknown
}

/** The start of a wait and, once a run is going, the moment it began. */
interface Timing {
  started: number
  running?: number
}

/** Option keys OperationCi reads from ci.options. */
export const CI_OPERATION_OPTIONS = {
  operations: "operations",
  pipelines: "pipelines",
  poll: "poll",
  owner: "owner",
  repo: "repo",
  searchIfNoMatch: "search_if_no_match",
} as const

export const CI_OPERATION_OPTION_KEYS: readonly string[] = Object.values(CI_OPERATION_OPTIONS)

export interface Clock {
  now(): number
  sleep(ms: number, signal?: AbortSignal): Promise<void>
}

export const realClock: Clock = {
  now: () => Date.now(),
  sleep: (ms, signal) => new Promise((resolve) => {
    const timer = setTimeout(resolve, ms)
    signal?.addEventListener("abort", () => {
      clearTimeout(timer)
      resolve()
    }, { once: true })
  }),
}

/**
 * The CI of a repository described as configuration (an "mcp" or "command" adapter, or a preset).
 * dev-rover waits by itself, without a model: it polls `find` (scope: repo, sha, branch, pipeline)
 * until the run of exactly that commit completes, then reads its log tail with `logs` on a failure.
 *
 * - `find`: the runs of one pipeline on the branch: `[{ id, sha?, status, result?, url?, name? }]`;
 *   a run without `sha` is taken as the commit's only when the answer has one run;
 * - `find_all` (optional): every run of the branch, whatever the pipeline, for `pipelines: "triggered"`;
 * - `status` (optional): the same shape for one run (scope: run); without it `find` is asked again;
 * - `logs` (optional): the log text of a run (scope: run).
 *
 * Options: `pipelines`, the pipelines that must be green on the commit: a list of names (a job, a
 * workflow file), where `{repo}` and `{owner}` stand for the repository's `origin`, or "triggered":
 * every run the push started. Without it, one pipeline that the operations name by themselves.
 * `poll` (seconds between two looks, default 30); the timeouts are `run.ci.queue_timeout` and
 * `run_timeout`, for each pipeline.
 */
export class OperationCi implements CiPort {
  private readonly operations: Record<string, Operation>
  private readonly options: Record<string, unknown>
  private readonly invoker: Invoker
  private readonly adapter: string
  private readonly identity: RepoIdentity
  private readonly queueTimeout: number
  private readonly runTimeout: number
  private readonly poll: number
  private readonly clock: Clock
  private readonly signal: AbortSignal | undefined

  constructor(input: {
    adapter: string; options: Record<string, unknown>; invoker: Invoker; queueTimeout: string; runTimeout: string
    identity?: RepoIdentity; clock?: Clock; signal?: AbortSignal
  }) {
    const operations = input.options[CI_OPERATION_OPTIONS.operations] as Record<string, Operation> | undefined
    if (!operations?.find) throw new Error(`ci adapter "${input.adapter}": options.operations.find is missing`)
    this.operations = operations
    this.identity = input.identity ?? {}
    // A repository's owner and name default to its origin's: one rule serves every repository.
    this.options = {
      ...input.options,
      ...(input.options[CI_OPERATION_OPTIONS.owner] == null && this.identity.owner ? { owner: this.identity.owner } : {}),
      ...(input.options[CI_OPERATION_OPTIONS.repo] == null && this.identity.repo ? { repo: this.identity.repo } : {}),
    }
    this.invoker = input.invoker
    this.adapter = input.adapter
    this.queueTimeout = duration(input.queueTimeout)
    this.runTimeout = duration(input.runTimeout)
    const poll = input.options[CI_OPERATION_OPTIONS.poll]
    this.poll = (typeof poll === "number" ? poll : 30) * 1000
    this.clock = input.clock ?? realClock
    this.signal = input.signal
  }

  /** The pipelines of the configuration, with `{repo}` and `{owner}` replaced. */
  // eslint-disable-next-line sonarjs/function-return-type -- "triggered" selects discovery instead of a configured pipeline list.
  pipelines(): string[] | "triggered" {
    const configured = this.options[CI_OPERATION_OPTIONS.pipelines]
    if (configured === "triggered") return "triggered"
    if (configured === undefined || configured === null) return [""]
    if (!Array.isArray(configured) || configured.length === 0 || configured.some((p) => typeof p !== "string" || !p)) {
      throw new Error(`ci adapter "${this.adapter}": options.pipelines must be "triggered" or a list of pipeline names`)
    }
    return configured.map((rule: string) => expand(rule, this.identity, this.adapter))
  }

  async waitFor(input: CiInput): Promise<CiResult> {
    // The callback is the engine's, not a field of the operations' scope.
    const { onRun, ...scope } = input
    const announce = announcer(onRun)
    let pipelines = scope.pipelines ?? this.pipelines()
    if (!scope.pipelines && this.operations.exists && pipelines !== "triggered") {
      // A rule nothing matched is still waited for: its timeout names it, instead of a silent pass.
      const resolution = await this.resolve()
      pipelines = resolution.pipelines === "triggered" ? resolution.pipelines : [...resolution.pipelines, ...resolution.missing]
    }
    if (pipelines === "triggered") return this.waitTriggered(scope, announce)
    const results = await Promise.all(pipelines.map((pipeline) => this.waitOne({ ...scope, pipeline }, announce)))
    return combine(pipelines, results)
  }

  private resolution: Promise<PipelineResolution> | undefined

  /**
   * The pipelines of the repository as they exist: each rule kept when the CI has it (`exists`);
   * otherwise, with `search_if_no_match`, the pipeline whose configuration (`source`) builds the
   * repository's origin, among `candidates`. A rule nothing matches is in `missing`.
   */
  resolve(): Promise<PipelineResolution> {
    this.resolution ??= this.lookUp()
    return this.resolution
  }

  private async lookUp(): Promise<PipelineResolution> {
    const rules = this.pipelines()
    if (rules === "triggered" || !this.operations.exists) return { pipelines: rules, searched: [], missing: [] }
    const resolution: { pipelines: string[]; searched: string[]; missing: string[] } = { pipelines: [], searched: [], missing: [] }
    let candidates: string[] | undefined
    for (const name of rules) {
      if (await this.exists(name)) {
        resolution.pipelines.push(name)
        continue
      }
      let found: string | undefined
      if (this.options[CI_OPERATION_OPTIONS.searchIfNoMatch] === true && this.operations.candidates && this.operations.source) {
        candidates ??= await this.candidates()
        found = await this.search(name, candidates)
      }
      if (found && !resolution.pipelines.includes(found)) {
        resolution.pipelines.push(found)
        resolution.searched.push(found)
      } else if (!found) resolution.missing.push(name)
    }
    return resolution
  }

  private async exists(pipeline: string): Promise<boolean> {
    try {
      const answer = await this.run("exists", { pipeline })
      return answer !== undefined && answer !== null && answer !== false
    } catch {
      return false
    }
  }

  private async candidates(): Promise<string[]> {
    const answer = await this.run("candidates", {})
    return asList(answer).map((item) => (typeof item === "string" ? item : (item as { name?: unknown })?.name)).filter((name): name is string => typeof name === "string" && name.length > 0)
  }

  /** The one candidate whose configuration names the repository's origin; the likely names first. */
  private async search(rule: string, candidates: string[]): Promise<string | undefined> {
    const { owner, repo } = this.identity
    if (!repo) return undefined
    const named = candidates.filter((name) => name.toLowerCase().includes(repo.toLowerCase()))
    const matches: string[] = []
    for (const name of named.length > 0 ? named : candidates.slice(0, 50)) {
      if (name === rule) continue
      try {
        const source = await this.run("source", { pipeline: name })
        if (buildsOrigin(typeof source === "string" ? source : JSON.stringify(source), owner, repo)) matches.push(name)
      } catch {
        // A job whose configuration cannot be read builds nothing we can prove.
      }
    }
    return matches.length === 1 ? matches[0] : undefined
  }

  private async waitOne(input: Scope & { pipeline: string }, announce: Announce): Promise<CiResult> {
    const timing: Timing = { started: this.clock.now() }
    let run: RunInfo | undefined
    for (;;) {
      if (this.signal?.aborted) return { result: "unknown", ...url(run) }
      run = await this.query(() => this.look(run, input), timing, () => true)
      if (run) announce(run, input.pipeline)
      const status = run ? statusOf(run) : "missing"
      if (status === "completed") return this.finish(run!, input)
      if (status === "running") timing.running ??= this.clock.now()
      if (this.timedOut(timing, true)) return { result: "timeout", ...url(run) }
      await this.clock.sleep(this.poll, this.signal)
    }
  }

  /** The run of the commit: asked again through `status` when it has an id, looked up anew otherwise. */
  private async look(run: RunInfo | undefined, input: Scope & { pipeline: string }): Promise<RunInfo | undefined> {
    const found = run?.id !== undefined && this.operations.status ? await this.status(run, input) : await this.find(input)
    return found?.sha !== undefined && found.sha !== input.sha ? undefined : found
  }

  /** Whether the wait has gone past the queue (when nothing started yet) or run timeout. */
  private timedOut(timing: Timing, queue: boolean): boolean {
    const now = this.clock.now()
    if (timing.running === undefined && queue && now - timing.started > this.queueTimeout) return true
    return timing.running !== undefined && now - timing.running > this.runTimeout
  }

  /** The time left before the active timeout, or Infinity when no timeout applies yet. */
  private remaining(timing: Timing, queue: boolean): number {
    const now = this.clock.now()
    if (timing.running !== undefined) return this.runTimeout - (now - timing.running)
    if (queue) return this.queueTimeout - (now - timing.started)
    return Number.POSITIVE_INFINITY
  }

  /** One polling query, retried on transient failures with poll then twice poll backoff. */
  private async query<T>(call: () => Promise<T>, timing: Timing, queue: () => boolean): Promise<T> {
    for (let attempt = 1; ; attempt++) {
      try {
        return await call()
      } catch (error) {
        if (attempt >= CI_QUERY_ATTEMPTS || !isTransientCiError(error) || this.signal?.aborted) throw error
        const delay = this.poll * 2 ** (attempt - 1)
        const queued = queue()
        if (this.timedOut(timing, queued) || this.remaining(timing, queued) < delay) throw error
        await this.clock.sleep(delay, this.signal)
        if (this.signal?.aborted) throw error
      }
    }
  }

  /**
   * Every run the push started for the commit, whatever its pipeline. The set is taken as complete
   * when all its runs are completed and one more look finds no new one.
   */
  private async waitTriggered(input: Scope, announce: Announce): Promise<CiResult> {
    const timing: Timing = { started: this.clock.now() }
    let settled: string | undefined
    for (;;) {
      if (this.signal?.aborted) return { result: "unknown" }
      const runs = await this.query(() => this.triggeredRuns(input, announce), timing, () => settled === undefined)
      const key = completedKey(runs)
      if (key === undefined) {
        settled = undefined
        if (runs.length > 0) timing.running ??= this.clock.now()
      } else if (key === settled) {
        return this.completed(runs, input)
      } else {
        settled = key
      }
      if (this.timedOut(timing, settled === undefined)) return { result: "timeout" }
      await this.clock.sleep(this.poll, this.signal)
    }
  }

  /** The runs of the pushed commit, whatever the pipeline, each announced as it is found. */
  private async triggeredRuns(input: Scope, announce: Announce): Promise<RunInfo[]> {
    const answer = await this.run(this.operations.find_all ? "find_all" : "find", { ...input, pipeline: "" })
    const runs = (asList(answer) as RunInfo[]).filter((run) => run.sha === input.sha)
    for (const run of runs) announce(run)
    return runs
  }

  /** One result per completed run, each named after its pipeline. */
  private async completed(runs: RunInfo[], input: Scope): Promise<CiResult> {
    const results = await Promise.all(runs.map((run) => this.finish(run, input)))
    const names = runs.map((run, index) => {
      if (typeof run.name === "string") return run.name
      const id = typeof run.id === "string" || typeof run.id === "number" ? run.id : index + 1
      return `run ${id}`
    })
    return combine(names, results)
  }

  private async find(input: Scope & { pipeline: string }): Promise<RunInfo | undefined> {
    const answer = await this.run("find", input)
    const runs = asList(answer) as RunInfo[]
    return runs.find((run) => run.sha === input.sha)
      ?? (!input.requireSha && runs.length === 1 && runs[0]!.sha === undefined ? runs[0] : undefined)
  }

  private async status(run: RunInfo, input: Record<string, unknown>): Promise<RunInfo> {
    const answer = (await this.run("status", { ...input, run })) as RunInfo | undefined
    return { ...run, ...answer }
  }

  private async finish(run: RunInfo, input: Record<string, unknown>): Promise<CiResult> {
    const result = resultOf(run.result)
    let logTail: string | undefined
    if (result === "failure" && this.operations.logs) {
      try {
        const log = await this.run("logs", { ...input, run })
        logTail = (typeof log === "string" ? log : JSON.stringify(log)).trimEnd().split(/\r?\n/).slice(-40).join("\n")
      } catch {
        logTail = undefined
      }
    }
    return { result, ...url(run), ...(logTail ? { logTail } : {}) }
  }

  private run(name: string, input: Record<string, unknown>): Promise<unknown> {
    return runOperation(name, this.operations[name]!, { ...input, options: this.options }, this.invoker)
  }
}

const CI_QUERY_ATTEMPTS = 3
const PERMANENT_CI_ERROR = /\b(?:401|403|404|4xx)\b|unauthori[sz]ed|forbidden|authentication|authori[sz]ation|not found|invalid job|configuration/i
const TRANSIENT_CI_ERROR = /timeout|timed\s*out|etimedout|econnreset|econnrefused|epipe|socket hang up|enotfound|eai_again|network error|\b5\d\d\b|\b5xx\b/i

/** Whether a failed CI polling query looks transient and is worth retrying. */
export function isTransientCiError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error)
  if (PERMANENT_CI_ERROR.test(message)) return false
  return TRANSIENT_CI_ERROR.test(message)
}

/** The owner and name of a repository, from its `origin`. */
export interface RepoIdentity {
  owner?: string
  repo?: string
}

/** What `resolve` found: the pipelines to wait for, the ones a search found, the rules nothing matched. */
export interface PipelineResolution {
  pipelines: string[] | "triggered"
  searched: string[]
  missing: string[]
}

/** A configuration that names the repository: `owner/repo` in a URL, or both in their own fields. */
function buildsOrigin(source: string, owner: string | undefined, repo: string): boolean {
  const text = source.toLowerCase()
  const name = repo.toLowerCase()
  if (owner && text.includes(`${owner.toLowerCase()}/${name}`)) {
    return new RegExp(String.raw`${escape(owner.toLowerCase())}/${escape(name)}(\.git)?([^a-z0-9._-]|$)`).test(text)
  }
  return !!owner && new RegExp(String.raw`>\s*${escape(name)}\s*<`).test(text) && new RegExp(String.raw`>\s*${escape(owner.toLowerCase())}\s*<`).test(text)
}

function escape(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, String.raw`\$&`)
}

function expand(rule: string, identity: RepoIdentity, adapter: string): string {
  return rule.replace(/\{(repo|owner)\}/g, (_, key: "repo" | "owner") => {
    const value = identity[key]
    if (!value) throw new Error(`ci adapter "${adapter}": the pipeline "${rule}" needs {${key}}, but the repository's origin does not name it`)
    return value
  })
}

/**
 * One result for several pipelines: green only when all are. A red one wins, with its name on its
 * log when there are several; then any other result that is not a success.
 */
function combine(names: string[], results: CiResult[]): CiResult {
  const label = (i: number) => (names.length > 1 && names[i] ? `${names[i]}: ` : "")
  const red = results.findIndex((result) => result.result === "failure")
  if (red >= 0) {
    const { logTail, ...rest } = results[red]!
    let log = logTail !== undefined ? `${label(red)}${logTail}` : undefined
    if (log === undefined && names.length > 1 && names[red]) log = `${names[red]} failed`
    return { ...rest, ...(log !== undefined ? { logTail: log } : {}) }
  }
  return results.find((result) => result.result !== "success") ?? results[0] ?? { result: "unknown" }
}
/** Each repository can have its own CI options (its pipelines): the port picks the adapter of the repository. */
export class CiByRepo implements CiPort {
  private readonly adapterOf: (repo: string) => CiPort | undefined

  constructor(adapterOf: (repo: string) => CiPort | undefined) {
    this.adapterOf = adapterOf
  }

  async waitFor(input: CiInput): Promise<CiResult> {
    const adapter = this.adapterOf(input.repo)
    return adapter ? adapter.waitFor(input) : { result: "success" }
  }

  /** The pipelines of a repository as its CI has them; undefined when its adapter cannot tell. */
  async resolve(repo: string): Promise<PipelineResolution | undefined> {
    const adapter = this.adapterOf(repo)
    return adapter instanceof OperationCi ? adapter.resolve() : undefined
  }
}

/** An answer that may be a single item or a list, as a list: a falsy answer is no item. */
function asList(answer: unknown): unknown[] {
  if (Array.isArray(answer)) return answer
  return answer ? [answer] : []
}

/** The key of a set of runs when all of them are completed; undefined while any is still going. */
function completedKey(runs: RunInfo[]): string | undefined {
  if (runs.length === 0 || !runs.every((run) => statusOf(run) === "completed")) return undefined
  return runs.map((run) => String(run.id)).sort((a, b) => a.localeCompare(b)).join(",")
}

function statusOf(run: RunInfo): "queued" | "running" | "completed" {
  const rawStatus = run.status ?? (run.result !== undefined && run.result !== null ? "completed" : "queued")
  const status = typeof rawStatus === "string" ? rawStatus.toLowerCase() : ""
  if (["completed", "complete", "finished", "done"].includes(status)) return "completed"
  if (["queued", "pending", "waiting", "requested"].includes(status)) return "queued"
  return "running"
}

function resultOf(value: unknown): CiResult["result"] {
  const result = typeof value === "string" ? value.toLowerCase() : ""
  if (["success", "successful", "passed", "green", "ok"].includes(result)) return "success"
  if (["failure", "failed", "unstable", "error", "red"].includes(result)) return "failure"
  if (["cancelled", "canceled", "aborted"].includes(result)) return "cancelled"
  return "unknown"
}

function url(run: RunInfo | undefined): { url?: string } {
  return typeof run?.url === "string" ? { url: run.url } : {}
}

/** "90s", "10m", "1h" in milliseconds. */
export { duration }
