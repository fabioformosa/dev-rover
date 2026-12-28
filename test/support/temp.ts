import { existsSync, mkdtempSync, readdirSync, rmSync, rmdirSync, statSync, type Dirent } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"

// Same value as the product's DEFAULT_CHECK_LOG_DIR; kept local so importing the test temp helper
// does not pull the configuration/schema graph into every test process.
const DEFAULT_CHECK_LOG_DIR = path.join(tmpdir(), "dev-rover", "logs")

/**
 * Temporary directories belong to the process that creates them, and die with it.
 *
 * Three guarantees, because two were not enough:
 *
 * 1. the directory carries its owner's pid in the name, so a cleanup can tell an abandoned folder
 *    from one a live suite is still using. Deleting by age alone removes a fixture under a slow
 *    suite, and that suite hangs instead of failing;
 * 2. the `exit` hook removes what this process created, on every way out;
 * 3. the full logs of the checks, which the product writes under `%TEMP%/dev-rover/logs` and never
 *    deletes, carry no pid: they are reaped by age instead, once no run can still be writing them.
 */
const created = new Set<string>()
let hooked = false

/** No suite and no run lives a day: past that, age alone is enough to call a folder garbage. */
const DAY_MS = 24 * 60 * 60_000

export function tempDir(prefix = "dev-rover-"): string {
  const name = prefix.startsWith("dev-rover-") ? prefix.slice("dev-rover-".length) : prefix
  const dir = mkdtempSync(path.join(tmpdir(), `dev-rover-${process.pid}-${name}`))
  created.add(dir)
  if (!hooked) {
    hooked = true
    process.on("exit", () => {
      for (const dir of created) remove(dir)
    })
  }
  return dir
}

function remove(dir: string): void {
  try {
    // Windows keeps a handle for a moment after a git process dies: retry instead of leaking.
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
  } catch {
    // A directory that cannot be removed now is reaped by a later run: never fail a test for this.
  }
}

type Leftover = { dir: string; ageMs: number; owner: number | undefined }

/**
 * Shared test-tooling state (the green-result cache and the machine-wide slot pool) is keyed by
 * checkout, not by a single test process: its folders carry no owning pid and may be live for hours
 * between runs, so the fixture reaper must never treat them as abandoned leftovers.
 */
export function isSharedCheckStateDirectory(name: string): boolean {
  return /^dev-rover-check-(?:cache|slots)(?:-|$)/.test(name)
}

