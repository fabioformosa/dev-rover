import assert from "node:assert/strict"
import { it } from "node:test"
import { capture, type CaptureQuestion } from "../../src/engine/capture.ts"
import { exploreHarness, testConfig } from "../support/fakes.ts"

const request = "Export invoices as CSV.\nSolo fatture pagate."
const draft = {
  title: "Esportare le fatture in CSV",
  draftNotice: "Bozza: questo lavoro non è ancora stato pianificato.",
  description: "Esportare in CSV solo le fatture pagate.",
}

function fixture(answer: unknown = draft) {
  const config = testConfig((config) => {
    config.tracker.language = "it"
    config.explore.target_state = "blocked"
    config.tracker.states.blocked = "Bozza"
    config.tracker.states.ready = "Backlog"
    config.plan.entry_states = ["blocked", "ready"]
  })
  const h = exploreHarness({ config })
  const deps = {
    ...h.deps,
    trackerOptions: {},
    adapter: "fake",
    async prepare(input: { request: string; language: string }) {
      assert.deepEqual(input, { request, language: "it" })
      h.journal.push("prepare")
      return answer
    },
  }
  return { ...h, deps }
}

it("shows the exact localized draft before writing and moves it from a plan-accepted initial state to the mapped draft state", async () => {
  const h = fixture()
  const result = await capture(h.deps, request)

  assert.deepEqual(result, { status: "written", id: "NEW-1", url: "https://tracker.test/NEW-1" })
  assert.deepEqual(h.journal, ["prepare", "gate:capture:yes", "create:NEW-1", "transition:Bozza"])
  const description = `> ${draft.draftNotice}\n\n${draft.description}`
  assert.deepEqual(h.tracker.created, [{ id: "NEW-1", title: draft.title, description }])
  assert.deepEqual(h.gate.summaries, [`Create one work item\n\nTitle:\n\n\`\`\`\n${draft.title}\n\`\`\`\n\nDescription:\n\`\`\`\n${description}\n\`\`\``])
  assert.equal((await h.tracker.fetch("NEW-1")).status, "Bozza")
  assert.deepEqual(await h.tracker.markers("NEW-1"), [])
})

it("shows the whole description as literal text that its own fences cannot close", async () => {
  const description = "Keep this.\n<!-- hidden from a reader -->\n[link](https://tracker.test/hidden)\n```\nconst code = true\n```"
  const h = fixture({ ...draft, description })

  await capture(h.deps, request)

  const body = `> ${draft.draftNotice}\n\n${description}`
  assert.deepEqual(h.tracker.created, [{ id: "NEW-1", title: draft.title, description: body }])
  assert.deepEqual(h.gate.summaries, [`Create one work item\n\nTitle:\n\n\`\`\`\n${draft.title}\n\`\`\`\n\nDescription:\n\`\`\`\`\n${body}\n\`\`\`\``])
})

it("previews the tracker's normalized description after awaiting it", async () => {
  const h = fixture()
  Object.assign(h.tracker, {
    async normalizeDescription(description: string) {
      h.journal.push("normalize")
      return description.replace(draft.description, "Esporta le fatture pagate.")
    },
  })

  await capture(h.deps, request)

  const description = `> ${draft.draftNotice}\n\nEsporta le fatture pagate.`
  assert.deepEqual(h.journal.slice(0, 3), ["prepare", "normalize", "gate:capture:yes"])
  assert.deepEqual(h.tracker.created, [{ id: "NEW-1", title: draft.title, description }])
  assert.ok(h.gate.summaries[0]?.includes(description))
})

it("does not create a work item when capture approval is denied", async () => {
  const h = fixture()
  h.gate.answers = [false]
  assert.deepEqual(await capture(h.deps, request), { status: "not-approved" })
  assert.deepEqual(h.journal, ["prepare", "gate:capture:no"])
  assert.deepEqual(h.tracker.created, [])
})

it("reports a model failure without asking for approval or creating an item", async () => {
  const h = fixture()
  h.deps.prepare = async () => { throw new Error("model unavailable") }

  await assert.rejects(capture(h.deps, request), /capture.*nothing was created.*model unavailable/i)
  assert.deepEqual(h.gate.calls, [])
  assert.deepEqual(h.tracker.created, [])
})

