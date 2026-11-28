import assert from "node:assert/strict"
import { it } from "node:test"
import { capture } from "../../src/engine/capture.ts"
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

it("writes nothing when approval is denied", async () => {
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
