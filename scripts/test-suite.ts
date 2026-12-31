import { spawn, spawnSync } from "node:child_process"
import { existsSync, globSync, mkdirSync, readFileSync } from "node:fs"
import { availableParallelism } from "node:os"
import path from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import { ensureContainedEntry } from "../src/adapters/containment.ts"
import { resolveExecutable } from "../src/adapters/exec.ts"
import { reapStale } from "../test/support/temp.ts"
import { coverageRequested, formatReuseLine, isFacet, safeSnapshot, snapshotUnchanged, tailOf, type Facet, type TreeSnapshot } from "./check-cache.ts"
import { createTaskInputContext, lookupTaskFacet, recordTaskFacet, type TaskInputContext } from "./check-inputs.ts"
import { isStrictlyWithin, resolvedPath } from "./contained-path.ts"
import { acquireSlotSync, childSlotEnvironment } from "./slot-pool.ts"
import { acquireSuiteLock, activeRun, isLinkedWorktree, isOrchestratorChild } from "./suite-lock.ts"
import { TEST_DURATION_MS } from "./test-shard-timings.ts"

/**
 * The one way a test suite starts.
 *
 * Three guards, in order:
 * 1. reaps what a hard-killed run left in the temp folder;
 * 2. refuses to run two suites at once on the same checkout (`--test-concurrency` already saturates
 *    the machine, and the git tier holds real repositories);
 * 3. refuses to run while a dev-rover worktree has uncommitted changes: a run edits code, stashes it
 *    to invert a condition, and merges into main - all things that make a test read half-written
 *    files and report a red that is not real.
 *
 * `--force` (or `DEV_ROVER_TESTS_ALLOW_RUN=1`) skips 2 and 3. Every guard says what it found.
 * A suite started by `scripts/check-orchestrator.ts` carries the orchestrator's lock token: the
 * orchestrator already owns the checkout's lock and checked the worktree, so its child shards run
 * side by side without taking the lock again.
 *
 * The full suite (`test/**\/*.test.ts`) and a shard started by `scripts/test-shard.ts` consult the
 * content-keyed green-result cache and the machine-wide check slot pool. Coverage runs bypass the
 * cache so their lcov artifacts are always produced. Children inherit the slot token, so a test that
 * spawns a nested suite does not hold a second slot.
 */
await ensureContainedEntry(import.meta.url, process.argv.slice(2))
const args = process.argv.slice(2)
const COVERAGE_EXCLUDE_GLOBS = ["**/node_modules/**", "test/**", "gui/**", "**/*.test.ts", "**/*.test.tsx", "**/*.spec.ts", "web/src/test-setup.ts", "dist/**", "dist-e2e/**", "coverage/**"]
const force = args.includes("--force") || process.env.DEV_ROVER_TESTS_ALLOW_RUN === "1"
const sharedIsolation = args.includes("--shared-isolation")
const reporter = args.find((argument) => argument.startsWith("--reporter="))
const concurrency = args.find((argument) => argument.startsWith("--test-concurrency="))
const coverageFileArg = args.find((argument) => argument.startsWith("--coverage-file="))
const coverage = process.env.DEV_ROVER_COVERAGE === "1"
const globs = args.filter((argument) => !argument.startsWith("--"))
const root = process.cwd()
const GLOB_CHARS = /[*?[\]{}]/
const FALLBACK_WEIGHT_MS = 5000
const USES_GIT_FIXTURE = /from\s+["'](?:\.\.\/)+support\/(?:git|plugin-host)\.ts["']/

/**
 * Builds the test git seed once for the whole suite when any selected file uses the git fixture
 * helper, then hands its path to the child test processes. Test-suite copies that live outside the
 * repository checkout (fixture projects) skip it.
 */
async function prepareSharedSeed(root: string, files: readonly string[]): Promise<string | undefined> {
  if (process.env.DEV_ROVER_TEST_SEED_ROOT && existsSync(path.join(process.env.DEV_ROVER_TEST_SEED_ROOT, "origin.git"))) {
    return process.env.DEV_ROVER_TEST_SEED_ROOT
  }
  if (!files.some((file) => {
    try {
      return USES_GIT_FIXTURE.test(readFileSync(path.resolve(root, file), "utf8"))
    } catch {
      return false
    }
  })) return undefined
  const helper = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "test", "support", "git.ts")
  if (!existsSync(helper)) return undefined
  try {
    const module = await import(pathToFileURL(helper).href) as { prepareTestSeed?: () => string }
    return module.prepareTestSeed?.()
  } catch {
    return undefined
  }
}
// Longest-processing-time-first scheduling: the slowest test files start first, so a long file
// never lands in the tail of the run while other workers go idle.
const testInputs = orderTestInputs(globs, root)
const gitExecutable = resolveExecutable("git")
const requestedCoverageFile = coverageFileArg?.slice("--coverage-file=".length) ?? process.env.DEV_ROVER_COVERAGE_FILE ?? "coverage/lcov.info"

