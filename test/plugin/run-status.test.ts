import assert from "node:assert/strict"
import { it } from "node:test"
import { RunStatuses } from "../../src/plugin/run-status.ts"
import { runStatusLabel, type RunStatusSnapshot } from "../../src/run-status-rpc.ts"
import { watchRunStatus } from "../../src/plugin/watch-run-status.ts"
import { runProgress } from "../../src/plugin/run-progress.ts"
import { SessionKickoffs } from "../../src/plugin/worker.ts"
import type { WorkerInput } from "../../src/engine/types.ts"

it("shows the newest outstanding launch and restores the earlier one when it clears", () => {
  const changes: RunStatusSnapshot[] = []
  const statuses = new RunStatuses((snapshot) => changes.push(snapshot))
  const earlier = statuses.begin("owner", "DR-1")
  const later = statuses.begin("owner", "DR-2")
  earlier.update({ phase: "checks" })
  assert.deepEqual(statuses.snapshot("owner").status, { taskId: "DR-2", phase: "preparing" })
  assert.equal(statuses.snapshot("other").status, undefined)
  later.update(undefined) // The native approval UI takes over.
  assert.equal(statuses.snapshot("owner").status, undefined)
  later.clear()
  assert.deepEqual(statuses.snapshot("owner").status, { taskId: "DR-1", phase: "checks" })
  later.update({ phase: "running" })
  earlier.clear()
  earlier.update({ phase: "running" })
  assert.equal(statuses.snapshot("owner").status, undefined)
  assert.deepEqual(changes.map((snapshot) => snapshot.status?.phase), ["preparing", "preparing", undefined, "checks", undefined])
  assert.ok(changes.every((snapshot, i) => i === 0 || snapshot.revision > changes[i - 1]!.revision))
})

it("waits for both the exact kickoff delivery and the child's model step", () => {
  const kickoffs = new SessionKickoffs()
  let executions = 0
  const unwatch = kickoffs.watch("reviewer", "kickoff", () => executions++)
  kickoffs.delivered("reviewer", "move")
  kickoffs.delivered("other", "kickoff")
  kickoffs.stepStarted("reviewer")
  assert.equal(executions, 0)
  kickoffs.delivered("reviewer", "kickoff")
  assert.equal(executions, 0)
  kickoffs.stepStarted("other")
  assert.equal(executions, 0)
  kickoffs.stepStarted("reviewer")
  kickoffs.stepStarted("reviewer")
  assert.equal(executions, 1)
  unwatch()
})

it("does not revive cleared status with an old event or a late snapshot, or borrow another session's status", async () => {
  const label: (string | undefined)[] = []
  const ready = Promise.withResolvers<RunStatusSnapshot>()
  const stream: { receive?: (event: RunStatusSnapshot) => void; reconnect?: () => void } = {}
  const stop = watchRunStatus("owner", {
    listen(receive, reconnect) {
      stream.receive = receive
      stream.reconnect = reconnect
      return () => { delete stream.receive }
    },
    snapshot: () => ready.promise,
  }, (status) => label.push(runStatusLabel(status)))
  ready.resolve({ sessionID: "owner", revision: 1 })
  await ready.promise
  label.length = 0
  stream.receive!({ sessionID: "owner", revision: 2, status: { taskId: "DR-1", phase: "review-preparing", reviewTurn: 2 } })
  stream.receive!({ sessionID: "other", revision: 10, status: { taskId: "DR-2", phase: "running" } })
  stream.receive!({ sessionID: "owner", revision: 3 })
  stream.receive!({ sessionID: "owner", revision: 2, status: { taskId: "DR-1", phase: "reviewing", reviewTurn: 2 } })
  stop()
  assert.equal(stream.receive, undefined)
  assert.deepEqual(label, ["Preparing review 2…", undefined])
})

it("waits for the snapshot when returning to a session so a delayed event cannot flash old status", async () => {
  const labels: (string | undefined)[] = []
  const snapshot = Promise.withResolvers<RunStatusSnapshot>()
  const stop = watchRunStatus("owner", {
    listen(receive) {
      receive({ sessionID: "owner", revision: 4, status: { taskId: "DR-1", phase: "coordinating", reviewTurn: 2 } })
      return () => {}
    },
    snapshot: () => snapshot.promise,
  }, (status) => labels.push(runStatusLabel(status)))
  snapshot.resolve({ sessionID: "owner", revision: 5 })
  await snapshot.promise
  stop()
  assert.deepEqual(labels, [undefined])
})

it("applies a live event newer than the initial snapshot without rendering the old snapshot", async () => {
  const labels: (string | undefined)[] = []
  const snapshot = Promise.withResolvers<RunStatusSnapshot>()
  const stop = watchRunStatus("owner", {
    listen(receive) {
      receive({ sessionID: "owner", revision: 3 })
      return () => {}
    },
    snapshot: () => snapshot.promise,
  }, (status) => labels.push(runStatusLabel(status)))
  snapshot.resolve({ sessionID: "owner", revision: 2, status: { taskId: "DR-1", phase: "preparing" } })
  await snapshot.promise
  stop()
  assert.deepEqual(labels, [undefined])
})

