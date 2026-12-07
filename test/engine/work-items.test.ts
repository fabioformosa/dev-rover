import assert from "node:assert/strict"
import { describe, it } from "node:test"
import { finishedStates, isContainer, isContainerType, isFinished } from "../../src/engine/work-items.ts"
import { testConfig, testTask } from "../support/fakes.ts"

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

describe("work-items — containers", () => {
  const config = testConfig()
  const withChildren = (byId: Record<string, string[]>) => ({
    children: async (id: string) => (byId[id] ?? []).map((child) => testTask({ id: child })),
  })
  const epic = testTask({ id: "EPIC", type: "Epic" })
  const story = testTask({ id: "ABC-1", type: "Story" })

  it("is a container only when the type matches and the work item holds a child", async () => {
    assert.equal(await isContainer(config, withChildren({ EPIC: ["A"] }), epic), true)
    assert.equal(await isContainer(config, withChildren({ EPIC: [] }), epic), false)
    assert.equal(await isContainer(config, withChildren({ "ABC-1": ["A"] }), story), false)
  })

  it("does not read the children of a type that is not a container", async () => {
    const unread = { children: async () => { throw new Error("children must not be read") } }

    assert.equal(await isContainer(config, unread, story), false)
  })

  it("reuses the children a caller already fetched", async () => {
    let reads = 0
    const counted = {
      children: async () => {
        reads++
        return [testTask({ id: "A" })]
      },
    }

    assert.equal(await isContainer(config, counted, epic, [testTask({ id: "A" })]), true)
    assert.equal(reads, 0)
  })

  it("tells a container type by its name, whatever the work item holds", () => {
    assert.equal(isContainerType(config, "epic"), true)
    assert.equal(isContainerType(config, "EPIC"), true)
    assert.equal(isContainerType(config, "Story"), false)
    assert.equal(isContainerType(config, undefined), false)
  })
})