const { removed, remaining, logs } = reapStale()
if (removed > 0) console.log(`reaped ${removed} temp folders left by an interrupted run`)
if (logs > 0) console.log(`reaped ${logs} check logs a day old, left by runs that ended`)
if (remaining > 0) console.log(`${remaining} more temp folders are waiting: npm run test:clean`)

// A child of the check orchestrator already has its lock held by the orchestrator and its worktree
// checked: it skips the guards and runs beside its sibling shards.
const orchestrated = isOrchestratorChild(root)
if (!orchestrated) {
  // The lock comes first: two suites that start at the same instant must not both pass the guards.
  const lock = acquireSuiteLock({ root, force, log: console.log })
  if (!lock.ok) fail(lock.reason)

  if (force) {
    console.log("--force: skipping the suite and run guards")
  } else if (isLinkedWorktree(root, gitExecutable)) {
    // Inside a linked worktree (a dev-rover run, or a checkout of your own) the tree being edited is
    // this one: there is no main checkout to protect, and another run's edits live in its own folder.
    console.log("linked worktree: the run guard does not apply here")
  } else {
    const dirty = activeRun(root, gitExecutable)
    if (dirty) fail(`the run worktree ${dirty} has uncommitted changes: a dev-rover run is working there.\nRunning the suite in the main checkout now reads files that are being rewritten, and a check that times out under load is recorded as a red. Wait for the run, or pass --force.`)
  }
}

let reporters: string[] = []
if (coverage) {
  const coverageDestination = resolveCoverageDestination(root, requestedCoverageFile)
  mkdirSync(path.dirname(coverageDestination), { recursive: true })
  // Explicit excludes replace Node's default `test-*` test-file pattern, which would otherwise hide
  // the tooling scripts in `scripts/test-*.ts` from the coverage report Sonar reads.
  const coverageExcludes = COVERAGE_EXCLUDE_GLOBS.map((glob) => `--test-coverage-exclude=${glob}`)
  reporters = ["--experimental-test-coverage", ...coverageExcludes, `--test-reporter=${reporter?.slice("--reporter=".length) ?? "spec"}`, "--test-reporter-destination=stdout", "--test-reporter=lcov", `--test-reporter-destination=${coverageDestination}`]
} else if (reporter) {
  reporters = [`--test-reporter=${reporter.slice("--reporter=".length)}`]
}

const facet = selectFacet(process.env.DEV_ROVER_FACET)
const cacheDisabled = coverage || coverageRequested(process.env, args)
let snapshotBefore: TreeSnapshot | undefined
let inputContext: TaskInputContext | undefined
if (facet && !cacheDisabled) {
  snapshotBefore = safeSnapshot(root)
  if (snapshotBefore !== undefined) {
    inputContext = createTaskInputContext(root, snapshotBefore)
    const hit = inputContext === undefined ? undefined : lookupTaskFacet({ root, facet, context: inputContext, env: process.env })
    if (hit) {
      console.log(formatReuseLine(facet, hit))
      process.exit(0)
    }
  }
}

