import { execFileSync, spawn, type ChildProcess } from "node:child_process"
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs"
import { availableParallelism, tmpdir } from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { ensureContainedEntry } from "../src/adapters/containment.ts"
import { resolveExecutable } from "../src/adapters/exec.ts"
import { cacheDirectoryFor, fingerprintTree } from "./check-cache.ts"
import {
  REPOSITORY_CHECKS,
  defaultConcurrency,
  runChecks,
  type CheckDefinition,
  type CheckResult,
  type CheckRunSummary,
  type CriticalPath,
} from "./check-orchestrator.ts"
import { acquireSuiteLock, activeRun, isLinkedWorktree, SUITE_TOKEN_ENV } from "./suite-lock.ts"
import { tryAcquireSlot, type AcquiredSlot } from "./slot-pool.ts"
import { planChangedTests } from "./test-changed.ts"

/**
 * Measures the local check baseline for representative change classes and cache / contention
 * states. The checkout must be clean so the pinned revision, content fingerprint and cache
 * outcomes describe one exact tree.
 *
 *   node scripts/check-baseline.ts
 *   node scripts/check-baseline.ts --scenario web,engine --mode cold,warm --json baseline.json
 */

export type BaselineMode = "cold" | "warm" | "contended"

export interface BaselineScenario {
  readonly id: "web" | "engine" | "adapter" | "shared-types" | "docs" | "full"
  readonly description: string
  readonly changedFiles: readonly string[]
}

export const BASELINE_SCENARIOS: readonly BaselineScenario[] = [
  { id: "web", description: "web source change (web/src/api.ts)", changedFiles: ["web/src/api.ts"] },
  { id: "engine", description: "engine source change (src/engine/verdict.ts)", changedFiles: ["src/engine/verdict.ts"] },
  { id: "adapter", description: "adapter source change (src/adapters/local-md.ts)", changedFiles: ["src/adapters/local-md.ts"] },
  { id: "shared-types", description: "shared core change (src/engine/types.ts -> full suite fallback)", changedFiles: ["src/engine/types.ts"] },
  { id: "docs", description: "documentation-only change (docs/design.md)", changedFiles: ["docs/design.md"] },
  { id: "full", description: "complete repository check plan (check:parallel)", changedFiles: [] },
]

export const BASELINE_MODES: readonly BaselineMode[] = ["cold", "warm", "contended"]

export interface BaselineTask {
  readonly id: string
  readonly run: string
  readonly status: string
  readonly wallMs: number
  readonly queueMs: number
  readonly durationMs: number
  readonly reused: boolean
  readonly recordedMs?: number
}

export interface BaselineRun {
  readonly scenario: string
  readonly mode: BaselineMode
  readonly description: string
  readonly changedFiles: readonly string[]
  readonly concurrency: number
  readonly cacheEntriesBefore: number
  readonly cacheEntriesAfter: number
  readonly treeUnchanged: boolean
  readonly ok: boolean
  readonly totalMs: number
  readonly criticalPath: CriticalPath
  readonly tasks: readonly BaselineTask[]
  readonly reused: readonly BaselineTask[]
}

export interface ContentionMetadata {
  readonly heldSlots: number
  readonly holdMs: number
  readonly cpuWorkers: number
}

export interface BaselineEnvironment {
  readonly revision: string
  readonly branch: string
  readonly dirty: boolean
  readonly node: string
  readonly platform: string
  readonly arch: string
  readonly cpus: number
  readonly slotBudget: number
  readonly fingerprint: string | undefined
  readonly cacheState: string
  readonly slotState: string
}

export interface BaselineReport {
  readonly schemaVersion: 1
  readonly generatedAt: string
  readonly environment: BaselineEnvironment
  readonly contention: ContentionMetadata | null
  readonly runs: readonly BaselineRun[]
}

function quoteForShell(value: string): string {
  return `"${value.replaceAll('"', '\\"')}"`
}

