import assert from "node:assert/strict"
import { describe, it } from "node:test"
import { PR_INPUT } from "../../src/index.ts"

/** What the agent reads when it decides how to record an explanation or a choice. */
describe("the dev_rover_pr input", () => {
  it("says the head may be any prefix of at least seven characters", () => {
    const head = PR_INPUT.properties.head
    assert.equal(head.type, "string")
    assert.match(head.description, /prefix of at least 7 characters/)
  })
})