const slot = acquireSlotSync({ root, checkId: facet ?? "test-suite", env: process.env, log: console.log })
const childEnv = childSlotEnvironment(process.env, slot)
// Facet selection belongs to this process only: nested suites started by tests must choose their own.
delete childEnv.DEV_ROVER_FACET
const sharedSeed = await prepareSharedSeed(root, testInputs)
if (sharedSeed !== undefined) childEnv.DEV_ROVER_TEST_SEED_ROOT = sharedSeed
if (facet && !cacheDisabled && (snapshotBefore === undefined || inputContext === undefined)) {
  snapshotBefore = safeSnapshot(root)
  if (snapshotBefore !== undefined) inputContext = createTaskInputContext(root, snapshotBefore)
}
const started = Date.now()
let status: number | null
let stdout = ""
let stderr = ""
const reporterName = reporter?.slice("--reporter=".length)
const plainReporter = reporterName === undefined || reporterName === "tap" || reporterName === "spec" || reporterName === "dot"
try {
  if (sharedIsolation && !coverage && plainReporter && testInputs.length > 1) {
    // Pure unit files share one process per batch: module loading is paid once per batch while two
    // batches still use the machine's cores. Build the batches longest-first for balance.
    const groups = partitionShared(testInputs, root)
    const results = await Promise.all(groups.map((group) => runSharedGroup(group, root, childEnv, reporters)))
    const failed = results.find((result) => result.status !== 0)
    status = failed?.status ?? 0
    stdout = results.map((result) => result.stdout).join("")
    stderr = results.map((result) => result.stderr).join("")
    await writeFully(process.stdout, stdout)
    await writeFully(process.stderr, stderr)
  } else {
    const result = spawnSync(
      process.execPath,
      ["--test", "--no-warnings", ...(concurrency ? [concurrency] : []), ...reporters, ...testInputs],
      { cwd: root, env: childEnv, encoding: "utf8", maxBuffer: 256 * 1024 * 1024, stdio: ["inherit", "pipe", "pipe"], windowsHide: true },
    )
    status = result.status
    stdout = result.stdout ?? ""
    stderr = result.stderr ?? ""
    await writeFully(process.stdout, stdout)
    await writeFully(process.stderr, stderr)
  }
} finally {
  slot.release()
}
const durationMs = Date.now() - started
if (status === 0 && facet && !cacheDisabled && snapshotBefore !== undefined && inputContext !== undefined) {
  if (snapshotUnchanged(root, snapshotBefore)) {
    recordTaskFacet({ root, facet, context: inputContext, durationMs, outputTail: tailOf(`${stdout}${stderr}`), env: process.env })
  }
}
process.exit(status ?? 1)

function addUniqueFile(collected: string[], seen: Set<string>, file: string): void {
  if (seen.has(file)) return
  seen.add(file)
  collected.push(file)
}

function expandGlobInput(input: string, root: string): string[] {
  try {
    return globSync(input, { cwd: root }).map((file) => file.replaceAll(path.sep, "/"))
  } catch {
    return []
  }
}

function collectTestInputs(inputs: readonly string[], root: string): { collected: string[]; expandedGlob: boolean } {
  let expandedGlob = false
  const collected: string[] = []
  const seen = new Set<string>()
  for (const input of inputs) {
    if (!GLOB_CHARS.test(input)) {
      addUniqueFile(collected, seen, input)
      continue
    }
    const matches = expandGlobInput(input, root)
    if (matches.length > 0) expandedGlob = true
    for (const match of matches) addUniqueFile(collected, seen, match)
  }
  return { collected, expandedGlob }
}

