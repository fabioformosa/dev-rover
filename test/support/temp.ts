import { mkdtempSync, readdirSync, rmSync, statSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"

/**
 * Temporary directories belong to the process that creates them, and die with it.
 *
 * Two guarantees, because one was not enough:
 *
 * 1. the directory carries its owner's pid in the name, so a cleanup can tell an abandoned folder
 *    from one a live suite is still using. Deleting by age alone removes a fixture under a slow
 *    suite, and that suite hangs instead of failing;
 * 2. the `exit` hook removes what this process created, on every way out.
 */
const created = new Set<string>()
let hooked = false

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

/** Every `dev-rover-*` folder in the temp directory. One readdir, then a stat per entry. */
function leftovers(): Leftover[] {
  const now = Date.now()
  const entries: Leftover[] = []
  for (const entry of readdirSync(tmpdir(), { withFileTypes: true })) {
    if (!entry.isDirectory() || !entry.name.startsWith("dev-rover-")) continue
    const dir = path.join(tmpdir(), entry.name)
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
  if (entry.ageMs > 24 * 60 * 60_000) return true
  if (entry.owner === undefined) return entry.ageMs > legacyAgeMs
  return entry.owner !== process.pid && !alive(entry.owner)
}

/**
 * The safety net at suite start: removes a bounded batch of folders whose owner died, so the guard
 * costs milliseconds even when the temp folder is already full.
 */
export function reapStale(options: { legacyAgeMs?: number; max?: number } = {}): { removed: number; remaining: number } {
  const legacyAgeMs = options.legacyAgeMs ?? 60 * 60_000
  const max = options.max ?? 500
  const orphans = leftovers().filter((entry) => abandoned(entry, legacyAgeMs))
  const batch = orphans.slice(0, max)
  for (const entry of batch) remove(entry.dir)
  return { removed: batch.length, remaining: orphans.length - batch.length }
}

/**
 * Removes every abandoned folder: the command the suite's bounded reaper points at. It never takes a
 * folder a live process owns, however old it looks.
 */
export function cleanStale(options: { legacyAgeMs?: number } = {}): { removed: number; remaining: number } {
  const orphans = leftovers().filter((entry) => abandoned(entry, options.legacyAgeMs ?? 60_000))
  let removed = 0
  for (const entry of orphans) {
    remove(entry.dir)
    removed++
  }
  return { removed, remaining: leftovers().length }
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