it("rejects model output that omits the draft notice before asking for approval", async () => {
  const h = fixture({ title: draft.title, description: draft.description })

  await assert.rejects(capture(h.deps, request), /capture.*nothing was created.*draft notice/i)
  assert.deepEqual(h.gate.calls, [])
  assert.deepEqual(h.tracker.created, [])
})

it("rejects a draft notice consisting only of an invisible HTML comment", async () => {
  const h = fixture({ ...draft, draftNotice: `<!-- ${draft.draftNotice} -->` })

  await assert.rejects(capture(h.deps, request), /capture.*nothing was created.*draft notice/i)
  assert.deepEqual(h.gate.calls, [])
  assert.deepEqual(h.tracker.created, [])
})

it("renders the draft notice literally when it contains Markdown syntax", async () => {
  const h = fixture({ ...draft, draftNotice: "Bozza: *non pianificata*." })

  await capture(h.deps, request)

  assert.equal(h.tracker.created[0]?.description, `> Bozza: \\*non pianificata\\*.\n\n${draft.description}`)
})

it("does not transition an item the tracker already created in the mapped target state", async () => {
  const h = fixture()
  h.config.tracker.states.blocked = "Backlog"

  assert.equal((await capture(h.deps, request)).status, "written")
  assert.deepEqual(h.tracker.moves, [])
  assert.equal((await h.tracker.fetch("NEW-1")).status, "Backlog")
})

it("refuses a comment-only draft target before approval or creation", async () => {
  const h = fixture()
  h.config.tracker.states.blocked = null

  await assert.rejects(capture(h.deps, request), /nothing was created.*tracker\.states\.blocked.*comment only/i)
  assert.deepEqual(h.journal, [])
  assert.deepEqual(h.tracker.created, [])
})

it("uses the logical draft target name when its mapping is omitted", async () => {
  const h = fixture()
  delete h.config.tracker.states.blocked

  assert.equal((await capture(h.deps, request)).status, "written")
  assert.equal((await h.tracker.fetch("NEW-1")).status, "blocked")
})

it("checks the current state when the tracker does not return a status on creation", async () => {
  const h = fixture()
  h.config.tracker.states.blocked = "Backlog"
  const create = h.tracker.create.bind(h.tracker)
  h.tracker.create = async (item) => ({ ...await create(item), status: "" })

  assert.equal((await capture(h.deps, request)).status, "written")
  assert.deepEqual(h.tracker.moves, [])
})

