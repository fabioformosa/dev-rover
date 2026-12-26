import assert from "node:assert/strict"
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, symlinkSync, writeFileSync } from "node:fs"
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
import { isTrustedPrivateDirectory } from "../../scripts/private-temp.ts"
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
  if (!busy.ok && "busy" in busy) assert.deepEqual({ busy: busy.busy, budget: busy.budget }, { busy: 1, budget: 1 })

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
  writeFileSync(path.join(dir, "slot-0.json"), JSON.stringify({ pid: 999_999, startedAt: new Date().toISOString(), root: project, token: "dead" }), { mode: 0o600 })
  const reclaimed = tryAcquireSlot({ root: project, env })
  assert.equal(reclaimed.ok, true)
  if (reclaimed.ok) {
    assert.notEqual(reclaimed.token, "dead")
    reclaimed.release()
  }
  if (process.platform !== "win32") {
    assert.equal(statSync(dir).mode & 0o777, 0o700, "the slot directory is user-private")
    const held = tryAcquireSlot({ root: project, env })
    assert.equal(held.ok, true)
    if (held.ok) {
      assert.equal(statSync(held.slotFile).mode & 0o777, 0o600, "slot files are user-private")
      held.release()
    }
  }
  assert.match(path.basename(slotDirectory(cleanEnv())), /^dev-rover-check-slots-/)
})

test("a symlinked or foreign slot directory is untrusted and fails closed", async () => {
  const target = tempDir("dev-rover-slot-symlink-target-")
  const parent = tempDir("dev-rover-slot-symlink-parent-")
  const link = path.join(parent, "linked-slots")
  symlinkSync(target, link, process.platform === "win32" ? "junction" : "dir")
  const planted = path.join(target, "slot-0.json")
  writeFileSync(planted, JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString(), root: parent, token: "planted" }), { mode: 0o600 })
  const env = cleanEnv({ [SLOT_DIR_ENV]: link, [SLOT_BUDGET_ENV]: "1" })
  const attempt = tryAcquireSlot({ root: parent, env })
  assert.equal(attempt.ok, false)
  if (!attempt.ok && "untrusted" in attempt) assert.equal(attempt.untrusted, true)
  await assert.rejects(() => acquireSlot({ root: parent, env, pollMs: 10 }), /not a private directory/)
  assert.equal(existsSync(planted), true, "the untrusted root is neither read nor modified")

  const trusted = tempDir("dev-rover-slot-trusted-")
  const targetDir = tempDir("dev-rover-slot-link-target-")
  mkdirSync(path.join(targetDir, "nested"), { recursive: true })
  symlinkSync(path.join(targetDir, "nested"), path.join(trusted, "slot-0.json"), process.platform === "win32" ? "junction" : "dir")
  const trustedEnv = cleanEnv({ [SLOT_DIR_ENV]: trusted, [SLOT_BUDGET_ENV]: "1" })
  const blocked = tryAcquireSlot({ root: parent, env: trustedEnv })
  assert.equal(blocked.ok, false, "a symlinked slot file is not trusted or reclaimed")
  assert.deepEqual(readdirSync(targetDir), ["nested"], "nothing is written through a symlinked slot file")

  const foreignUid = typeof process.getuid === "function" ? process.getuid() + 1 : 1
  assert.equal(isTrustedPrivateDirectory(trusted, { expectedUid: foreignUid, platform: "linux" }), false)
})

test("a regular file planted at the slot root is untrusted and slots fail closed", async () => {
  const parent = tempDir("dev-rover-slot-file-parent-")
  const slotRoot = path.join(parent, "slots")
  writeFileSync(slotRoot, "planted")
  const env = cleanEnv({ [SLOT_DIR_ENV]: slotRoot, [SLOT_BUDGET_ENV]: "1" })
  const attempt = tryAcquireSlot({ root: parent, env })
  assert.equal(attempt.ok, false, "a planted regular file must never bypass the slot budget")
  if (!attempt.ok && "untrusted" in attempt) assert.equal(attempt.untrusted, true)
  await assert.rejects(() => acquireSlot({ root: parent, env, pollMs: 10 }), /not a private directory/, "acquireSlot refuses instead of running unslotted")
  assert.throws(() => acquireSlotSync({ root: parent, env, pollMs: 10 }), /not a private directory/, "acquireSlotSync refuses instead of running unslotted")
  assert.equal(readFileSync(slotRoot, "utf8"), "planted", "the planted file is left untouched")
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