it("reconciles a reconnect before rendering events missed around the disconnect", async () => {
  const labels: (string | undefined)[] = []
  const initial = Promise.resolve({ sessionID: "owner", revision: 1 })
  const next = Promise.withResolvers<RunStatusSnapshot>()
  let refresh = () => {}
  let receive = (_event: RunStatusSnapshot) => {}
  let reads = 0
  const stop = watchRunStatus("owner", {
    listen(onChange, reconnect) {
      receive = onChange
      refresh = reconnect
      return () => {}
    },
    snapshot: () => reads++ === 0 ? initial : next.promise,
  }, (status) => labels.push(runStatusLabel(status)))
  await initial
  refresh()
  receive({ sessionID: "owner", revision: 2, status: { taskId: "DR-1", phase: "checks" } })
  next.resolve({ sessionID: "owner", revision: 3 })
  await next.promise
  stop()
  assert.deepEqual(labels, [undefined, undefined])
})

for (const buffered of [false, true]) {
  it(`hides a failed refresh and retries against a cleared snapshot (${buffered ? "with" : "without"} a buffered event)`, async () => {
    const running: RunStatusSnapshot = { sessionID: "owner", revision: 1, status: { taskId: "DR-1", phase: "running" } }
    const initial = Promise.resolve(running)
    const failed = Promise.withResolvers<RunStatusSnapshot>()
    const cleared = Promise.withResolvers<RunStatusSnapshot>()
    const retry = Promise.withResolvers<void>()
    let refresh = () => {}
    let receive = (_event: RunStatusSnapshot) => {}
    let reads = 0
    const labels: (string | undefined)[] = []
    const stop = watchRunStatus("owner", {
      listen(onChange, reconnect) {
        receive = onChange
        refresh = reconnect
        return () => {}
      },
      snapshot() {
        if (++reads === 1) return initial
        if (reads === 2) return failed.promise
        retry.resolve()
        return cleared.promise
      },
    }, (status) => labels.push(runStatusLabel(status)))
    try {
      await initial
      assert.deepEqual(labels, ["Running DR-1…"])
      refresh()
      if (buffered) receive({ ...running, revision: 2, status: { taskId: "DR-1", phase: "checks" } })
      failed.reject(new Error("disconnected"))
      await failed.promise.catch(() => {})
      assert.equal(labels.at(-1), undefined)
      receive({ ...running, revision: 3 })
      assert.equal(labels.at(-1), undefined)
      await new Promise<void>((resolve, reject) => {
        const timeout = setTimeout(() => reject(new Error("snapshot was not retried")), 2_000)
        void retry.promise.then(() => { clearTimeout(timeout); resolve() })
      })
      cleared.resolve({ sessionID: "owner", revision: 4 })
      await cleared.promise
      receive({ ...running, revision: 3 })
      assert.deepEqual(labels.filter(Boolean), ["Running DR-1…"])
    } finally {
      stop()
    }
  })
}

it("only promotes the current review and uses an aggregate status while legs overlap", () => {
  const statuses = new RunStatuses()
  const progress = runProgress(statuses.begin("owner", "alias"))
  const current = () => runStatusLabel(statuses.snapshot("owner").status)
  const reviewer = (turn: number, phase: WorkerInput["brief"]["phase"], leg: number): WorkerInput => ({
    role: "reviewer.code", model: "inherit", workspaces: [],
    brief: {
      role: "reviewer.code", task: { id: "DR-1", title: "", description: "", acceptanceCriteria: [] },
      turn, phase, changeRequest: [], repos: [], leg: { number: leg, of: 2, summary: "", release: false },
    },
  })
  progress.observe({ type: "parallel-leg", leg: 1, active: true })
  progress.observe({ type: "step", step: "review", phase: "post-merge", turn: 2, leg: 1 })
  progress.kickoff(reviewer(2, "pre-merge", 1))
  progress.kickoff(reviewer(1, "post-merge", 1))
  progress.kickoff(reviewer(2, "post-merge", 2))
  assert.equal(current(), "Preparing review 2…")
  progress.observe({ type: "parallel-leg", leg: 2, active: true })
  progress.kickoff(reviewer(2, "post-merge", 1))
  progress.observe({ type: "activity", activity: "checks", leg: 2 })
  assert.equal(current(), "Running alias…")
  progress.observe({ type: "parallel-leg", leg: 2, active: false })
  assert.equal(current(), "Review 2 in progress")
  progress.observe({ type: "stopped", reason: "fixture stop", mainRed: false })
  progress.kickoff(reviewer(2, "post-merge", 1))
  assert.equal(current(), undefined)
})
