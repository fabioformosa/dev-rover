import assert from "node:assert/strict"
import { describe, it } from "node:test"
import { resumeRun, startRun } from "../../src/engine/engine.ts"
import type { RunState } from "../../src/engine/types.ts"
import { findings, go, harness, mustFix, testConfig } from "../support/fakes.ts"

/** A run whose only development turn is spent, stopped by the review that still asks for changes. */
async function spentAtOneTurn(edit: (config: ReturnType<typeof testConfig>) => void = () => {}) {
  const a = harness({
    config: testConfig((config) => {
      config.run.max_dev_turns = 1
      edit(config)
    }),
    sessionId: "ses_a",
  })
  a.worker.script("coordinator", findings(mustFix("Missing header row")))
  const state = await startRun(a.deps, "ABC-1")
  assert.equal(state.status, "stopped")
  return { a, state }
}

describe("development budget — the stop", () => {
  it("names the spent budget and the resume command with the next value", async () => {
    const { state } = await spentAtOneTurn()

    assert.match(state.stopReason!, /1 development turns/)
    assert.match(state.stopReason!, /the development budget is spent/)
    assert.match(state.stopReason!, /\/dev-rover resume ABC-1 --max-dev-turns=2/)
  })

  it("records the spent budget in the run state and in the checkpoint", async () => {
    const { a, state } = await spentAtOneTurn()

    assert.equal(state.devBudgetSpent, 1)
    const stopped = a.tracker.comments.at(-1)!
    assert.equal(stopped.marker, "Stopped")
    assert.equal((stopped.data as { devBudgetSpent?: number }).devBudgetSpent, 1)
  })

  it("names the limit instead of a command when limits forbids the next value", async () => {
    const { state } = await spentAtOneTurn((config) => {
      config.limits = { "run.max_dev_turns": { max: 1 } }
    })

    assert.match(state.stopReason!, /limits\["run\.max_dev_turns"\] forbids 2/)
    assert.doesNotMatch(state.stopReason!, /--max-dev-turns=2/)
  })
})

describe("development budget — the refused resume", () => {
  it("refuses before any worker turn, and prints the same command", async () => {
    const { a } = await spentAtOneTurn()
    const b = harness({ tracker: a.tracker, sessionId: "ses_b" })

    await assert.rejects(resumeRun(b.deps, "ABC-1"), /--max-dev-turns=2/)

    assert.equal(b.worker.calls.length, 0, "no worker turn ran")
    assert.equal(b.git.restored.length, 0, "no workspace was restored")
  })

  it("refuses a resume that gives no run.max_dev_turns at all", async () => {
    const { a } = await spentAtOneTurn()
    const b = harness({ tracker: a.tracker, sessionId: "ses_b", config: testConfig((config) => { config.run.max_dev_turns = 3 }) })

    await assert.rejects(resumeRun(b.deps, "ABC-1"), /--max-dev-turns=2/)

    assert.equal(b.worker.calls.length, 0, "the frozen value the stop used is what counts")
  })

  it("continues with a higher value and clears the marker", async () => {
    const { a } = await spentAtOneTurn()
    const b = harness({ tracker: a.tracker, sessionId: "ses_b", config: testConfig((config) => { config.run.max_dev_turns = 2 }) })
    b.git.trees["."] = "edit1"
    b.worker.script("coordinator", findings(mustFix("Still missing header row")), go())

    const state: RunState = await resumeRun(b.deps, "ABC-1", [{ path: "run.max_dev_turns", value: 2, source: "flag --max-dev-turns" }])

    assert.equal(state.status, "done")
    assert.equal(state.devBudgetSpent, undefined, "the marker is cleared")
    assert.equal(state.devTurn, 2, "the higher budget paid for the rework the stop demanded")
  })
})
