import assert from "node:assert/strict"
import { describe, it } from "node:test"
import { captureInput } from "../../src/plugin/runtime.ts"

/**
 * What the agent submits to `dev_rover_capture`. OpenCode validates the tool input schema first;
 * this parse is the second line, so a client that skips it still cannot smuggle an empty value
 * into `capture`.
 */
describe("the dev_rover_capture input", () => {
  it("trims the title and description, keeps only those two fields and drops placement", () => {
    const parsed = captureInput({ title: " Add an owner ", description: " The invoices lack an owner. ", placement: { assignee: "octocat" } })
    assert.deepEqual(parsed, { title: "Add an owner", description: "The invoices lack an owner." })
    assert.equal("placement" in parsed, false)
  })

  it("ignores a placement that is not an object instead of rejecting it", () => {
    const parsed = captureInput({ title: "T", description: "D", placement: "octocat" })
    assert.deepEqual(parsed, { title: "T", description: "D" })
    assert.equal("placement" in parsed, false)
  })

  it("keeps an empty placement object out of the capture input", () => {
    const parsed = captureInput({ title: "T", description: "D", placement: {} })
    assert.deepEqual(parsed, { title: "T", description: "D" })
    assert.equal("placement" in parsed, false)
  })

  it("requires a title and a description", () => {
    assert.throws(() => captureInput({ title: " ", description: "D" }), /needs a title and a description/)
    assert.throws(() => captureInput({ title: "T", description: "" }), /needs a title and a description/)
  })
})
