import assert from "node:assert/strict"
import { describe, it } from "node:test"
import { captureInput } from "../../src/plugin/runtime.ts"

/**
 * What the agent submits to `dev_rover_capture`. OpenCode validates the tool input schema first;
 * this parse is the second line, so a client that skips it still cannot smuggle an empty value
 * into `capture`.
 */
describe("the dev_rover_capture input", () => {
  it("trims the title and description and keeps only those two fields", () => {
    assert.deepEqual(
      captureInput({ title: " Add an owner ", description: " The invoices lack an owner. ", ignored: { assignee: "octocat" } }),
      { title: "Add an owner", description: "The invoices lack an owner." },
    )
  })

  it("requires a title and a description", () => {
    assert.throws(() => captureInput({ title: " ", description: "D" }), /needs a title and a description/)
    assert.throws(() => captureInput({ title: "T", description: "" }), /needs a title and a description/)
  })
})
