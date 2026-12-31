import assert from "node:assert/strict"
import { execFile, spawn } from "node:child_process"
import { once } from "node:events"
import { closeSync, existsSync, openSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { get as httpGet } from "node:http"
import path from "node:path"
import { DatabaseSync } from "node:sqlite"
import { test } from "node:test"
import { promisify } from "node:util"
import { tempDir } from "../../../test/support/temp.ts"
import { discover, ensure, request } from "./client.mjs"
import { Store } from "./store.mjs"

const exec = promisify(execFile)
process.umask(0o077)
const authenticated = new Map()
const cliPath = path.join(import.meta.dirname, "client.mjs")
const serverPath = path.join(import.meta.dirname, "server.mjs")
const input = (project = "alpha", task = "task", requestID = "request") =>
  ({ project, task, request: requestID, head: "h1" })

async function cli(root, action, body = {}) {
  const { stdout } = await exec(process.execPath, [cliPath, root, action, JSON.stringify(body)], { timeout: 20000 })
  const endpoint = await discover(root).catch(() => null)
  if (endpoint) authenticated.set(root, endpoint)
  return JSON.parse(stdout)
}

function fixture(t) {
  const root = tempDir("daemon-life-")
  t.after(async () => {
    const endpoint = await discover(root).catch(() => authenticated.get(root))
    if (endpoint) {
      // Only an authenticated instance from this fixture may be terminated.
      const health = await request(endpoint, "/health").then((response) => response.json()).catch(() => null)
      if (health?.instance !== endpoint.instance) return
      try { process.kill(endpoint.pid, "SIGKILL") } catch { /* already stopped */ }
      await waitFor(async () => !(await discover(root).catch(() => null)))
    }
  })
  return root
}

// Long identifiers make each fact large enough to exercise socket backpressure.
async function churn(endpoint, count) {
  const pad = "x".repeat(110)
  for (let i = 0; i < count; i++) {
    const run = await (await request(endpoint, "/submit", input("alpha", `t${i}-${pad}`, `r${i}-${pad}`))).json()
    await request(endpoint, "/stop", { project: "alpha", id: run.id })
  }
}

async function waitFor(probe) {
  const deadline = Date.now() + 8000
  while (Date.now() < deadline) {
    const result = await probe()
    if (result) return result
    await new Promise((resolve) => setTimeout(resolve, 25))
  }
  throw new Error("probe deadline exceeded")
}

test("two cold terminal clients converge; retries, projects, slots and discovery are fenced", async (t) => {
  const root = fixture(t)
  const [a, b] = await Promise.all([cli(root, "submit", input()), cli(root, "submit", input())])
  assert.equal(a.id, b.id)
  const endpoint = await discover(root)
  const [left, right] = await Promise.all([cli(root, "status"), cli(root, "status")])
  assert.equal(left.instance, right.instance)
  assert.equal(left.pid, endpoint.pid)
  const second = await cli(root, "submit", input("beta"))
  const third = await cli(root, "submit", input("gamma"))
  assert.equal(second.state, "running")
  assert.equal(third.state, "queued")
  assert.equal((await request(endpoint, "/stop", { project: "beta", id: a.id })).status, 404)
  assert.equal((await request(endpoint, "/shutdown", {})).status, 409)
  assert.equal((await request({ ...endpoint, token: "wrong" }, "/snapshot?project=alpha")).status, 401)
  // Node's fetch normalises Host; use a real raw HTTP header for this probe.
  const hostileHost = await new Promise((resolve, reject) => {
    httpGet(endpoint.url + "/health", { headers: { Host: "attacker.invalid" } }, (response) => {
      response.resume()
      resolve(response.statusCode)
    }).on("error", reject)
  })
  assert.equal(hostileHost, 403)
  assert.equal((await fetch(endpoint.url + "/health", { headers: { Origin: "https://attacker.invalid" } })).status, 403)
  const snapshot = await cli(root, "snapshot", { project: "alpha" })
  assert.equal(snapshot.runs.length, 1)
  const saved = readFileSync(path.join(root, "endpoint.json"), "utf8")
  try {
    writeFileSync(path.join(root, "endpoint.json"), JSON.stringify({ ...endpoint, protocol: 99 }))
    await assert.rejects(() => cli(root, "status"), /protocol-mismatch/)
    writeFileSync(path.join(root, "endpoint.json"), JSON.stringify({ ...endpoint, instance: "wrong" }))
    await assert.rejects(() => cli(root, "status"), /identity-mismatch/)
  } finally { writeFileSync(path.join(root, "endpoint.json"), saved) }
  assert.equal((await cli(root, "status")).instance, left.instance)
})

test("all clients detach; a saved SSE cursor replays once and explicit stop releases a slot", async (t) => {
  const root = fixture(t)
  const first = await cli(root, "submit", input())
  const endpoint = await discover(root)
  const cursor = (await cli(root, "snapshot", { project: "alpha" })).cursor
  const watchers = [1, 2].map(() => spawn(process.execPath,
    [cliPath, root, "watch", JSON.stringify({ project: "alpha", cursor })],
    { stdio: ["ignore", "pipe", "pipe"] }))
  t.after(() => watchers.forEach((child) => child.kill()))
  await Promise.all(watchers.map((child) => once(child.stdout, "data")))
  await Promise.all(watchers.map(async (child) => {
    const exited = once(child, "exit")
    child.kill()
    await exited
  }))
  assert.equal((await cli(root, "snapshot", { project: "alpha" })).runs[0].state, "running")
  await cli(root, "finish", { project: "alpha", id: first.id })
  const controller = new AbortController()
  t.after(() => controller.abort())
  const response = await fetch(endpoint.url + `/events?project=alpha&cursor=${cursor}`, {
    headers: { Authorization: `Bearer ${endpoint.token}` }, signal: controller.signal,
  })
  assert.equal(response.status, 200)
  const reader = response.body.getReader()
  const frame = new TextDecoder().decode((await reader.read()).value)
  assert.equal((frame.match(/event: fact/g) ?? []).length, 1)
  assert.match(frame, /"type":"approval"/)
  controller.abort()
  await cli(root, "stop", { project: "alpha", id: first.id })
  assert.equal((await cli(root, "snapshot", { project: "alpha" })).runs[0].state, "stopped")
  assert.equal((await request(endpoint, "/events?project=alpha&cursor=999999")).status, 409)
  await cli(root, "shutdown")
  await waitFor(async () => !(await discover(root)))
})

test("two approvals race and a changed head rejects the previous decision", async (t) => {
  const root = fixture(t)
  const run = await cli(root, "submit", input())
  const stale = await cli(root, "finish", { project: "alpha", id: run.id })
  const current = await cli(root, "head", { project: "alpha", id: run.id, head: "h2" })
  const endpoint = await discover(root)
  assert.equal((await request(endpoint, "/approve", {
    project: "alpha", id: run.id, approval: stale.approval, head: "h1",
  })).status, 409)
  const results = await Promise.all([1, 2].map(() => cli(root, "approve", {
    project: "alpha", id: run.id, approval: current.approval, head: "h2",
  }).then(() => "accepted", () => "rejected")))
  assert.deepEqual(results.sort(), ["accepted", "rejected"])
  const tracker = new DatabaseSync(path.join(root, "tracker.sqlite"))
  assert.equal(tracker.prepare("SELECT count(*) AS n FROM writes").get().n, 1)
  tracker.close()
})

test("browser bootstrap is one-use and sessions cannot cross projects", async (t) => {
  const root = fixture(t)
  await cli(root, "status")
  const endpoint = await discover(root)
  const ticket = await (await request(endpoint, "/ticket", { project: "alpha" })).json()
  const exchange = () => fetch(endpoint.url + "/exchange", {
    method: "POST", headers: { "Content-Type": "application/json", Origin: endpoint.url },
    body: JSON.stringify({ ticket: ticket.ticket }),
  })
  const session = await exchange()
  assert.equal(session.status, 200)
  assert.equal((await exchange()).status, 401)
  const cookie = session.headers.get("set-cookie")
  assert.match(cookie, /HttpOnly; SameSite=Strict; Max-Age=300/)
  assert.equal((await fetch(endpoint.url + "/snapshot?project=alpha", { headers: { Cookie: cookie } })).status, 200)
  assert.equal((await fetch(endpoint.url + "/snapshot?project=beta", { headers: { Cookie: cookie } })).status, 403)
  assert.equal((await fetch(endpoint.url + "/submit", {
    method: "POST", headers: { Cookie: cookie, "Content-Type": "application/json" }, body: JSON.stringify(input()),
  })).status, 403)
})

// Recovery probes below use actual child termination, never an exception standing
// in for a process crash. The parent's handles let the tests await OS lock release.
async function foreground(root, fault = "none", sessionMs = 300000) {
  const child = spawn(process.execPath, [serverPath, root, fault, String(sessionMs)], { stdio: ["ignore", "pipe", "pipe"] })
  const exit = once(child, "exit")
  let errors = ""
  child.stderr.on("data", (chunk) => { errors += chunk })
  child.on("error", () => {})
  return { child, exit, errors: () => errors }
}

test("stale endpoint recovery uses a released OS lock, not the recorded PID", async (t) => {
  const root = fixture(t)
  const processA = await foreground(root)
  t.after(() => processA.child.kill())
  await waitFor(() => discover(root))
  const old = await discover(root)
  const run = await cli(root, "submit", input())
  processA.child.kill("SIGKILL")
  await processA.exit
  writeFileSync(path.join(root, "endpoint.json"), JSON.stringify({ ...old, pid: process.pid }))
  const current = await cli(root, "status")
  assert.notEqual(current.instance, old.instance)
  assert.notEqual(current.pid, old.pid)
  assert.equal((await cli(root, "snapshot", { project: "alpha" })).runs.find((item) => item.id === run.id).state, "interrupted")
})

for (const point of ["before-effect", "after-effect", "after-receipt"]) {
  test(`real crash at ${point} reconciles tracker and local receipt without duplicate effects`, async (t) => {
    const root = fixture(t)
    const crashed = await foreground(root, point)
    t.after(() => crashed.child.kill())
    await waitFor(() => discover(root))
    const run = await cli(root, "submit", input())
    const approval = await cli(root, "finish", { project: "alpha", id: run.id })
    await assert.rejects(() => cli(root, "approve", {
      project: "alpha", id: run.id, approval: approval.approval, head: "h1",
    }))
    const [exitCode] = await crashed.exit
    assert.notEqual(exitCode, 0)
    assert.equal(readFileSync(path.join(root, "crash-point"), "utf8"), point)
    const tracker = new DatabaseSync(path.join(root, "tracker.sqlite"))
    t.after(() => tracker.close())
    assert.equal(tracker.prepare("SELECT count(*) AS n FROM writes").get().n, point === "before-effect" ? 0 : 1)
    const checkpoint = new DatabaseSync(path.join(root, "state.sqlite"))
    const interrupted = checkpoint.prepare("SELECT state,receipt FROM runs WHERE id=?").get(run.id)
    assert.equal(interrupted.state, point === "after-receipt" ? "done" : "writing")
    assert.equal(Boolean(interrupted.receipt), point === "after-receipt")
    checkpoint.close()
    const snapshot = await cli(root, "snapshot", { project: "alpha" })
    assert.equal(snapshot.runs[0].state, "done")
    assert.equal(snapshot.runs[0].receipt, snapshot.runs[0].operation)
    assert.equal(tracker.prepare("SELECT count(*) AS n FROM writes").get().n, 1)
    const recovered = new Store(root)
    assert.equal(recovered.replay("alpha", 0).filter((event) => event.type === "done").length, 1)
    recovered.close()
  })
}

test("unknown tracker outcome pauses reconciliation instead of blindly repeating the write", async (t) => {
  const root = fixture(t)
  const crashed = await foreground(root, "after-effect")
  t.after(() => crashed.child.kill())
  await waitFor(() => discover(root))
  const run = await cli(root, "submit", input())
  const approval = await cli(root, "finish", { project: "alpha", id: run.id })
  await assert.rejects(() => cli(root, "approve", {
    project: "alpha", id: run.id, approval: approval.approval, head: "h1",
  }))
  await crashed.exit
  writeFileSync(path.join(root, "tracker-unavailable"), "", { mode: 0o600 })
  assert.equal((await cli(root, "snapshot", { project: "alpha" })).runs[0].state, "reconcile")
  const tracker = new DatabaseSync(path.join(root, "tracker.sqlite"))
  assert.equal(tracker.prepare("SELECT count(*) AS n FROM writes").get().n, 1)
  const endpoint = await discover(root)
  process.kill(endpoint.pid, "SIGKILL")
  // An in-flight health socket may reset before new connections are refused.
  await waitFor(async () => {
    try { return !(await discover(root)) } catch { return false }
  })
  rmSync(path.join(root, "tracker-unavailable"))
  assert.equal((await cli(root, "snapshot", { project: "alpha" })).runs[0].state, "done")
  assert.equal(tracker.prepare("SELECT count(*) AS n FROM writes").get().n, 1)
  tracker.close()
})

for (const changeHead of [false, true]) {
  test(`pending approval survives process death; external head changed=${changeHead}`, async (t) => {
    const root = fixture(t)
    const crashed = await foreground(root)
    t.after(() => crashed.child.kill())
    await waitFor(() => discover(root))
    const run = await cli(root, "submit", input())
    const approval = await cli(root, "finish", { project: "alpha", id: run.id })
    crashed.child.kill("SIGKILL")
    await crashed.exit
    if (changeHead) {
      const tracker = new DatabaseSync(path.join(root, "tracker.sqlite"))
      tracker.prepare("UPDATE heads SET head=? WHERE project=?").run("h2", "alpha")
      tracker.close()
    }
    const recovered = (await cli(root, "snapshot", { project: "alpha" })).runs[0]
    assert.equal(recovered.state, changeHead ? "stale" : "approval")
    assert.equal(recovered.approval, changeHead ? null : approval.approval)
    const endpoint = await discover(root)
    const result = await request(endpoint, "/approve", {
      project: "alpha", id: run.id, approval: approval.approval, head: "h1",
    })
    assert.equal(result.status, changeHead ? 409 : 200)
  })
}

test("killing migration v2 rolls back DDL and ledger; restart upgrades v1 and refuses a future schema", async (t) => {
  const root = fixture(t)
  const original = new Store(root)
  const run = original.submit("alpha", "task", "request", "h1")
  original.stop("alpha", run.id)
  original.db.exec("DROP INDEX events_project; DELETE FROM migrations WHERE version=2; PRAGMA user_version=1")
  original.close()
  const crashed = await foreground(root, "migration-v2")
  t.after(() => crashed.child.kill())
  const [exitCode] = await crashed.exit
  assert.notEqual(exitCode, 0)
  assert.equal(readFileSync(path.join(root, "crash-point"), "utf8"), "migration-v2")
  const db = new DatabaseSync(path.join(root, "state.sqlite"))
  assert.equal(db.prepare("PRAGMA user_version").get().user_version, 1)
  assert.equal(db.prepare("SELECT count(*) AS n FROM sqlite_master WHERE name='events_project'").get().n, 0)
  assert.equal(db.prepare("SELECT count(*) AS n FROM migrations").get().n, 1)
  const snapshot = await cli(root, "snapshot", { project: "alpha" })
  assert.equal(snapshot.runs[0].id, run.id)
  assert.equal(snapshot.runs[0].state, "stopped")
  assert.equal(db.prepare("PRAGMA user_version").get().user_version, 2)
  assert.deepEqual(db.prepare("SELECT version FROM migrations ORDER BY version").all().map((row) => row.version), [1, 2])
  assert.equal(db.prepare("PRAGMA integrity_check").get().integrity_check, "ok")
  await cli(root, "shutdown")
  await waitFor(async () => !(await discover(root)))
  db.exec("PRAGMA user_version=3")
  db.close()
  const future = await foreground(root)
  t.after(() => future.child.kill())
  assert.notEqual((await future.exit)[0], 0)
  assert.match(future.errors(), /newer-schema/)
})

test("an already-open browser event stream closes when its session expires", async (t) => {
  const root = fixture(t)
  const server = await foreground(root, "none", 500)
  t.after(() => server.child.kill())
  const endpoint = await waitFor(() => discover(root))
  const { ticket } = await (await request(endpoint, "/ticket", { project: "alpha" })).json()
  const session = await fetch(endpoint.url + "/exchange", {
    method: "POST", headers: { Origin: endpoint.url, "Content-Type": "application/json" },
    body: JSON.stringify({ ticket }),
  })
  const cookie = session.headers.get("set-cookie")
  const stream = await fetch(endpoint.url + "/events?project=alpha&cursor=0", {
    headers: { Cookie: cookie }, signal: AbortSignal.timeout(3000),
  })
  assert.equal(stream.status, 200)
  // Without server-side stream expiry this fails on the request deadline.
  await stream.text()
  assert.equal((await fetch(endpoint.url + "/snapshot?project=alpha", { headers: { Cookie: cookie } })).status, 401)
})

test("a quiet project watcher stays attached across other-project retention rollover", async (t) => {
  const root = fixture(t)
  const run = await cli(root, "submit", input())
  const endpoint = await discover(root)
  const cursor = (await cli(root, "snapshot", { project: "alpha" })).cursor
  const controller = new AbortController()
  t.after(() => controller.abort())
  const stream = await request(endpoint, `/events?project=alpha&cursor=${cursor}`, undefined, { signal: controller.signal })
  const reader = stream.body.getReader()
  await reader.read()
  for (let i = 0; i < 24; i++) {
    const other = await (await request(endpoint, "/submit", input("beta", `task-${i}`, `request-${i}`))).json()
    await request(endpoint, "/stop", { project: "beta", id: other.id })
  }
  await request(endpoint, "/finish", { project: "alpha", id: run.id })
  const result = await reader.read()
  const frame = new TextDecoder().decode(result.value)
  assert.match(frame, /"type":"approval"/)
  assert.doesNotMatch(frame, /event: resync/)
})

test("a client that meets a departing owner starts a daemon once the lock is released", async (t) => {
  const root = fixture(t)
  const departing = new DatabaseSync(path.join(root, "owner.sqlite"))
  departing.exec("BEGIN IMMEDIATE")
  let held = true
  const release = () => { if (held) { held = false; departing.close() } }
  t.after(release)
  const pending = ensure(root, "report-loss")
  pending.catch(() => {})
  await waitFor(() => existsSync(path.join(root, "candidate-lost")))
  release()
  assert.equal((await pending).protocol, 1)
})

test("a client reaps its own late candidate before using another owner", async (t) => {
  const root = fixture(t)
  const pending = ensure(root, "slow-candidate")
  pending.catch(() => {})
  const marker = path.join(root, "slow-candidate")
  await waitFor(() => existsSync(marker) && readFileSync(marker, "utf8"))
  const candidate = Number(readFileSync(marker, "utf8"))
  const owner = await foreground(root)
  t.after(() => owner.child.kill())
  assert.equal((await pending).pid, owner.child.pid)
  assert.throws(() => process.kill(candidate, 0), { code: "ESRCH" })
})

test("an owner publishes its endpoint although a client is reading the stale one", async (t) => {
  const root = fixture(t)
  const crashed = await foreground(root)
  t.after(() => crashed.child.kill())
  const old = await waitFor(() => discover(root))
  crashed.child.kill("SIGKILL")
  await crashed.exit
  const reader = openSync(path.join(root, "endpoint.json"), "r")
  let current
  try {
    current = await foreground(root)
    t.after(() => current.child.kill())
    await waitFor(() => readdirSync(root).some((name) => name.endsWith(".tmp")) || current.child.exitCode !== null ||
      JSON.parse(readFileSync(path.join(root, "endpoint.json"), "utf8")).instance !== old.instance)
    await new Promise((resolve) => setTimeout(resolve, 200))
  } finally { closeSync(reader) }
  assert.equal((await waitFor(() => discover(root))).pid, current.child.pid)
})

test("many clients recover one stale endpoint onto one owner", async (t) => {
  const root = fixture(t)
  const crashed = await foreground(root)
  t.after(() => crashed.child.kill())
  await waitFor(() => discover(root))
  crashed.child.kill("SIGKILL")
  await crashed.exit
  const found = await Promise.all(Array.from({ length: 6 }, () => cli(root, "status")))
  assert.equal(new Set(found.map((health) => health.instance)).size, 1)
  await cli(root, "shutdown")
  await waitFor(async () => !(await discover(root)))
})

test("a full retained history replays completely through stream backpressure", async (t) => {
  const root = fixture(t)
  await cli(root, "status")
  const endpoint = await discover(root)
  await churn(endpoint, 30)
  const { cursor } = await (await request(endpoint, "/snapshot?project=alpha")).json()
  const controller = new AbortController()
  t.after(() => controller.abort())
  const stream = await request(endpoint, `/events?project=alpha&cursor=${cursor - 64}`, undefined, { signal: controller.signal })
  const reader = stream.body.getReader()
  const decoder = new TextDecoder()
  let text = ""
  while (!text.includes(`id: ${cursor}\n`)) {
    const { done, value } = await reader.read()
    assert.equal(done, false, "stream ended before the retained history was delivered")
    text += decoder.decode(value, { stream: true })
  }
  assert.deepEqual([...text.matchAll(/^id: (\d+)$/gm)].map((match) => Number(match[1])),
    Array.from({ length: 64 }, (_, i) => cursor - 63 + i))
})

test("a stalled watcher neither stops the daemon nor silently misses facts", async (t) => {
  const root = fixture(t)
  await cli(root, "status")
  const endpoint = await discover(root)
  const stalled = await new Promise((resolve, reject) => {
    const call = httpGet(endpoint.url + "/events?project=alpha&cursor=0",
      { headers: { Authorization: `Bearer ${endpoint.token}` } }, resolve)
    call.on("error", reject)
    t.after(() => call.destroy())
  })
  await churn(endpoint, 400)
  assert.equal((await discover(root)).instance, endpoint.instance)
  const { cursor } = await (await request(endpoint, "/snapshot?project=alpha")).json()
  // Socket buffers decide which outcome occurs: small ones make the watcher fall
  // behind retention, large ones hold everything. Neither may leave a silent gap.
  let text = ""
  for await (const chunk of stalled) {
    text += chunk
    if (text.includes(`id: ${cursor}\n`)) break
  }
  const ids = [...text.matchAll(/^id: (\d+)$/gm)].map((match) => Number(match[1]))
  assert.deepEqual(ids, ids.map((_, i) => i + 1))
  const resynced = text.includes("event: resync")
  assert.ok(resynced || ids.length === cursor)
  t.diagnostic(resynced ? "watcher overtaken: resync" : "watcher buffered: complete history")
})

test("a candidate that fails to start is reported without waiting for the deadline", async (t) => {
  const root = fixture(t)
  const store = new Store(root)
  store.db.exec("PRAGMA user_version=3")
  store.close()
  await assert.rejects(() => cli(root, "status"), /startup-failed/)
})

test("a startup contender exits before an idle daemon is explicitly shut down", async (t) => {
  const root = fixture(t)
  await cli(root, "status")
  const contender = await foreground(root)
  t.after(() => contender.child.kill())
  await contender.exit
  // Observe process readiness rather than timing its Node startup.
  const ready = path.join(root, "contender-ready")
  const observed = spawn(process.execPath, [serverPath, root, "contender-ready"], { stdio: "ignore" })
  const exited = once(observed, "exit")
  t.after(() => observed.kill())
  await waitFor(() => { try { return readFileSync(ready, "utf8") === "ready" } catch { return false } })
  await cli(root, "shutdown")
  const result = await Promise.race([
    exited,
    new Promise((resolve) => setTimeout(() => resolve("contender-restarted"), 1500)),
  ])
  assert.notEqual(result, "contender-restarted")
  assert.equal(await discover(root), null)
})
