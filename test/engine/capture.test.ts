import assert from "node:assert/strict"
import { it } from "node:test"
import { capture, type CaptureQuestion } from "../../src/engine/capture.ts"
import { exploreHarness } from "../support/fakes.ts"

const SPRINT = { key: "sprint", prompt: "Sprint", values: ["Sprint 1", "Sprint 2"] }
const PARENT = { key: "parent", prompt: "Parent issue", pattern: "^[A-Z]+-[0-9]+$" }

/** A scripted native form: one entry per `ask` call, undefined meaning the human dismissed it. */
function scripted(...answers: Array<string[][] | undefined>) {
  const calls: CaptureQuestion[][] = []
  return {
    calls,
    ask: async (questions: CaptureQuestion[]) => {
      calls.push(questions)
      return answers.shift()
    },
  }
}

function fieldDeps(options: Record<string, unknown>, h = exploreHarness()) {
  return { config: h.config, tracker: h.tracker, gate: h.gate, trackerOptions: options, adapter: "fake" }
}

it("approves and creates one unplanned work item in a plan-accepted state", async () => {
  const h = exploreHarness()
  let asked = 0
  const result = await capture({
    ...fieldDeps({}, h),
    ask: async () => {
      asked++
      return [["ignored"]]
    },
  }, "Export invoices as CSV")
  assert.deepEqual(result, { status: "written", id: "NEW-1", url: "https://tracker.test/NEW-1" })
  assert.deepEqual(h.journal, ["gate:capture:yes", "create:NEW-1", "transition:Draft"])
  assert.equal(h.tracker.created[0]!.description, "Export invoices as CSV")
  assert.equal(asked, 0, "no declaration means no question")
  assert.deepEqual(await h.tracker.markers("NEW-1"), [])
})

it("writes nothing when approval is denied", async () => {
  const h = exploreHarness()
  h.gate.answers = [false]
  assert.deepEqual(await capture(fieldDeps({}, h), "Export invoices"), { status: "not-approved" })
  assert.equal(h.tracker.created.length, 0)
})

it("shows one native form, in declaration order, before the gate and lists the answers in the summary", async () => {
  const h = exploreHarness()
  const { calls, ask } = scripted([["Sprint 2"], ["ABC-9"]])

  const result = await capture({ ...fieldDeps({ capture: { fields: [SPRINT, PARENT] } }, h), ask }, "Export invoices as CSV")

  assert.deepEqual(result, { status: "written", id: "NEW-1", url: "https://tracker.test/NEW-1" })
  assert.equal(calls.length, 1, "one form holds every field")
  assert.deepEqual(calls[0]!.map((question) => question.header), ["sprint", "parent"])
  assert.deepEqual(calls[0]![0]!.options.map((option) => option.label), ["Sprint 1", "Sprint 2"])
  assert.deepEqual(calls[0]![1]!.options, [], "a field without values is free text")
  const summary = h.gate.summaries[0]!
  assert.match(summary, /Title: Export invoices as CSV/)
  assert.match(summary, /Description:\nExport invoices as CSV/)
  assert.match(summary, /sprint: Sprint 2/)
  assert.match(summary, /parent: ABC-9/)
  assert.deepEqual(h.tracker.created[0], {
    id: "NEW-1", title: "Export invoices as CSV", description: "Export invoices as CSV", sprint: "Sprint 2", parent: "ABC-9",
  })
})

it("creates nothing when the approval is refused", async () => {
  const h = exploreHarness()
  h.gate.answers = [false]
  const { ask } = scripted([["Sprint 1"], ["ABC-9"]])
  assert.deepEqual(await capture({ ...fieldDeps({ capture: { fields: [SPRINT, PARENT] } }, h), ask }, "Export"), { status: "not-approved" })
  assert.equal(h.tracker.created.length, 0)
})

it("treats a dismissed form as not approved, not as an error", async () => {
  const h = exploreHarness()
  const { ask } = scripted(undefined)
  assert.deepEqual(await capture({ ...fieldDeps({ capture: { fields: [SPRINT, PARENT] } }, h), ask }, "Export"), { status: "not-approved" })
  assert.equal(h.tracker.created.length, 0)
  assert.deepEqual(h.gate.calls, [])
})

it("re-asks only the invalid field, with the reason in the question", async () => {
  const h = exploreHarness()
  const { calls, ask } = scripted([["Sprint 9"], ["ABC-9"]], [["Sprint 1"]])

  const result = await capture({ ...fieldDeps({ capture: { fields: [SPRINT, PARENT] } }, h), ask }, "Export")

  assert.equal(result.status, "written")
  assert.equal(calls.length, 2)
  assert.equal(calls[1]!.length, 1, "only the invalid field is asked again")
  assert.equal(calls[1]![0]!.header, "sprint")
  assert.match(calls[1]![0]!.question, /Sprint 9.*not one of: Sprint 1, Sprint 2/)
  assert.equal(h.tracker.created[0]!.sprint, "Sprint 1")
})

