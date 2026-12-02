import assert from "node:assert/strict"
import { describe, it } from "node:test"
import { captureInput } from "../../src/plugin/runtime.ts"

/**
 * What the agent submits to `dev_rover_capture`. OpenCode validates the tool input schema first;
 * this parse is the second line, so a client that skips it still cannot smuggle a non-string answer
 * into `capture`.
 */
describe("the dev_rover_capture input", () => {
  it("trims the title and description and accepts placement answers as strings", () => {
    assert.deepEqual(
      captureInput({ title: " Add an owner ", description: " The invoices lack an owner. ", placement: { assignee: "octocat" } }),
      { title: "Add an owner", description: "The invoices lack an owner.", placement: { assignee: "octocat" } },
    )
  })

  it("keeps an empty placement object so the engine can report a missing required field", () => {
    assert.deepEqual(captureInput({ title: "T", description: "D", placement: {} }), { title: "T", description: "D", placement: {} })
  })

  it("leaves placement out when the tool call has none", () => {
    assert.deepEqual(captureInput({ title: "T", description: "D" }), { title: "T", description: "D" })
  })

  it("rejects a placement that is not an object, or that holds a non-string answer", () => {
    assert.throws(() => captureInput({ title: "T", description: "D", placement: "octocat" }), /placement to be an object/)
    assert.throws(() => captureInput({ title: "T", description: "D", placement: { assignee: 42 } }), /placement\.assignee to be a string/)
  })

  it("still requires a title and a description", () => {
    assert.throws(() => captureInput({ title: " ", description: "D" }), /needs a title and a description/)
  })
})
