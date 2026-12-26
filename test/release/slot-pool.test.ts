import assert from "node:assert/strict"
import { existsSync, writeFileSync } from "node:fs"
import path from "node:path"
import { test } from "node:test"
import {
  acquireSlot,
  acquireSlotSync,
  childSlotEnvironment,
  defaultSlotBudget,
  SLOT_BUDGET_ENV,
  SLOT_DIR_ENV,
  slotBudget,
  slotDirectory,
  tryAcquireSlot,
} from "../../scripts/slot-pool.ts"
import { tempDir } from "../support/temp.ts"

function cleanEnv(overrides: Record<string, string> = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env }
  for (const key of ["DEV_ROVER_SUITE_TOKEN", "DEV_ROVER_TESTS_ALLOW_RUN", "DEV_ROVER_SLOT_TOKEN", "DEV_ROVER_SLOT_BUDGET", "DEV_ROVER_SLOT_DIR", "DEV_ROVER_CACHE_DIR"]) delete env[key]
  for (const key of Object.keys(env)) if (key.startsWith("NODE_TEST_") || key.startsWith("NODE_CHANNEL_")) delete env[key]
  return { ...env, ...overrides }
}

test("slot budget is CPU-derived with an environment override clamped to at least 1", () => {
  assert.equal(defaultSlotBudget(1), 1)
  assert.ok(defaultSlotBudget(8) >= 1)
  assert.equal(slotBudget({}, 4), defaultSlotBudget(4))
  assert.equal(slotBudget({ [SLOT_BUDGET_ENV]: "1" }, 16), 1)
  assert.equal(slotBudget({ [SLOT_BUDGET_ENV]: "3" }, 2), 3)
  assert.equal(slotBudget({ [SLOT_BUDGET_ENV]: "0" }, 8), 1)
  assert.equal(slotBudget({ [SLOT_BUDGET_ENV]: "-4" }, 8), 1)
  assert.equal(slotBudget({ [SLOT_BUDGET_ENV]: "not-a-number" }, 4), defaultSlotBudget(4))
  assert.equal(slotDirectory({ [SLOT_DIR_ENV]: "C:/tmp/slots" }), "C:/tmp/slots")
})

test("a slot is exclusive, releasing frees it, dead-pid slots are reclaimed and inherited tokens do not double-hold", () => {
  const dir = tempDir("dev-rover-slot-unit-")
  const env = cleanEnv({ [SLOT_DIR_ENV]: dir, [SLOT_BUDGET_ENV]: "1" })
  const project = tempDir("dev-rover-slot-root-")
  const first = tryAcquireSlot({ root: project, checkId: "one", env })
  assert.equal(first.ok, true)
  if (!first.ok) return
  assert.equal(first.inherited, false)
  assert.equal(existsSync(first.slotFile), true)
  const busy = tryAcquireSlot({ root: project, checkId: "two", env })
  assert.equal(busy.ok, false)
  if (!busy.ok) assert.deepEqual({ busy: busy.busy, budget: busy.budget }, { busy: 1, budget: 1 })

  const childEnv = childSlotEnvironment(env, first)
  const inherited = tryAcquireSlot({ root: project, checkId: "child", env: childEnv })
  assert.equal(inherited.ok, true)
  if (inherited.ok) {
    assert.equal(inherited.inherited, true)
    assert.equal(inherited.slotFile, first.slotFile)
    inherited.release()
    assert.equal(existsSync(first.slotFile), true, "a child releasing an inherited token leaves the parent's slot alone")
  }
  first.release()
  assert.equal(existsSync(first.slotFile), false)
  const afterRelease = tryAcquireSlot({ root: project, env })
  assert.equal(afterRelease.ok, true)
  if (afterRelease.ok) afterRelease.release()

  // A slot left by a dead process is reclaimed.
  writeFileSync(path.join(dir, "slot-0.json"), JSON.stringify({ pid: 999_999, startedAt: new Date().toISOString(), root: project, token: "dead" }))
  const reclaimed = tryAcquireSlot({ root: project, env })
  assert.equal(reclaimed.ok, true)
  if (reclaimed.ok) {
    assert.notEqual(reclaimed.token, "dead")
    reclaimed.release()
  }
})

test("a waiting command prints a clear status line and completes green", async () => {
  const dir = tempDir("dev-rover-slot-wait-")
  const project = tempDir("dev-rover-slot-wait-root-")
  const lines: string[] = []
  const env = cleanEnv({ [SLOT_DIR_ENV]: dir, [SLOT_BUDGET_ENV]: "1" })
  const first = acquireSlotSync({ root: project, checkId: "holder", env, log: (line) => lines.push(line), pollMs: 10 })
  const timer = setTimeout(() => first.release(), 120)
  const second = await acquireSlot({ root: project, checkId: "waiter", env, log: (line) => lines.push(line), pollMs: 10 })
  clearTimeout(timer)
  second.release()
  assert.ok(lines.some((line) => /waiting for a check slot.*all 1 slots are busy/.test(line)), `no waiting line in ${lines.join(" | ")}`)
})
