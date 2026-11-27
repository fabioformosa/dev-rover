import { mkdtempSync, readdirSync, rmSync, statSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"

/**
 * Temporary directories belong to the process that creates them, and die with it.
 *
 * Every fixture goes through `tempDir`: a test run that is interrupted (a killed command, a failing
 * assertion, Ctrl-C) still leaves nothing behind, because the `exit` hook runs on every way out.
 * A fixture that creates its own `mkdtempSync` is a leak waiting for the next run.
 */
const created = new Set<string>()
let hooked = false

export function tempDir(prefix = "dev-rover-"): string {
  const name = prefix.startsWith("dev-rover-") ? prefix : `dev-rover-${prefix}`
  const dir = mkdtempSync(path.join(tmpdir(), name))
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
    // A directory that cannot be removed now is reaped by the next run: never fail a test for this.
  }
}

/**
 * Removes what a hard-killed run left behind: `dev-rover-*` directories in the temp folder that no
 * live process can own any more. Runs before every suite, so the temp folder cannot grow forever.
 */
export function reapStale(maxAgeMs = 60 * 60_000): number {
  let removed = 0
  for (const entry of readdirSync(tmpdir(), { withFileTypes: true })) {
    if (!entry.isDirectory() || !entry.name.startsWith("dev-rover-")) continue
    const dir = path.join(tmpdir(), entry.name)
    try {
      if (Date.now() - statSync(dir).mtimeMs < maxAgeMs) continue
      remove(dir)
      removed++
    } catch {
      // Vanished between readdir and stat: nothing to reap.
    }
  }
  return removed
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
