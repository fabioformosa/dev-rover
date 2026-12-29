import { spawn, spawnSync } from "node:child_process"
import { closeSync, mkdtempSync, openSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { availableParallelism, tmpdir } from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { resolveExecutable } from "../src/adapters/exec.ts"
import { CHECK_FACET, coverageRequested, lookupFacet, readOutputTail, recordFacet, safeSnapshot, snapshotUnchanged, type Facet, type TreeSnapshot } from "./check-cache.ts"
import { acquireSlot, childSlotEnvironment, SLOT_TOKEN_ENV } from "./slot-pool.ts"
import { acquireSuiteLock, activeRun, isLinkedWorktree, SUITE_TOKEN_ENV } from "./suite-lock.ts"
import { SHARDS, type ShardName } from "./test-shards.ts"

export interface CheckDefinition {
  readonly id: string
  readonly run: string
  readonly timeoutMs?: number
}

export type CheckStatus = "passed" | "failed" | "timed-out"

export interface CheckResult {
  readonly id: string
  readonly run: string
  readonly status: CheckStatus
  readonly exitCode: number | null
  readonly signal: string | null
  readonly durationMs: number
  readonly logFile: string
  readonly reused: boolean
}

export interface CheckRunSummary {
  readonly ok: boolean
  readonly results: readonly CheckResult[]
  readonly totalMs: number
  readonly logDir: string
  readonly logsRemoved: boolean
  readonly failed: readonly string[]
}

export interface RunChecksOptions {
  readonly root?: string
  readonly concurrency?: number
  readonly env?: NodeJS.ProcessEnv
  readonly tempRoot?: string
  readonly write?: (line: string) => void
}

/**
 * The per-shard ceilings, the pre-orchestrator values scaled by 2.5x so up to three concurrent
 * dev-rover sessions on one machine finish before the timeout (plugin rounds 45m * 2.5 up to 113m
 * to keep headroom over chat.test.ts). Never raise them further to hide contention.
 */
const SHARD_TIMEOUT_MS: Readonly<Record<ShardName, number>> = {
  plugin: 113 * 60_000,
  contract: 50 * 60_000,
  rest: 75 * 60_000,
}

/** The repository checks, in the order their results are reported; ceilings scaled 2.5x for shared-machine load. */
export const REPOSITORY_CHECKS: readonly CheckDefinition[] = [
  { id: "typecheck", run: "npm run typecheck", timeoutMs: 25 * 60_000 },
  { id: "lint", run: "npm run lint", timeoutMs: 50 * 60_000 },
  ...Object.keys(SHARDS).map((shard) => ({
    id: `test-${shard}`,
    run: `node scripts/test-shard.ts ${shard}`,
    timeoutMs: SHARD_TIMEOUT_MS[shard as ShardName],
  })),
  { id: "test-web", run: "npm run test:web", timeoutMs: 25 * 60_000 },
  { id: "test-e2e-web", run: "npm run test:e2e:web", timeoutMs: 75 * 60_000 },
]

/** Bounded parallelism: never more workers than available CPUs, and never an unbounded fan-out. */
export function defaultConcurrency(cpus: number = availableParallelism()): number {
  return Math.max(1, Math.min(4, cpus))
}

/**
 * Test-file workers each shard may use when `concurrency` checks share the machine: split the
 * available CPUs across the active checks (bounded by the normal shard cap) so three shards and
 * lint do not oversubscribe the cores.
 */
export function shardConcurrencyFor(cpus: number, concurrency: number): number {
  return Math.max(1, Math.min(Math.min(4, cpus), Math.floor(cpus / (Math.max(1, concurrency) + 1))))
}

export async function runChecks(checks: readonly CheckDefinition[], options: RunChecksOptions = {}): Promise<CheckRunSummary> {
  assertUniqueIds(checks)
  const root = options.root ?? process.cwd()
  const concurrency = Math.max(1, Math.floor(options.concurrency ?? defaultConcurrency()))
  const env = options.env ?? process.env
  const write = options.write ?? (() => {})
  const logDir = mkdtempSync(path.join(options.tempRoot ?? tmpdir(), `dev-rover-${process.pid}-checks-`))
  const started = Date.now()
  const results = new Array<CheckResult>(checks.length)
  const coverage = coverageRequested(env)
  // Split the machine's cores across the active checks; an explicit user override still wins.
  const checkEnv = env.DEV_ROVER_TEST_CONCURRENCY === undefined
    ? { ...env, DEV_ROVER_TEST_CONCURRENCY: String(shardConcurrencyFor(availableParallelism(), concurrency)) }
    : env
  // The orchestrator acquires a slot for every active check itself; an inherited slot token from the
  // parent check must not make all its workers share one slot.
  const slotEnv = { ...checkEnv }
  delete slotEnv[SLOT_TOKEN_ENV]
  let next = 0
  const worker = async (): Promise<void> => {
    for (;;) {
      const index = next
      next += 1
      if (index >= checks.length) return
      const check = checks[index]!
      results[index] = await runOne(check, { root, env: checkEnv, slotEnv, coverage, logDir, write, defaultTimeoutMs: 75 * 60_000 })
    }
  }
  await Promise.all(Array.from({ length: Math.min(concurrency, checks.length) }, () => worker()))

  const totalMs = Date.now() - started
  const failed = results.filter((result) => result.status !== "passed").map((result) => result.id)
  const ok = failed.length === 0
  if (ok) rmSync(logDir, { recursive: true, force: true })
  return { ok, results, totalMs, logDir, logsRemoved: ok, failed }
}

function assertUniqueIds(checks: readonly CheckDefinition[]): void {
  const seen = new Set<string>()
  for (const check of checks) {
    if (!/^[a-z0-9][a-z0-9-]*$/.test(check.id)) throw new Error(`invalid check id "${check.id}"`)
    if (seen.has(check.id)) throw new Error(`duplicate check id "${check.id}"`)
    seen.add(check.id)
  }
}

/** Only a canonical repository check id and command participates in the green-result cache. */
function facetForCheck(check: CheckDefinition): Facet | undefined {
  const facet = CHECK_FACET[check.id]
  if (facet === undefined) return undefined
  const canonical = REPOSITORY_CHECKS.find((entry) => entry.id === check.id)
  return canonical?.run === check.run ? facet : undefined
}

async function runOne(
  check: CheckDefinition,
  context: {
    root: string
    env: NodeJS.ProcessEnv
    slotEnv: NodeJS.ProcessEnv
    coverage: boolean
    logDir: string
    write: (line: string) => void
    defaultTimeoutMs: number
  },
): Promise<CheckResult> {
  const facet = facetForCheck(check)
  const cacheFacet = facet !== undefined && !context.coverage ? facet : undefined
  let snapshotBefore: TreeSnapshot | undefined = cacheFacet !== undefined ? safeSnapshot(context.root) : undefined
  if (cacheFacet !== undefined && snapshotBefore !== undefined) {
    const hit = lookupFacet({ root: context.root, facet: cacheFacet, fingerprint: snapshotBefore.content, env: context.env })
    if (hit) {
      const result: CheckResult = {
        id: check.id,
        run: check.run,
        status: "passed",
        exitCode: 0,
        signal: null,
        durationMs: hit.entry.durationMs,
        logFile: "",
        reused: true,
      }
      context.write(formatCheckLine(result))
      return result
    }
  }
  const slot = await acquireSlot({
    root: context.root,
    checkId: check.id,
    env: context.slotEnv,
    log: context.write,
  })
  const started = Date.now()
  const logFile = path.join(context.logDir, `${check.id}.log`)
  writeFileSync(logFile, `# check ${check.id}\n$ ${check.run}\n`)
  const fd = openSync(logFile, "a")
  if (cacheFacet !== undefined && snapshotBefore === undefined) snapshotBefore = safeSnapshot(context.root)
  return new Promise<CheckResult>((resolve) => {
    let settled = false
    let timedOut = false
    let timer: NodeJS.Timeout | undefined
    const finish = (exitCode: number | null, signal: string | null, spawnError?: Error): void => {
      if (settled) return
      settled = true
      if (timer) clearTimeout(timer)
      closeSync(fd)
      slot.release()
      if (spawnError) writeFileSync(logFile, `\n# spawn error: ${spawnError.message}\n`, { flag: "a" })
      let status: CheckStatus = "failed"
      if (timedOut) status = "timed-out"
      else if (exitCode === 0 && signal === null && !spawnError) status = "passed"
      const durationMs = Date.now() - started
      const result: CheckResult = {
        id: check.id,
        run: check.run,
        status,
        exitCode,
        signal,
        durationMs,
        logFile,
        reused: false,
      }
      if (status === "passed" && cacheFacet !== undefined && snapshotBefore !== undefined) {
        if (snapshotUnchanged(context.root, snapshotBefore)) {
          recordFacet({
            root: context.root,
            facet: cacheFacet,
            fingerprint: snapshotBefore.content,
            durationMs,
            outputTail: readOutputTail(logFile),
            env: context.env,
          })
        }
      }
      context.write(formatCheckLine(result))
      resolve(result)
    }
    const child = spawn(check.run, {
      cwd: context.root,
      shell: true,
      env: childSlotEnvironment(context.env, slot),
      stdio: ["ignore", fd, fd],
      windowsHide: true,
      detached: process.platform !== "win32",
    })
    child.once("error", (error) => finish(null, null, error))
    child.once("close", (code, signal) => finish(code, signal))
    const timeoutMs = check.timeoutMs ?? context.defaultTimeoutMs
    if (timeoutMs > 0) {
      timer = setTimeout(() => {
        timedOut = true
        killTree(child.pid)
      }, timeoutMs)
    }
  })
}

function killTree(pid: number | undefined): void {
  if (pid === undefined) return
  if (process.platform === "win32") {
    spawnSync(resolveExecutable("taskkill"), ["/pid", String(pid), "/T", "/F"], { stdio: "ignore", windowsHide: true })
    return
  }
  try {
    process.kill(-pid, "SIGKILL")
  } catch {
    try {
      process.kill(pid, "SIGKILL")
    } catch {
      // The process already exited between the timeout and the kill.
    }
  }
}

function statusLabel(status: CheckStatus): string {
  if (status === "passed") return "PASS"
  if (status === "timed-out") return "TIMEOUT"
  return "FAIL"
}

function checkDetail(result: CheckResult): string {
  if (result.status === "passed") return ""
  if (result.signal) return `, signal ${result.signal}`
  if (result.exitCode !== null) return `, exit ${result.exitCode}`
  return ""
}

function formatCheckLine(result: CheckResult): string {
  if (result.reused) {
    return `REUSE   ${result.id.padEnd(16)} ${(result.durationMs / 1000).toFixed(1)}s reused green result`
  }
  const label = statusLabel(result.status)
  const detail = checkDetail(result)
  return `${label.padEnd(7)} ${result.id.padEnd(16)} ${(result.durationMs / 1000).toFixed(1)}s${detail}  log: ${result.logFile}`
}

export function formatSummary(summary: CheckRunSummary, includeHeader = true): string {
  const lines: string[] = []
  if (includeHeader) {
    lines.push("check results:")
    for (const result of summary.results) lines.push(`  ${formatCheckLine(result)}`)
  }
  if (summary.ok) {
    lines.push(`all ${summary.results.length} checks passed`)
  } else {
    lines.push(`${summary.failed.length} of ${summary.results.length} checks failed: ${summary.failed.join(", ")}`)
    lines.push("failing logs:")
    for (const result of summary.results.filter((item) => item.status !== "passed")) lines.push(`  ${result.id}: ${result.logFile}`)
  }
  lines.push(`total: ${(summary.totalMs / 1000).toFixed(1)}s`)
  lines.push(summary.logsRemoved
    ? `check logs: removed on green (${summary.logDir})`
    : `check logs: kept for diagnosis at ${summary.logDir}`)
  return lines.join("\n")
}

interface CliOptions {
  concurrency?: number
  plan?: string
  force: boolean
}

function parseCli(argv: readonly string[]): CliOptions {
  const options: CliOptions = { force: false }
  for (let index = 0; index < argv.length; index++) {
    const argument = argv[index]!
    if (argument === "--force") options.force = true
    else if (argument === "--concurrency") options.concurrency = parseConcurrency(argv[++index])
    else if (argument.startsWith("--concurrency=")) options.concurrency = parseConcurrency(argument.slice("--concurrency=".length))
    else if (argument === "--plan") options.plan = argv[++index]
    else if (argument.startsWith("--plan=")) options.plan = argument.slice("--plan=".length)
    else {
      console.error(`unknown argument "${argument}"`)
      process.exit(2)
    }
  }
  return options
}

function parseConcurrency(value: string | undefined): number {
  const parsed = Number(value)
  if (!Number.isInteger(parsed) || parsed < 1) {
    console.error(`--concurrency needs a positive integer, got "${value ?? ""}"`)
    process.exit(2)
  }
  return parsed
}

function loadPlan(planPath: string | undefined): readonly CheckDefinition[] {
  if (!planPath) return REPOSITORY_CHECKS
  const parsed = JSON.parse(readFileSync(path.resolve(planPath), "utf8")) as unknown
  if (!Array.isArray(parsed)) throw new Error(`plan ${planPath} must be a JSON array of checks`)
  return parsed.map((item) => {
    if (typeof item !== "object" || item === null) throw new Error(`plan ${planPath} contains an invalid check`)
    const check = item as { id?: unknown; run?: unknown; timeoutMs?: unknown }
    if (typeof check.id !== "string" || typeof check.run !== "string") throw new Error(`plan ${planPath} expects string id and run`)
    return {
      id: check.id,
      run: check.run,
      ...(typeof check.timeoutMs === "number" ? { timeoutMs: check.timeoutMs } : {}),
    }
  })
}

async function main(): Promise<void> {
  const options = parseCli(process.argv.slice(2))
  const root = process.cwd()
  const checks = loadPlan(options.plan)
  const force = options.force || process.env.DEV_ROVER_TESTS_ALLOW_RUN === "1"
  const gitExecutable = resolveExecutable("git")

  const lock = acquireSuiteLock({ root, force, log: (line) => console.log(line) })
  if (!lock.ok) {
    console.error(`checks refused: ${lock.reason}`)
    process.exit(2)
  }
  try {
    if (force) {
      console.log("--force: skipping the suite and run guards")
    } else if (isLinkedWorktree(root, gitExecutable)) {
      console.log("linked worktree: the run guard does not apply here")
    } else {
      const dirty = activeRun(root, gitExecutable)
      if (dirty) {
        console.error(`checks refused: the run worktree ${dirty} has uncommitted changes: a dev-rover run is working there.\nRunning checks in the main checkout now reads files that are being written, and a check that times out under load is recorded as a red. Wait for the run, or pass --force.`)
        process.exitCode = 2
        return
      }
    }

    const summary = await runChecks(checks, {
      root,
      concurrency: options.concurrency,
      env: { ...process.env, [SUITE_TOKEN_ENV]: lock.token },
      write: (line) => console.log(line),
    })
    console.log(formatSummary(summary, false))
    process.exitCode = summary.ok ? 0 : 1
  } finally {
    lock.release()
  }
}

if (process.argv[1] !== undefined && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await main()
}
