import assert from "node:assert/strict"
import { test } from "node:test"
import { tempDir } from "../../../test/support/temp.ts"
import { Store } from "./store.mjs"

process.umask(0o077)

function fixture(t) {
  const store = new Store(tempDir("daemon-store-"))
  t.after(() => store.close())
  return store
}

test("deduplicates requests, fences task ownership and limits fake workers across projects", (t) => {
  const store = fixture(t)
  const first = store.submit("alpha", "task", "request", "h1")
  assert.deepEqual(store.submit("alpha", "task", "request", "h1"), first)
  assert.throws(() => store.submit("alpha", "other", "request", "h1"), /request-conflict/)
  assert.throws(() => store.submit("alpha", "task", "other", "h1"), /task-owned/)
  const second = store.submit("beta", "task", "request", "h1")
  const third = store.submit("gamma", "task", "request", "h1")
  assert.equal(first.state, "running")
  assert.equal(second.state, "running")
  assert.equal(third.state, "queued")
  assert.equal(store.snapshot("alpha").runs.length, 1)
  assert.throws(() => store.finish("beta", first.id), /not-found/)
  store.stop("alpha", first.id)
  assert.equal(store.get("gamma", third.id).state, "running")
  assert.equal(store.get("beta", second.id).state, "running")
})

test("binds approvals to a revision and consumes a decision only once", (t) => {
  const store = fixture(t)
  const run = store.submit("alpha", "task", "request", "h1")
  const old = store.finish("alpha", run.id)
  const current = store.head("alpha", run.id, "h2")
  assert.notEqual(current.approval, old.approval)
  assert.throws(() => store.approve("alpha", run.id, old.approval, "h1"), /stale-approval/)
  assert.equal(store.approve("alpha", run.id, current.approval, "h2").state, "done")
  assert.throws(() => store.approve("alpha", run.id, current.approval, "h2"), /stale-approval/)
  assert.equal(store.tracker.prepare("SELECT count(*) AS n FROM writes").get().n, 1)
})

test("replays ordered durable project events and requests resync outside retention", (t) => {
  const store = fixture(t)
  const cursor = store.snapshot("alpha").cursor
  const run = store.submit("alpha", "task", "request", "h1")
  const snapshot = store.snapshot("alpha")
  store.submit("beta", "task", "request", "h1")
  store.stop("alpha", run.id)
  const events = store.replay("alpha", cursor)
  assert.deepEqual(events.map((event) => event.type), ["queued", "running", "stopped"])
  assert.equal(new Set(events.map((event) => event.sequence)).size, events.length)
  assert.deepEqual(store.replay("alpha", snapshot.cursor).map((event) => event.type), ["stopped"])
  assert.throws(() => store.replay("alpha", 999999), /resync/)
  for (let i = 0; i < 35; i++) {
    const item = store.submit("gamma", `task-${i}`, `request-${i}`, "h1")
    store.stop("gamma", item.id)
  }
  assert.throws(() => store.replay("alpha", cursor), /resync/)
  assert.deepEqual(store.replay("alpha", store.snapshot("alpha").cursor), [])
})
