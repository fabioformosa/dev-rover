import assert from "node:assert/strict"
import { describe, it } from "node:test"
import type { CheckReadiness } from "../../src/engine/check-readiness.ts"
import { abortedBy, RunLockedError, resumeRun, startRun, PLUGIN_RELOADED, STOPPED_BY_HUMAN, TURN_INTERRUPTED } from "../../src/engine/engine.ts"
import { WorkerPlacementError } from "../../src/engine/sessions.ts"
import type { Finding, LastReview } from "../../src/engine/types.ts"
import { done, FakeRouter, findings, go, harness, mustFix, note, testConfig, testTask } from "../support/fakes.ts"

describe("loop — happy path", () => {
  it("carries a task from ready to done in one turn", async () => {
    const h = harness()

    const state = await startRun(h.deps, "ABC-1")

    assert.equal(state.status, "done")
    assert.equal(state.devTurn, 1)
    assert.deepEqual(h.tracker.transitions, ["In Progress", "In Review", "Done"])
    assert.deepEqual(h.worker.roles(), ["dev", "reviewer.code", "reviewer.security", "reviewer.test", "coordinator"])
    assert.deepEqual(h.gate.calls, ["merge"])
    assert.equal(h.git.pushes.length, 1)
    assert.deepEqual(h.ci.calls, h.git.pushes)
    assert.equal(h.git.cleanups.length, 1)
    assert.deepEqual(h.tracker.written(), ["Started", "Reviews", "Review report", "Merge ready", "Merged", "Closed"])
  })

  it("keeps reviewers independent and gives all their reports to the coordinator", async () => {
    const h = harness()

    await startRun(h.deps, "ABC-1")

    for (const role of ["reviewer.code", "reviewer.security", "reviewer.test"] as const) {
      assert.equal(h.worker.callsOf(role)[0]!.brief.reviews, undefined)
    }
    assert.deepEqual(h.worker.callsOf("coordinator")[0]!.brief.reviews!.map((r) => r.role), ["reviewer.code", "reviewer.security", "reviewer.test"])
  })

  it("hands the turn limits of the run to every worker", async () => {
    const h = harness({ config: testConfig((c) => { c.run.turn_idle_timeout = "5m"; c.run.turn_ceiling = "2h" }) })

    await startRun(h.deps, "ABC-1")

    assert.deepEqual(h.worker.calls[0]!.limits, { idle: 5 * 60_000, ceiling: 2 * 3_600_000 })
    assert.ok(h.worker.calls.every((call) => call.limits?.idle === 5 * 60_000))
  })

  it("runs only the configured reviewers", async () => {
    const h = harness({ config: testConfig((c) => { c.run.reviewers = ["security"] }) })

    await startRun(h.deps, "ABC-1")

    assert.deepEqual(h.worker.roles(), ["dev", "reviewer.security", "coordinator"])
  })

  it("skips the CI step when no CI is configured", async () => {
    const h = harness({ config: testConfig((c) => { c.ci.adapter = "none" }) })
    const deps = { ...h.deps, ci: undefined }

    const state = await startRun(deps, "ABC-1")

    assert.equal(state.status, "done")
    assert.deepEqual(h.ci.calls, [])
  })
})

