import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs"
import path from "node:path"
import { test } from "node:test"
import {
  acquireSlot,
  acquireSlotSync,
  childSlotEnvironment,
  defaultSlotBudget,
  SLOT_BUDGET_ENV,
  SLOT_CORRUPT_GRACE_MS,
  SLOT_DIR_ENV,
  SLOT_TOKEN_ENV,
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
  assert.equal(defaultSlotBudget(2), 2)
  assert.equal(defaultSlotBudget(8), 8, "the default budget follows the CPU count, not a constant")
  assert.equal(defaultSlotBudget(0), 1)
  assert.equal(slotBudget({}, 4), 4)
  assert.equal(slotBudget({}, 8), 8, "no override derives the exact CPU count")
  assert.equal(slotBudget({ [SLOT_BUDGET_ENV]: "1" }, 16), 1)
  assert.equal(slotBudget({ [SLOT_BUDGET_ENV]: "3" }, 2), 3)
  assert.equal(slotBudget({ [SLOT_BUDGET_ENV]: "0" }, 8), 1)
  assert.equal(slotBudget({ [SLOT_BUDGET_ENV]: "-4" }, 8), 1)
  assert.equal(slotBudget({ [SLOT_BUDGET_ENV]: "not-a-number" }, 4), defaultSlotBudget(4))
  assert.equal(slotBudget({ [SLOT_BUDGET_ENV]: "Infinity" }, 4), defaultSlotBudget(4))
  assert.equal(slotBudget({ [SLOT_BUDGET_ENV]: "3.9" }, 8), 3)
  assert.equal(slotBudget({ [SLOT_BUDGET_ENV]: "   " }, 4), 4)
  assert.equal(slotBudget({ DEV_ROVER_SLOTS: "2" }, 8), 2)
  assert.equal(slotBudget({ DEV_ROVER_CHECK_SLOTS: "5" }, 8), 5)
  assert.equal(slotDirectory({ [SLOT_DIR_ENV]: "C:/tmp/slots" }), "C:/tmp/slots")
  assert.equal(slotDirectory({ DEV_ROVER_SLOT_ROOT: "C:/tmp/root" }), "C:/tmp/root")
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
  assert.deepEqual(readdirSync(dir), ["slot-0.json"], "an atomic slot publish leaves only the complete slot record")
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

interface ChildRun {
  status: number | null
  stdout: string
  stderr: string
}

function spawnNode(cwd: string, args: string[], env: NodeJS.ProcessEnv, timeoutMs = 30_000): { child: ReturnType<typeof spawn>; done: Promise<ChildRun> } {
  const child = spawn(process.execPath, args, { cwd, env, stdio: ["ignore", "pipe", "pipe"], windowsHide: true })
  let stdout = ""
  let stderr = ""
  child.stdout!.setEncoding("utf8").on("data", (chunk: string) => (stdout += chunk))
  child.stderr!.setEncoding("utf8").on("data", (chunk: string) => (stderr += chunk))
  const done = new Promise<ChildRun>((resolve) => {
    const timer = setTimeout(() => {
      child.kill()
      resolve({ status: null, stdout, stderr })
    }, timeoutMs)
    timer.unref()
    child.on("close", (status) => {
      clearTimeout(timer)
      resolve({ status, stdout, stderr })
    })
  })
  return { child, done }
}

test("a freshly created empty or partial slot file is busy and never reclaimed under a concurrent waiter", async () => {
  const dir = tempDir("dev-rover-slot-partial-")
  const project = tempDir("dev-rover-slot-partial-root-")
  const env = cleanEnv({ [SLOT_DIR_ENV]: dir, [SLOT_BUDGET_ENV]: "1" })
  const slot = path.join(dir, "slot-0.json")

  writeFileSync(slot, "", { mode: 0o600 })
  const waiterScript = path.join(project, "waiter.mjs")
  writeFileSync(waiterScript, [
    `import { tryAcquireSlot } from ${JSON.stringify(new URL("../../scripts/slot-pool.ts", import.meta.url).href)}`,
    "const attempt = tryAcquireSlot({ root: process.argv[2], checkId: 'waiter', env: process.env })",
    "process.stdout.write(JSON.stringify({ ok: attempt.ok }))",
    "",
  ].join("\n"))
  const fresh = await spawnNode(project, [waiterScript, project], env).done
  assert.equal(fresh.status, 0, fresh.stdout + fresh.stderr)
  assert.deepEqual(JSON.parse(fresh.stdout), { ok: false }, "an empty freshly created slot file is busy for a concurrent waiter")
  assert.equal(existsSync(slot), true, "the fresh empty slot file is never unlinked")
  assert.equal(readFileSync(slot, "utf8"), "")

  writeFileSync(slot, '{"pid":', { mode: 0o600 })
  const partial = tryAcquireSlot({ root: project, env })
  assert.equal(partial.ok, false, "a fresh partial slot file is busy")
  assert.equal(existsSync(slot), true, "the fresh partial slot file is never unlinked")
  assert.equal(readFileSync(slot, "utf8"), '{"pid":')

  const future = Date.now() + SLOT_CORRUPT_GRACE_MS + 5_000
  const reclaimed = tryAcquireSlot({ root: project, env, now: () => future })
  assert.equal(reclaimed.ok, true, "an abandoned corrupt slot file older than the grace period is reclaimed")
  if (reclaimed.ok) {
    reclaimed.release()
    assert.deepEqual(readdirSync(dir), [], "reclaiming and releasing leaves no temp or aside files")
  }
})

function contenderScriptSource(): string {
  return [
    `import { tryAcquireSlot } from ${JSON.stringify(new URL("../../scripts/slot-pool.ts", import.meta.url).href)}`,
    'import { appendFileSync, existsSync, writeFileSync } from "node:fs"',
    "const [id, slotsDir, sharedDir, rawRounds] = process.argv.slice(2)",
    "const nRounds = Number(rawRounds)",
    "const env = { ...process.env, DEV_ROVER_SLOT_DIR: slotsDir, DEV_ROVER_SLOT_BUDGET: '1' }",
    "const wait = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)",
    "for (let round = 0; round < nRounds; round++) {",
    "  const go = `${sharedDir}/go-${round}`",
    "  const startDeadline = Date.now() + 20_000",
    "  while (!existsSync(go) && Date.now() < startDeadline) {}",
    "  let acquired",
    "  const deadline = Date.now() + 20_000",
    "  for (;;) {",
    "    const options = { root: sharedDir, checkId: id, env }",
    // Contender b inspects the stale slot and pauses before reclaiming, the exact window in
    // which a has already replaced it with a live record.
    "    if (id === 'b') options.onStaleSlotInspected = () => wait(50)",
    "    const attempt = tryAcquireSlot(options)",
    "    if (attempt.ok) { acquired = attempt; break }",
    "    if (Date.now() > deadline) { process.stderr.write(`timed out waiting for slot ${id} round ${round}\\n`); process.exit(1) }",
    "    wait(1)",
    "  }",
    "  appendFileSync(`${sharedDir}/events.log`, JSON.stringify({ round, id, type: 'acquire', token: acquired.token }) + '\\n')",
    "  wait(120)",
    "  appendFileSync(`${sharedDir}/events.log`, JSON.stringify({ round, id, type: 'release', token: acquired.token }) + '\\n')",
    "  acquired.release()",
    "  writeFileSync(`${sharedDir}/done-${round}-${id}`, '1')",
    "}",
    "",
  ].join("\n")
}

interface SlotEvent {
  round: number
  id: string
  type: string
  token: string
}

async function waitForContenderRound(shared: string, round: number): Promise<void> {
  const deadline = Date.now() + 20_000
  while (["a", "b"].some((id) => !existsSync(path.join(shared, `done-${round}-${id}`)))) {
    if (Date.now() > deadline) throw new Error(`contenders did not finish round ${round}`)
    await new Promise((resolve) => setTimeout(resolve, 1))
  }
}

function releasePendingRounds(shared: string, rounds: number): void {
  for (let round = 0; round < rounds; round++) {
    try {
      writeFileSync(path.join(shared, `go-${round}`), "go")
    } catch {
      // The shared fixture may already be gone on a failed run.
    }
  }
}

function assertExclusiveSlotRounds(events: SlotEvent[], rounds: number): void {
  for (let round = 0; round < rounds; round++) {
    const roundEvents = events.filter((event) => event.round === round)
    let active = 0
    let maxActive = 0
    const tokens = new Set<string>()
    for (const event of roundEvents) {
      if (event.type === "acquire") {
        active++
        maxActive = Math.max(maxActive, active)
        tokens.add(event.token)
      } else {
        active--
      }
    }
    assert.equal(roundEvents.length, 4, `round ${round} should contain two acquires and two releases`)
    assert.equal(maxActive, 1, `round ${round} let two contenders hold the same slot`)
    assert.equal(tokens.size, 2, `round ${round} issued two distinct slot tokens`)
    assert.equal(active, 0)
  }
}

test("two contenders reclaiming one dead-pid slot never hold it at the same time", async () => {
  const slots = tempDir("dev-rover-slot-race-")
  const shared = tempDir("dev-rover-slot-race-shared-")
  const contender = path.join(shared, "contender.mjs")
  const rounds = 8
  writeFileSync(contender, contenderScriptSource())
  const env = cleanEnv({ [SLOT_DIR_ENV]: slots, [SLOT_BUDGET_ENV]: "1" })
  const contenders = ["a", "b"].map((id) => spawnNode(shared, [contender, id, slots, shared, String(rounds)], env))
  try {
    for (let round = 0; round < rounds; round++) {
      writeFileSync(path.join(slots, "slot-0.json"), JSON.stringify({ pid: 999_999, startedAt: new Date().toISOString(), root: shared, token: `dead-${round}` }), { mode: 0o600 })
      writeFileSync(path.join(shared, `go-${round}`), "go")
      await waitForContenderRound(shared, round)
    }
  } finally {
    releasePendingRounds(shared, rounds)
  }
  const results = await Promise.all(contenders.map((entry) => entry.done))
  for (const result of results) assert.equal(result.status, 0, result.stdout + result.stderr)
  const events = readFileSync(path.join(shared, "events.log"), "utf8").trim().split("\n")
    .map((line) => JSON.parse(line) as SlotEvent)
  assertExclusiveSlotRounds(events, rounds)
  assert.equal(readdirSync(slots).filter((name) => name.startsWith("slot-")).length, 0, "both contenders released the slot")
})

function reclaimRaceScriptSource(): string {
  return [
    `import { appendFileSync, existsSync, writeFileSync } from "node:fs"`,
    `import path from "node:path"`,
    `import { tryAcquireSlot } from ${JSON.stringify(new URL("../../scripts/slot-pool.ts", import.meta.url).href)}`,
    "const [role, slotsDir, sharedDir] = process.argv.slice(2)",
    "const env = { ...process.env, DEV_ROVER_SLOT_DIR: slotsDir, DEV_ROVER_SLOT_BUDGET: '1' }",
    "const wait = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)",
    "const marker = (name) => path.join(sharedDir, name)",
    "const waitForFile = (name, timeoutMs) => {",
    "  const deadline = Date.now() + timeoutMs",
    "  while (!existsSync(marker(name)) && Date.now() < deadline) wait(2)",
    "  return existsSync(marker(name))",
    "}",
    "const event = (type, token) => appendFileSync(path.join(sharedDir, 'events.log'), JSON.stringify({ id: role, type, token }) + '\\n')",
    "if (role === 'a') {",
    "  const deadline = Date.now() + 10_000",
    "  let held",
    "  for (;;) {",
    "    const attempt = tryAcquireSlot({ root: sharedDir, checkId: 'a', env })",
    "    if (attempt.ok) { held = attempt; break }",
    "    if (Date.now() > deadline) process.exit(1)",
    "    wait(2)",
    "  }",
    "  event('acquire', held.token)",
    "  writeFileSync(marker('a-held'), '1')",
    "  if (!waitForFile('a-release', 10_000)) process.exit(2)",
    "  event('release', held.token)",
    "  held.release()",
    "} else if (role === 'b') {",
    "  const options = {",
    "    root: sharedDir, checkId: 'b', env,",
    "    onStaleSlotInspected: () => {",
    "      writeFileSync(marker('b-inspected'), '1')",
    "      waitForFile('b-inspect-go', 10_000)",
    "    },",
    "    onStaleSlotRenamed: () => {",
    "      writeFileSync(marker('b-renamed'), '1')",
    "      waitForFile('b-rename-go', 10_000)",
    "    },",
    "  }",
    "  const attempt = tryAcquireSlot(options)",
    "  writeFileSync(marker('b-result.json'), JSON.stringify({ ok: attempt.ok }))",
    "} else if (role === 'c') {",
    "  const deadline = Date.now() + 5_000",
    "  let acquired",
    "  while (Date.now() < deadline && !existsSync(marker('stop-c'))) {",
    "    const attempt = tryAcquireSlot({ root: sharedDir, checkId: 'c', env })",
    "    if (attempt.ok) { acquired = attempt; break }",
    "    wait(1)",
    "  }",
    "  if (acquired) {",
    "    event('acquire', acquired.token)",
    "    writeFileSync(marker('c-held'), '1')",
    "    if (!waitForFile('c-release', 10_000)) process.exit(3)",
    "    event('release', acquired.token)",
    "    acquired.release()",
    "  }",
    "}",
    "",
  ].join("\n")
}

async function waitUntil(condition: () => boolean, label: string, timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!condition()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`)
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
}

function readRaceEvents(shared: string): Array<{ id: string; type: string; token: string }> {
  return readFileSync(path.join(shared, "events.log"), "utf8").trim().split("\n")
    .map((line) => JSON.parse(line) as { id: string; type: string; token: string })
}

function maxActiveHolders(events: Array<{ type: string }>): number {
  let active = 0
  let maxActive = 0
  for (const event of events) {
    active += event.type === "acquire" ? 1 : -1
    maxActive = Math.max(maxActive, active)
  }
  return maxActive
}

async function startReclaimRace(): Promise<{
  slots: string
  shared: string
  script: string
  env: NodeJS.ProcessEnv
  slot: string
  run: (role: string) => { child: ReturnType<typeof spawn>; done: Promise<ChildRun> }
  waitForBOutcome: (bDone: Promise<ChildRun>) => Promise<boolean>
}> {
  const slots = tempDir("dev-rover-slot-reclaim-race-")
  const shared = tempDir("dev-rover-slot-reclaim-shared-")
  const script = path.join(shared, "race.mjs")
  writeFileSync(script, reclaimRaceScriptSource())
  const env = cleanEnv({ [SLOT_DIR_ENV]: slots, [SLOT_BUDGET_ENV]: "1" })
  const slot = path.join(slots, "slot-0.json")
  const run = (role: string) => spawnNode(shared, [script, role, slots, shared], env)
  writeFileSync(slot, JSON.stringify({ pid: 999_999, startedAt: new Date().toISOString(), root: shared, token: "dead" }), { mode: 0o600 })
  const waitForBOutcome = async (bDone: Promise<ChildRun>): Promise<boolean> => {
    let finished = false
    void bDone.then(() => (finished = true))
    await waitUntil(() => finished || existsSync(path.join(shared, "b-renamed")), "b rename or exit")
    return existsSync(path.join(shared, "b-renamed"))
  }
  return { slots, shared, script, env, slot, run, waitForBOutcome }
}

test("a third contender acquiring during a stale reclaimer's rename window cannot share the slot", async () => {
  const race = await startReclaimRace()
  const b = race.run("b")
  await waitUntil(() => existsSync(path.join(race.shared, "b-inspected")), "b stale inspection")
  const a = race.run("a")
  await waitUntil(() => existsSync(path.join(race.shared, "a-held")), "a holding the reclaimed slot")
  const aToken = (JSON.parse(readFileSync(race.slot, "utf8")) as { token: string }).token
  const c = race.run("c")
  writeFileSync(path.join(race.shared, "b-inspect-go"), "go")
  const renamedLiveRecord = await race.waitForBOutcome(b.done)
  if (renamedLiveRecord) {
    await waitUntil(() => existsSync(path.join(race.shared, "c-held")), "c acquiring during b's rename window", 2_000)
    writeFileSync(path.join(race.shared, "b-rename-go"), "go")
  }
  await b.done
  let recordAfterReclaim: { token: string } | undefined
  try {
    recordAfterReclaim = JSON.parse(readFileSync(race.slot, "utf8")) as { token: string }
  } catch {
    recordAfterReclaim = undefined
  }
  writeFileSync(path.join(race.shared, "stop-c"), "stop")
  writeFileSync(path.join(race.shared, "c-release"), "go")
  writeFileSync(path.join(race.shared, "a-release"), "go")
  const results = await Promise.all([a.done, c.done])
  for (const result of results) assert.equal(result.status, 0, result.stdout + result.stderr)
  const events = readRaceEvents(race.shared)
  assert.equal(maxActiveHolders(events), 1, "at most one contender may hold the only slot")
  assert.equal(recordAfterReclaim?.token, aToken, "a's live slot record must survive b's stale reclaim")
  assert.deepEqual(readdirSync(race.slots), [], "no ghost slot or lock file remains after release")
})

test("a holder releasing while a stale reclaimer pauses never leaves a ghost slot", async () => {
  const race = await startReclaimRace()
  const b = race.run("b")
  await waitUntil(() => existsSync(path.join(race.shared, "b-inspected")), "b stale inspection")
  const a = race.run("a")
  await waitUntil(() => existsSync(path.join(race.shared, "a-held")), "a holding the reclaimed slot")
  writeFileSync(path.join(race.shared, "b-inspect-go"), "go")
  const renamedLiveRecord = await race.waitForBOutcome(b.done)
  if (renamedLiveRecord) {
    writeFileSync(path.join(race.shared, "a-release"), "go")
    const aResult = await a.done
    assert.equal(aResult.status, 0, aResult.stdout + aResult.stderr)
    writeFileSync(path.join(race.shared, "b-rename-go"), "go")
  } else {
    writeFileSync(path.join(race.shared, "a-release"), "go")
  }
  const results = await Promise.all([a.done, b.done])
  for (const result of results) assert.equal(result.status, 0, result.stdout + result.stderr)
  assert.deepEqual(readdirSync(race.slots), [], "the released holder must not be restored as a ghost slot")
})

function lockScanRaceScriptSource(): string {
  return [
    `import { appendFileSync, existsSync, writeFileSync } from "node:fs"`,
    `import path from "node:path"`,
    `import { tryAcquireSlot } from ${JSON.stringify(new URL("../../scripts/slot-pool.ts", import.meta.url).href)}`,
    "const [role, slotsDir, sharedDir] = process.argv.slice(2)",
    "const env = { ...process.env, DEV_ROVER_SLOT_DIR: slotsDir, DEV_ROVER_SLOT_BUDGET: '1' }",
    "const wait = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)",
    "const marker = (name) => path.join(sharedDir, name)",
    "const has = (name) => existsSync(marker(name))",
    "const waitFor = (name, timeoutMs = 15_000) => {",
    "  const deadline = Date.now() + timeoutMs",
    "  while (!has(name) && Date.now() < deadline) wait(2)",
    "  if (!has(name)) process.exit(9)",
    "}",
    "const event = (type, token) => appendFileSync(path.join(sharedDir, 'events.log'), JSON.stringify({ id: role, type, token }) + '\\n')",
    "let inspected = false",
    "let paused = false",
    "let pausedOnce = false",
    "let rescanned = false",
    "const options = {",
    "  root: sharedDir, checkId: role, env, lockToken: role,",
    "  onSlotLockScan: (snapshot) => {",
    "    if (role === 'a') {",
    "      if (!paused && inspected && snapshot.phase === 'initial') {",
    "        paused = true",
    "        writeFileSync(marker('a-paused'), '1')",
    "        waitFor('a-go')",
    "      }",
    "      return",
    "    }",
    "    if (!pausedOnce && snapshot.phase === 'verify' && snapshot.names.includes('slot-0.json.lock-choose-a.json')) {",
    "      pausedOnce = true",
    "      writeFileSync(marker('s-paused'), '1')",
    "      waitFor('s-go')",
    "      return",
    "    }",
    "    if (pausedOnce && !rescanned) {",
    "      rescanned = true",
    "      writeFileSync(marker('s-rescanned'), '1')",
    "    }",
    "  },",
    "  ...(role === 'a' ? {",
    "    onStaleSlotInspected: () => { inspected = true },",
    "    onStaleSlotRenamed: () => {",
    "      writeFileSync(marker('a-holding'), '1')",
    "      waitFor('a-rename-go')",
    "    },",
    "  } : {}),",
    "}",
    "const attempt = tryAcquireSlot(options)",
    "writeFileSync(marker(`${role}-result.json`), JSON.stringify({ ok: attempt.ok }))",
    "if (attempt.ok) {",
    "  event('acquire', attempt.token)",
    "  writeFileSync(marker(`${role}-acquired`), '1')",
    "  waitFor(`${role}-release`)",
    "  event('release', attempt.token)",
    "  attempt.release()",
    "}",
    "writeFileSync(marker(`${role}-done`), '1')",
    "",
  ].join("\n")
}

test("a lock scan that lists a vanishing chooser retries instead of granting the lock twice", async () => {
  const slots = tempDir("dev-rover-lock-scan-race-")
  const shared = tempDir("dev-rover-lock-scan-race-shared-")
  const script = path.join(shared, "race.mjs")
  writeFileSync(script, lockScanRaceScriptSource())
  const env = cleanEnv({ [SLOT_DIR_ENV]: slots, [SLOT_BUDGET_ENV]: "1" })
  const slot = path.join(slots, "slot-0.json")
  const marker = (name: string) => path.join(shared, name)
  const gate = (name: string) => writeFileSync(marker(name), "1")
  writeFileSync(slot, JSON.stringify({ pid: 999_999, startedAt: new Date().toISOString(), root: shared, token: "dead-lock-scan" }), { mode: 0o600 })
  const a = spawnNode(shared, [script, "a", slots, shared], env)
  let s: { child: ReturnType<typeof spawn>; done: Promise<ChildRun> } | undefined
  try {
    await waitUntil(() => existsSync(marker("a-paused")), "a pausing after the cleanup lock listing")
    s = spawnNode(shared, [script, "s", slots, shared], env)
    await waitUntil(() => existsSync(marker("s-paused")), "s pausing after a listing that includes a's choosing marker")
    gate("a-go")
    await waitUntil(() => existsSync(marker("a-holding")), "a holding the per-slot lock")
    gate("s-go")
    await waitUntil(
      () => existsSync(marker("s-rescanned")) || existsSync(marker("s-acquired")) || existsSync(marker("s-done")),
      "s rescanning or entering the lock",
    )
    assert.equal(existsSync(slot), false, "no contender may publish the slot while another holds the per-slot lock")
    assert.equal(existsSync(marker("s-acquired")), false, "the scanner must not enter the lock while the lower-token contender holds it")
    gate("a-rename-go")
    await waitUntil(
      () => existsSync(marker("a-acquired")) || existsSync(marker("s-acquired")) || existsSync(marker("a-done")) || existsSync(marker("s-done")),
      "a slot outcome",
    )
    gate("a-release")
    gate("s-release")
    const results = await Promise.all([a.done, s.done])
    for (const result of results) assert.equal(result.status, 0, result.stdout + result.stderr)
    assert.equal(maxActiveHolders(readRaceEvents(shared)), 1, "at most one contender may hold the slot")
    assert.deepEqual(readdirSync(slots), [], "no ghost slot or lock file remains after release")
  } finally {
    for (const name of ["a-go", "s-go", "a-rename-go", "a-release", "s-release"]) {
      try {
        gate(name)
      } catch {
        // The shared fixture may already be gone on a failed run.
      }
    }
    if (a.child.exitCode === null) a.child.kill()
    if (s && s.child.exitCode === null) s.child.kill()
  }
})

function unreadableLockEntryScriptSource(): string {
  return [
    `import { existsSync, writeFileSync } from "node:fs"`,
    `import path from "node:path"`,
    `import { tryAcquireSlot } from ${JSON.stringify(new URL("../../scripts/slot-pool.ts", import.meta.url).href)}`,
    "const [slotsDir, sharedDir] = process.argv.slice(2)",
    "const env = { ...process.env, DEV_ROVER_SLOT_DIR: slotsDir, DEV_ROVER_SLOT_BUDGET: '1' }",
    "const wait = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)",
    "const marker = (name) => path.join(sharedDir, name)",
    "let verifies = 0",
    "const attempt = tryAcquireSlot({",
    "  root: sharedDir, checkId: 'unreadable', env, lockToken: 'c',",
    "  onSlotLockScan: (snapshot) => {",
    "    if (snapshot.phase !== 'verify') return",
    "    verifies++",
    "    if (verifies === 1) writeFileSync(marker('verified-once'), '1')",
    "    else if (verifies === 2) writeFileSync(marker('verified-twice'), '1')",
    "  },",
    "})",
    "writeFileSync(marker('result.json'), JSON.stringify({ ok: attempt.ok }))",
    "if (attempt.ok) {",
    "  writeFileSync(marker('acquired'), '1')",
    "  const deadline = Date.now() + 15_000",
    "  while (!existsSync(marker('release')) && Date.now() < deadline) wait(2)",
    "  attempt.release()",
    "}",
    "writeFileSync(marker('done'), '1')",
    "",
  ].join("\n")
}

test("a fresh unreadable lock entry blocks lock entry instead of being ignored", async () => {
  const slots = tempDir("dev-rover-lock-unreadable-")
  const shared = tempDir("dev-rover-lock-unreadable-shared-")
  const script = path.join(shared, "unreadable.mjs")
  writeFileSync(script, unreadableLockEntryScriptSource())
  const env = cleanEnv({ [SLOT_DIR_ENV]: slots, [SLOT_BUDGET_ENV]: "1" })
  const slot = path.join(slots, "slot-0.json")
  const lockEntry = path.join(slots, "slot-0.json.lock-choose-foreign.json")
  const marker = (name: string) => path.join(shared, name)
  writeFileSync(lockEntry, '{"pid":', { mode: 0o600 })
  // Keep the entry fresh for the whole test even on a slow machine; it is removed before release.
  const future = new Date(Date.now() + 60_000)
  utimesSync(lockEntry, future, future)
  const child = spawnNode(shared, [script, slots, shared], env)
  try {
    await waitUntil(
      () => existsSync(marker("verified-twice")) || existsSync(marker("acquired")) || existsSync(marker("done")),
      "lock scan verdict",
    )
    assert.equal(existsSync(marker("acquired")), false, "an unreadable fresh lock entry must block entry")
    assert.equal(existsSync(slot), false, "no contender may publish the slot while a fresh unreadable lock entry exists")
    rmSync(lockEntry, { force: true })
    writeFileSync(marker("release"), "go")
    const result = await child.done
    assert.equal(result.status, 0, result.stdout + result.stderr)
    assert.equal(readFileSync(marker("result.json"), "utf8"), '{"ok":true}')
    assert.deepEqual(readdirSync(slots), [], "the contender released the slot once the unreadable entry was gone")
  } finally {
    rmSync(lockEntry, { force: true })
    try {
      writeFileSync(marker("release"), "go")
    } catch {
      // The shared fixture may already be gone on a failed run.
    }
    if (child.child.exitCode === null) child.child.kill()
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

test("stale lock entries are removed, blocked lock tokens stay busy and stale inherited slots are reclaimed", () => {
  const dir = tempDir("dev-rover-slot-lock-edge-")
  const project = tempDir("dev-rover-slot-lock-edge-root-")
  const env = cleanEnv({ [SLOT_DIR_ENV]: dir, [SLOT_BUDGET_ENV]: "1" })
  const staleChoose = path.join(dir, "slot-0.json.lock-choose-dead.json")
  const staleWait = path.join(dir, "slot-0.json.lock-wait-dead-wait.json")
  writeFileSync(staleChoose, JSON.stringify({ pid: 999_999, startedAt: new Date().toISOString(), token: "dead" }), { mode: 0o600 })
  writeFileSync(staleWait, JSON.stringify({ pid: 999_999, startedAt: new Date().toISOString(), token: "dead-wait", ticket: 1 }), { mode: 0o600 })
  const stray = path.join(dir, "notes.txt")
  writeFileSync(stray, "not a lock")
  const acquired = tryAcquireSlot({ root: project, env })
  assert.equal(acquired.ok, true)
  assert.equal(existsSync(staleChoose), false, "a stale choosing marker is removed")
  assert.equal(existsSync(staleWait), false, "a stale waiting marker is removed")
  assert.equal(existsSync(stray), true, "unrelated files are left alone")
  if (acquired.ok) acquired.release()

  const chooseBlocker = path.join(dir, "slot-0.json.lock-choose-occupied.json")
  mkdirSync(chooseBlocker)
  const blockedChoose = tryAcquireSlot({ root: project, env, lockToken: "occupied" })
  assert.equal(blockedChoose.ok, false, "a lock marker that cannot be published leaves the slot busy")
  rmSync(chooseBlocker, { recursive: true, force: true })
  const waitBlocker = path.join(dir, "slot-0.json.lock-wait-occupied-wait.json")
  mkdirSync(waitBlocker)
  const blockedWait = tryAcquireSlot({ root: project, env, lockToken: "occupied-wait" })
  assert.equal(blockedWait.ok, false, "a waiting marker that cannot be published leaves the slot busy")
  rmSync(waitBlocker, { recursive: true, force: true })
  assert.deepEqual(readdirSync(dir).filter((name) => name.startsWith("slot-")), [])

  const slotFile = path.join(dir, "slot-0.json")
  writeFileSync(slotFile, JSON.stringify({ pid: 999_999, startedAt: new Date().toISOString(), root: project, token: "dead-token" }), { mode: 0o600 })
  const staleInherited = tryAcquireSlot({ root: project, env: cleanEnv({ [SLOT_DIR_ENV]: dir, [SLOT_BUDGET_ENV]: "1", [SLOT_TOKEN_ENV]: "dead-token" }) })
  assert.equal(staleInherited.ok, true)
  if (staleInherited.ok) {
    assert.equal(staleInherited.inherited, false, "a dead pid's token is not inherited")
    staleInherited.release()
  }
})
