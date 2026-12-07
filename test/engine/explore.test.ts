import assert from "node:assert/strict"
import { describe, it } from "node:test"
import { ExploreRefusedError, startExplore, submitExplore } from "../../src/engine/explore.ts"
import { startPlan } from "../../src/engine/plan.ts"
import { exploreHarness, FakeTracker, MemoryStore, planHarness, testConfig, testTask } from "../support/fakes.ts"

const container = {
  title: "Invoice exports",
  sections: {
    Summary: "Accountants need invoices outside the application.",
    Objective: "Accountants export the invoices of a period in the formats their tools read.",
    Decisions: "Exports run on the server; the file is streamed.",
    "Out of scope": "- PDF export: no tool needs it yet",
  },
}

const item = (key: string, title: string, blocks?: string[]) => ({
  key,
  type: "Story",
  title,
  sections: { Summary: `${title}, end to end.`, Scope: "The invoice list page and its endpoint." },
  ...(blocks ? { blocks } : {}),
})

describe("explore — from an idea", () => {
  it("echoes the idea with the templates and the type of a new container, writing nothing", async () => {
    const h = exploreHarness()

    const brief = await startExplore(h.deps, { kind: "idea", idea: "Invoice exports" })

    assert.equal(brief.containerType, "epic")
    assert.equal(brief.targetState, "Draft")
    assert.equal(brief.templates.container.name, "builtin:initiative")
    assert.equal(brief.templates.item.name, "builtin:draft")
    assert.deepEqual(h.journal, [])
  })

  it("writes a container, its work items and their order, then records the exploration", async () => {
    const h = exploreHarness()
    await startExplore(h.deps, { kind: "idea", idea: "Invoice exports" })

    const outcome = await submitExplore(h.deps, {
      outcome: "split",
      container,
      items: [item("csv", "Export as CSV", ["xlsx"]), item("xlsx", "Export as XLSX")],
    })

    assert.deepEqual(outcome, { status: "written", discarded: false, root: "NEW-1", items: [{ key: "csv", id: "NEW-2" }, { key: "xlsx", id: "NEW-3" }] })
    assert.deepEqual(h.journal, [
      "gate:explore:yes", "create:NEW-1", "create:NEW-2", "create:NEW-3", "link:NEW-2>NEW-3",
      "transition:Draft", "transition:Draft", "comment:Explored",
    ])
    assert.deepEqual(h.tracker.created.map((c) => [c.type, c.parent]), [["epic", undefined], ["Story", "NEW-1"], ["Story", "NEW-1"]])
    assert.deepEqual(h.tracker.items.get("NEW-3")!.blockedBy, ["NEW-2"])
    const record = h.tracker.comments[0]!
    assert.equal(record.id, "NEW-1")
    assert.match(record.body, /- NEW-2 Export as CSV — blocks NEW-3\n- NEW-3 Export as XLSX/)
    assert.match(record.body, /each in a new session, in dependency order/)
  })

  it("creates a single work item when the idea fits one", async () => {
    const h = exploreHarness()
    await startExplore(h.deps, { kind: "idea" })

    const outcome = await submitExplore(h.deps, { outcome: "single", items: [item("csv", "Export as CSV")] })

    assert.deepEqual(outcome, { status: "written", discarded: false, items: [{ key: "csv", id: "NEW-1" }] })
    assert.deepEqual(h.journal, ["gate:explore:yes", "create:NEW-1", "transition:Draft", "comment:Explored"])
    assert.match(h.tracker.comments[0]!.body, /\/dev-rover plan NEW-1` in a new session/)
  })

  it("writes the container and its items in HTML when the tracker writes HTML descriptions", async () => {
    const tracker = new FakeTracker([], [], { planned: false, descriptionFormat: "html" })
    const h = exploreHarness({ tracker })
    const brief = await startExplore(h.deps, { kind: "idea", idea: "Invoice exports" })

    const outcome = await submitExplore(h.deps, {
      outcome: "single",
      items: [{
        key: "csv",
        type: "Story",
        title: "Export as CSV",
        sections: { Summary: "<p>Accountants export invoices as CSV.</p>", Scope: "<p>The invoice list page.</p>" },
      }],
    })

    assert.equal(brief.descriptionFormat, "html")
    assert.equal(outcome.status, "written")
    assert.match(h.tracker.created[0]!.description, /^<h2>Summary<\/h2>\n\n<p>Accountants export invoices as CSV\.<\/p>/)
  })

  it("drops an idea without writing anything", async () => {
    const h = exploreHarness()
    await startExplore(h.deps, { kind: "idea", idea: "PDF export" })

    const outcome = await submitExplore(h.deps, { outcome: "discard", note: "No tool reads PDF invoices.", items: [] })

    assert.deepEqual(outcome, { status: "written", discarded: true, items: [] })
    assert.deepEqual(h.journal, ["gate:explore:yes"])
  })

  it("writes nothing when the human does not approve", async () => {
    const h = exploreHarness()
    h.gate.answers = [false]
    await startExplore(h.deps, { kind: "idea" })

    assert.deepEqual(await submitExplore(h.deps, { outcome: "split", container, items: [item("csv", "Export as CSV")] }), { status: "not-approved" })
    assert.deepEqual(h.tracker.created, [])
  })
})

describe("explore — from a work item", () => {
  it("records that a work item stays whole, and points to plan", async () => {
    const h = exploreHarness({ task: testTask({ status: "Draft" }) })
    await startExplore(h.deps, { kind: "work-item", id: "ABC-1" })

    await submitExplore(h.deps, { outcome: "single", note: "One endpoint and one button.", items: [] })

    assert.deepEqual(h.journal, ["gate:explore:yes", "comment:Explored"])
    assert.match(h.tracker.comments[0]!.body, /One endpoint and one button[\s\S]*\/dev-rover plan ABC-1/)
  })

  it("splits a work item too large for one run, reusing it as one of the slices", async () => {
    const h = exploreHarness({ task: testTask({ type: "Story", status: "Draft" }) })
    await startExplore(h.deps, { kind: "work-item", id: "ABC-1" })

    const outcome = await submitExplore(h.deps, {
      outcome: "split",
      container,
      items: [item("source", "Export as CSV", ["xlsx"]), item("xlsx", "Export as XLSX")],
    })

    assert.deepEqual(outcome.status === "written" && outcome.items, [{ key: "source", id: "ABC-1" }, { key: "xlsx", id: "NEW-2" }])
    assert.equal(h.tracker.items.get("ABC-1")!.parent, "NEW-1")
    assert.deepEqual(h.tracker.links, [["ABC-1", "NEW-2"]])
    assert.deepEqual(h.tracker.moves, [{ id: "NEW-2", state: "Draft" }])
  })

  it("adds work items to an existing container, ordered after the ones it holds", async () => {
    const epic = testTask({ id: "EPIC-1", type: "Epic", title: "Invoice exports", status: "Draft" })
    const csv = testTask({ id: "ABC-1", parent: "EPIC-1", status: "Ready" })
    const h = exploreHarness({ tasks: [epic, csv] })
    const brief = await startExplore(h.deps, { kind: "work-item", id: "EPIC-1" })
    assert.deepEqual(brief.children, [{ id: "ABC-1", title: "Export invoices as CSV", status: "Ready" }])

    const outcome = await submitExplore(h.deps, { outcome: "split", items: [item("xlsx", "Export as XLSX")] })

    assert.equal(outcome.status === "written" && outcome.root, "EPIC-1")
    assert.equal(h.tracker.items.get("NEW-1")!.parent, "EPIC-1")
    assert.deepEqual(h.tracker.updates, [])
  })

  it("still offers an empty container-typed work item as the container to explore", async () => {
    const h = exploreHarness({ task: testTask({ id: "EPIC-1", type: "Epic", status: "Draft" }) })
    const brief = await startExplore(h.deps, { kind: "work-item", id: "EPIC-1" })
    assert.deepEqual(brief.children, [])

    const outcome = await submitExplore(h.deps, { outcome: "split", items: [item("csv", "Export as CSV")] })

    assert.equal(outcome.status === "written" && outcome.root, "EPIC-1")
    assert.equal(h.tracker.items.get("NEW-1")!.parent, "EPIC-1")
  })

  it("refuses while a run on the work item is active", async () => {
    const tracker = new FakeTracker(testTask(), [], { planned: true })
    tracker.log.get("ABC-1")!.push({ marker: "Started", body: "", data: { v: 1, seq: 1, status: "active", step: "dev", policy: {} } })
    const h = exploreHarness({ tracker })

    await assert.rejects(startExplore(h.deps, { kind: "work-item", id: "ABC-1" }), ExploreRefusedError)
  })
})

describe("explore — validation", () => {
  async function rejected(draft: unknown, options: Parameters<typeof exploreHarness>[0] = {}) {
    const h = exploreHarness(options)
    await startExplore(h.deps, options.task ? { kind: "work-item", id: options.task.id } : { kind: "idea" })
    const outcome = await submitExplore(h.deps, draft)
    assert.equal(outcome.status, "rejected")
    assert.deepEqual(h.journal, [])
    return outcome.status === "rejected" ? outcome.problems.join("\n") : ""
  }

  it("checks every work item and the container against their templates", async () => {
    const problems = await rejected({ outcome: "split", container: { title: "X", sections: { Summary: "x" } }, items: [{ key: "a", title: "A", sections: { Summary: "TBD" } }] })

    assert.match(problems, /container: section "Objective" is missing/)
    assert.match(problems, /item "a": section "Summary" still has a placeholder/)
    assert.match(problems, /item "a": section "Scope" is missing/)
  })

  it("rejects cycles, unknown keys and self-blocking", async () => {
    assert.match(await rejected({ outcome: "split", container, items: [item("a", "A", ["b"]), item("b", "B", ["a"])] }), /cycle: a → b → a/)
    assert.match(await rejected({ outcome: "split", container, items: [item("a", "A", ["zz"])] }), /unknown keys in "blocks": zz/)
    assert.match(await rejected({ outcome: "split", container, items: [item("a", "A", ["a"])] }), /cannot block itself/)
  })

  it("requires a container to split and a reason to drop", async () => {
    assert.match(await rejected({ outcome: "split", items: [item("a", "A")] }), /needs a container/)
    assert.match(await rejected({ outcome: "discard", items: [] }), /"note" must say why/)
  })

  it("does not let a work item be a container, nor a container type be a slice", async () => {
    assert.match(await rejected({ outcome: "split", container: { ...container, type: "Story" }, items: [item("a", "A")] }), /container type "Story" is not one of: epic/)
    assert.match(await rejected({ outcome: "split", container, items: [{ ...item("a", "A"), type: "Epic" }] }), /a Epic holds work items/)
  })

  it("keeps an idea that fits one work item to exactly one item", async () => {
    assert.match(await rejected({ outcome: "single", items: [item("a", "A"), item("b", "B")] }), /exactly one item/)
  })
})

describe("explore — retries and sessions", () => {
  it("does not duplicate work items when a retry follows a failure", async () => {
    const h = exploreHarness()
    const create = h.tracker.create.bind(h.tracker)
    let calls = 0
    h.tracker.create = async (input) => {
      if (++calls === 3) throw new Error("tracker unavailable")
      return create(input)
    }
    await startExplore(h.deps, { kind: "idea" })
    const draft = { outcome: "split", container, items: [item("csv", "Export as CSV"), item("xlsx", "Export as XLSX")] }
    await assert.rejects(submitExplore(h.deps, draft), /tracker unavailable/)

    const outcome = await submitExplore(h.deps, draft)

    assert.deepEqual(outcome.status === "written" && outcome.items.map((i) => i.id), ["NEW-2", "NEW-3"])
    assert.equal(h.tracker.created.length, 3)
  })

  it("leaves planning to a new session, where the plan reads the container", async () => {
    const store = new MemoryStore()
    const h = exploreHarness({ store, sessionId: "ses_1" })
    await startExplore(h.deps, { kind: "idea" })
    await submitExplore(h.deps, { outcome: "split", container, items: [item("csv", "Export as CSV")] })

    await assert.rejects(startPlan(planHarness({ store, tracker: h.tracker, sessionId: "ses_1" }).deps, "NEW-2"), /this session hosts an explore: start the plan in a new session/)
    const brief = await startPlan(planHarness({ store, tracker: h.tracker, sessionId: "ses_2" }).deps, "NEW-2")
    assert.match(brief.parent!.task.description, /Exports run on the server/)
    await assert.rejects(startPlan(planHarness({ store, tracker: h.tracker, sessionId: "ses_3" }).deps, "NEW-1"), /\/dev-rover explore NEW-1/)
  })

  it("needs container types in the configuration to split", async () => {
    const h = exploreHarness({ config: testConfig((c) => { c.tracker.hierarchy.container_types = [] }) })
    await startExplore(h.deps, { kind: "idea" })

    const outcome = await submitExplore(h.deps, { outcome: "split", container, items: [item("a", "A")] })

    assert.ok(outcome.status === "rejected" && outcome.problems.some((p) => /no container types/.test(p)))
  })
})