/** Expands glob inputs and orders every test file by measured weight, slowest first. */
export function orderTestInputs(inputs: readonly string[], root = process.cwd()): string[] {
  if (inputs.length === 0) return []
  const { collected, expandedGlob } = collectTestInputs(inputs, root)
  // A glob that matched nothing is left to Node, which reports it in its own words.
  if (expandedGlob) return sortByWeight(collected, root)
  const keepOriginal = collected.length === 0 || inputs.some((input) => !GLOB_CHARS.test(input))
  return keepOriginal ? [...inputs] : sortByWeight(collected, root)
}

function sortByWeight(files: readonly string[], root: string): string[] {
  const weighted = files.map((file, index) => {
    const relative = path.relative(root, path.resolve(root, file)).replaceAll("\\", "/")
    return { file, index, weight: TEST_DURATION_MS[relative] ?? FALLBACK_WEIGHT_MS }
  })
  weighted.sort((left, right) => right.weight - left.weight || left.index - right.index)
  return weighted.map((entry) => entry.file)
}

function partitionShared(files: readonly string[], root: string): string[][] {
  const batchCount = Math.max(1, Math.min(4, Math.max(2, Math.floor(availableParallelism() / 2)), files.length))
  const batches = Array.from({ length: batchCount }, () => [] as string[])
  const loads = new Array<number>(batchCount).fill(0)
  const ordered = sortByWeight(files, root)
  for (const file of ordered) {
    const relative = path.relative(root, path.resolve(root, file)).replaceAll("\\", "/")
    const weight = TEST_DURATION_MS[relative] ?? FALLBACK_WEIGHT_MS
    let target = 0
    for (let index = 1; index < batchCount; index++) if (loads[index]! < loads[target]!) target = index
    batches[target]!.push(file)
    loads[target]! += weight
  }
  return batches.filter((batch) => batch.length > 0)
}

function runSharedGroup(files: readonly string[], root: string, env: NodeJS.ProcessEnv, reporters: readonly string[]): Promise<{ status: number; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    const child = spawn(
      process.execPath,
      ["--test", "--no-warnings", "--experimental-test-isolation=none", ...reporters, ...files],
      { cwd: root, env, stdio: ["ignore", "pipe", "pipe"], windowsHide: true },
    )
    let stdout = ""
    let stderr = ""
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => (stdout += chunk))
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => (stderr += chunk))
    child.on("error", (error) => resolve({ status: 1, stdout, stderr: `${stderr}${error.message}\n` }))
    child.on("close", (code) => resolve({ status: code ?? 1, stdout, stderr }))
  })
}

function selectFacet(environmentFacet: string | undefined): Facet | undefined {
  if (isFacet(environmentFacet)) return environmentFacet
  if (globs.length === 1 && globs[0] === "test/**/*.test.ts") return "test-node"
  return undefined
}

function resolveCoverageDestination(root: string, requested: string): string {
  let rootReal: string
  let coverageRoot: string
  let candidateReal: string
  try {
    rootReal = resolvedPath(root)
    coverageRoot = resolvedPath(path.join(root, "coverage"))
    candidateReal = resolvedPath(path.resolve(root, requested))
  } catch (error) {
    fail(error instanceof Error ? error.message : String(error))
  }
  if (!isStrictlyWithin(rootReal, coverageRoot)) fail(`the coverage directory ${path.join(root, "coverage")} escapes the checkout`)
  if (!isStrictlyWithin(coverageRoot, candidateReal)) fail(`coverage destination "${requested}" must be strictly inside ${path.join(root, "coverage")}`)
  return candidateReal
}

/** Writes all text and waits for the stream to drain, so process.exit cannot drop buffered output. */
function writeFully(stream: NodeJS.WriteStream, text: string): Promise<void> {
  if (!text) return Promise.resolve()
  return new Promise((resolve) => {
    stream.write(text, () => resolve())
  })
}

function fail(message: string): never {
  console.error(`tests refused: ${message}`)
  process.exit(2)
}
