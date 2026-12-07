import assert from "node:assert/strict"
import { describe, it } from "node:test"
import { finishedStates, isFinished } from "../../src/engine/work-items.ts"
import { testConfig } from "../support/fakes.ts"

describe("work-items — finished states", () => {
  it("counts the configured done state as finished without listing it", () => {
    const config = testConfig((c) => {
      c.tracker.states.done = "Ready to Test"
      c.tracker.finished_states = []
    })

    assert.equal(isFinished(config, "Ready to Test"), true)
  })

  it("unions the finished states with the done state", () => {
    const config = testConfig((c) => {
      c.tracker.states.done = "Ready to Test"
      c.tracker.finished_states = ["Accepted"]
    })

    assert.equal(isFinished(config, "Accepted"), true)
    assert.equal(isFinished(config, "Ready to Test"), true)
    assert.equal(isFinished(config, "In Progress"), false)
  })

  it("ignores case and surrounding whitespace", () => {
    const config = testConfig((c) => { c.tracker.finished_states = ["  accepted "] })

    assert.equal(isFinished(config, " Accepted"), true)
    assert.equal(isFinished(config, "ACCEPTED"), true)
  })

  it("never counts a blank status as finished, even with a blank done state", () => {
    const config = testConfig((c) => {
      c.tracker.states.done = "   "
      c.tracker.finished_states = ["Accepted"]
    })

    assert.deepEqual(finishedStates(config), ["accepted"])
    assert.equal(isFinished(config, ""), false)
    assert.equal(isFinished(config, "   "), false)
  })

  it("knows only the done state when no finished states are configured", () => {
    const config = testConfig((c) => {
      c.tracker.states.done = "Ready to Test"
      c.tracker.finished_states = []
    })

    assert.deepEqual(finishedStates(config), ["ready to test"])
    assert.equal(isFinished(config, "In Progress"), false)
  })
})
