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

  it("accepts the four explanation actions by key or fixed label, without an enum that rejects labels or variants", () => {
    const action = PR_INPUT.properties.action
    assert.equal(action.type, "string")
    assert.equal("enum" in action, false)
    for (const label of ["Comment", "Go on with the reviewers", "Accept", "Reject"]) assert.match(action.description, new RegExp(label))
    for (const key of ["comment", "review", "accept", "reject"]) assert.match(action.description, new RegExp(key))
  })
})