/** The checks a representative change would run under check:changed, without editing the tree. */
export function buildScenarioChecks(scenario: BaselineScenario, root = process.cwd()): CheckDefinition[] {
  if (scenario.changedFiles.length === 0) return [...REPOSITORY_CHECKS]
  const plan = planChangedTests(scenario.changedFiles, root)
  const checks: CheckDefinition[] = [{ id: "typecheck", run: "npm run typecheck", timeoutMs: 10 * 60_000 }]
  if (plan.docsOnly) return checks
  if (plan.fallback) {
    checks.push({
      id: "test-node",
      run: `node scripts/test-suite.ts ${quoteForShell("test/**/*.test.ts")}`,
      timeoutMs: 60 * 60_000,
    })
    return checks
  }
  if (plan.nodeTests.length > 0) {
    checks.push({
      id: "test-node",
      run: `node scripts/test-suite.ts ${plan.nodeTests.map(quoteForShell).join(" ")}`,
      timeoutMs: 45 * 60_000,
    })
  }
  if (plan.webTests.length > 0) {
    checks.push({
      id: "test-web",
      run: `node node_modules/vitest/vitest.mjs run --config vitest.web.config.ts ${plan.webTests.map(quoteForShell).join(" ")}`,
      timeoutMs: 10 * 60_000,
    })
  }
  return checks
}

function cleanEnvironment(base: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...base }
  for (const key of [
    "DEV_ROVER_SUITE_TOKEN",
    "DEV_ROVER_SLOT_TOKEN",
    "DEV_ROVER_FACET",
    "DEV_ROVER_COVERAGE",
    "DEV_ROVER_COVERAGE_FILE",
    "DEV_ROVER_TESTS_ALLOW_RUN",
    "DEV_ROVER_FLAGS",
    "DEV_ROVER_CACHE_FLAGS",
    "DEV_ROVER_CACHE_DIR",
    "DEV_ROVER_CACHE_ROOT",
    "DEV_ROVER_SLOT_BUDGET",
    "DEV_ROVER_SLOT_DIR",
    "DEV_ROVER_SLOT_ROOT",
    "DEV_ROVER_SLOTS",
    "DEV_ROVER_CHECK_SLOTS",
  ]) delete env[key]
  for (const key of Object.keys(env)) {
    if (key.startsWith("NODE_TEST_") || key.startsWith("NODE_CHANNEL_")) delete env[key]
  }
  return env
}

function cacheEntries(root: string, env: NodeJS.ProcessEnv): number {
  try {
    return readdirSync(cacheDirectoryFor(root, env)).filter((name) => name.endsWith(".json")).length
  } catch {
    return 0
  }
}

