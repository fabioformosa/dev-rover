import assert from "node:assert/strict"
import { describe, it } from "node:test"
import { RunLockedError, resumeRun, startRun } from "../../src/engine/engine.ts"
import { FakeTracker, harness, MemoryStore, testConfig, testTask } from "../support/fakes.ts"

/** Stops a run at the merge gate on machine A; returns its tracker, to be shared with machine B. */
async function stoppedAtGate(config = testConfig()) {
  const a = harness({ config, sessionId: "ses_a" })
  a.gate.answers = [false]
  const state = await startRun(a.deps, "ABC-1")
  assert.equal(state.status, "stopped")
  return a
}

describe("resume — from the tracker", () => {
  it("every run marker carries the run's checkpoint", async () => {
    const h = harness()

    await startRun(h.deps, "ABC-1")

    const checkpoints = h.tracker.comments.map((c) => [c.marker, c.data?.seq, c.data?.step])
    assert.deepEqual(checkpoints, [["Started", 1, "dev"], ["Review report", 2, "merge"], ["Merge ready", 3, "merge"], ["Merged", 4, "ci"], ["Closed", 5, "close"]])
    assert.equal(h.tracker.comments.at(-1)!.data?.status, "done")
  })

  it("publishes the task branch before each checkpoint, until the merge", async () => {
    const h = harness()

    await startRun(h.deps, "ABC-1")

    assert.equal(h.git.published, 3)
  })

  it("resumes on another machine from the latest checkpoint, without repeating development", async () => {
    const a = await stoppedAtGate()
    const b = harness({ tracker: a.tracker, sessionId: "ses_b" })

    const state = await resumeRun(b.deps, "ABC-1")

    assert.equal(state.status, "done")
    assert.equal(b.worker.calls.length, 0)
    assert.deepEqual(b.git.restored.map((w) => w.branch), ["dev-rover/ABC-1-export-invoices-as-csv"])
    assert.ok(b.events.some((e) => e.type === "resumed" && e.from === "tracker" && e.step === "merge"))
    assert.deepEqual(b.gate.calls, ["merge"])
  })

  it("keeps the commit message rendered at the start, even when the tracker item was edited meanwhile", async () => {
    const a = await stoppedAtGate(testConfig((c) => { c.vcs.commit_message = "[{id}] {type}: {summary}" }))
    a.tracker.items.set("ABC-1", { ...a.tracker.items.get("ABC-1")!, title: "A different title", type: "Bug" })
    const b = harness({ tracker: a.tracker, sessionId: "ses_b" })

    const state = await resumeRun(b.deps, "ABC-1")

    assert.equal(state.status, "done")
    assert.deepEqual(b.git.rewords.map((reword) => reword.message), ["[ABC-1] task: Export invoices as CSV"])
  })

  it("freezes the message before the Started checkpoint, so a resume never rewrites what it published", async () => {
    const config = testConfig((c) => { c.vcs.commit_message = "[{id}] {type}: {summary}" })
    const a = harness({ config, sessionId: "ses_a" })
    // The dev session breaks off before its first report: the tracker holds the Started checkpoint only.
    a.worker.script("dev", () => { throw new Error("connection lost") })
    await assert.rejects(startRun(a.deps, "ABC-1"))
    assert.deepEqual(a.tracker.written(), ["Started"])
    a.tracker.items.set("ABC-1", { ...a.tracker.items.get("ABC-1")!, title: "A different title", type: "Bug" })
    const b = harness({ tracker: a.tracker, config, sessionId: "ses_b" })

    const state = await resumeRun(b.deps, "ABC-1")

    assert.equal(state.status, "done")
    assert.deepEqual(b.git.rewords.map((reword) => reword.message), ["[ABC-1] task: Export invoices as CSV"])
  })

  it("keeps the policy frozen at the start, whatever the other machine's configuration says", async () => {
    const a = await stoppedAtGate()
    const b = harness({ tracker: a.tracker, config: testConfig((c) => { c.run.human_review_point = "never" }), sessionId: "ses_b" })

    await resumeRun(b.deps, "ABC-1")

    assert.deepEqual(b.gate.calls, ["merge"])
  })

  it("uses the local copy while it matches the tracker, and the tracker when another machine moved on", async () => {
    const a = await stoppedAtGate()
    const sameMachine = harness({ tracker: a.tracker, store: a.store, sessionId: "ses_a2" })
    sameMachine.gate.answers = [false]
    await resumeRun(sameMachine.deps, "ABC-1")
    assert.ok(sameMachine.events.some((e) => e.type === "resumed" && e.from === "local"))

    const b = harness({ tracker: a.tracker, sessionId: "ses_b" })
    b.gate.answers = [false]
    await resumeRun(b.deps, "ABC-1")

    const back = harness({ tracker: a.tracker, store: a.store, sessionId: "ses_a3" })
    await resumeRun(back.deps, "ABC-1")
    assert.ok(back.events.some((e) => e.type === "resumed" && e.from === "tracker"))
  })

  it("never merges or pushes twice when resumed from the tracker after the push", async () => {
    const a = harness({ sessionId: "ses_a" })
    a.ci.queue = [new Error("connection lost")]
    await assert.rejects(startRun(a.deps, "ABC-1"))
    const b = harness({ tracker: a.tracker, sessionId: "ses_b" })

    const state = await resumeRun(b.deps, "ABC-1")

    assert.equal(state.status, "done")
    assert.deepEqual(b.git.merges, [])
    assert.deepEqual(b.git.pushes, [])
    assert.deepEqual(b.ci.calls, a.git.pushes)
  })

  it("says there is nothing to resume when neither machine nor tracker knows the run", async () => {
    await assert.rejects(resumeRun(harness().deps, "ABC-1"), /no run to resume/)
  })
})

