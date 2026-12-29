import { mkdirSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { formatDuration, positiveDuration } from "../config/index.ts"
import type { CheckConfig } from "../config/index.ts"
import type { CheckResult, ChecksPort, Workspace } from "../engine/types.ts"
import { shell, tail } from "./exec.ts"

/**
 * Where the check logs go unless the caller names a directory: one folder per branch under the temp
 * folder. Nothing in the product deletes them; `npm run test:clean` reaps the ones a day old.
 */
export const DEFAULT_CHECK_LOG_DIR = path.join(tmpdir(), "dev-rover", "logs")

export interface ShellChecksOptions {
  /** Where the full logs go; the report carries the tail and the path. */
  logDir?: string
  /** The ceiling of checks that declare none, in milliseconds. */
  timeout?: number
  /** The run's stop: kills the running check. */
  signal?: AbortSignal
}

/** The checks are commands from the configuration, run as written in the workspace. Nothing is guessed. */
export class ShellChecks implements ChecksPort {
  private readonly logDir: string
  private readonly timeout: number
  private readonly signal: AbortSignal | undefined

  constructor(options: ShellChecksOptions = {}) {
    this.logDir = options.logDir ?? DEFAULT_CHECK_LOG_DIR
    this.timeout = options.timeout ?? 30 * 60_000
    this.signal = options.signal
  }

  async run(workspace: Workspace, checks: CheckConfig[], timeouts: Readonly<Record<string, number>> = {}): Promise<CheckResult[]> {
    const results: CheckResult[] = []
    const dir = path.join(this.logDir, workspace.branch.replace(/[^A-Za-z0-9._-]+/g, "-"))
    mkdirSync(dir, { recursive: true })
    for (const check of checks) {
      const timeout = timeouts[check.id] ?? (check.timeout ? positiveDuration(check.timeout) : this.timeout)
      results.push(await this.runCheck(workspace, check, dir, timeout))
    }
    return results
  }

  private async runCheck(workspace: Workspace, check: CheckConfig, dir: string, timeout: number): Promise<CheckResult> {
    const started = Date.now()
    const result = await shell(check.run, { cwd: workspace.path, timeout, ...(this.signal ? { signal: this.signal } : {}) })
    const durationMs = Date.now() - started
    const timedOut = result.killed === "timeout"
    const ending = endingLabel(result.killed, result.code, timeout)
    const stderr = result.stderr ? `\n${result.stderr}` : ""
    const diagnostic = result.cleanupFailed ? result.cleanupDiagnostic ?? "containment cleanup failed" : undefined
    const diagnosticLine = diagnostic ? `\n${diagnostic}` : ""
    const output = `$ ${check.run}\n${result.stdout}${stderr}${diagnosticLine}\n(${ending}, ${durationMs} ms, ceiling ${formatDuration(timeout)})\n`
    const logPath = path.join(dir, `${check.id}-${started}.log`)
    writeFileSync(logPath, output)
    const ok = result.code === 0 && !result.cleanupFailed
    const why = timeoutLine(check.id, result.killed, timeout) + diagnosticLine
    // A passing check carries its tail too: the review brief shows it as the evidence of the green.
    return {
      id: check.id, ok, blocking: check.blocking ?? true, logPath, tail: tail(`${result.stdout}\n${result.stderr}${why}`),
      durationMs, timeoutMs: timeout, ...(timedOut ? { timedOut: true as const } : {}),
    }
  }
}

function endingLabel(killed: "timeout" | "aborted" | undefined, code: number, timeout: number): string {
  if (killed === "timeout") return `timed out after ${formatDuration(timeout)}`
  if (killed === "aborted") return "killed: the run was stopped"
  return `exit ${code}`
}

function timeoutLine(id: string, killed: "timeout" | "aborted" | undefined, timeout: number): string {
  if (killed !== "timeout") return ""
  return `\n${id} timed out after ${formatDuration(timeout)} and was killed`
}
