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

it("takes an explicit title from the capture tool and keeps the description intact", async () => {
  const h = exploreHarness()
  const description = "The plan session mentioned two pages that describe the export, but no usage example."
  assert.deepEqual(await capture(h.deps, description, { title: "Add a usage example to the README" }), {
    status: "written", id: "NEW-1", url: "https://tracker.test/NEW-1",
  })
  assert.deepEqual(h.journal, ["gate:capture:yes", "create:NEW-1", "transition:Draft"])
  assert.equal(h.tracker.created[0]!.title, "Add a usage example to the README")
  assert.equal(h.tracker.created[0]!.description, description)
  assert.match(h.gate.summaries[0]!, /Title: Add a usage example to the README/)
  assert.ok(h.gate.summaries[0]!.includes(description), "the gate shows the exact description")
  assert.deepEqual(await h.tracker.markers("NEW-1"), [])
})

it("caps an explicit title at 120 characters like the first line of a typed capture", async () => {
  const h = exploreHarness()
  await capture(h.deps, "A wish from the session.", { title: "x".repeat(130) })
  const title = h.tracker.created[0]!.title
  assert.equal(title.length, 120)
  assert.ok(title.endsWith("..."))
})

it("rejects an explicit title with no text", async () => {
  const h = exploreHarness()
  await assert.rejects(capture(h.deps, "A wish from the session.", { title: "   " }), /capture needs a title/)
  assert.equal(h.tracker.created.length, 0)
})