describe("resume — the target branch", () => {
  /** Two repositories in one leg; the run stops while setting up the second. */
  const ROUTE = "## Summary\n\nBump the logging library.\n\n## Route\n\n1. billing-service, web-portal: bump the logging library\n"

  it("re-resolves a target branch frozen before its repository got a worktree", async () => {
    const task = testTask({ description: ROUTE })
    const repos = ["billing-service", "web-portal"]
    const a = harness({ task, repos, sessionId: "ses_a" })
    a.git.failWorkspace = ["web-portal"]
    await assert.rejects(startRun(a.deps, "ABC-1"), /web-portal: git worktree failed: web-portal is locked/)

    // The remote calls its default master; the frozen "main" never got a worktree.
    const b = harness({
      task, repos, tracker: a.tracker, store: a.store, sessionId: "ses_b",
      config: testConfig((config) => { delete config.vcs.main_branch }),
    })
    b.git.defaultBranches = { "billing-service": "master", "web-portal": "master" }

    const state = await resumeRun(b.deps, "ABC-1")

    assert.equal(state.status, "done")
    assert.equal(b.git.mainBranches["billing-service"], "master")
    assert.equal(b.git.mainBranches["web-portal"], "master")
  })

  it("keeps the frozen target branch of a repository whose worktree already exists", async () => {
    const a = await stoppedAtGate()
    const b = harness({
      tracker: a.tracker, store: a.store, sessionId: "ses_b",
      config: testConfig((config) => { delete config.vcs.main_branch }),
    })
    b.git.defaultBranches = { ".": "master" }

    await resumeRun(b.deps, "ABC-1")

    assert.equal(b.git.mergeBranches["."], "main")
  })
})

describe("run — locks and entry checks from the tracker", () => {
  it("refuses a second run when the tracker shows one stopped elsewhere", async () => {
    const a = await stoppedAtGate()
    const b = harness({ tracker: a.tracker, store: new MemoryStore(), sessionId: "ses_b" })

    await assert.rejects(startRun(b.deps, "ABC-1"), (error: unknown) => error instanceof RunLockedError && /resume ABC-1/.test(error.message))
  })

  it("refuses a work item blocked by unfinished work", async () => {
    const blocker = testTask({ id: "ABC-0", status: "In Progress" })
    const h = harness({ tracker: new FakeTracker([blocker, testTask({ blockedBy: ["ABC-0"] })], []) })

    const state = await startRun(h.deps, "ABC-1")

    assert.equal(state.status, "stopped")
    assert.match(state.stopReason!, /blocked by work not done yet: ABC-0 \(In Progress\)/)
  })

  it("runs a work item whose blockers are done", async () => {
    const blocker = testTask({ id: "ABC-0", status: "Done" })
    const h = harness({ tracker: new FakeTracker([blocker, testTask({ blockedBy: ["ABC-0"] })], []) })

    assert.equal((await startRun(h.deps, "ABC-1")).status, "done")
  })

  it("never develops a container", async () => {
    const h = harness({ task: testTask({ type: "Epic" }) })

    const state = await startRun(h.deps, "ABC-1")

    assert.match(state.stopReason!, /holds other work items and is never developed/)
  })
})