it("re-asks an answer that fails its pattern", async () => {
  const h = exploreHarness()
  const { calls, ask } = scripted([["Sprint 1"], ["nope"]], [["ABC-9"]])

  await capture({ ...fieldDeps({ capture: { fields: [SPRINT, PARENT] } }, h), ask }, "Export")

  assert.equal(calls[1]!.length, 1)
  assert.equal(calls[1]![0]!.header, "parent")
  assert.match(calls[1]![0]!.question, /does not match/)
  assert.equal(h.tracker.created[0]!.parent, "ABC-9")
})

it("re-asks an empty answer for a required field", async () => {
  const h = exploreHarness()
  const { calls, ask } = scripted([[""]], [["octocat"]])
  const assignee = { key: "assignee", prompt: "Assignee", required: true }

  await capture({ ...fieldDeps({ capture: { fields: [assignee] } }, h), ask }, "Export")

  assert.equal(calls.length, 2)
  assert.match(calls[1]![0]!.question, /required/)
  assert.equal(h.tracker.created[0]!.assignee, "octocat")
})

it("leaves an unanswered optional field out of the create call", async () => {
  const h = exploreHarness()
  const { ask } = scripted([["Sprint 1"], [""]])

  await capture({ ...fieldDeps({ capture: { fields: [SPRINT, PARENT] } }, h), ask }, "Export")

  const created = h.tracker.created[0]!
  assert.equal(created.sprint, "Sprint 1")
  assert.equal("parent" in created, false)
})

it("creates nothing when the human dismisses a required field's second question", async () => {
  const h = exploreHarness()
  const { ask } = scripted([["Sprint 9"], ["ABC-9"]], undefined)

  assert.deepEqual(await capture({ ...fieldDeps({ capture: { fields: [SPRINT, PARENT] } }, h), ask }, "Export"), { status: "not-approved" })
  assert.equal(h.tracker.created.length, 0)
})

it("returns the warnings of a creation that already happened, without retrying", async () => {
  const h = exploreHarness()
  h.tracker.createWarnings.push(["sprint not assigned"])
  const { ask } = scripted([["active"]])

  const result = await capture({
    ...fieldDeps({ capture: { fields: [{ key: "sprint", prompt: "Sprint", required: false }] } }, h),
    ask,
  }, "Export")

  assert.deepEqual(result, { status: "written", id: "NEW-1", url: "https://tracker.test/NEW-1", warnings: ["sprint not assigned"] })
  assert.equal(h.tracker.created.length, 1, "a created item is never created again")
})

const INVALID: Array<[string, unknown[], RegExp]> = [
  ["an unknown property", [{ key: "sprint", prompt: "Sprint", label: "x" }], /capture field "sprint".*unknown property "label"/],
  ["a key that is not a lowercase identifier", [{ key: "Sprint", prompt: "Sprint" }], /capture field "Sprint".*lowercase identifier/],
  ["a repeated key", [{ key: "sprint", prompt: "One" }, { key: "sprint", prompt: "Two" }], /capture field "sprint".*repeats/],
  ["a reserved key", [{ key: "title", prompt: "Title" }], /capture field "title".*reserved/],
  ["an empty prompt", [{ key: "sprint", prompt: "  " }], /capture field "sprint".*prompt/],
  ["empty values", [{ key: "sprint", prompt: "Sprint", values: [] }], /capture field "sprint".*values/],
  ["a value that is not a string", [{ key: "sprint", prompt: "Sprint", values: ["one", 2] }], /capture field "sprint".*not a string/],
  ["a repeated value", [{ key: "sprint", prompt: "Sprint", values: ["one", "one"] }], /capture field "sprint".*repeats the value/],
  ["a pattern that is not a regular expression", [{ key: "parent", prompt: "Parent", pattern: "(" }], /capture field "parent".*regular expression/],
  ["a required that is not a boolean", [{ key: "assignee", prompt: "Assignee", required: "yes" }], /capture field "assignee".*boolean/],
  ["a field that is not an object", ["sprint"], /capture field 1.*object/],
]

for (const [what, fields, expected] of INVALID) {
  it(`rejects a declaration with ${what}, naming the field, before anything is created`, async () => {
    const h = exploreHarness()
    await assert.rejects(capture(fieldDeps({ capture: { fields } }, h), "Export"), expected)
    assert.equal(h.tracker.created.length, 0)
    assert.deepEqual(h.gate.calls, [])
  })
}

it("rejects a capture.fields that is not a list", async () => {
  const h = exploreHarness()
  await assert.rejects(capture(fieldDeps({ capture: { fields: "sprint" } }, h), "Export"), /capture\.fields must be a list/)
  assert.equal(h.tracker.created.length, 0)
})

it("takes an explicit title from the capture tool and keeps the description intact", async () => {
  const h = exploreHarness()
  const description = "The plan session mentioned two pages that describe the export, but no usage example."
  assert.deepEqual(await capture(fieldDeps({}, h), description, { title: "Add a usage example to the README" }), {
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
  await capture(fieldDeps({}, h), "A wish from the session.", { title: "x".repeat(130) })
  const title = h.tracker.created[0]!.title
  assert.equal(title.length, 120)
  assert.ok(title.endsWith("..."))
})

it("rejects an explicit title with no text", async () => {
  const h = exploreHarness()
  await assert.rejects(capture(fieldDeps({}, h), "A wish from the session.", { title: "   " }), /capture needs a title/)
  assert.equal(h.tracker.created.length, 0)
})
