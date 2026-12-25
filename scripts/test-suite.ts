import { execFileSync, spawnSync } from "node:child_process"
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { resolveExecutable } from "../src/adapters/exec.ts"
import { reapStale } from "../test/support/temp.ts"
import { hash } from "./suite-lock.ts"

/**
 * The one way a test suite starts.
 *
 * Three guards, in order:
 * 1. reaps what a hard-killed run left in the temp folder;
 * 2. refuses to run two suites at once on the same checkout (`--test-concurrency` already saturates
 *    the machine, and the git tier holds real repositories);
 * 3. refuses to run while a dev-rover worktree has uncommitted changes: a run edits code, stashes it
 *    to invert a condition, and merges into main — all things that make a test read half-written
 *    files and report a red that is not real.
 *
 * `--force` (or `DEV_ROVER_TESTS_ALLOW_RUN=1`) skips 2 and 3. Every guard says what it found.
 */
const args = process.argv.slice(2)
const force = args.includes("--force") || process.env.DEV_ROVER_TESTS_ALLOW_RUN === "1"
const reporter = args.find((argument) => argument.startsWith("--reporter="))
const concurrency = args.find((argument) => argument.startsWith("--test-concurrency="))
const coverage = process.env.DEV_ROVER_COVERAGE === "1"
const globs = args.filter((argument) => !argument.startsWith("--"))
const root = process.cwd()
const gitExecutable = resolveExecutable("git")
const lock = path.join(tmpdir(), `dev-rover-suite-${hash(root)}.lock`)

const { removed, remaining, logs } = reapStale()
if (removed > 0) console.log(`reaped ${removed} temp folders left by an interrupted run`)
if (logs > 0) console.log(`reaped ${logs} check logs a day old, left by runs that ended`)
if (remaining > 0) console.log(`${remaining} more temp folders are waiting: npm run test:clean`)

// The lock comes first: two suites that start at the same instant must not both pass the guards.
takeLock()

if (force) {
  console.log("--force: skipping the suite and run guards")
} else if (linkedWorktree()) {
  // Inside a linked worktree (a dev-rover run, or a checkout of your own) the tree being edited is
  // this one: there is no main checkout to protect, and another run's edits live in its own folder.
  console.log("linked worktree: the run guard does not apply here")
} else {
  const dirty = activeRun()
  if (dirty) fail(`the run worktree ${dirty} has uncommitted changes: a dev-rover run is working there.\nRunning the suite in the main checkout now reads files that are being rewritten, and a check that times out under load is recorded as a red. Wait for the run, or pass --force.`)
}

if (coverage) mkdirSync(path.join(root, "coverage"), { recursive: true })
let reporters: string[] = []
if (coverage) {
  reporters = ["--experimental-test-coverage", `--test-reporter=${reporter?.slice("--reporter=".length) ?? "spec"}`, "--test-reporter-destination=stdout", "--test-reporter=lcov", "--test-reporter-destination=coverage/lcov.info"]
} else if (reporter) {
  reporters = [`--test-reporter=${reporter.slice("--reporter=".length)}`]
}
const result = spawnSync(
  process.execPath,
  ["--test", "--no-warnings", ...(concurrency ? [concurrency] : []), ...reporters, ...globs],
  { cwd: root, stdio: "inherit" },
)
process.exit(result.status ?? 1)

function fail(message: string): never {
  console.error(`tests refused: ${message}`)
  process.exit(2)
}

/** `wx` makes the lock creation itself the mutual exclusion; a lock from a dead process is removed. */
function takeLock(): void {
  const content = JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString(), root })
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      writeFileSync(lock, content, { flag: "wx" })
      process.on("exit", () => rmSync(lock, { force: true }))
      for (const signal of ["SIGINT", "SIGTERM"] as const) {
        process.on(signal, () => {
          rmSync(lock, { force: true })
          process.exit(130)
        })
      }
      return
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error
      const running = activeSuite()
      if (running && !force) fail(`another suite is running in this checkout (pid ${running.pid}, since ${running.startedAt}). Wait for it, or pass --force.`)
      if (running) console.log(`--force: taking the lock from pid ${running.pid}`)
      rmSync(lock, { force: true })
    }
  }
  fail("could not take the suite lock")
}

function activeSuite(): { pid: number; startedAt: string } | undefined {
  if (!existsSync(lock)) return undefined
  try {
    const held = JSON.parse(readFileSync(lock, "utf8")) as { pid: number; startedAt: string; root: string }
    if (held.root !== root) return undefined
    // Windows recycles pids: a lock older than any suite is stale even if that pid is alive again.
    if (Date.now() - Date.parse(held.startedAt) > 2 * 60 * 60_000) {
      rmSync(lock, { force: true })
      return undefined
    }
    process.kill(held.pid, 0)
    return held
  } catch {
    // A lock whose process is gone is not a lock.
    rmSync(lock, { force: true })
    return undefined
  }
}

/** True when this checkout is a linked worktree rather than the main one (`git worktree add`). */
function linkedWorktree(): boolean {
  const gitDir = execFileSync(gitExecutable, ["rev-parse", "--git-dir"], { cwd: root, encoding: "utf8" }).trim()
  const common = execFileSync(gitExecutable, ["rev-parse", "--git-common-dir"], { cwd: root, encoding: "utf8" }).trim()
  return path.resolve(root, gitDir) !== path.resolve(root, common)
}

/** The first run worktree of this repository that is being written right now, if any. */
function activeRun(): string | undefined {
  const listed = execFileSync(gitExecutable, ["worktree", "list", "--porcelain"], { cwd: root, encoding: "utf8" })
  const worktrees = listed
    .split("\n\n")
    .map((block) => block.split("\n"))
    .map((lines) => ({
      path: lines.find((line) => line.startsWith("worktree "))?.slice("worktree ".length) ?? "",
      branch: lines.find((line) => line.startsWith("branch "))?.slice("branch ".length) ?? "",
    }))
    .filter((entry) => entry.path && entry.branch.startsWith("refs/heads/dev-rover/") && path.resolve(entry.path) !== path.resolve(root))
  for (const worktree of worktrees) {
    if (!existsSync(worktree.path)) continue
    const newest = newestChange(worktree.path)
    // A stopped run leaves its worktree behind on purpose: only a change younger than this window
    // means someone is working there now.
    if (newest !== undefined && Date.now() - newest < 15 * 60_000) return worktree.path
  }
  return undefined
}

/** The modification time of the newest file git reports as changed, if the worktree is dirty. */
function newestChange(worktree: string): number | undefined {
  const status = execFileSync(gitExecutable, ["-C", worktree, "status", "--porcelain", "-z"], { cwd: root, encoding: "utf8" })
  const paths = status
    .split("\0")
    .filter(Boolean)
    .map((entry) => entry.slice(3).replace(/^"|"$/g, ""))
  let newest: number | undefined
  for (const file of paths) {
    try {
      const time = statSync(path.join(worktree, file)).mtimeMs
      newest = newest === undefined ? time : Math.max(newest, time)
    } catch {
      // A file deleted by the run is itself recent enough: git listed it a moment ago.
      newest = Date.now()
    }
  }
  return newest
}