describe("loop — review and rework", () => {
  it("reworks MUST-FIX findings until the review is clean", async () => {
    const h = harness()
    h.worker.script("coordinator", findings(mustFix("Missing header row")), findings(mustFix("Wrong date format")), go())

    const state = await startRun(h.deps, "ABC-1")

    assert.equal(state.status, "done")
    assert.equal(state.devTurn, 3)
    assert.equal(h.worker.callsOf("dev").length, 3)
    assert.deepEqual(h.worker.callsOf("dev")[1]!.brief.changeRequest.map((f) => f.title), ["Missing header row"])
    assert.equal(h.worker.callsOf("reviewer.code").length, 3, "a development turn that changes the content is reviewed again")
    assert.equal(h.tracker.written().filter((m) => m === "Change request").length, 2)
  })

  it("keeps a reviewer's MUST-FIX when the coordinator lowers it to a note", async () => {
    const h = harness()
    h.worker.script("reviewer.code", findings(mustFix("Missing header row")))
    h.worker.script("coordinator", findings(note("Missing header row")), go())

    const state = await startRun(h.deps, "ABC-1")

    assert.equal(state.status, "done")
    assert.equal(state.devTurn, 2)
    assert.deepEqual(h.worker.callsOf("dev")[1]!.brief.changeRequest.map((f) => f.title), ["Missing header row"])
    assert.ok(h.tracker.comments.some((comment) => comment.marker === "Review report" && comment.body.includes("A reviewer's MUST-FIX stands")))
  })

  it("lets the coordinator drop a reviewer's MUST-FIX when it lists it with a reason", async () => {
    const h = harness()
    h.worker.script("reviewer.code", findings(mustFix("Missing header row")))
    h.worker.script("coordinator", {
      ...go() as Record<string, unknown>,
      dropped: [{ role: "reviewer.code", title: "Missing header row", reason: "the code contradicts it: the header is written at src/export.ts:40" }],
    })

    const state = await startRun(h.deps, "ABC-1")

    assert.equal(state.status, "done")
    assert.equal(state.devTurn, 1)
    const report = h.tracker.comments.find((comment) => comment.marker === "Review report")!
    assert.match(report.body, /Dropped by the coordinator, with the reason:/)
    assert.match(report.body, /- reviewer\.code: Missing header row — the code contradicts it/)
  })

  it("restores a reviewer's MUST-FIX the coordinator neither keeps nor lists", async () => {
    const h = harness()
    h.worker.script("reviewer.code", findings(mustFix("Missing header row")))
    h.worker.script("coordinator", go())

    const state = await startRun(h.deps, "ABC-1")

    assert.equal(state.status, "done")
    assert.equal(state.devTurn, 2, "a dropped MUST-FIX never disappears untraced")
    assert.deepEqual(h.worker.callsOf("dev")[1]!.brief.changeRequest.map((f) => f.title), ["Missing header row"])
    assert.equal(h.worker.callsOf("dev")[1]!.brief.changeRequest[0]!.source, "reviewer.code", "the finding carries its reviewer")
  })

  it("restores a reviewer's MUST-FIX the coordinator lowered at the same location", async () => {
    const h = harness()
    h.worker.script("reviewer.code", findings(mustFix("Missing header row")))
    h.worker.script("coordinator", findings({ ...note("Missing header row"), location: "src/export.ts:12" } as Finding), go())

    const state = await startRun(h.deps, "ABC-1")

    assert.equal(state.status, "done")
    assert.equal(state.devTurn, 2)
    assert.deepEqual(h.worker.callsOf("dev")[1]!.brief.changeRequest.map((f) => f.title), ["Missing header row"])
  })

  it("keeps one finding when the coordinator holds a MUST-FIX at the same location", async () => {
    const h = harness()
    h.worker.script("reviewer.code", findings(mustFix("Missing header row")))
    h.worker.script("coordinator", findings(mustFix("Header row missing from the export")), go())

    const state = await startRun(h.deps, "ABC-1")

    assert.equal(state.status, "done")
    assert.equal(state.devTurn, 2)
    assert.equal(h.worker.callsOf("dev")[1]!.brief.changeRequest.length, 1)
  })

  it("matches a listed drop whatever its case, quotes and spacing", async () => {
    const h = harness()
    h.worker.script("reviewer.test", findings(mustFix("Missing header row")))
    h.worker.script("coordinator", {
      ...go() as Record<string, unknown>,
      dropped: [{ role: "Reviewer.Test", title: "missing  `Header` row", reason: "the code contradicts it" }],
    })

    const state = await startRun(h.deps, "ABC-1")

    assert.equal(state.status, "done")
    assert.equal(state.devTurn, 1)
  })

  it("gives the next review the previous findings and the commit they saw", async () => {
    const h = harness()
    h.worker.script("coordinator", findings(mustFix("Missing header row"), note("Rename variable")), go())

    await startRun(h.deps, "ABC-1")

    assert.equal(h.worker.callsOf("reviewer.code")[0]!.brief.previousReview, undefined)
    const next = h.worker.callsOf("reviewer.code")[1]!.brief
    assert.deepEqual(next.previousReview!.findings.map((f) => f.title), ["Missing header row", "Rename variable"])
    assert.deepEqual(h.worker.callsOf("dev")[1]!.brief.changeRequest.map((f) => f.title), ["Missing header row"])
    assert.equal(next.repos[0]!.reviewFrom, "base0")
    assert.deepEqual(h.worker.callsOf("coordinator")[1]!.brief.previousReview!.findings.map((f) => f.title), ["Missing header row", "Rename variable"])
  })

  it("writes the review to verify into the checkpoint before the next development turn", async () => {
    const h = harness({ config: testConfig((c) => { c.run.max_dev_turns = 1 }) })
    h.worker.script("coordinator", findings(mustFix("Missing header row")))

    const state = await startRun(h.deps, "ABC-1")

    assert.equal(state.status, "stopped")
    assert.deepEqual(state.lastReview?.findings.map((f) => f.title), ["Missing header row"])
    const checkpoint = h.tracker.comments.find((comment) => comment.marker === "Review report")!
    const saved = checkpoint.data!.lastReview as LastReview
    assert.deepEqual(saved.findings.map((f) => f.title), ["Missing header row"])
    assert.equal(saved.heads["."], "base0")
  })

  it("stops when the review still asks for changes after the last allowed turn", async () => {
    const h = harness()
    h.worker.script("coordinator", findings(mustFix("a")), findings(mustFix("b")), findings(mustFix("c")))

    const state = await startRun(h.deps, "ABC-1")

    assert.equal(state.status, "stopped")
    assert.match(state.stopReason!, /3 development turns/)
    assert.deepEqual(h.git.merges, [])
    assert.deepEqual(h.git.cleanups, [])
    assert.equal(h.tracker.written().at(-1), "Stopped")
  })

  it("leaves notes as follow-ups with review_gate must-fix", async () => {
    const h = harness()
    h.worker.script("coordinator", findings(note("Rename variable")))

    const state = await startRun(h.deps, "ABC-1")

    assert.equal(state.status, "done")
    assert.equal(state.devTurn, 1)
  })

  it("reworks notes too with review_gate all", async () => {
    const h = harness({ config: testConfig((c) => { c.run.review_gate = "all" }) })
    h.worker.script("coordinator", findings(note("Rename variable")), go())

    const state = await startRun(h.deps, "ABC-1")

    assert.equal(state.devTurn, 2)
    assert.equal(state.status, "done")
  })

  it("blocks nothing with review_gate none", async () => {
    const h = harness({ config: testConfig((c) => { c.run.review_gate = "none" }) })
    h.worker.script("coordinator", findings(mustFix("Real bug")))

    const state = await startRun(h.deps, "ABC-1")

    assert.equal(state.devTurn, 1)
    assert.equal(state.status, "done")
  })

  it("reworks integrity violations even with review_gate none", async () => {
    const h = harness({ config: testConfig((c) => { c.run.review_gate = "none" }) })
    h.worker.script("dev",
      () => { h.git.diffText = "diff --git a/test/a.test.ts b/test/a.test.ts\n@@ -1 +1 @@\n+it.skip('exports', () => {})"; return done() },
      () => { h.git.diffText = ""; return done() })

    const state = await startRun(h.deps, "ABC-1")

    assert.equal(state.devTurn, 2)
    assert.equal(h.worker.callsOf("dev")[1]!.brief.changeRequest[0]!.source, "integrity-guard")
    assert.equal(state.status, "done")
  })

  it("stops with the worker's question when it is blocked", async () => {
    const h = harness()
    h.worker.script("dev", { status: "BLOCKED", summary: "ambiguous", blocker: "Which currency format should the CSV use?" })

    const state = await startRun(h.deps, "ABC-1")

    assert.equal(state.status, "stopped")
    assert.match(state.stopReason!, /Which currency format/)
  })

  it("stops on a malformed report instead of guessing", async () => {
    const h = harness()
    h.worker.script("coordinator", "Looks good to me!")

    const state = await startRun(h.deps, "ABC-1")

    assert.equal(state.status, "stopped")
    assert.match(state.stopReason!, /malformed report from coordinator/)
  })

  it("emits a warning run event for dropped answers while keeping summary and proofs", async () => {
    const h = harness()
    const proofs = [{ criterion: 1, test: "test/a.test.ts:1", mutation: "remove the check and this test fails" }]
    h.worker.script("dev", {
      status: "DONE",
      summary: "the change is done",
      proofs,
      answers: [{ source: "src/export.ts", addressed: true, what: "fixed it" }],
    })

    const state = await startRun(h.deps, "ABC-1")

    assert.equal(state.status, "done")
    assert.deepEqual(state.proofs, proofs)
    const warnings = h.events.filter((event) => event.type === "warning").map((event) => event.message)
    assert.equal(warnings.length, 1)
    assert.match(warnings[0]!, /answers\[0\].*src\/export\.ts.*comment:<id>/)
  })

  it("stops on a non-answer malformed field even when answers are lenient", async () => {
    const h = harness()
    h.worker.script("dev", { status: "DONE", summary: "the change is done", proofs: [{ criterion: 1, mutation: "remove it and this test fails" }] })

    const state = await startRun(h.deps, "ABC-1")

    assert.equal(state.status, "stopped")
    assert.match(state.stopReason!, /malformed report from dev: proofs\[0\]/)
  })

  it("stops on a malformed reviewer findings entry", async () => {
    const h = harness()
    h.worker.script("reviewer.code", { status: "DONE", summary: "changes needed", verdict: "NO-GO", findings: [{ severity: "UNKNOWN", title: "x" }] })

    const state = await startRun(h.deps, "ABC-1")

    assert.equal(state.status, "stopped")
    assert.match(state.stopReason!, /malformed report from reviewer\.code: findings\[0\]\.severity must be MUST-FIX, NOTE-SMALL or NOTE-LARGE/)
  })

  it("tells the dev brief to omit answers when the change request carries no comment source", async () => {
    const h = harness()
    h.worker.script("coordinator", findings(mustFix("Missing header row")), go())

    const state = await startRun(h.deps, "ABC-1")

    assert.equal(state.status, "done")
    const dev = h.worker.callsOf("dev")
    assert.equal(dev.length, 2, "the first turn and the rework turn")
    for (const call of dev) {
      const notes = call.brief.reportNotes ?? []
      assert.ok(notes.some((note) => /comment:<id>/.test(note) && /answers.*omitted/.test(note)), `the dev brief carries the omit-answers note: ${JSON.stringify(notes)}`)
    }
  })
})