it("identifies the created item and warns against repeating capture if the transition fails", async () => {
  const h = fixture()
  h.tracker.transition = async () => { throw new Error("transition denied") }

  await assert.rejects(capture(h.deps, request), /NEW-1.*https:\/\/tracker\.test\/NEW-1.*Do not repeat capture.*transition denied/)
  assert.equal(h.tracker.created.length, 1)
  assert.equal((await h.tracker.fetch("NEW-1")).status, "Backlog")
})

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
  return {
    config: h.config, tracker: h.tracker, gate: h.gate, trackerOptions: options, adapter: "fake",
    async prepare(input: { request: string }) {
      return { title: input.request, draftNotice: "Draft: not yet planned.", description: input.request }
    },
  }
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
  assert.equal(h.tracker.created[0]!.description, "> Draft: not yet planned.\n\nExport invoices as CSV")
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
  assert.match(summary, /Title:\n\n```\nExport invoices as CSV\n```/)
  assert.match(summary, /Description:\n```\n> Draft: not yet planned.\n\nExport invoices as CSV\n```/)
  assert.match(summary, /sprint: Sprint 2/)
  assert.match(summary, /parent: ABC-9/)
  assert.deepEqual(h.tracker.created[0], {
    id: "NEW-1", title: "Export invoices as CSV", description: "> Draft: not yet planned.\n\nExport invoices as CSV", sprint: "Sprint 2", parent: "ABC-9",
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

const MILESTONE = { key: "milestone", prompt: "Milestone", values: ["Go Live", "Release 1.0.0"], default: "Release 1.0.0" }

it("offers a field's default first in the form", async () => {
  const h = exploreHarness()
  const { calls, ask } = scripted([["Release 1.0.0"]])

  await capture({ ...fieldDeps({ capture: { fields: [MILESTONE] } }, h), ask }, "Export")

  assert.deepEqual(calls[0]![0]!.options.map((option) => option.label), ["Release 1.0.0", "Go Live"])
  assert.equal(h.tracker.created[0]!.milestone, "Release 1.0.0")
})

it("uses a field's default when its answer is left empty, and shows it in the approval summary", async () => {
  const h = exploreHarness()
  const { ask } = scripted([[""]])
  const milestone = { key: "milestone", prompt: "Milestone", default: "Release 1.0.0" }

  const result = await capture({ ...fieldDeps({ capture: { fields: [milestone] } }, h), ask }, "Export")

  assert.deepEqual(result, { status: "written", id: "NEW-1", url: "https://tracker.test/NEW-1" })
  assert.equal(h.tracker.created[0]!.milestone, "Release 1.0.0")
  assert.match(h.gate.summaries[0]!, /milestone: Release 1\.0\.0/)
})

it("applies the declared defaults, and names only the fields without one, when this context shows no form", async () => {
  const h = exploreHarness()

  const result = await capture(fieldDeps({ capture: { fields: [MILESTONE, SPRINT] } }, h), "Export")

  assert.deepEqual(result, {
    status: "written", id: "NEW-1", url: "https://tracker.test/NEW-1",
    warnings: ["placement not asked (sprint): this context shows no form; set it in the tracker if it matters"],
  })
  assert.equal(h.tracker.created[0]!.milestone, "Release 1.0.0")
  assert.equal("sprint" in h.tracker.created[0]!, false)
})

it("does not stop for a required field its default answers without a form", async () => {
  const h = exploreHarness()
  const milestone = { key: "milestone", prompt: "Milestone", required: true, default: "Release 1.0.0" }

  assert.equal((await capture(fieldDeps({ capture: { fields: [milestone] } }, h), "Export")).status, "written")
  assert.equal(h.tracker.created[0]!.milestone, "Release 1.0.0")
})

it("creates without the optional placement, and names it, when this context shows no form", async () => {
  const h = exploreHarness()

  const result = await capture(fieldDeps({ capture: { fields: [SPRINT, PARENT] } }, h), "Export")

  assert.deepEqual(result, {
    status: "written", id: "NEW-1", url: "https://tracker.test/NEW-1",
    warnings: ["placement not asked (sprint, parent): this context shows no form; set it in the tracker if it matters"],
  })
  const created = h.tracker.created[0]!
  assert.equal("sprint" in created, false)
  assert.equal("parent" in created, false)
  assert.equal(h.gate.calls.length, 1, "the approval still runs")
})

it("stops, naming the required field, when this context shows no form to ask it", async () => {
  const h = exploreHarness()
  const assignee = { key: "assignee", prompt: "Assignee", required: true }

  await assert.rejects(
    capture(fieldDeps({ capture: { fields: [assignee] } }, h), "Export"),
    /assignee.*required.*no form.*without a description/i,
  )
  assert.equal(h.tracker.created.length, 0)
  assert.deepEqual(h.gate.calls, [])
})

it("creates nothing when the human dismisses a required field's second question", async () => {
  const h = exploreHarness()
  const { ask } = scripted([["Sprint 9"], ["ABC-9"]], undefined)

  assert.deepEqual(await capture({ ...fieldDeps({ capture: { fields: [SPRINT, PARENT] } }, h), ask }, "Export"), { status: "not-approved" })
  assert.equal(h.tracker.created.length, 0)
})

it("writes the placement the agent asked, under each declared key, and lists it in the summary", async () => {
  const h = exploreHarness()

  const result = await capture({
    ...fieldDeps({ capture: { fields: [SPRINT, PARENT] } }, h),
    placement: { sprint: "Sprint 2", parent: "ABC-9" },
  }, "Export invoices as CSV")

  assert.deepEqual(result, { status: "written", id: "NEW-1", url: "https://tracker.test/NEW-1" })
  assert.deepEqual(h.tracker.created[0], {
    id: "NEW-1", title: "Export invoices as CSV", description: "> Draft: not yet planned.\n\nExport invoices as CSV", sprint: "Sprint 2", parent: "ABC-9",
  })
  assert.match(h.gate.summaries[0]!, /sprint: Sprint 2/)
  assert.match(h.gate.summaries[0]!, /parent: ABC-9/)
})

it("applies a declared default to an empty or missing placement answer", async () => {
  const h = exploreHarness()

  const result = await capture({
    ...fieldDeps({ capture: { fields: [MILESTONE, SPRINT] } }, h),
    placement: { milestone: "  " },
  }, "Export")

  assert.deepEqual(result, {
    status: "written", id: "NEW-1", url: "https://tracker.test/NEW-1",
    warnings: ["placement not asked (sprint): this context shows no form; set it in the tracker if it matters"],
  })
  assert.equal(h.tracker.created[0]!.milestone, "Release 1.0.0")
  assert.equal("sprint" in h.tracker.created[0]!, false)
  assert.match(h.gate.summaries[0]!, /milestone: Release 1\.0\.0/)
})

it("refuses a placement key the tracker does not declare, before the gate", async () => {
  const h = exploreHarness()

  await assert.rejects(
    capture({ ...fieldDeps({ capture: { fields: [SPRINT] } }, h), placement: { assignee: "octocat" } }, "Export"),
    /assignee.*does not declare/,
  )
  assert.equal(h.tracker.created.length, 0)
  assert.deepEqual(h.gate.calls, [])
})

it("refuses a missing required placement field and asks the agent to ask it again", async () => {
  const h = exploreHarness()
  const assignee = { key: "assignee", prompt: "Assignee", required: true }

  await assert.rejects(
    capture({ ...fieldDeps({ capture: { fields: [assignee] } }, h), placement: {} }, "Export"),
    /assignee.*required.*question tool.*same turn/i,
  )
  assert.equal(h.tracker.created.length, 0)
  assert.deepEqual(h.gate.calls, [])
})

it("refuses a placement value outside its declared values, naming the field", async () => {
  const h = exploreHarness()

  await assert.rejects(
    capture({ ...fieldDeps({ capture: { fields: [SPRINT] } }, h), placement: { sprint: "Sprint 9" } }, "Export"),
    /sprint.*not one of: Sprint 1, Sprint 2.*question tool/i,
  )
  assert.equal(h.tracker.created.length, 0)
  assert.deepEqual(h.gate.calls, [])
})

it("refuses a placement value that fails its declared pattern, naming the field", async () => {
  const h = exploreHarness()

  await assert.rejects(
    capture({ ...fieldDeps({ capture: { fields: [PARENT] } }, h), placement: { parent: "nope" } }, "Export"),
    /parent.*does not match.*question tool/i,
  )
  assert.equal(h.tracker.created.length, 0)
  assert.deepEqual(h.gate.calls, [])
})

it("does not read an inherited property for a declared key the placement leaves out", async () => {
  const h = exploreHarness()
  const ctor = { key: "constructor", prompt: "Constructor", required: true }

  await assert.rejects(
    capture({ ...fieldDeps({ capture: { fields: [ctor] } }, h), placement: {} }, "Export"),
    /constructor.*required.*question tool/i,
  )
  assert.equal(h.tracker.created.length, 0)
  assert.deepEqual(h.gate.calls, [])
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
  ["a default that is not a string", [{ key: "sprint", prompt: "Sprint", default: 2 }], /capture field "sprint".*default.*not a string/],
  ["an empty default", [{ key: "sprint", prompt: "Sprint", default: "  " }], /capture field "sprint".*empty default/],
  ["a default outside its values", [{ key: "sprint", prompt: "Sprint", values: ["Sprint 1"], default: "Sprint 2" }], /capture field "sprint".*default.*not one of/],
  ["a default that fails its pattern", [{ key: "parent", prompt: "Parent", pattern: "^[A-Z]+-[0-9]+$", default: "nope" }], /capture field "parent".*default.*format/],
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
  assert.ok(h.gate.summaries[0]!.includes("Add a usage example to the README"), h.gate.summaries[0]!)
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
