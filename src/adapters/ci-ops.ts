import type { CiPort, CiResult } from "../engine/types.ts"
import { runOperation, type Invoker, type Operation } from "./operations.ts"

type CiInput = Parameters<CiPort["waitFor"]>[0]

/** A CI run as the operations answer it, after select/map. */
interface RunInfo {
  id?: unknown
  sha?: unknown
  /** queued | running | completed (any other value counts as running). */
  status?: unknown
  /** success | failure | cancelled | … */
  result?: unknown
  url?: unknown
}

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
 * dev-rover waits by itself, without a model: it polls `find` (scope: repo, sha, branch) until the
 * run of exactly that commit completes, then reads its log tail with `logs` on a failure.
 *
 * - `find`: the runs of the branch, or the one of the commit: `[{ id, sha?, status, result?, url? }]`;
 *   a run without `sha` is taken as the commit's only when the answer has one run;
 * - `status` (optional): the same shape for one run (scope: run); without it `find` is asked again;
 * - `logs` (optional): the log text of a run (scope: run).
 *
 * Options: `poll` (seconds between two looks, default 30); the timeouts are `policy.ci.queue_timeout`
 * and `run_timeout`.
 */
export class OperationCi implements CiPort {
  private operations: Record<string, Operation>
  private options: Record<string, unknown>
  private invoker: Invoker
  private adapter: string
  private queueTimeout: number
  private runTimeout: number
  private poll: number
  private clock: Clock
  private signal: AbortSignal | undefined

  constructor(input: { adapter: string; options: Record<string, unknown>; invoker: Invoker; queueTimeout: string; runTimeout: string; clock?: Clock; signal?: AbortSignal }) {
    const operations = input.options.operations as Record<string, Operation> | undefined
    if (!operations?.find) throw new Error(`ci adapter "${input.adapter}": options.operations.find is missing`)
    this.operations = operations
    this.options = input.options
    this.invoker = input.invoker
    this.adapter = input.adapter
    this.queueTimeout = duration(input.queueTimeout)
    this.runTimeout = duration(input.runTimeout)
    this.poll = (typeof input.options.poll === "number" ? input.options.poll : 30) * 1000
    this.clock = input.clock ?? realClock
    this.signal = input.signal
  }

  async waitFor(input: CiInput): Promise<CiResult> {
    const started = this.clock.now()
    let running: number | undefined
    let run: RunInfo | undefined
    for (;;) {
      if (this.signal?.aborted) return { result: "unknown", ...url(run) }
      run = run?.id !== undefined && this.operations.status ? await this.status(run, input) : await this.find(input)
      if (run?.sha !== undefined && String(run.sha) !== input.sha) run = undefined
      const status = run ? statusOf(run) : "missing"
      if (status === "completed") return this.finish(run!, input)
      const now = this.clock.now()
      if (status === "running") running ??= now
      if (running === undefined && now - started > this.queueTimeout) return { result: "timeout", ...url(run) }
      if (running !== undefined && now - running > this.runTimeout) return { result: "timeout", ...url(run) }
      await this.clock.sleep(this.poll, this.signal)
    }
  }

  private async find(input: CiInput): Promise<RunInfo | undefined> {
    const answer = await this.run("find", input)
    const runs = (Array.isArray(answer) ? answer : answer ? [answer] : []) as RunInfo[]
    return runs.find((run) => run.sha !== undefined && String(run.sha) === input.sha)
      ?? (!input.requireSha && runs.length === 1 && runs[0]!.sha === undefined ? runs[0] : undefined)
  }

  private async status(run: RunInfo, input: { repo: string; sha: string; branch: string }): Promise<RunInfo> {
    const answer = (await this.run("status", { ...input, run })) as RunInfo | undefined
    return { ...run, ...answer }
  }

  private async finish(run: RunInfo, input: { repo: string; sha: string; branch: string }): Promise<CiResult> {
    const result = resultOf(run.result)
    let logTail: string | undefined
    if (result === "failure" && this.operations.logs) {
      try {
        const log = await this.run("logs", { ...input, run })
        logTail = (typeof log === "string" ? log : JSON.stringify(log)).replace(/\s+$/, "").split(/\r?\n/).slice(-40).join("\n")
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

/** Each repository can have its own CI options (a job, a workflow): the port picks the adapter of the repository. */
export class CiByRepo implements CiPort {
  private adapterOf: (repo: string) => CiPort | undefined

  constructor(adapterOf: (repo: string) => CiPort | undefined) {
    this.adapterOf = adapterOf
  }

  async waitFor(input: CiInput): Promise<CiResult> {
    const adapter = this.adapterOf(input.repo)
    return adapter ? adapter.waitFor(input) : { result: "success" }
  }
}

function statusOf(run: RunInfo): "queued" | "running" | "completed" {
  const status = String(run.status ?? (run.result !== undefined && run.result !== null ? "completed" : "queued")).toLowerCase()
  if (["completed", "complete", "finished", "done"].includes(status)) return "completed"
  if (["queued", "pending", "waiting", "requested"].includes(status)) return "queued"
  return "running"
}

function resultOf(value: unknown): CiResult["result"] {
  const result = String(value ?? "").toLowerCase()
  if (["success", "successful", "passed", "green", "ok"].includes(result)) return "success"
  if (["failure", "failed", "unstable", "error", "red"].includes(result)) return "failure"
  if (["cancelled", "canceled", "aborted"].includes(result)) return "cancelled"
  return "unknown"
}

function url(run: RunInfo | undefined): { url?: string } {
  return typeof run?.url === "string" ? { url: run.url } : {}
}

/** "90s", "10m", "1h" in milliseconds. */
export function duration(text: string): number {
  const match = /^(\d+)(s|m|h)$/.exec(text)
  if (!match) throw new Error(`invalid duration "${text}"`)
  return Number(match[1]) * { s: 1000, m: 60_000, h: 3_600_000 }[match[2] as "s" | "m" | "h"]
}
