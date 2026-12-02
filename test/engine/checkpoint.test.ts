import assert from "node:assert/strict"
import { describe, it } from "node:test"
import { fromCheckpoint, frozenConfig, toCheckpoint } from "../../src/engine/checkpoint.ts"
import type { Checkpoint, RunState } from "../../src/engine/types.ts"
import { mustFix, testConfig, testTask } from "../support/fakes.ts"

describe("checkpoint: what a stop leaves behind", () => {
  it("keeps the stop's reason and action out of the checkpoint", () => {
    const state = { taskId: "ABC-1", task: testTask(), status: "stopped", step: "dev", seq: 3, stopReason: "blocked", stopAction: "raise the timeout" } as unknown as RunState
    const checkpoint = toCheckpoint(state, testConfig())
    assert.equal("stopReason" in checkpoint, false)
    assert.equal("stopAction" in checkpoint, false)
  })
})

describe("checkpoint: the running turn", () => {
  it("restores the turn the human sees from the charged one in a checkpoint written before they split", () => {
    const old = {
      taskId: "ABC-1", task: testTask(), status: "active", step: "dev", seq: 3, devTurn: 2,
      legs: [{ status: "active", repos: {}, run: { step: "dev", phase: "pre-merge", devTurn: 2, fixTurns: 0, mergeAttempts: 0, changeRequest: [], integrity: [] } }],
    } as unknown as RunState

    const back = fromCheckpoint(toCheckpoint(old, testConfig()), testTask())

    assert.equal(back.turnNo, 2)
    assert.equal(back.legs[0]!.run!.turnNo, 2)
  })
})

describe("checkpoint: the review to verify", () => {
  it("carries the previous findings and the commit they saw through a resume", () => {
    const lastReview = { heads: { ".": "sha1", app: "sha2" }, findings: [mustFix("Missing header row")] }
    const state = { taskId: "ABC-1", task: testTask(), status: "active", step: "dev", seq: 3, lastReview } as unknown as RunState
    const back = fromCheckpoint(toCheckpoint(state, testConfig()), testTask())
    assert.deepEqual(back.lastReview, lastReview)
  })
})

describe("checkpoint: the drive mode", () => {
  it("is frozen with the policy: a resumed run keeps the drive mode it started with, with the models of this machine", () => {
    const started = testConfig((c) => (c.drive_mode = { default: "cruise", eco: "p/cheap", cruise: "p/strong" }))
    const state = { taskId: "ABC-1", task: testTask(), status: "stopped", step: "dev", seq: 3 } as unknown as RunState
    const checkpoint = toCheckpoint(state, started)
    assert.equal(checkpoint.drive_mode, "cruise")

    const here = testConfig((c) => (c.drive_mode = { default: "eco", eco: "q/cheap", cruise: "q/strong" }))
    assert.deepEqual(frozenConfig(here, checkpoint).drive_mode, { default: "cruise", eco: "q/cheap", cruise: "q/strong" })
  })

  it("leaves the drive mode of this machine to a checkpoint written before it was frozen", () => {
    const here = testConfig((c) => (c.drive_mode = { default: "eco", eco: "q/cheap" }))
    const old = { v: 1, seq: 1, status: "stopped", step: "dev", policy: here.run } as unknown as Checkpoint
    assert.deepEqual(frozenConfig(here, old).drive_mode, here.drive_mode)
  })
})

describe("checkpoint: the parameters a resume sets again", () => {
  function stopped() {
    const started = testConfig((c) => {
      c.drive_mode = { default: "cruise", eco: "p/cheap", cruise: "p/strong" }
      c.run.max_dev_turns = 5
      c.run.ci.max_fix_turns = 4
    })
    return toCheckpoint({ taskId: "ABC-1", task: testTask(), status: "stopped", step: "dev", seq: 3 } as unknown as RunState, started)
  }

  it("keeps the launch value of the settings the resume does not name", () => {
    const checkpoint = stopped()
    const here = testConfig((c) => {
      c.drive_mode = { default: "manual", eco: "q/cheap" }
      c.run.max_dev_turns = 2
      c.run.ci.max_fix_turns = 1
    })

    const config = frozenConfig(here, checkpoint, ["run.max_dev_turns"])

    assert.equal(config.run.max_dev_turns, 2, "the flag of this resume wins")
    assert.equal(config.run.ci.max_fix_turns, 4, "the other setting stays frozen")
    assert.equal(config.drive_mode.default, "cruise", "the drive mode stays frozen")
    assert.equal(config.drive_mode.eco, "q/cheap", "the models are the ones of this machine")
  })

  it("lets the resume change the drive mode too", () => {
    const checkpoint = stopped()
    const here = testConfig((c) => (c.drive_mode = { default: "manual" }))

    assert.equal(frozenConfig(here, checkpoint, ["drive_mode.default"]).drive_mode.default, "manual")
  })
})