describe("loop — checks", () => {
  it("lets the check-fixer repair red checks before the review", async () => {
    const h = harness()
    h.checks.failing = [["test"]]

    const state = await startRun(h.deps, "ABC-1")

    assert.equal(state.status, "done")
    assert.equal(h.worker.callsOf("check-fixer").length, 1)
    assert.equal(h.worker.callsOf("check-fixer")[0]!.brief.failingChecks![0]!.id, "test")
  })

  it("stops with the action the check-fixer gave, for the card", async () => {
    const h = harness()
    h.checks.failing = [["test"]]
    h.worker.script("check-fixer", { status: "BLOCKED", summary: "pre-existing", blocker: "test/plugin/plugin.test.ts times out on the base commit", action: "raise the wait timeouts of that file" })

    const state = await startRun(h.deps, "ABC-1")

    assert.equal(state.status, "stopped")
    assert.match(state.stopReason!, /check-fixer is blocked: test\/plugin\/plugin\.test\.ts times out/)
    assert.equal(state.stopAction, "raise the wait timeouts of that file")
  })

  it("stops with the evidence when checks stay red, without reviewing", async () => {
    const h = harness()
    h.checks.failing = [["test"], ["test"], ["test"], ["test"]]

    const state = await startRun(h.deps, "ABC-1")

    assert.equal(state.status, "stopped")
    assert.match(state.stopReason!, /after 3 fix attempts: test/)
    assert.equal(h.worker.callsOf("check-fixer").length, 3)
    assert.equal(h.worker.callsOf("coordinator").length, 0)
  })

  it("gives the check-fixer the attempts run.max_check_fixes allows", async () => {
    const h = harness({ config: testConfig((c) => { c.run.max_check_fixes = 1 }) })
    h.checks.failing = [["test"], ["test"]]

    const state = await startRun(h.deps, "ABC-1")

    assert.equal(state.status, "stopped")
    assert.match(state.stopReason!, /after 1 fix attempts: test/)
    assert.equal(h.worker.callsOf("check-fixer").length, 1)
  })

  it("runs no local check with run.local_checks off, neither before the push nor on a merge commit", async () => {
    const h = harness({ config: testConfig((c) => { c.run.local_checks = "off" }) })
    h.checks.failing = [["test"]]
    h.git.mergeQueue = [{ kind: "merge-commit", sha: "mc1" }]

    const state = await startRun(h.deps, "ABC-1")

    assert.equal(state.status, "done")
    assert.equal(h.checks.calls, 0)
    assert.equal(h.worker.callsOf("check-fixer").length, 0)
    assert.equal(h.worker.callsOf("coordinator").length, 1)
  })

  it("ignores failing non-blocking checks", async () => {
    const h = harness({ config: testConfig((c) => { c.checks = [{ id: "test", run: "npm test" }, { id: "sonar", run: "sonar", blocking: false }] }) })
    h.checks.failing = [["sonar"]]

    const state = await startRun(h.deps, "ABC-1")

    assert.equal(state.status, "done")
    assert.equal(h.worker.callsOf("check-fixer").length, 0)
  })
})

