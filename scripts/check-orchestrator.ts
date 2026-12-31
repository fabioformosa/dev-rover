import { closeSync, mkdtempSync, openSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { availableParallelism, tmpdir } from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { runContainedCommand } from "../src/adapters/containment.ts"
import { resolveExecutable } from "../src/adapters/exec.ts"
import { CHECK_FACET, coverageRequested, readOutputTail, safeSnapshot, snapshotUnchanged, type Facet, type TreeSnapshot } from "./check-cache.ts"
import { resolveFacetStep } from "./check-facet.ts"
import { createTaskInputContext, lookupTaskFacet, recordTaskFacet, type TaskInputContext } from "./check-inputs.ts"
import { acquireSlot, childSlotEnvironment, SLOT_TOKEN_ENV } from "./slot-pool.ts"
import { acquireSuiteLock, activeRun, isLinkedWorktree, SUITE_TOKEN_ENV } from "./suite-lock.ts"
import { planChangedChecks, planChangedChecksFromGit, type CheckSelectionPlan, type FallbackKind } from "./test-changed.ts"
import { SHARDS, type ShardName } from "./test-shards.ts"

export type CheckScope = "full" | "selected" | "changed-files"

export interface CheckDefinition {
  readonly id: string
  readonly run: string
  readonly timeoutMs?: number
  /** How much of the facet this command covers; omitted or `full` means the complete facet. */
  readonly scope?: CheckScope
}

export interface DeferredCheck {
  readonly id: string
  readonly reason: string
}

export interface LocalGatePlan {
  readonly mode: "full" | "affected"
  readonly scope: "complete" | "selected"
  readonly reason: string
  readonly fallback?: FallbackKind
  readonly selection?: CheckSelectionPlan
  readonly planningMs?: number
  readonly checks: readonly CheckDefinition[]
  readonly deferred: readonly DeferredCheck[]
}

export type CheckStatus = "passed" | "failed" | "timed-out"

export interface CheckResult {
  readonly id: string
  readonly run: string
  readonly status: CheckStatus
  readonly exitCode: number | null
  readonly signal: string | null
  /** Execution time after the slot was acquired (for a reused result, the cache lookup time). */
  readonly durationMs: number
  /** Time spent waiting for a machine-wide check slot before the command started. */
  readonly queueMs: number
  /** Actual elapsed time for this task, from pickup to completion, including queue and lookup. */
  readonly wallMs: number
  readonly queuedAt: number
  readonly startedAt: number
  readonly finishedAt: number
  /** Duration recorded in the green cache entry; only present on a reused result. */
  readonly recordedMs?: number
  readonly logFile: string
  readonly reused: boolean
  readonly scope?: CheckScope
}

export interface CriticalPath {
  /** Tasks on the chain that determines the elapsed wall time, in execution order. */
  readonly taskIds: readonly string[]
  readonly totalMs: number
  readonly queueMs: number
}

export interface CheckRunSummary {
  readonly ok: boolean
  readonly results: readonly CheckResult[]
  readonly totalMs: number
  readonly criticalPath: CriticalPath
  readonly logDir: string
  readonly logsRemoved: boolean
  readonly failed: readonly string[]
  readonly deferred: readonly DeferredCheck[]
}

export interface RunChecksOptions {
  readonly root?: string
  readonly concurrency?: number
  readonly env?: NodeJS.ProcessEnv
  readonly tempRoot?: string
  readonly write?: (line: string) => void
  readonly deferred?: readonly DeferredCheck[]
}

/** The per-shard ceilings declared before the orchestrator (plugin keeps 45m headroom over chat.test.ts): never raise them to hide contention. */
const SHARD_TIMEOUT_MS: Readonly<Record<ShardName, number>> = {
  plugin: 45 * 60_000,
  contract: 20 * 60_000,
  rest: 30 * 60_000,
}

/** The repository checks, in the order their results are reported. */
export const REPOSITORY_CHECKS: readonly CheckDefinition[] = [
  { id: "typecheck", run: "npm run typecheck", timeoutMs: 10 * 60_000 },
  { id: "lint", run: "npm run lint", timeoutMs: 20 * 60_000 },
  ...Object.keys(SHARDS).map((shard) => ({
    id: `test-${shard}`,
    run: `node scripts/test-shard.ts ${shard}`,
    timeoutMs: SHARD_TIMEOUT_MS[shard as ShardName],
  })),
  { id: "test-web", run: "npm run test:web", timeoutMs: 10 * 60_000 },
  { id: "test-e2e-web", run: "npm run test:e2e:web", timeoutMs: 30 * 60_000 },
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

function repositoryCheck(id: string): CheckDefinition {
  const check = REPOSITORY_CHECKS.find((entry) => entry.id === id)
  if (check === undefined) throw new Error(`unknown repository check "${id}"`)
  return check
}

function shellQuote(value: string): string {
  return `"${value.replaceAll('"', '\\"')}"`
}

function resolvedCommand(step: readonly string[], root: string): string {
  const resolved = resolveFacetStep(step, root)
  return [resolved.command, ...resolved.args].map(shellQuote).join(" ")
}

function completeCheck(id: string): CheckDefinition {
  return { ...repositoryCheck(id), scope: "full" }
}

function selectedLintCheck(root: string, files: readonly string[]): CheckDefinition {
  const canonical = repositoryCheck("lint")
  return {
    id: "lint",
    run: resolvedCommand(["eslint", "--config", "tooling/sonar/eslint.config.js", ...files], root),
    ...(canonical.timeoutMs !== undefined ? { timeoutMs: canonical.timeoutMs } : {}),
    scope: "changed-files",
  }
}

function selectedNodeCheck(root: string, files: readonly string[]): CheckDefinition {
  return {
    id: "test-node",
    run: [process.execPath, "scripts/test-suite.ts", ...files].map(shellQuote).join(" "),
    timeoutMs: 45 * 60_000,
    scope: "selected",
  }
}

function selectedWebCheck(root: string, files: readonly string[]): CheckDefinition {
  const canonical = repositoryCheck("test-web")
  return {
    id: "test-web",
    run: resolvedCommand(["vitest", "run", "--config", "vitest.web.config.ts", ...files], root),
    ...(canonical.timeoutMs !== undefined ? { timeoutMs: canonical.timeoutMs } : {}),
    scope: "selected",
  }
}

/** Complete plan used as the documented full command and as the explicit rollback target. */
export function buildFullGatePlan(reason = "complete check plan"): LocalGatePlan {
  return { mode: "full", scope: "complete", reason, checks: [...REPOSITORY_CHECKS], deferred: [] }
}

function planTypecheck(plan: CheckSelectionPlan, checks: CheckDefinition[], deferred: DeferredCheck[]): void {
  if (plan.checks.typecheck.mode === "full") checks.push(completeCheck("typecheck"))
  else deferred.push({ id: "typecheck", reason: plan.checks.typecheck.reason })
}

function planLint(plan: CheckSelectionPlan, root: string, checks: CheckDefinition[], deferred: DeferredCheck[]): void {
  if (plan.checks.lint.mode === "full") {
    checks.push(completeCheck("lint"))
    return
  }
  if (plan.checks.lint.mode === "changed-files" && plan.checks.lint.files.length > 0) {
    checks.push(selectedLintCheck(root, plan.checks.lint.files))
    deferred.push({
      id: "lint",
      reason: `full lint deferred; changed-files lint ran on ${plan.checks.lint.files.length} file(s)`,
    })
    return
  }
  deferred.push({ id: "lint", reason: plan.checks.lint.reason })
}

function planNodeTests(plan: CheckSelectionPlan, root: string, checks: CheckDefinition[], deferred: DeferredCheck[]): void {
  const selected = plan.nodeMode === "selected" && plan.nodeTests.length > 0
  const reason = selected
    ? `selected Node tests ran on ${plan.nodeTests.length} file(s); full shard deferred`
    : "no Node test selected"
  if (selected) checks.push(selectedNodeCheck(root, plan.nodeTests))
  for (const shard of Object.keys(SHARDS)) deferred.push({ id: `test-${shard}`, reason })
}

function planWebTests(plan: CheckSelectionPlan, root: string, checks: CheckDefinition[], deferred: DeferredCheck[]): void {
  if (plan.webMode === "selected" && plan.webTests.length > 0) {
    checks.push(selectedWebCheck(root, plan.webTests))
    deferred.push({
      id: "test-web",
      reason: `full web suite deferred; selected web tests ran on ${plan.webTests.length} file(s)`,
    })
    return
  }
  if (plan.webMode === "full") checks.push(completeCheck("test-web"))
  else deferred.push({ id: "test-web", reason: "no web test selected" })
}

function planE2e(plan: CheckSelectionPlan, checks: CheckDefinition[], deferred: DeferredCheck[]): void {
  if (plan.checks.e2e.mode === "full") checks.push(completeCheck("test-e2e-web"))
  else deferred.push({ id: "test-e2e-web", reason: plan.checks.e2e.reason })
}

function affectedPlanReason(plan: CheckSelectionPlan, checkCount: number): string {
  if (plan.changed.length === 0) return "no changed files: no local check selected"
  if (plan.docsOnly) return `${plan.changed.length} documentation-only file(s) changed: no local check selected`
  return `affected plan selected ${checkCount} check(s) for ${plan.changed.length} changed file(s)`
}

/**
 * Translates the affected selection into concrete local checks. Every complete-plan facet is either
 * run in full, partially run in selected scope, or listed as explicitly deferred: selected green is
 * never reported as full green. Shared/uncertain/unmapped/missing-base plans take the complete plan.
 */
export function buildAffectedGatePlan(plan: CheckSelectionPlan, root: string, planningMs = 0): LocalGatePlan {
  if (plan.fallback !== undefined) {
    const detail = plan.fallbackReason === undefined ? "" : `: ${plan.fallbackReason}`
    return {
      mode: "affected",
      scope: "complete",
      reason: `full fallback (${plan.fallback})${detail}`,
      fallback: plan.fallback,
      selection: plan,
      planningMs,
      checks: [...REPOSITORY_CHECKS],
      deferred: [],
    }
  }
  const checks: CheckDefinition[] = []
  const deferred: DeferredCheck[] = []
  planTypecheck(plan, checks, deferred)
  planLint(plan, root, checks, deferred)
  planNodeTests(plan, root, checks, deferred)
  planWebTests(plan, root, checks, deferred)
  planE2e(plan, checks, deferred)
  return {
    mode: "affected",
    scope: "selected",
    reason: affectedPlanReason(plan, checks.length),
    selection: plan,
    planningMs,
    checks,
    deferred,
  }
}

/** Plans the affected local gate from Git, with the same change discovery as check:selection. */
export function planAffectedLocalGate(root = process.cwd()): LocalGatePlan {
  const outcome = planChangedChecksFromGit(root)
  return buildAffectedGatePlan(outcome.plan, root, outcome.planningMs)
}

/** Plans the affected local gate from an explicit file list (used by the latency baseline). */
export function planAffectedLocalGateForFiles(files: readonly string[], root = process.cwd()): LocalGatePlan {
  return buildAffectedGatePlan(planChangedChecks(files, root), root)
}

export type GateMode = "full" | "affected"

/**
 * Resolves the local gate mode. The rollback switch `DEV_ROVER_CHECK_MODE=full` forces the complete
 * plan even when the repository declares `--affected`; default stays the complete plan.
 */
export function resolveGateMode(requested: { affected?: boolean; full?: boolean }, env: NodeJS.ProcessEnv = process.env): GateMode {
  const raw = env.DEV_ROVER_CHECK_MODE?.trim().toLowerCase()
  if (raw !== undefined && raw !== "" && raw !== "full" && raw !== "affected") {
    throw new Error(`unknown DEV_ROVER_CHECK_MODE "${env.DEV_ROVER_CHECK_MODE}": one of full, affected`)
  }
  if (requested.full === true || raw === "full") return "full"
  if (requested.affected === true || raw === "affected") return "affected"
  return "full"
}

export function formatLocalGate(plan: LocalGatePlan): string[] {
  const lines: string[] = []
  if (plan.mode === "full") lines.push(`local gate: complete check plan (${plan.reason})`)
  else if (plan.scope === "complete") lines.push(`local gate: affected plan fell back to the complete check plan (${plan.reason})`)
  else lines.push(`local gate: affected plan (${plan.reason})`)
  if (plan.selection !== undefined && plan.planningMs !== undefined) {
    lines.push(`local gate: planning ${plan.planningMs.toFixed(1)}ms; changed ${plan.selection.changed.length} file(s); fallback ${plan.fallback ?? "none"}`)
  }
  const selected = plan.checks.map((check) => check.scope !== undefined && check.scope !== "full" ? `${check.id} (${check.scope})` : check.id)
  const selectedLabel = selected.length > 0 ? selected.join(", ") : "none"
  const deferredLabel = plan.deferred.length > 0 ? plan.deferred.map((check) => `${check.id} (${check.reason})`).join(", ") : "none"
  lines.push(`local gate: selected checks: ${selectedLabel}`)
  lines.push(`local gate: deferred checks: ${deferredLabel}`)
  if (plan.scope === "selected") lines.push("local gate: selected green is not full green; deferred checks are not proven")
  return lines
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
  const inputContexts = new Map<string, TaskInputContext | undefined>()
  let next = 0
  const worker = async (): Promise<void> => {
    for (;;) {
      const index = next
      next += 1
      if (index >= checks.length) return
      const check = checks[index]!
      const queuedAt = Date.now()
      results[index] = await runOne(check, { root, env: checkEnv, slotEnv, coverage, logDir, write, defaultTimeoutMs: 30 * 60_000, inputContexts }, queuedAt)
    }
  }
  await Promise.all(Array.from({ length: Math.min(concurrency, checks.length) }, () => worker()))

  const totalMs = Date.now() - started
  const criticalPath = criticalPathOf(results)
  const failed = results.filter((result) => result.status !== "passed").map((result) => result.id)
  const ok = failed.length === 0
  if (ok) rmSync(logDir, { recursive: true, force: true })
  return { ok, results, totalMs, criticalPath, logDir, logsRemoved: ok, failed, deferred: options.deferred ?? [] }
}

/**
 * The chain of tasks that accounts for the elapsed time: the latest-finishing task and the tasks
 * that preceded it before it started, including a task that released the slot it waited for.
 */
export function criticalPathOf(results: readonly CheckResult[]): CriticalPath {
  if (results.length === 0) return { taskIds: [], totalMs: 0, queueMs: 0 }
  const end = results.reduce((latest, result) => result.finishedAt >= latest.finishedAt ? result : latest)
  const chain: CheckResult[] = [end]
  const used = new Set<string>([end.id])
  let current = end
  for (;;) {
    let predecessor: CheckResult | undefined
    for (const candidate of results) {
      if (used.has(candidate.id) || candidate.finishedAt > current.startedAt) continue
      if (predecessor === undefined || candidate.finishedAt > predecessor.finishedAt) predecessor = candidate
    }
    if (predecessor === undefined) break
    chain.push(predecessor)
    used.add(predecessor.id)
    current = predecessor
  }
  chain.reverse()
  return {
    taskIds: chain.map((result) => result.id),
    totalMs: Math.max(0, end.finishedAt - chain[0]!.queuedAt),
    queueMs: chain.reduce((sum, result) => sum + result.queueMs, 0),
  }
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

interface CheckContext {
  root: string
  env: NodeJS.ProcessEnv
  slotEnv: NodeJS.ProcessEnv
  coverage: boolean
  logDir: string
  write: (line: string) => void
  defaultTimeoutMs: number
  inputContexts: Map<string, TaskInputContext | undefined>
}

function inputContextFor(context: CheckContext, snapshot: TreeSnapshot): TaskInputContext | undefined {
  if (context.inputContexts.has(snapshot.content)) return context.inputContexts.get(snapshot.content)
  const created = createTaskInputContext(context.root, snapshot)
  context.inputContexts.set(snapshot.content, created)
  return created
}

interface ContainedOutcome {
  exitCode: number | null
  signal: string | null
  timedOut: boolean
  cleanupFailed: boolean
  cleanupDiagnostic: string | undefined
  spawnError: string | undefined
  /** When the command stopped, captured before the slot is released in the finally block. */
  completedAt: number
}

function cachedCheckResult(check: CheckDefinition, context: CheckContext, cacheFacet: Facet | undefined, snapshotBefore: TreeSnapshot | undefined, inputContext: TaskInputContext | undefined, queuedAt: number): CheckResult | undefined {
  if (cacheFacet === undefined || snapshotBefore === undefined || inputContext === undefined) return undefined
  const hit = lookupTaskFacet({ root: context.root, facet: cacheFacet, context: inputContext, env: context.env })
  if (!hit) return undefined
  const finishedAt = Date.now()
  const result: CheckResult = {
    id: check.id,
    run: check.run,
    status: "passed",
    exitCode: 0,
    signal: null,
    durationMs: finishedAt - queuedAt,
    queueMs: 0,
    wallMs: finishedAt - queuedAt,
    queuedAt,
    startedAt: queuedAt,
    finishedAt,
    recordedMs: hit.entry.durationMs,
    logFile: "",
    reused: true,
    scope: check.scope ?? "full",
  }
  context.write(formatCheckLine(result))
  return result
}

async function runContainedCheck(check: CheckDefinition, context: CheckContext, fd: number, slot: Awaited<ReturnType<typeof acquireSlot>>): Promise<ContainedOutcome> {
  const timeoutMs = check.timeoutMs ?? context.defaultTimeoutMs
  try {
    const result = await runContainedCommand({
      shell: true,
      command: check.run,
      cwd: context.root,
      env: childSlotEnvironment(context.env, slot),
      ...(timeoutMs > 0 ? { timeout: timeoutMs } : {}),
      stdio: { stdoutFd: fd, stderrFd: fd },
    })
    return {
      exitCode: result.exitCode,
      signal: result.signal,
      timedOut: result.killed === "timeout",
      cleanupFailed: result.cleanupFailed === true,
      cleanupDiagnostic: result.cleanupDiagnostic,
      spawnError: undefined,
      completedAt: Date.now(),
    }
  } catch (error) {
    return {
      exitCode: null,
      signal: null,
      timedOut: false,
      cleanupFailed: false,
      cleanupDiagnostic: undefined,
      spawnError: error instanceof Error ? error.message : String(error),
      completedAt: Date.now(),
    }
  } finally {
    closeSync(fd)
    slot.release()
  }
}

function classifyOutcome(outcome: ContainedOutcome): CheckStatus {
  if (outcome.timedOut) return "timed-out"
  if (outcome.exitCode === 0 && outcome.signal === null && !outcome.spawnError && !outcome.cleanupFailed) return "passed"
  return "failed"
}

function writeOutcomeDiagnostics(logFile: string, outcome: ContainedOutcome): void {
  if (outcome.spawnError) writeFileSync(logFile, `\n# spawn error: ${outcome.spawnError}\n`, { flag: "a" })
  if (outcome.cleanupFailed) writeFileSync(logFile, `\n# cleanup failure: ${outcome.cleanupDiagnostic ?? "containment cleanup failed"}\n`, { flag: "a" })
}

function recordGreenFacet(result: CheckResult, cacheFacet: Facet | undefined, snapshotBefore: TreeSnapshot | undefined, inputContext: TaskInputContext | undefined, context: CheckContext): void {
  if (result.status !== "passed" || cacheFacet === undefined || snapshotBefore === undefined || inputContext === undefined) return
  if (!snapshotUnchanged(context.root, snapshotBefore)) return
  recordTaskFacet({
    root: context.root,
    facet: cacheFacet,
    context: inputContext,
    durationMs: result.durationMs,
    outputTail: readOutputTail(result.logFile),
    env: context.env,
  })
}

async function runOne(check: CheckDefinition, context: CheckContext, queuedAt: number): Promise<CheckResult> {
  const facet = facetForCheck(check)
  const cacheFacet = facet !== undefined && !context.coverage ? facet : undefined
  let snapshotBefore: TreeSnapshot | undefined = cacheFacet !== undefined ? safeSnapshot(context.root) : undefined
  let inputContext: TaskInputContext | undefined = snapshotBefore === undefined ? undefined : inputContextFor(context, snapshotBefore)
  const cached = cachedCheckResult(check, context, cacheFacet, snapshotBefore, inputContext, queuedAt)
  if (cached) return cached
  const slotRequestedAt = Date.now()
  const slot = await acquireSlot({
    root: context.root,
    checkId: check.id,
    env: context.slotEnv,
    log: context.write,
  })
  const started = Date.now()
  const queueMs = started - slotRequestedAt
  const logFile = path.join(context.logDir, `${check.id}.log`)
  writeFileSync(logFile, `# check ${check.id}\n$ ${check.run}\n`)
  const fd = openSync(logFile, "a")
  if (cacheFacet !== undefined && (snapshotBefore === undefined || inputContext === undefined)) {
    snapshotBefore = safeSnapshot(context.root)
    inputContext = snapshotBefore === undefined ? undefined : inputContextFor(context, snapshotBefore)
  }
  const outcome = await runContainedCheck(check, context, fd, slot)
  writeOutcomeDiagnostics(logFile, outcome)
  const finishedAt = outcome.completedAt
  const result: CheckResult = {
    id: check.id,
    run: check.run,
    status: classifyOutcome(outcome),
    exitCode: outcome.exitCode,
    signal: outcome.signal,
    durationMs: finishedAt - started,
    queueMs,
    wallMs: finishedAt - queuedAt,
    queuedAt,
    startedAt: started,
    finishedAt,
    logFile,
    reused: false,
    scope: check.scope ?? "full",
  }
  recordGreenFacet(result, cacheFacet, snapshotBefore, inputContext, context)
  context.write(formatCheckLine(result))
  return result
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

function scopeLabel(result: CheckResult): string {
  return result.scope !== undefined && result.scope !== "full" ? ` (${result.scope})` : ""
}

function ranSummary(result: CheckResult): string {
  return `${result.id}${scopeLabel(result)}`
}

function reusedSummary(result: CheckResult): string {
  const recorded = ((result.recordedMs ?? result.durationMs) / 1000).toFixed(1)
  const wall = (result.wallMs / 1000).toFixed(1)
  return `${result.id}${scopeLabel(result)} (recorded ${recorded}s, wall ${wall}s)`
}

function formatCheckLine(result: CheckResult): string {
  if (result.reused) {
    const recorded = result.recordedMs ?? result.durationMs
    return `REUSE   ${result.id.padEnd(16)} ${(recorded / 1000).toFixed(1)}s reused green result`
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
  if (summary.criticalPath.taskIds.length > 0) {
    const queue = summary.criticalPath.queueMs > 0 ? `, queue ${(summary.criticalPath.queueMs / 1000).toFixed(1)}s` : ""
    lines.push(`critical path: ${summary.criticalPath.taskIds.join(" -> ")} (${(summary.criticalPath.totalMs / 1000).toFixed(1)}s${queue})`)
  }
  const ran = summary.results.filter((result) => !result.reused)
  const reused = summary.results.filter((result) => result.reused)
  const ranLabel = ran.length > 0 ? ran.map(ranSummary).join(", ") : "none"
  const reusedLabel = reused.length > 0 ? reused.map(reusedSummary).join(", ") : "none"
  const deferredLabel = summary.deferred.length > 0 ? summary.deferred.map((check) => `${check.id} (${check.reason})`).join(", ") : "none"
  lines.push(`ran: ${ranLabel}`)
  lines.push(`reused: ${reusedLabel}`)
  lines.push(`deferred: ${deferredLabel}`)
  lines.push(summary.logsRemoved
    ? `check logs: removed on green (${summary.logDir})`
    : `check logs: kept for diagnosis at ${summary.logDir}`)
  return lines.join("\n")
}

interface CliOptions {
  concurrency?: number
  plan?: string
  report?: string
  force: boolean
  affected: boolean
  full: boolean
  shadowSelection: boolean
  shadowReport?: string
}

function parseCli(argv: readonly string[]): CliOptions {
  const options: CliOptions = { force: false, affected: false, full: false, shadowSelection: false }
  for (let index = 0; index < argv.length; index++) {
    const argument = argv[index]!
    if (argument === "--force") options.force = true
    else if (argument === "--affected") options.affected = true
    else if (argument === "--full") options.full = true
    else if (argument === "--concurrency") options.concurrency = parseConcurrency(argv[++index])
    else if (argument.startsWith("--concurrency=")) options.concurrency = parseConcurrency(argument.slice("--concurrency=".length))
    else if (argument === "--plan") options.plan = argv[++index]
    else if (argument.startsWith("--plan=")) options.plan = argument.slice("--plan=".length)
    else if (argument === "--report") options.report = argv[++index]
    else if (argument.startsWith("--report=")) options.report = argument.slice("--report=".length)
    else if (argument === "--shadow-selection") options.shadowSelection = true
    else if (argument === "--shadow-report") options.shadowReport = argv[++index]
    else if (argument.startsWith("--shadow-report=")) options.shadowReport = argument.slice("--shadow-report=".length)
    else {
      console.error(`unknown argument "${argument}"`)
      process.exit(2)
    }
  }
  return options
}

export interface SelectionShadowReport {
  readonly schemaVersion: 1
  readonly generatedAt: string
  readonly authoritative: "complete"
  readonly planningMs: number
  readonly selection: CheckSelectionPlan
  readonly completeChecks: readonly { readonly id: string; readonly run: string }[]
  readonly ok: boolean
  readonly failed: readonly string[]
  readonly totalMs: number
}

/** Human-readable shadow selection lines; the complete plan still decides pass/fail. */
export function formatShadowSelection(selection: CheckSelectionPlan, planningMs: number, completeChecks: readonly CheckDefinition[]): string[] {
  const node = selection.nodeMode === "full" ? "full" : `${selection.nodeMode} (${selection.nodeTests.length} files)`
  const web = selection.webMode === "full" ? "full" : `${selection.webMode} (${selection.webTests.length} files)`
  const fallbackName = selection.fallback ?? "none"
  const fallbackDetail = selection.fallbackReason === undefined ? "" : ` (${selection.fallbackReason})`
  const lines = [
    "shadow selection: advisory only; the complete check plan below is authoritative and selection never skips a check",
    `shadow selection: planning ${planningMs.toFixed(1)}ms; changed ${selection.changed.length} files; fallback ${fallbackName}${fallbackDetail}`,
    `shadow selection: typecheck ${selection.checks.typecheck.mode}; lint ${selection.checks.lint.mode}; node-tests ${node}; web-tests ${web}; e2e ${selection.checks.e2e.mode}`,
    `shadow selection: complete plan runs ${completeChecks.length} checks: ${completeChecks.map((check) => check.id).join(", ")}`,
  ]
  return lines
}

function writeShadowReport(root: string, reportPath: string, report: SelectionShadowReport): void {
  writeFileSync(path.resolve(root, reportPath), `${JSON.stringify(report, null, 2)}\n`)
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

function enforceRunGuards(root: string, force: boolean, gitExecutable: string): boolean {
  if (force) {
    console.log("--force: skipping the suite and run guards")
    return true
  }
  if (isLinkedWorktree(root, gitExecutable)) {
    console.log("linked worktree: the run guard does not apply here")
    return true
  }
  const dirty = activeRun(root, gitExecutable)
  if (!dirty) return true
  console.error(`checks refused: the run worktree ${dirty} has uncommitted changes: a dev-rover run is working there.\nRunning checks in the main checkout now reads files that are being written, and a check that times out under load is recorded as a red. Wait for the run, or pass --force.`)
  process.exitCode = 2
  return false
}

interface ShadowRun {
  readonly plan: CheckSelectionPlan
  readonly planningMs: number
}

function reportShadow(root: string, checks: readonly CheckDefinition[], summary: Awaited<ReturnType<typeof runChecks>>, shadow: ShadowRun, reportPath: string | undefined): void {
  const outcome = summary.ok ? "green" : "red"
  console.log(`shadow selection: complete plan ran all ${checks.length} checks and finished ${outcome}; exit code follows the complete plan only`)
  if (reportPath === undefined) return
  writeShadowReport(root, reportPath, {
    schemaVersion: 1,
    generatedAt: new Date().toISOString(),
    authoritative: "complete",
    planningMs: Math.round(shadow.planningMs * 10) / 10,
    selection: shadow.plan,
    completeChecks: checks.map((check) => ({ id: check.id, run: check.run })),
    ok: summary.ok,
    failed: summary.failed,
    totalMs: summary.totalMs,
  })
}

function requestedGateMode(options: CliOptions): GateMode {
  try {
    return resolveGateMode(options, process.env)
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error))
    process.exit(2)
  }
}

function prepareGatePlan(options: CliOptions, root: string): LocalGatePlan {
  const gateMode = requestedGateMode(options)
  const shadowRequested = options.shadowSelection || options.shadowReport !== undefined
  if (gateMode === "affected" && options.plan !== undefined) {
    console.error("--affected cannot be combined with --plan: the affected plan selects the repository checks")
    process.exit(2)
  }
  if (gateMode === "affected" && shadowRequested) {
    console.error("--shadow-selection runs the complete plan and cannot be combined with --affected")
    process.exit(2)
  }
  if (gateMode === "affected") return planAffectedLocalGate(root)
  if (options.plan !== undefined) {
    return { mode: "full", scope: "complete", reason: `complete plan from ${options.plan}`, checks: loadPlan(options.plan), deferred: [] }
  }
  return buildFullGatePlan()
}

function writeRunReport(reportPath: string, summary: CheckRunSummary, gatePlan: LocalGatePlan): void {
  const report = {
    ...summary,
    localGate: {
      mode: gatePlan.mode,
      scope: gatePlan.scope,
      reason: gatePlan.reason,
      ...(gatePlan.fallback === undefined ? {} : { fallback: gatePlan.fallback }),
      ...(gatePlan.planningMs === undefined ? {} : { planningMs: gatePlan.planningMs }),
      ...(gatePlan.selection === undefined ? {} : { selection: gatePlan.selection }),
      checks: gatePlan.checks,
      deferred: gatePlan.deferred,
    },
  }
  writeFileSync(path.resolve(reportPath), `${JSON.stringify(report, null, 2)}\n`, "utf8")
}

function affectedGreenMessage(scope: LocalGatePlan["scope"]): string {
  if (scope === "selected") {
    return "affected local gates: selected checks passed; selected green is not full green (run npm run check:full or verify complete CI evidence before integration)"
  }
  return "affected local gate: full fallback completed the complete check plan"
}

async function main(): Promise<void> {
  const options = parseCli(process.argv.slice(2))
  const root = process.cwd()
  const gatePlan = prepareGatePlan(options, root)
  const checks = gatePlan.checks
  const shadowRequested = options.shadowSelection || options.shadowReport !== undefined
  const force = options.force || process.env.DEV_ROVER_TESTS_ALLOW_RUN === "1"
  const gitExecutable = resolveExecutable("git")

  const lock = acquireSuiteLock({ root, force, log: (line) => console.log(line) })
  if (!lock.ok) {
    console.error(`checks refused: ${lock.reason}`)
    process.exit(2)
  }
  try {
    if (!enforceRunGuards(root, force, gitExecutable)) return
    if (gatePlan.mode === "affected") {
      for (const line of formatLocalGate(gatePlan)) console.log(line)
    }
    const shadow = shadowRequested ? planChangedChecksFromGit(root) : undefined
    if (shadow) {
      for (const line of formatShadowSelection(shadow.plan, shadow.planningMs, checks)) console.log(line)
    }
    const summary = await runChecks(checks, {
      root,
      concurrency: options.concurrency,
      env: { ...process.env, [SUITE_TOKEN_ENV]: lock.token },
      write: (line) => console.log(line),
      deferred: gatePlan.deferred,
    })
    console.log(formatSummary(summary, false))
    if (gatePlan.mode === "affected" && summary.ok) console.log(affectedGreenMessage(gatePlan.scope))
    if (options.report) writeRunReport(options.report, summary, gatePlan)
    if (shadow) reportShadow(root, checks, summary, shadow, options.shadowReport)
    process.exitCode = summary.ok ? 0 : 1
  } finally {
    lock.release()
  }
}

if (process.argv[1] !== undefined && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await main()
}
