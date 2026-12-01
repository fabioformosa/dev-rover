import assert from "node:assert/strict"
import { describe, it } from "node:test"
import { resumeRun, startRun } from "../../src/engine/engine.ts"
import type { VerifiedCheck, WorkerRole } from "../../src/engine/types.ts"
import { findings, go, harness, mustFix } from "../support/fakes.ts"

const REVIEWERS: WorkerRole[] = ["reviewer.code", "reviewer.security", "reviewer.test", "coordinator"]

describe("loop — the review brief carries the green checks", () => {
  it("gives every reviewer and the coordinator one entry per green check on the round content", async () => {
    const h = harness()

    const state = await startRun(h.deps, "ABC-1")

    assert.equal(state.status, "done")
    assert.equal(h.checks.calls, 1, "the checks ran once, on the content under review")
    const first = h.worker.callsOf("reviewer.code")[0]!.brief.verified!
    assert.equal(first.length, 1)
    const expected: VerifiedCheck = {
      repo: ".",
      check: "test",
      command: "npm test",
      fingerprint: "edit1",
      head: "base0",
      at: first[0]!.at,
      tail: "test passed",
      logPath: "/logs/test.log",
    }
    assert.match(expected.at, /^\d{4}-\d{2}-\d{2}T/)
    for (const role of REVIEWERS) {
      assert.deepEqual(h.worker.callsOf(role)[0]!.brief.verified, [expected], role)
    }
    assert.equal(h.worker.callsOf("dev")[0]!.brief.verified, undefined, "the developer keeps today's brief")
  })

  it("leaves a green of another content out of the brief", async () => {
    const h = harness()
    h.worker.script("coordinator", findings(mustFix("Missing header row")), go())

    const state = await startRun(h.deps, "ABC-1")

    assert.equal(state.status, "done")
    assert.equal(state.devTurn, 2)
    assert.equal(h.checks.calls, 2, "the content changed, so the checks ran again")
    const first = h.worker.callsOf("reviewer.code")[0]!.brief.verified!
    const second = h.worker.callsOf("reviewer.code")[1]!.brief.verified!
    assert.deepEqual(first.map((entry) => entry.fingerprint), ["edit1"])
    assert.deepEqual(second.map((entry) => entry.fingerprint), ["edit2"])
    assert.ok(!second.some((entry) => entry.fingerprint === "edit1"), "the green of the previous content is absent")
  })

  it("carries the same entries when the round is reused on resume", async () => {
    const h = harness()
    h.worker.script("coordinator", { status: "BLOCKED", summary: "a decision is missing", blocker: "which format?", action: "decide the format" }, go())

    assert.equal((await startRun(h.deps, "ABC-1")).status, "stopped")
    const blocked = h.worker.callsOf("coordinator")[0]!.brief.verified!

    const state = await resumeRun(h.deps, "ABC-1")

    assert.equal(state.status, "done")
    assert.equal(h.checks.calls, 1, "the engine does not run the checks again at review")
    assert.equal(h.worker.callsOf("reviewer.code").length, 1, "the reviewer that answered is not asked again")
    const resumed = h.worker.callsOf("coordinator")[1]!.brief.verified!
    assert.deepEqual(resumed, blocked)
    assert.deepEqual(resumed.map((entry) => entry.fingerprint), ["edit1"])
  })
})