describe("loop — merge and push", () => {
  it("asks no human with human_review_point never", async () => {
    const h = harness({ config: testConfig((c) => { c.run.human_review_point = "never" }) })

    const state = await startRun(h.deps, "ABC-1")

    assert.equal(state.status, "done")
    assert.deepEqual(h.gate.calls, [])
  })

  it("does not merge when the human says no", async () => {
    const h = harness()
    h.gate.answers = [false]

    const state = await startRun(h.deps, "ABC-1")

    assert.equal(state.status, "stopped")
    assert.match(state.stopReason!, /not approved/)
    assert.deepEqual(h.git.merges, [])
  })

  it("merges locally and asks before pushing with before-push", async () => {
    const h = harness({ config: testConfig((c) => { c.run.human_review_point = "before-push" }) })

    await startRun(h.deps, "ABC-1")

    const order = h.journal.filter((entry) => /^(merge|gate|push)/.test(entry))
    assert.deepEqual(order, ["merge:fast-forward", "gate:push:yes", "push:ok"])
  })

  it("re-runs the checks on a merge commit when main has moved", async () => {
    const h = harness()
    h.git.mergeQueue = [{ kind: "merge-commit", sha: "mc1" }]

    const state = await startRun(h.deps, "ABC-1")

    assert.equal(state.status, "done")
    assert.equal(h.checks.calls, 2)
    assert.deepEqual(h.git.pushes, ["mc1"])
  })

  it("turns merge conflicts into an alignment turn that is not charged", async () => {
    const h = harness()
    h.git.mergeQueue = [{ kind: "conflict", files: ["src/export.ts"] }]

    const state = await startRun(h.deps, "ABC-1")

    assert.equal(state.status, "done")
    assert.equal(state.devTurn, 1)
    assert.equal(state.turnNo, 2)
    assert.match(h.worker.callsOf("dev")[1]!.brief.changeRequest[0]!.title, /conflict/)
  })

  it("merges again when main moves between merge and push", async () => {
    const h = harness()
    h.git.pushQueue = [{ ok: false, reason: "main-moved", detail: "non-fast-forward" }]

    const state = await startRun(h.deps, "ABC-1")

    assert.equal(state.status, "done")
    assert.equal(h.git.merges.length, 2)
  })

  it("stops when the remote rejects the push", async () => {
    const h = harness()
    h.git.pushQueue = [{ ok: false, reason: "rejected", detail: "protected branch" }]

    const state = await startRun(h.deps, "ABC-1")

    assert.equal(state.status, "stopped")
    assert.match(state.stopReason!, /protected branch/)
  })
})

describe("loop — CI on main", () => {
  it("fixes a red main forward and reviews the fix", async () => {
    const h = harness()
    h.ci.queue = [{ result: "failure", url: "https://ci.test/1", logTail: "TypeError at export.ts:40" }]

    const state = await startRun(h.deps, "ABC-1")

    assert.equal(state.status, "done")
    assert.equal(state.fixTurns, 1)
    const fix = h.worker.callsOf("ci-fixer")[0]!
    assert.equal(fix.brief.phase, "post-merge")
    assert.match(fix.brief.changeRequest[0]!.detail!, /TypeError/)
    assert.equal(h.worker.callsOf("coordinator").length, 2)
    assert.equal(h.git.pushes.length, 2)
    assert.ok(h.tracker.written().includes("Post-merge fix"))
  })

  it("stops loudly when main stays red after the fix budget", async () => {
    const h = harness({ config: testConfig((c) => { c.run.ci.max_fix_turns = 1 }) })
    h.ci.queue = [{ result: "failure", url: "https://ci.test/1" }, { result: "failure", url: "https://ci.test/2" }]

    const state = await startRun(h.deps, "ABC-1")

    assert.equal(state.status, "stopped")
    assert.equal(state.mainRed, true)
    assert.match(state.stopReason!, /^main is red/)
    assert.match(state.stopReason!, /https:\/\/ci\.test\/2/)
  })

  it("does not try to fix a CI that timed out", async () => {
    const h = harness()
    h.ci.queue = [{ result: "timeout", url: "https://ci.test/1" }]

    const state = await startRun(h.deps, "ABC-1")

    assert.equal(state.status, "stopped")
    assert.equal(h.worker.callsOf("ci-fixer").length, 0)
  })

  it("stops cleanly when the target-branch CI query keeps failing", async () => {
    const h = harness()
    h.ci.queue = [new Error('operation "find": HTTP 503 Service Unavailable')]

    const state = await startRun(h.deps, "ABC-1")

    assert.equal(state.status, "stopped")
    assert.match(state.stopReason ?? "", /Check the CI connection/)
    assert.match(state.stopReason ?? "", /CI check failed on main/)
    assert.match(state.stopReason ?? "", /push trigger for main/)
    assert.match(state.stopReason ?? "", /HTTP 503/)
  })

  it("stops without fixing when on_red_main is stop", async () => {
    const h = harness({ config: testConfig((c) => { c.run.ci.on_red_main = "stop" }) })
    h.ci.queue = [{ result: "failure", url: "https://ci.test/1" }]

    const state = await startRun(h.deps, "ABC-1")

    assert.equal(state.mainRed, true)
    assert.equal(h.worker.callsOf("ci-fixer").length, 0)
  })
})

