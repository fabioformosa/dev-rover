import assert from "node:assert/strict"
import { describe, it } from "node:test"
import { RunLockedError, resumeRun, startRun } from "../../src/engine/engine.ts"
import { done, FakeTracker, findings, go, harness, MemoryStore, mustFix, testConfig, testTask } from "../support/fakes.ts"

/** Stops a run at the merge gate on machine A; returns its tracker, to be shared with machine B. */
async function stoppedAtGate(config = testConfig()) {
  const a = harness({ config, sessionId: "ses_a" })
  a.gate.answers = [false]
  const state = await startRun(a.deps, "ABC-1")
  assert.equal(state.status, "stopped")
  return a
}

/** Forgets the frozen message, as a checkpoint written before the setting existed does. */
function forgetCommitMessage(a: ReturnType<typeof harness>, value?: string) {
  const local = a.store.states.get("ABC-1")
  if (local) {
    if (value === undefined) delete local.commitMessage
    else local.commitMessage = value
  }
  for (const comments of a.tracker.log.values()) {
    for (const comment of comments) {
      if (!comment.data) continue
      if (value === undefined) delete comment.data.commitMessage
      else comment.data.commitMessage = value
    }
  }
}

describe("resume — from the tracker", () => {
  it("every run marker carries the run's checkpoint", async () => {
    const h = harness()

    await startRun(h.deps, "ABC-1")

    const checkpoints = h.tracker.comments.map((c) => [c.marker, c.data?.seq, c.data?.step])
    assert.deepEqual(checkpoints, [
      ["Started", 1, "dev"], ["Reviews", 2, "review"], ["Review report", 3, "merge"],
      ["Merge ready", 4, "merge"], ["Merged", 5, "ci"], ["Closed", 6, "close"],
    ])
    assert.equal(h.tracker.comments.at(-1)!.data?.status, "done")
  })

  it("publishes the task branch before each checkpoint, until the merge", async () => {
    const h = harness()

    await startRun(h.deps, "ABC-1")

    assert.equal(h.git.published, 4)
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

  it("resumes on a published branch a checkpoint left without a message, leases the push and reaches the merge", async () => {
    const config = testConfig((c) => {
      c.vcs.commit_message = "[{id}] {type}: {summary}"
      c.run.ci.run_on = ["branch", "main"]
    })
    const a = await stoppedAtGate(config)
    forgetCommitMessage(a)
    const b = harness({ tracker: a.tracker, store: a.store, config, sessionId: "ses_b" })
    // The remote holds the head an earlier, unshaped run published: the rewrite replaces it.
    b.git.publishedHeads["."] = "published-before"

    const state = await resumeRun(b.deps, "ABC-1")

    assert.equal(state.status, "done")
    assert.doesNotMatch(state.stopReason ?? "", /head changed after branch CI/)
    const shaped = b.git.rewords[0]!
    assert.equal(shaped.message, "[ABC-1] task: Export invoices as CSV")
    assert.equal(b.git.mergeHeads["."], shaped.head, "the merge is handed the head the leased push published")
    assert.ok(b.git.publishLog.some((entry) => entry.sha === shaped.head), "the leased push carried the reworded head")
  })

  it("renders again when the frozen message no longer validates", async () => {
    const config = testConfig((c) => { c.vcs.commit_message = "[{id}] {type}: {summary}" })
    const a = await stoppedAtGate(config)
    forgetCommitMessage(a, "{foo}")
    const b = harness({ tracker: a.tracker, store: a.store, config, sessionId: "ses_b" })

    const state = await resumeRun(b.deps, "ABC-1")

    assert.equal(state.status, "done")
    assert.equal(state.commitMessage, "[ABC-1] task: Export invoices as CSV")
    assert.deepEqual(b.git.rewords.map((reword) => reword.message), ["[ABC-1] task: Export invoices as CSV"])
  })

  it("keeps the policy frozen at the start, whatever the other machine's configuration says", async () => {
    const a = await stoppedAtGate()
    const b = harness({ tracker: a.tracker, config: testConfig((c) => { c.run.human_review_point = "never" }), sessionId: "ses_b" })

    await resumeRun(b.deps, "ABC-1")

    assert.deepEqual(b.gate.calls, ["merge"])
  })

  it("applies the parameters a resume names, and leaves the others as they were launched", async () => {
    const a = await stoppedAtGate()
    // The configuration the plugin opens from the command line already carries the flags of the resume.
    const b = harness({ tracker: a.tracker, config: testConfig((c) => { c.run.human_review_point = "never" }), sessionId: "ses_b" })

    const state = await resumeRun(b.deps, "ABC-1", [{ path: "run.human_review_point", value: "never", source: "flag --human-review-point" }])

    assert.equal(state.status, "done")
    assert.deepEqual(b.gate.calls, [], "no merge approval: the flag of this resume wins over the frozen policy")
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

describe("resume — the review", () => {
  /** A run that stopped right after the reviewers reported: the coordinator could not decide. */
  async function stoppedAfterReviews() {
    const a = harness({ sessionId: "ses_a" })
    // The content the reviewers see, so the worktree restored on another machine holds the same one.
    a.worker.script("dev", () => ((a.git.trees["."] = "reviewed"), done()))
    a.worker.script("coordinator", { status: "BLOCKED", summary: "cannot decide", blocker: "Which date format?" })
    const state = await startRun(a.deps, "ABC-1")
    assert.equal(state.status, "stopped")
    return a
  }

  it("records the reviewers on the work item, and a resume on another machine does not ask them again", async () => {
    const a = await stoppedAfterReviews()
    assert.equal(a.worker.roles().filter((role) => role.startsWith("reviewer")).length, 3, "the three reviewers reported")
    const recorded = a.tracker.comments.find((comment) => comment.marker === "Reviews")!
    assert.match(recorded.body, /- reviewer\.code: GO · 0 MUST-FIX · 0 notes/)
    assert.equal((recorded.data?.reviews as { reports: unknown[] }).reports.length, 3, "their reports ride on the marker")

    const b = harness({ tracker: a.tracker, sessionId: "ses_b" })
    b.git.trees["."] = "reviewed"

    const state = await resumeRun(b.deps, "ABC-1")

    assert.equal(state.status, "done")
    assert.deepEqual(b.worker.roles(), ["coordinator"], "only the coordinator answers again")
    assert.deepEqual(b.worker.callsOf("coordinator")[0]!.brief.reviews!.map((r) => r.role), ["reviewer.code", "reviewer.security", "reviewer.test"])
    assert.equal(b.tracker.comments.filter((comment) => comment.marker === "Reviews").length, 1, "the reviews are recorded once")
  })

  it("carries the review to verify across a stop and a resume on another machine", async () => {
    const a = harness({ config: testConfig((c) => { c.run.max_dev_turns = 2 }), sessionId: "ses_a" })
    a.worker.script("coordinator", findings(mustFix("Missing header row")))
    a.worker.script("dev", done(), { status: "BLOCKED", summary: "need a decision", blocker: "Which date format?", action: "Answer on the work item" })
    const stopped = await startRun(a.deps, "ABC-1")
    assert.equal(stopped.status, "stopped")
    assert.deepEqual(stopped.lastReview?.findings.map((f) => f.title), ["Missing header row"])

    const b = harness({ tracker: a.tracker, sessionId: "ses_b" })
    b.worker.script("dev", () => ((b.git.trees["."] = "fixed"), done()))
    b.worker.script("coordinator", go())

    const state = await resumeRun(b.deps, "ABC-1")

    assert.equal(state.status, "done")
    const next = b.worker.callsOf("reviewer.code")[0]!.brief
    assert.deepEqual(next.previousReview!.findings.map((f) => f.title), ["Missing header row"])
    assert.equal(next.repos[0]!.reviewFrom, "base0")
    assert.equal(b.worker.callsOf("dev")[0]!.brief.previousReview, undefined)
  })

  it("does not ask the reviewers again after a NO-GO on the last development turn allowed", async () => {
    const a = harness({ sessionId: "ses_a" })
    a.worker.script("dev", () => ((a.git.trees["."] = "edit1"), done()), () => ((a.git.trees["."] = "edit2"), done()), () => ((a.git.trees["."] = "edit3"), done()))
    a.worker.script("coordinator", findings(mustFix("a")), findings(mustFix("b")), findings(mustFix("c")))
    const stopped = await startRun(a.deps, "ABC-1")
    assert.equal(stopped.status, "stopped")
    assert.match(stopped.stopReason!, /3 development turns/)

    const b = harness({ tracker: a.tracker, sessionId: "ses_b" })
    b.git.trees["."] = "edit3"
    b.worker.script("coordinator", findings(mustFix("d")))

    const state = await resumeRun(b.deps, "ABC-1")

    assert.equal(state.status, "stopped")
    assert.match(state.stopReason!, /3 development turns/)
    assert.deepEqual(b.worker.roles(), ["coordinator"], "the reviewers of the last turn are not asked again")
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
