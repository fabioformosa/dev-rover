import assert from "node:assert/strict"
import { existsSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { test } from "node:test"
import { cleanStale, isSharedCheckStateDirectory, reapStale } from "../support/temp.ts"

test("the temp reaper never removes the shared check cache or live slot files", () => {
  assert.equal(isSharedCheckStateDirectory("dev-rover-check-cache"), true)
  assert.equal(isSharedCheckStateDirectory("dev-rover-check-cache-u1000"), true)
  assert.equal(isSharedCheckStateDirectory("dev-rover-check-slots"), true)
  assert.equal(isSharedCheckStateDirectory("dev-rover-check-slots-nuser"), true)
  assert.equal(isSharedCheckStateDirectory("dev-rover-123-cache"), false)

  // Scope the reaper to a private temp root: scanning the real machine temp folder would reap
  // live suites' abandoned-child fixtures (for example a retained orchestrator log directory).
  const tempRoot = mkdtempSync(path.join(tmpdir(), "reaper-root-"))
  const cacheRoot = mkdtempSync(path.join(tempRoot, "dev-rover-check-cache-reaper-"))
  const slotRoot = mkdtempSync(path.join(tempRoot, "dev-rover-check-slots-reaper-"))
  const cacheEntry = path.join(cacheRoot, "checkout", "abc.json")
  const liveSlot = path.join(slotRoot, "slot-0.json")
  try {
    mkdirSync(path.dirname(cacheEntry), { recursive: true })
    writeFileSync(cacheEntry, JSON.stringify({ version: 1 }), { mode: 0o600 })
    writeFileSync(liveSlot, JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString(), root: process.cwd(), token: "live" }), { mode: 0o600 })
    // Make both shared roots old enough that the legacy age rule would reap any unowned folder.
    const old = new Date(Date.now() - 48 * 60 * 60_000)
    utimesSync(cacheRoot, old, old)
    utimesSync(slotRoot, old, old)

    reapStale({ legacyAgeMs: 0, tempRoot })
    assert.equal(existsSync(cacheEntry), true, "reapStale keeps the shared check cache")
    assert.equal(existsSync(liveSlot), true, "reapStale keeps live slot files")
    cleanStale({ legacyAgeMs: 0, tempRoot })
    assert.equal(existsSync(cacheEntry), true, "cleanStale keeps the shared check cache")
    assert.equal(existsSync(liveSlot), true, "cleanStale keeps live slot files")
  } finally {
    rmSync(tempRoot, { recursive: true, force: true })
  }
})