function wait(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function startBurners(count: number): ChildProcess[] {
  const burners: ChildProcess[] = []
  for (let index = 0; index < count; index++) {
    const child = spawn(process.execPath, ["-e", "const end = Date.now() + 3_600_000; while (Date.now() < end) {}"], {
      stdio: "ignore",
      windowsHide: true,
    })
    child.on("error", () => {})
    burners.push(child)
  }
  return burners
}

function stopBurners(burners: readonly ChildProcess[]): void {
  for (const child of burners) {
    if (child.exitCode === null && child.signalCode === null) child.kill()
  }
}

interface RunContext {
  readonly root: string
  readonly baseEnv: NodeJS.ProcessEnv
  readonly suiteToken: string
  readonly log: (line: string) => void
}

interface RunOptions {
  readonly slotBudget: number
  readonly contentionHoldMs: number
  readonly contentionCpus: number
  readonly contentionSlots: number
  readonly concurrency?: number
}

function toTask(result: CheckResult): BaselineTask {
  return {
    id: result.id,
    run: result.run,
    status: result.status,
    wallMs: result.wallMs,
    queueMs: result.queueMs,
    durationMs: result.durationMs,
    reused: result.reused,
    ...(result.recordedMs === undefined ? {} : { recordedMs: result.recordedMs }),
  }
}

async function runContended(
  checks: readonly CheckDefinition[],
  env: NodeJS.ProcessEnv,
  concurrency: number,
  options: RunOptions,
  context: RunContext,
  tempRoot: string,
): Promise<CheckRunSummary> {
  const held: AcquiredSlot[] = []
  let burners: ChildProcess[] = []
  let timer: NodeJS.Timeout | undefined
  const previousMaxListeners = process.getMaxListeners()
  process.setMaxListeners(Math.max(previousMaxListeners, options.contentionSlots + 5))
  const release = (): void => {
    for (const slot of held.splice(0)) slot.release()
  }
  try {
    const slotEnv = { ...env }
    delete slotEnv.DEV_ROVER_SLOT_TOKEN
    for (let index = 0; index < options.contentionSlots; index++) {
      const attempt = tryAcquireSlot({ root: context.root, checkId: "baseline-contender", env: slotEnv })
      if (!attempt.ok) {
        if ("untrusted" in attempt) throw new Error(`baseline contention refused slot directory ${attempt.directory}`)
        throw new Error(`baseline contention held ${held.length} of ${options.contentionSlots} slots`)
      }
      held.push(attempt)
    }
    timer = setTimeout(release, options.contentionHoldMs)
    burners = startBurners(options.contentionCpus)
    return await runChecks(checks, {
      root: context.root,
      env,
      concurrency,
      tempRoot,
      write: (line) => context.log(line),
    })
  } finally {
    if (timer !== undefined) clearTimeout(timer)
    release()
    stopBurners(burners)
    await wait(50)
    process.setMaxListeners(previousMaxListeners)
  }
}

async function measureRun(
  scenario: BaselineScenario,
  mode: BaselineMode,
  cacheDir: string,
  options: RunOptions,
  context: RunContext,
  tempRoot: string,
): Promise<BaselineRun> {
  mkdirSync(tempRoot, { recursive: true })
  const slotDir = path.join(tempRoot, "slots")
  const env: NodeJS.ProcessEnv = {
    ...context.baseEnv,
    [SUITE_TOKEN_ENV]: context.suiteToken,
    DEV_ROVER_CACHE_DIR: cacheDir,
    DEV_ROVER_SLOT_DIR: slotDir,
    DEV_ROVER_SLOT_BUDGET: String(options.slotBudget),
  }
  const checks = buildScenarioChecks(scenario, context.root)
  const concurrency = scenario.id === "full" ? options.concurrency ?? defaultConcurrency(availableParallelism()) : 1
  const beforeFingerprint = fingerprintTree(context.root)
  const beforeEntries = cacheEntries(context.root, env)
  context.log(`[${scenario.id}/${mode}] ${checks.length} checks: ${checks.map((check) => check.id).join(", ")}`)
  const summary = mode === "contended"
    ? await runContended(checks, env, concurrency, options, { ...context, log: (line) => context.log(`[${scenario.id}/${mode}] ${line}`) }, tempRoot)
    : await runChecks(checks, {
        root: context.root,
        env,
        concurrency,
        tempRoot,
        write: (line) => context.log(`[${scenario.id}/${mode}] ${line}`),
      })
  const afterEntries = cacheEntries(context.root, env)
  const afterFingerprint = fingerprintTree(context.root)
  const tasks = summary.results.map(toTask)
  return {
    scenario: scenario.id,
    mode,
    description: scenario.description,
    changedFiles: scenario.changedFiles,
    concurrency,
    cacheEntriesBefore: beforeEntries,
    cacheEntriesAfter: afterEntries,
    treeUnchanged: beforeFingerprint !== undefined && beforeFingerprint === afterFingerprint,
    ok: summary.ok,
    totalMs: summary.totalMs,
    criticalPath: summary.criticalPath,
    tasks,
    reused: tasks.filter((task) => task.reused),
  }
}

function gitInfo(root: string): { revision: string; branch: string; dirty: boolean } {
  const git = resolveExecutable("git")
  try {
    const revision = execFileSync(git, ["rev-parse", "HEAD"], { cwd: root, encoding: "utf8" }).trim()
    const branch = execFileSync(git, ["rev-parse", "--abbrev-ref", "HEAD"], { cwd: root, encoding: "utf8" }).trim()
    const dirty = execFileSync(git, ["status", "--porcelain"], { cwd: root, encoding: "utf8" }).trim().length > 0
    return { revision, branch, dirty }
  } catch {
    return { revision: "unknown", branch: "unknown", dirty: true }
  }
}

function formatMs(ms: number | undefined): string {
  if (ms === undefined) return "-"
  if (ms >= 10_000) return `${(ms / 1000).toFixed(1)}s`
  if (ms >= 1000) return `${(ms / 1000).toFixed(2)}s`
  return `${Math.round(ms)}ms`
}

function table(headers: readonly string[], rows: readonly (readonly string[])[]): string {
  const widths = headers.map((header, index) => Math.max(header.length, ...rows.map((row) => row[index]?.length ?? 0)))
  const render = (cells: readonly string[]): string => cells.map((cell, index) => index === cells.length - 1 ? cell : cell.padEnd(widths[index]!)).join("  ")
  return [render(headers), widths.map((width) => "-".repeat(width)).join("  "), ...rows.map(render)].join("\n")
}

export function formatBaselineSummary(report: BaselineReport): string {
  return table(
    ["scenario", "mode", "total", "critical path", "queue", "reused"],
    report.runs.map((run) => [
      run.scenario,
      run.mode,
      formatMs(run.totalMs),
      run.criticalPath.taskIds.join(" -> ") || "-",
      formatMs(run.tasks.reduce((sum, task) => sum + task.queueMs, 0)),
      run.reused.map((task) => `${task.id} (recorded ${formatMs(task.recordedMs)})`).join(", ") || "-",
    ]),
  )
}

export function formatBaselineTasks(report: BaselineReport): string {
  return table(
    ["scenario", "mode", "task", "wall", "queue", "run", "cache"],
    report.runs.flatMap((run) => run.tasks.map((task) => [
      run.scenario,
      run.mode,
      task.id,
      formatMs(task.wallMs),
      formatMs(task.queueMs),
      formatMs(task.durationMs),
      task.reused ? `REUSE (recorded ${formatMs(task.recordedMs)})` : "RUN",
    ])),
  )
}

export function formatBaselineMarkdown(report: BaselineReport): string {
  const markdownTable = (headers: readonly string[], rows: readonly (readonly string[])[]): string => [
    `| ${headers.join(" | ")} |`,
    `| ${headers.map(() => "---").join(" | ")} |`,
    ...rows.map((row) => `| ${row.join(" | ")} |`),
  ].join("\n")
  const summary = markdownTable(
    ["Scenario", "Mode", "Total", "Critical path", "Queue", "Reused"],
    report.runs.map((run) => [
      run.scenario,
      run.mode,
      formatMs(run.totalMs),
      run.criticalPath.taskIds.join(" -> ") || "-",
      formatMs(run.tasks.reduce((sum, task) => sum + task.queueMs, 0)),
      run.reused.map((task) => `${task.id} (recorded ${formatMs(task.recordedMs)})`).join(", ") || "-",
    ]),
  )
  const tasks = markdownTable(
    ["Scenario", "Mode", "Task", "Wall", "Queue", "Run", "Cache"],
    report.runs.flatMap((run) => run.tasks.map((task) => [
      run.scenario,
      run.mode,
      task.id,
      formatMs(task.wallMs),
      formatMs(task.queueMs),
      formatMs(task.durationMs),
      task.reused ? `REUSE (recorded ${formatMs(task.recordedMs)})` : "RUN",
    ])),
  )
  return `${summary}\n\n${tasks}`
}

interface CliOptions {
  readonly scenarios: readonly BaselineScenario[]
  readonly modes: readonly BaselineMode[]
  readonly json?: string
  readonly markdown?: string
  readonly concurrency?: number
  readonly slotBudget: number
  readonly contentionHoldMs: number
  readonly contentionCpus: number
  readonly contentionSlots: number
  readonly allowDirty: boolean
}

function parsePositiveInt(name: string, value: string | undefined): number {
  const parsed = Number(value)
  if (!Number.isInteger(parsed) || parsed < 1) {
    console.error(`${name} needs a positive integer, got "${value ?? ""}"`)
    process.exit(2)
  }
  return parsed
}

function parseList<T extends string>(raw: string, allowed: readonly T[], label: string): T[] {
  const values = raw.split(",").map((value) => value.trim()).filter(Boolean)
  if (values.length === 1 && values[0] === "all") return [...allowed]
  for (const value of values) {
    if (!allowed.includes(value as T)) {
      console.error(`unknown ${label} "${value}": one of all, ${allowed.join(", ")}`)
      process.exit(2)
    }
  }
  return values as T[]
}

interface CliState {
  scenarioIds: string[]
  modeIds: BaselineMode[]
  json?: string
  markdown?: string
  concurrency?: number
  readonly slotBudget: number
  contentionHoldMs: number
  contentionCpus: number
  contentionSlots: number
  allowDirty: boolean
}

function printUsage(): void {
  console.log("usage: node scripts/check-baseline.ts [--scenario all|web,engine,adapter,shared-types,docs,full] [--mode all|cold,warm,contended] [--json <file>] [--markdown <file>] [--concurrency <n>] [--contention-hold-ms <ms>] [--contention-cpus <n>] [--contention-slots <n>] [--allow-dirty]")
}

function optionHandlers(state: CliState): Record<string, (value: string) => void> {
  return {
    "--scenario": (value) => {
      state.scenarioIds = parseList(value, BASELINE_SCENARIOS.map((scenario) => scenario.id), "scenario")
    },
    "--mode": (value) => {
      state.modeIds = parseList(value, BASELINE_MODES, "mode")
    },
    "--json": (value) => {
      state.json = value
    },
    "--markdown": (value) => {
      state.markdown = value
    },
    "--concurrency": (value) => {
      state.concurrency = parsePositiveInt("--concurrency", value)
    },
    "--contention-hold-ms": (value) => {
      state.contentionHoldMs = parsePositiveInt("--contention-hold-ms", value)
    },
    "--contention-cpus": (value) => {
      state.contentionCpus = parsePositiveInt("--contention-cpus", value)
    },
    "--contention-slots": (value) => {
      state.contentionSlots = parsePositiveInt("--contention-slots", value)
    },
  }
}

function applyOption(argv: readonly string[], index: number, handlers: Record<string, (value: string) => void>): number {
  const argument = argv[index]!
  const equals = argument.indexOf("=")
  const name = equals === -1 ? argument : argument.slice(0, equals)
  const handler = handlers[name]
  if (handler === undefined) {
    console.error(`unknown argument "${argument}"`)
    process.exit(2)
  }
  const value = equals === -1 ? argv[index + 1] : argument.slice(equals + 1)
  if (value === undefined) {
    console.error(`${name} needs a value`)
    process.exit(2)
  }
  handler(value)
  return equals === -1 ? 2 : 1
}

function buildCliOptions(state: CliState): CliOptions {
  return {
    scenarios: state.scenarioIds.map((id) => BASELINE_SCENARIOS.find((scenario) => scenario.id === id)!),
    modes: state.modeIds,
    ...(state.json === undefined ? {} : { json: state.json }),
    ...(state.markdown === undefined ? {} : { markdown: state.markdown }),
    ...(state.concurrency === undefined ? {} : { concurrency: state.concurrency }),
    slotBudget: state.slotBudget,
    contentionHoldMs: state.contentionHoldMs,
    contentionCpus: state.contentionCpus,
    contentionSlots: state.contentionSlots,
    allowDirty: state.allowDirty,
  }
}

function parseCli(argv: readonly string[], cpus: number): CliOptions {
  const state: CliState = {
    scenarioIds: BASELINE_SCENARIOS.map((scenario) => scenario.id),
    modeIds: [...BASELINE_MODES],
    slotBudget: cpus,
    contentionHoldMs: 3000,
    contentionCpus: Math.max(1, Math.floor(cpus / 4)),
    contentionSlots: cpus,
    allowDirty: false,
  }
  const handlers = optionHandlers(state)
  let index = 0
  while (index < argv.length) {
    const argument = argv[index]!
    if (argument === "--allow-dirty") {
      state.allowDirty = true
      index++
    } else if (argument === "--help" || argument === "-h") {
      printUsage()
      process.exit(0)
    } else {
      index += applyOption(argv, index, handlers)
    }
  }
  return buildCliOptions(state)
}

function activeRunProblem(root: string): string | undefined {
  const git = resolveExecutable("git")
  if (isLinkedWorktree(root, git)) return undefined
  const dirtyRun = activeRun(root, git)
  return dirtyRun === undefined
    ? undefined
    : `baseline refused: the run worktree ${dirtyRun} has uncommitted changes: a dev-rover run is working there`
}

async function runScenarios(options: CliOptions, runOptions: RunOptions, context: RunContext, baseTemp: string): Promise<{ runs: BaselineRun[]; allOk: boolean }> {
  const runs: BaselineRun[] = []
  let allOk = true
  for (const scenario of options.scenarios) {
    const scenarioTemp = mkdtempSync(path.join(baseTemp, `${scenario.id}-`))
    const scenarioCache = path.join(scenarioTemp, "cache")
    for (const mode of BASELINE_MODES.filter((entry) => options.modes.includes(entry))) {
      const tempRoot = path.join(scenarioTemp, mode)
      const cacheDir = mode === "contended" ? path.join(tempRoot, "cache") : scenarioCache
      const run = await measureRun(scenario, mode, cacheDir, runOptions, context, tempRoot)
      runs.push(run)
      if (!run.ok) allOk = false
    }
  }
  return { runs, allOk }
}

function buildReport(git: ReturnType<typeof gitInfo>, cpus: number, options: CliOptions, runs: readonly BaselineRun[]): BaselineReport {
  return {
    schemaVersion: 1,
    generatedAt: new Date().toISOString(),
    environment: {
      revision: git.revision,
      branch: git.branch,
      dirty: git.dirty,
      node: process.version,
      platform: process.platform,
      arch: process.arch,
      cpus,
      slotBudget: options.slotBudget,
      fingerprint: fingerprintTree(process.cwd()),
      cacheState: "fresh isolated DEV_ROVER_CACHE_DIR per scenario; warm reuses the cold folder",
      slotState: "fresh isolated DEV_ROVER_SLOT_DIR per run; contended holds every slot before release and runs CPU-bound workers",
    },
    contention: options.modes.includes("contended")
      ? { heldSlots: options.contentionSlots, holdMs: options.contentionHoldMs, cpuWorkers: options.contentionCpus }
      : null,
    runs,
  }
}

async function main(): Promise<void> {
  const root = process.cwd()
  const cpus = availableParallelism()
  const options = parseCli(process.argv.slice(2), cpus)
  const git = gitInfo(root)
  if (git.dirty && !options.allowDirty) {
    console.error("baseline refused: the working tree is not clean; commit the tree or pass --allow-dirty")
    process.exit(2)
  }
  const suiteLock = acquireSuiteLock({ root, log: (line) => console.log(line) })
  if (!suiteLock.ok) {
    console.error(`baseline refused: ${suiteLock.reason}`)
    process.exit(2)
  }
  const context: RunContext = { root, baseEnv: cleanEnvironment(process.env), suiteToken: suiteLock.token, log: (line) => console.log(line) }
  const runOptions: RunOptions = {
    slotBudget: options.slotBudget,
    contentionHoldMs: options.contentionHoldMs,
    contentionCpus: options.contentionCpus,
    contentionSlots: options.contentionSlots,
    ...(options.concurrency === undefined ? {} : { concurrency: options.concurrency }),
  }
  const baseTemp = mkdtempSync(path.join(tmpdir(), "dev-rover-baseline-"))
  let outcome: { runs: BaselineRun[]; allOk: boolean } = { runs: [], allOk: true }
  try {
    const problem = activeRunProblem(root)
    if (problem !== undefined) {
      console.error(problem)
      process.exitCode = 2
      return
    }
    outcome = await runScenarios(options, runOptions, context, baseTemp)
  } finally {
    if (outcome.allOk) rmSync(baseTemp, { recursive: true, force: true })
    else console.error(`baseline: kept temporary directories at ${baseTemp}`)
    suiteLock.release()
  }
  const report = buildReport(git, cpus, options, outcome.runs)
  if (options.json) writeFileSync(path.resolve(options.json), `${JSON.stringify(report, null, 2)}\n`, "utf8")
  if (options.markdown) writeFileSync(path.resolve(options.markdown), `${formatBaselineMarkdown(report)}\n`, "utf8")
  console.log(`\n${formatBaselineSummary(report)}\n\n${formatBaselineTasks(report)}`)
  process.exitCode = outcome.allOk ? 0 : 1
}

if (process.argv[1] !== undefined && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await ensureContainedEntry(import.meta.url, process.argv.slice(2))
  await main()
}
