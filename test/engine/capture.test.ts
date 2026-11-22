import assert from "node:assert/strict"
import { it } from "node:test"
import { capture } from "../../src/engine/capture.ts"
import { exploreHarness } from "../support/fakes.ts"

it("approves and creates one unplanned work item in a plan-accepted state", async () => {
  const h = exploreHarness()
  const result = await capture(h.deps, "Export invoices as CSV")
  assert.deepEqual(result, { status: "written", id: "NEW-1", url: "https://tracker.test/NEW-1" })
  assert.deepEqual(h.journal, ["gate:capture:yes", "create:NEW-1", "transition:Draft"])
  assert.equal(h.tracker.created[0]!.description, "Export invoices as CSV")
  assert.deepEqual(await h.tracker.markers("NEW-1"), [])
})

it("writes nothing when approval is denied", async () => {
  const h = exploreHarness()
  h.gate.answers = [false]
  assert.deepEqual(await capture(h.deps, "Export invoices"), { status: "not-approved" })
  assert.equal(h.tracker.created.length, 0)
})
