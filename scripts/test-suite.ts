import { spawnSync } from "node:child_process"
import { mkdirSync } from "node:fs"
import path from "node:path"
import { ensureContainedEntry } from "../src/adapters/containment.ts"
import { resolveExecutable } from "../src/adapters/exec.ts"
import { reapStale } from "../test/support/temp.ts"
import { isStrictlyWithin, resolvedPath } from "./contained-path.ts"
import { acquireSuiteLock, activeRun, isLinkedWorktree, isOrchestratorChild } from "./suite-lock.ts"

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
 */
await ensureContainedEntry(import.meta.url, process.argv.slice(2))
const args = process.argv.slice(2)
const force = args.includes("--force") || process.env.DEV_ROVER_TESTS_ALLOW_RUN === "1"
const reporter = args.find((argument) => argument.startsWith("--reporter="))
const concurrency = args.find((argument) => argument.startsWith("--test-concurrency="))
const coverageFileArg = args.find((argument) => argument.startsWith("--coverage-file="))
const coverage = process.env.DEV_ROVER_COVERAGE === "1"
const globs = args.filter((argument) => !argument.startsWith("--"))
const root = process.cwd()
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
  reporters = ["--experimental-test-coverage", `--test-reporter=${reporter?.slice("--reporter=".length) ?? "spec"}`, "--test-reporter-destination=stdout", "--test-reporter=lcov", `--test-reporter-destination=${coverageDestination}`]
} else if (reporter) {
  reporters = [`--test-reporter=${reporter.slice("--reporter=".length)}`]
}
const result = spawnSync(
  process.execPath,
  ["--test", "--no-warnings", ...(concurrency ? [concurrency] : []), ...reporters, ...globs],
  { cwd: root, stdio: "inherit" },
)
process.exit(result.status ?? 1)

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

function fail(message: string): never {
  console.error(`tests refused: ${message}`)
  process.exit(2)
}
