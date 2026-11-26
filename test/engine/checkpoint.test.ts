import assert from "node:assert/strict"
import { describe, it } from "node:test"
import { frozenConfig, toCheckpoint } from "../../src/engine/checkpoint.ts"
import type { Checkpoint, RunState } from "../../src/engine/types.ts"
import { testConfig, testTask } from "../support/fakes.ts"

describe("checkpoint: what a stop leaves behind", () => {
  it("keeps the stop's reason and action out of the checkpoint", () => {
    const state = { taskId: "ABC-1", task: testTask(), status: "stopped", step: "dev", seq: 3, stopReason: "blocked", stopAction: "raise the timeout" } as unknown as RunState
    const checkpoint = toCheckpoint(state, testConfig())
    assert.equal("stopReason" in checkpoint, false)
    assert.equal("stopAction" in checkpoint, false)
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