describe("loop — entry, lock and resume", () => {
  it("refuses a task in a state that is not an entry state, without touching anything", async () => {
    const h = harness({ task: testTask({ status: "Done" }) })

    const state = await startRun(h.deps, "ABC-1")

    assert.equal(state.status, "stopped")
    assert.match(state.stopReason!, /Done/)
    assert.deepEqual(h.tracker.transitions, [])
    assert.deepEqual(h.tracker.comments, [])
    assert.equal(h.git.workspaces, 0)
  })

  it("refuses a task without acceptance criteria", async () => {
    const h = harness({ task: testTask({ acceptanceCriteria: [] }) })

    const state = await startRun(h.deps, "ABC-1")

    assert.equal(state.status, "stopped")
    assert.match(state.stopReason!, /acceptance criteria/)
    assert.equal(h.git.workspaces, 0)
  })

  it("refuses a second run on a task with an active run", async () => {
    const h = harness()
    const observe = h.deps.observe
    let crashes = 1
    const deps = { ...h.deps, observe: (event: Parameters<NonNullable<typeof observe>>[0]) => {
      observe?.(event)
      if (event.type === "ci" && crashes-- > 0) throw new Error("connection lost")
    } }
    await assert.rejects(startRun(deps, "ABC-1"))

    await assert.rejects(startRun(h.deps, "ABC-1"), RunLockedError)
  })

  it("resumes after a crash without merging or pushing again", async () => {
    const h = harness()
    const observe = h.deps.observe
    let crashes = 1
    const deps = { ...h.deps, observe: (event: Parameters<NonNullable<typeof observe>>[0]) => {
      observe?.(event)
      if (event.type === "ci" && crashes-- > 0) throw new Error("connection lost")
    } }
    await assert.rejects(startRun(deps, "ABC-1"))

    const state = await resumeRun(h.deps, "ABC-1")

    assert.equal(state.status, "done")
    assert.equal(h.git.merges.length, 1)
    assert.equal(h.git.pushes.length, 1)
    assert.equal(h.ci.calls.length, 2)
  })

  it("resumes a stopped run at the step where it stopped", async () => {
    const h = harness()
    h.gate.answers = [false, true]
    await startRun(h.deps, "ABC-1")

    const state = await resumeRun(h.deps, "ABC-1")

    assert.equal(state.status, "done")
    assert.equal(h.worker.callsOf("dev").length, 1)
  })

  it("resumes with the work item as it is now, so a re-plan reaches the workers", async () => {
    const h = harness()
    h.worker.script("dev", { status: "BLOCKED", summary: "ambiguous", blocker: "Which currency format?" })
    await startRun(h.deps, "ABC-1")
    await h.tracker.update("ABC-1", { title: "Export invoices as CSV", description: "Amounts in EUR with two decimals." })

    const state = await resumeRun(h.deps, "ABC-1")

    assert.equal(state.status, "done")
    assert.equal(h.worker.callsOf("dev")[1]!.brief.task.description, "Amounts in EUR with two decimals.")
  })

  it("moves the task to the blocked state when one is configured", async () => {
    const h = harness({ config: testConfig((c) => { c.tracker.states.blocked = "Blocked" }) })
    h.gate.answers = [false]

    await startRun(h.deps, "ABC-1")

    assert.equal(h.tracker.transitions.at(-1), "Blocked")
  })
})

describe("loop — models", () => {
  it("gives every role the model of a drive mode that allows one, and says so", async () => {
    const h = harness({ config: testConfig((c) => (c.drive_mode = { default: "eco", eco: "p/cheap#low" })) })

    await startRun(h.deps, "ABC-1")

    assert.deepEqual(h.worker.callsOf("dev")[0]!.model, { providerID: "p", id: "cheap", variant: "low" })
    assert.deepEqual(h.worker.callsOf("reviewer.security")[0]!.model, { providerID: "p", id: "cheap", variant: "low" })
    const routed = h.events.filter((e) => e.type === "routed")
    assert.equal(routed.length, h.worker.calls.length, "one line for every assignment")
    assert.ok(routed.every((e) => e.type === "routed" && e.layer === "eco" && /only model/.test(e.reason)))
  })

  it("escalates the developer after a failed turn, never above the drive mode", async () => {
    const h = harness({ config: testConfig((c) => (c.drive_mode = { default: "cruise", eco: "p/cheap", cruise: "p/strong", expedition: "p/best" })) })
    const router = new FakeRouter(() => ({ layer: "eco", reason: "simple" }))
    h.worker.script("coordinator", findings(mustFix("a")), findings(mustFix("b")), go())

    await startRun({ ...h.deps, router }, "ABC-1")

    assert.deepEqual(h.worker.callsOf("dev").map((call) => call.model), [
      { providerID: "p", id: "cheap" },
      { providerID: "p", id: "strong" },
      { providerID: "p", id: "strong" },
    ])
    assert.ok(h.events.some((e) => e.type === "routed" && e.role === "dev" && e.layer === "cruise" && /escalated from eco/.test(e.reason)))
  })

  it("does not escalate in manual mode, nor tell a model: it is the session's", async () => {
    const h = harness()
    h.worker.script("coordinator", findings(mustFix("a")), go())

    await startRun(h.deps, "ABC-1")

    assert.deepEqual(h.worker.callsOf("dev").map((call) => call.model), ["inherit", "inherit"])
    assert.ok(!h.events.some((e) => e.type === "routed"))
  })

  it("refuses to start in a drive mode that maps no model", async () => {
    const h = harness({ config: testConfig((c) => (c.drive_mode = { default: "cruise", eco: "p/cheap" })) })

    const state = await startRun(h.deps, "ABC-1")

    assert.equal(state.status, "stopped")
    assert.match(state.stopReason!, /drive mode "cruise" has no model/)
    assert.equal(h.worker.calls.length, 0)
  })
})