/** Every `dev-rover-*` folder in the temp directory. One readdir, then a stat per entry. */
function leftovers(tempRoot: string = tmpdir()): Leftover[] {
  const now = Date.now()
  const entries: Leftover[] = []
  for (const entry of readdirSync(tempRoot, { withFileTypes: true })) {
    if (!entry.isDirectory() || !entry.name.startsWith("dev-rover-")) continue
    if (isSharedCheckStateDirectory(entry.name)) continue
    const dir = path.join(tempRoot, entry.name)
    const owner = /^dev-rover-(\d+)-/.exec(entry.name)?.[1]
    try {
      entries.push({ dir, ageMs: now - statSync(dir).mtimeMs, owner: owner === undefined ? undefined : Number(owner) })
    } catch {
      // Vanished between readdir and stat: nothing to do.
    }
  }
  return entries
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

/**
 * A folder is abandoned when its owner is gone. Folders created before the pid was part of the name
 * (no owner) fall back to age, which is why the explicit command needs an old enough folder. No suite
 * lives a day, so a folder that old is garbage even if its pid was recycled by a live process.
 */
function abandoned(entry: Leftover, legacyAgeMs: number): boolean {
  if (entry.ageMs > DAY_MS) return true
  if (entry.owner === undefined) return entry.ageMs > legacyAgeMs
  return entry.owner !== process.pid && !alive(entry.owner)
}

/** What a reap left behind: fixture folders in `removed`/`remaining`, check logs counted apart. */
export interface ReapResult {
  removed: number
  remaining: number
  logs: number
}

/**
 * The full logs of the checks, written by the product under `%TEMP%/dev-rover/logs/<branch>/`. They
 * carry no pid in their name, so age is the only signal that the run behind them is over: a check may
 * run for its 30-minute timeout, a run may last hours, a day is beyond both.
 */
function staleLogs(root: string, ageMs: number, now: number): string[] {
  return branchDirs(root).flatMap((dir) => staleLogsIn(dir, ageMs, now))
}

/** The branch folders under the log root, or none before a check has run on this machine. */
function branchDirs(root: string): string[] {
  try {
    return readdirSync(root, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => path.join(root, entry.name))
  } catch {
    return [] // no check has run on this machine yet
  }
}

/** The logs of one branch folder that no run can still be writing. */
function staleLogsIn(dir: string, ageMs: number, now: number): string[] {
  let files: Dirent[]
  try {
    files = readdirSync(dir, { withFileTypes: true })
  } catch {
    return [] // removed by a concurrent cleanup
  }
  const stale: string[] = []
  for (const file of files) {
    const log = path.join(dir, file.name)
    if (isOldLog(file, log, ageMs, now)) stale.push(log)
  }
  return stale
}

function isOldLog(file: Dirent, log: string, ageMs: number, now: number): boolean {
  if (!file.isFile() || !file.name.endsWith(".log")) return false
  try {
    return now - statSync(log).mtimeMs > ageMs
  } catch {
    return false // vanished between readdir and stat: nothing to do.
  }
}

/** Removes `dir` and its parents while they stay empty, never climbing past the temp folder. */
function emptyTree(dir: string): void {
  const inside = (candidate: string) => candidate.startsWith(`${tmpdir()}${path.sep}`)
  for (let current = dir; inside(current); current = path.dirname(current)) {
    try {
      if (readdirSync(current).length > 0) return
      rmdirSync(current)
    } catch {
      return
    }
  }
}

/**
 * Reaps the full logs of the checks once their run cannot still be writing them, and the folders they
 * leave empty. The product never deletes them: this is the only place they go.
 */
export function reapLogs(options: { logDir?: string; ageMs?: number; max?: number } = {}): number {
  const root = options.logDir ?? DEFAULT_CHECK_LOG_DIR
  const stale = staleLogs(root, options.ageMs ?? DAY_MS, Date.now())
  const batch = options.max === undefined ? stale : stale.slice(0, options.max)
  const removed: string[] = []
  for (const log of batch) {
    if (removeLog(log)) removed.push(log)
  }
  for (const dir of new Set(removed.map((log) => path.dirname(log)))) emptyTree(dir)
  return removed.length
}

/**
 * Parallel shards and other checkouts share the log folder: a file another process is removing or
 * still holds makes rm fail with EPERM on Windows. Retry briefly, then leave it for the next run.
 */
function removeLog(log: string): boolean {
  try {
    rmSync(log, { force: true, maxRetries: 5, retryDelay: 20 })
    return true
  } catch {
    try {
      return !existsSync(log)
    } catch {
      return false
    }
  }
}

/**
 * The safety net at suite start: removes a bounded batch of folders whose owner died and the check
 * logs a day old, so the guard costs milliseconds even when the temp folder is already full.
 */
export function reapStale(options: { legacyAgeMs?: number; max?: number; logDir?: string; tempRoot?: string } = {}): ReapResult {
  const legacyAgeMs = options.legacyAgeMs ?? 60 * 60_000
  const max = options.max ?? 500
  const tempRoot = options.tempRoot ?? tmpdir()
  const orphans = leftovers(tempRoot).filter((entry) => abandoned(entry, legacyAgeMs))
  const batch = orphans.slice(0, max)
  for (const entry of batch) remove(entry.dir)
  const logDir = options.logDir ?? (options.tempRoot === undefined ? DEFAULT_CHECK_LOG_DIR : path.join(tempRoot, "dev-rover", "logs"))
  const logs = reapLogs({ max, logDir })
  return { removed: batch.length, remaining: orphans.length - batch.length, logs }
}

/**
 * Removes every abandoned folder and every check log no run can still be writing: the command the
 * suite's bounded reaper points at. It never takes a folder a live process owns, however old it looks.
 */
export function cleanStale(options: { legacyAgeMs?: number; logDir?: string; tempRoot?: string } = {}): ReapResult {
  const tempRoot = options.tempRoot ?? tmpdir()
  const orphans = leftovers(tempRoot).filter((entry) => abandoned(entry, options.legacyAgeMs ?? 60_000))
  let removed = 0
  for (const entry of orphans) {
    remove(entry.dir)
    removed++
  }
  const logDir = options.logDir ?? (options.tempRoot === undefined ? DEFAULT_CHECK_LOG_DIR : path.join(tempRoot, "dev-rover", "logs"))
  const logs = reapLogs({ logDir })
  return { removed, remaining: leftovers(tempRoot).length, logs }
}

/** Removes the directories of this process now, instead of at exit. */
export function cleanTemp(): void {
  for (const dir of created) remove(dir)
  created.clear()
}

/** How many directories this process created and has not released: a leak detector for tests. */
export function tempDirs(): string[] {
  return [...created]
}