describe("loop — model router", () => {
  const layered = (drive: "eco" | "cruise" | "expedition") => testConfig((c) => {
    c.drive_mode = { default: drive, eco: "p/cheap", cruise: "p/strong", expedition: "p/best" }
  })
  const cheap = { providerID: "p", id: "cheap" }
  const strong = { providerID: "p", id: "strong" }

  it("gives each assignment the layer the router picks, never above the drive mode", async () => {
    const h = harness({ config: layered("cruise") })
    const router = new FakeRouter((request) => ({ layer: request.role === "dev" ? "eco" : "cruise", reason: `${request.role}: judged`, session: "ses_router" }))

    const state = await startRun({ ...h.deps, router }, "ABC-1")

    assert.equal(state.status, "done")
    assert.deepEqual(h.worker.callsOf("dev")[0]!.model, cheap)
    assert.deepEqual(h.worker.callsOf("coordinator")[0]!.model, strong)
    assert.deepEqual(router.calls[0]!.layers, [{ layer: "eco", model: cheap }, { layer: "cruise", model: strong }])
    assert.equal(router.calls[0]!.brief.task.id, "ABC-1")
    assert.ok(h.events.some((e) => e.type === "routed" && e.role === "dev" && e.layer === "eco" && e.reason === "dev: judged" && e.session === "ses_router"))
  })

  it("offers the router only the layers that map a model", async () => {
    const h = harness({ config: testConfig((c) => (c.drive_mode = { default: "expedition", eco: "p/cheap", expedition: "p/best" })) })
    const router = new FakeRouter()

    await startRun({ ...h.deps, router }, "ABC-1")

    assert.deepEqual(router.calls[0]!.layers.map((l) => l.layer), ["eco", "expedition"])
  })

  it("asks no router in manual mode, nor when the drive mode leaves one layer", async () => {
    for (const config of [testConfig(), layered("eco")]) {
      const h = harness({ config })
      const router = new FakeRouter()

      await startRun({ ...h.deps, router }, "ABC-1")

      assert.equal(router.calls.length, 0)
    }
  })

  it("never reviews below the developer's layer", async () => {
    const h = harness({ config: layered("expedition") })
    const router = new FakeRouter((request) => ({ layer: request.role === "dev" ? "cruise" : "eco", reason: "r" }))

    await startRun({ ...h.deps, router }, "ABC-1")

    for (const role of ["reviewer.code", "reviewer.security", "reviewer.test", "coordinator"] as const) {
      assert.notDeepEqual(h.worker.callsOf(role)[0]!.model, cheap, role)
    }
    const review = router.calls.find((call) => call.role === "reviewer.code")!
    assert.deepEqual(review.layers.map((l) => l.layer), ["cruise", "expedition"])
  })

  it("takes the drive mode's own layer when the router fails or picks a layer it may not", async () => {
    for (const answer of [new Error("router down"), { layer: "expedition" as const, reason: "overkill" }]) {
      const h = harness({ config: layered("cruise") })
      const router = new FakeRouter(() => answer)

      const state = await startRun({ ...h.deps, router }, "ABC-1")

      assert.equal(state.status, "done")
      assert.deepEqual(h.worker.callsOf("dev")[0]!.model, strong)
      const warnings = h.events.filter((e) => e.type === "warning").map((e) => (e as { message: string }).message)
      assert.ok(warnings.some((w) => (answer instanceof Error ? /router down/ : /picked "expedition"/).test(w)), warnings.join("\n"))
    }
  })

  it("escalates from the router's choice after a failed turn", async () => {
    const h = harness({ config: layered("cruise") })
    const router = new FakeRouter(() => ({ layer: "eco", reason: "simple" }))
    h.worker.script("coordinator", findings(mustFix("a")), go())

    await startRun({ ...h.deps, router }, "ABC-1")

    assert.deepEqual(h.worker.callsOf("dev").map((call) => call.model), [cheap, strong])
  })

  it("hands the router the facts of the assignment: the change so far and what to fix", async () => {
    const h = harness({ config: layered("cruise") })
    h.git.diffText = "+a\n+b\n-c\n"
    const router = new FakeRouter()
    h.worker.script("coordinator", findings(mustFix("Missing header row")), go())

    await startRun({ ...h.deps, router }, "ABC-1")

    const rework = router.calls.filter((call) => call.role === "dev")[1]!
    assert.equal(rework.diffLines, 3)
    assert.deepEqual(rework.brief.changeRequest.map((f) => f.title), ["Missing header row"])
  })

  it("stops on a router placement failure instead of falling back to the drive mode model", async () => {
    const h = harness({ config: layered("cruise") })
    const router = new FakeRouter(() => new WorkerPlacementError("router for dev turn #1", "/worktrees/ABC-1", new Error("session ses_router was not linked to ses_run")))

    const state = await startRun({ ...h.deps, router }, "ABC-1")

    assert.equal(state.status, "stopped")
    assert.match(state.stopReason!, /could not place router for dev turn #1 as a native child in \/worktrees\/ABC-1/)
    assert.match(state.stopReason!, /was not linked to ses_run/)
    assert.deepEqual(h.worker.callsOf("dev"), [], "the default model never ran as a fallback")
    assert.equal(h.git.merges.length, 0)
    assert.ok(h.tracker.written().includes("Stopped"))
  })
})

describe("loop - worker placement failures", () => {
  it("stops with the placement reason and resumes the work in a new session", async () => {
    const h = harness()
    h.worker.script("coordinator", () => {
      throw new WorkerPlacementError("coordinator turn #1", "/worktrees/ABC-1", new Error("session ses_child is at /elsewhere"))
    })

    const stopped = await startRun(h.deps, "ABC-1")

    assert.equal(stopped.status, "stopped")
    assert.match(stopped.stopReason!, /could not place coordinator turn #1 as a native child in \/worktrees\/ABC-1/)
    assert.match(stopped.stopReason!, /is at \/elsewhere/)
    assert.equal(h.worker.callsOf("coordinator").length, 1)
    assert.equal(h.git.merges.length, 0, "nothing was merged after the stop")
    assert.ok(h.tracker.written().includes("Stopped"))

    const resumed = harness({ tracker: h.tracker, store: h.store, sessionId: "ses_resumed" })
    const state = await resumeRun(resumed.deps, "ABC-1")

    assert.equal(state.status, "done", state.stopReason ?? "")
    assert.ok(resumed.worker.callsOf("coordinator").length >= 1, "the resumed work ran in the new session")
  })
})

describe("loop — repository settings given at launch", () => {
  const lint = { id: "lint", run: "make lint" }

  it("gives the repository the checks answered at launch, for the whole run", async () => {
    const h = harness({ config: testConfig((c) => { c.checks = [] }) })
    h.checks.failing = [["lint"]]

    const state = await startRun(h.deps, "ABC-1", { answers: { ".": { checks: [lint] } } })

    assert.equal(state.status, "done")
    assert.deepEqual(h.checks.lists, [[lint], [lint]])
    assert.deepEqual(state.answers, { ".": { checks: [lint] } })
  })

  it("never writes the repository's check file: the developer commits it on the base branch", async () => {
    const h = harness({ config: testConfig((c) => { c.checks = [] }) })

    const state = await startRun(h.deps, "ABC-1", { answers: { ".": { checks: [] } }, pin: { ".": { checks: [] } } })

    assert.equal(state.status, "done")
    assert.ok(!h.git.commits.some((commit) => commit.file === ".dev-rover/repo.jsonc"), "the run did not write repo.jsonc")
    assert.equal(h.git.files["."]?.[".dev-rover/repo.jsonc"], undefined)
  })

  it("waits for the CI pipelines given at launch", async () => {
    const h = harness()

    const state = await startRun(h.deps, "ABC-1", { answers: { ".": { pipelines: ["Team/app", "Sonar/app"] } } })

    assert.equal(state.status, "done")
    assert.deepEqual(h.ci.pipelines, [["Team/app", "Sonar/app"]])
    assert.deepEqual(h.checks.lists[0], [{ id: "test", run: "npm test" }], "the checks of the configuration stay: only pipelines were answered")
  })
})

describe("loop — checks never repeated on the same content", () => {
  const checksEvents = (h: ReturnType<typeof harness>) => h.events.flatMap((e) => (e.type === "checks" ? [e.results] : []))

  it("reuses a green check when a rework leaves the content as it was", async () => {
    const h = harness()
    h.worker.script("coordinator", findings(mustFix("Missing header row")), go())
    // The second development turn ends where the first one did: same files, same content.
    h.worker.script("dev", done(), () => ((h.git.trees["."] = "edit1"), done()))

    const state = await startRun(h.deps, "ABC-1")

    assert.equal(state.status, "done")
    assert.equal(h.checks.calls, 1)
    assert.deepEqual(checksEvents(h)[1], [{ id: "test", ok: true, blocking: true, reused: true, tail: "test passed", logPath: "/logs/test.log" }])
    assert.equal(Object.keys(state.greens?.["."] ?? {}).length, 1)
  })

  it("runs a red check again on the same content: a failure is never reused", async () => {
    const h = harness()
    h.checks.failing = [["test"]]
    h.worker.script("check-fixer", () => ((h.git.trees["."] = "edit1"), done()))

    const state = await startRun(h.deps, "ABC-1")

    assert.equal(state.status, "done")
    assert.equal(h.checks.calls, 2)
  })

  it("records nothing when running the check changed the content", async () => {
    const h = harness()
    h.worker.script("coordinator", findings(mustFix("Missing header row")), go())
    h.worker.script("dev", done(), () => ((h.git.trees["."] = "edit1"), done()))
    const run = h.checks.run.bind(h.checks)
    h.checks.run = async (workspace, checks) => {
      const results = await run(workspace, checks)
      h.git.trees["."] = `formatted${h.checks.calls}`
      return results
    }

    const state = await startRun(h.deps, "ABC-1")

    assert.equal(state.status, "done")
    assert.equal(h.checks.calls, 2)
    assert.equal(state.greens?.["."], undefined)
  })
})

describe("loop — a git that answers badly does not break the run off", () => {
  it("stops cleanly, on the checkpoint, when the human stopped the run during a step", async () => {
    const controller = new AbortController()
    const h = harness()
    h.git.fingerprint = async () => {
      controller.abort()
      throw new Error("git rev-parse failed in /worktrees/ABC-1: the run was stopped")
    }

    const state = await startRun({ ...h.deps, signal: controller.signal }, "ABC-1")

    assert.equal(state.status, "stopped")
    assert.equal(state.stopReason, STOPPED_BY_HUMAN)
    assert.equal((await h.store.load("ABC-1"))?.status, "stopped", "the checkpoint says stopped, so no resume is asked for")
  })

  it("records the reason that aborted it instead of blaming a human stop", async () => {
    const controller = new AbortController()
    const h = harness()
    h.git.fingerprint = async () => {
      controller.abort(PLUGIN_RELOADED)
      throw new Error("git rev-parse failed in /worktrees/ABC-1: the run was stopped")
    }

    const state = await startRun({ ...h.deps, signal: controller.signal }, "ABC-1")

    assert.equal(state.status, "stopped")
    assert.equal(state.stopReason, PLUGIN_RELOADED, "the plugin reloaded, not the human")
  })

  it("reads the stop from the signal: a carried reason, else the human's stop", () => {
    assert.equal(abortedBy(), STOPPED_BY_HUMAN)
    assert.equal(abortedBy(new AbortController().signal), STOPPED_BY_HUMAN, "a bare abort is still a human stop")
    const controller = new AbortController()
    controller.abort(TURN_INTERRUPTED)
    assert.equal(abortedBy(controller.signal), TURN_INTERRUPTED)
  })

  it("runs the checks when the content fingerprint cannot be taken", async () => {
    const h = harness()
    h.git.fingerprint = async () => {
      throw new Error("git rev-parse failed in /worktrees/ABC-1: not a git repository")
    }

    const state = await startRun(h.deps, "ABC-1")

    assert.equal(state.status, "done")
    assert.ok(h.checks.calls > 0, "the checks ran anyway")
    assert.ok(h.events.some((event) => event.type === "warning"), "the human is told the fingerprint was skipped")
  })
})

describe("loop - the repository-entry check gate", () => {
  it("stops before the worktree when the check is missing", async () => {
    const missing = (repo: string): CheckReadiness => ({
      repo, status: "missing", checks: [], derived: [], source: "default", blocking: true,
      message: `no check for ${repo}`,
    })
    const h = harness({ readiness: missing })

    const state = await startRun(h.deps, "ABC-1")

    assert.equal(state.status, "stopped")
    assert.match(state.stopReason!, /no check for \./)
    assert.deepEqual(h.git.created, [], "no worktree was created")
    assert.deepEqual(h.tracker.transitions, [], "the tracker was not touched")
  })
})

describe("loop - the repository-entry check gate resumes", () => {
  it("creates the worktree on resume once the check is declared", async () => {
    let ready = false
    const readiness = (repo: string): CheckReadiness => ready
      ? { repo, status: "ready", checks: [{ id: "test", run: "npm test" }], derived: [{ id: "test", run: "npm test" }], source: ".dev-rover/repo.jsonc", blocking: false, message: "current" }
      : { repo, status: "missing", checks: [], derived: [], source: "default", blocking: true, message: `no check for ${repo}` }
    const h = harness({ readiness })

    const stopped = await startRun(h.deps, "ABC-1")
    assert.equal(stopped.status, "stopped")
    assert.deepEqual(h.git.created, [])

    ready = true
    const resumed = await resumeRun(h.deps, "ABC-1")

    assert.equal(resumed.status, "done")
    assert.deepEqual(h.git.created, ["."])
  })
})

describe("loop - a hub without a route", () => {
  const ready = (repo: string): CheckReadiness => ({
    repo, status: "ready", checks: [{ id: "test", run: "npm test" }], derived: [{ id: "test", run: "npm test" }],
    source: ".dev-rover/repo.jsonc", blocking: false, message: "current",
  })

  it("discovers the repositories with the recon role before any worktree", async () => {
    const h = harness({ repos: ["billing-model"], readiness: ready, hub: true })
    h.worker.script("recon", { status: "DONE", summary: "the billing model changes", repos: ["billing-model"] })

    const state = await startRun(h.deps, "ABC-1")

    assert.equal(state.status, "done")
    assert.equal(h.worker.calls[0]!.role, "recon", "the recon runs before the dev")
    assert.deepEqual(h.git.created, ["billing-model"])
    assert.deepEqual(state.route[0]!.repos, ["billing-model"])
  })

  it("stops when the recon names a repository the catalog does not have", async () => {
    const h = harness({ repos: ["billing-model"], readiness: ready, hub: true })
    h.worker.script("recon", { status: "DONE", summary: "looks like billing", repos: ["billing"] })

    const state = await startRun(h.deps, "ABC-1")

    assert.equal(state.status, "stopped")
    assert.match(state.stopReason!, /not found under repos\.discovery\.roots: billing/)
    assert.deepEqual(h.git.created, [])
    assert.equal(h.worker.callsOf("dev").length, 0)
  })

  it("stops when the recon finds no repository to modify", async () => {
    const h = harness({ repos: ["billing-model"], readiness: ready, hub: true })
    h.worker.script("recon", { status: "DONE", summary: "nothing in the catalog changes", repos: [] })

    const state = await startRun(h.deps, "ABC-1")

    assert.equal(state.status, "stopped")
    assert.match(state.stopReason!, /found no repository to modify/)
    assert.deepEqual(h.git.created, [])
  })

  it("stops with the human action when the recon is blocked", async () => {
    const h = harness({ repos: ["billing-model"], readiness: ready, hub: true })
    h.worker.script("recon", { status: "BLOCKED", blocker: "two repositories are called billing", summary: "ambiguous", action: "Name the repository in the plan." })

    const state = await startRun(h.deps, "ABC-1")

    assert.equal(state.status, "stopped")
    assert.match(state.stopReason!, /recon is blocked/)
    assert.equal(state.stopAction, "Name the repository in the plan.")
    assert.deepEqual(h.git.created, [])
  })

  it("creates no worktree for any repository when one of them fails the check gate", async () => {
    const readiness = (repo: string): CheckReadiness => repo === "billing-api"
      ? { repo, status: "missing", checks: [], derived: [], source: "default", blocking: true, message: `no check for ${repo}` }
      : ready(repo)
    const h = harness({ repos: ["billing-model", "billing-api"], readiness, hub: true })
    h.worker.script("recon", { status: "DONE", summary: "both change", repos: ["billing-model", "billing-api"] })

    const state = await startRun(h.deps, "ABC-1")

    assert.equal(state.status, "stopped")
    assert.match(state.stopReason!, /billing-api: no check for billing-api/)
    assert.deepEqual(h.git.created, [], "the readable repository waits too")
  })
})
