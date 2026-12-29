import assert from "node:assert/strict"
import { describe, it } from "node:test"
import type { RunState } from "../../src/engine/types.ts"
import {
  batchActivate, batchComplete, batchNextChild, batchPlanned, batchStopped,
  newAutoPlanBatch, planContainerAuto, renderAutoPlanBatchOpening, renderAutoPlanBatchReport,
} from "../../src/engine/plan-container.ts"
import { FakeTracker, MemoryStore, planHarness, testConfig, testTask } from "../support/fakes.ts"

function containerHarness(tasks: ReturnType<typeof testTask>[], edit: (tracker: FakeTracker, store: MemoryStore, config: ReturnType<typeof testConfig>) => void = () => {}) {
  const config = testConfig()
  const epic = testTask({ id: "EPIC", type: "Epic", title: "Invoices", status: "Draft" })
  const tracker = new FakeTracker([epic, ...tasks], [], { planned: false })
  const store = new MemoryStore()
  edit(tracker, store, config)
  const h = planHarness({ tracker, config, store })
  return { h, tracker, store, config }
}

function activeState(taskId: string): RunState {
  return { taskId, status: "active" } as RunState
}

describe("plan container — direct children preflight", () => {
  it("classifies each direct child with the precedence finished, nested container, planned, active run, entry state", async () => {
    // Every condition overlaps the later ones it precedes: finished is also nested and planned;
    // nested is also planned; planned also has an active run; active is also outside entry states.
    const { h } = containerHarness([
      testTask({ id: "FINISHED", parent: "EPIC", status: "Done", type: "Epic" }),
      testTask({ id: "NESTED", parent: "EPIC", status: "Draft", type: "Epic" }),
      testTask({ id: "PLANNED", parent: "EPIC", status: "Draft" }),
      testTask({ id: "ACTIVE", parent: "EPIC", status: "Backlog" }),
      testTask({ id: "OUTSIDE", parent: "EPIC", status: "Backlog" }),
      testTask({ id: "ELIGIBLE", parent: "EPIC", status: "Draft" }),
    ], (tracker, store) => {
      tracker.log.set("FINISHED", [{ marker: "Planned", body: "planned" }])
      tracker.items.set("DEEP", testTask({ id: "DEEP", parent: "NESTED", status: "Draft" }))
      tracker.log.set("NESTED", [{ marker: "Planned", body: "**[dev-rover] Planned**" }])
      tracker.log.set("PLANNED", [{ marker: "Planned", body: "**[dev-rover] Planned**" }])
      store.states.set("PLANNED", activeState("PLANNED"))
      store.states.set("ACTIVE", activeState("ACTIVE"))
    })

    const result = await planContainerAuto(h.deps, "EPIC")

    assert.equal(result.kind, "container")
    assert.ok(result.kind === "container")
    assert.deepEqual(result.eligible.map((task) => task.id), ["ELIGIBLE"])
    assert.deepEqual(result.skipped, [
      { id: "FINISHED", reason: "already finished" },
      { id: "NESTED", reason: "it is a container itself" },
      { id: "PLANNED", reason: "already planned (has a [dev-rover] Planned comment)" },
      { id: "ACTIVE", reason: 'a run on ACTIVE is active: stop it with /dev-rover stop ACTIVE before planning it again' },
      { id: "OUTSIDE", reason: 'OUTSIDE is in "Backlog"; a plan starts only from: Draft, Ready, In Progress, blocked' },
    ])
    assert.ok(!JSON.stringify(result).includes("DEEP"), "a nested container's children are never traversed")
  })

  it("treats a container-typed child holding no children as an ordinary eligible work item", async () => {
    const { h } = containerHarness([
      testTask({ id: "EMPTY", parent: "EPIC", status: "Draft", type: "Epic" }),
    ])

    const result = await planContainerAuto(h.deps, "EPIC")

    assert.ok(result.kind === "container")
    assert.deepEqual(result.eligible.map((task) => task.id), ["EMPTY"])
    assert.deepEqual(result.skipped, [])
  })

  it("orders eligible children by their blocks links and appends a cycle in tracker order", async () => {
    const { h } = containerHarness([
      testTask({ id: "C", parent: "EPIC", status: "Draft", blockedBy: ["A", "B"] }),
      testTask({ id: "B", parent: "EPIC", status: "Draft" }),
      testTask({ id: "A", parent: "EPIC", status: "Draft" }),
      testTask({ id: "X", parent: "EPIC", status: "Draft", blockedBy: ["Y"] }),
      testTask({ id: "Y", parent: "EPIC", status: "Draft", blockedBy: ["X"] }),
    ])

    const result = await planContainerAuto(h.deps, "EPIC")

    assert.ok(result.kind === "container")
    assert.deepEqual(result.eligible.map((task) => task.id), ["B", "A", "C", "X", "Y"], "blockers precede C; the cycle falls back to tracker order")
  })

  it("returns single for a container-type item with no children and for a non-container item", async () => {
    const { h } = containerHarness([])
    assert.deepEqual(await planContainerAuto(h.deps, "EPIC"), { kind: "single" })

    const plain = planHarness({ task: testTask({ id: "ABC-1", status: "Draft" }) })
    assert.deepEqual(await planContainerAuto(plain.deps, "ABC-1"), { kind: "single" })
  })

  it("refuses an active run on the target container before reading its children", async () => {
    const { h, tracker } = containerHarness([
      testTask({ id: "A", parent: "EPIC", status: "Draft" }),
    ], (tracker, store) => {
      store.states.set("EPIC", activeState("EPIC"))
    })
    let childrenRead = false
    const children = tracker.children.bind(tracker)
    tracker.children = async (id: string) => {
      childrenRead = true
      return children(id)
    }

    await assert.rejects(planContainerAuto(h.deps, "EPIC"), /a run on EPIC is active/)
    assert.equal(childrenRead, false, "container handling runs only after the active-run refusal")
    assert.deepEqual(h.journal, [], "the preflight writes nothing")
  })

  it("propagates a preflight read failure without writing anything", async () => {
    const { h, tracker } = containerHarness([
      testTask({ id: "A", parent: "EPIC", status: "Draft" }),
    ])
    tracker.markers = async () => { throw new Error("tracker read failed") }

    await assert.rejects(planContainerAuto(h.deps, "EPIC"), /tracker read failed/)
    assert.deepEqual(h.journal, [], "the preflight writes nothing")
  })
})

describe("plan container — batch records and notices", () => {
  const opening = () => newAutoPlanBatch({
    containerId: "EPIC",
    planSessionId: "ses_plan",
    eligible: [{ id: "A", title: "Export" }, { id: "B", title: "Import" }],
    skipped: [{ id: "C", reason: "already finished" }],
    now: "2026-01-01T00:00:00.000Z",
  })

  it("renders the opening list in dependency order with every skipped child and its reason", () => {
    const text = renderAutoPlanBatchOpening(opening())

    assert.match(text, /dev-rover▸ automatic plan batch - EPIC · opening/)
    assert.match(text, /Eligible sub-issues \(dependency order\):\n- A · Export\n- B · Import/)
    assert.match(text, /Skipped:\n- C: already finished/)
  })

  it("renders the final report grouping planned, stopped, not started and skipped children", () => {
    let batch = opening()
    batch = batchActivate(batch, "A", "2026-01-01T00:00:01.000Z")
    batch = batchPlanned(batch, "A", "2026-01-01T00:00:02.000Z")
    assert.deepEqual(batchNextChild(batch), { id: "B", title: "Import" })
    batch = batchActivate(batch, "B", "2026-01-01T00:00:03.000Z")
    batch = batchStopped(batch, "B", "the approval gate was declined", "2026-01-01T00:00:04.000Z")

    const text = renderAutoPlanBatchReport(batch)

    assert.match(text, /dev-rover▸ automatic plan batch - EPIC · report/)
    assert.match(text, /Planned:\n- A · Export/)
    assert.match(text, /Stopped:\n- B: the approval gate was declined/)
    assert.match(text, /Not started:\nnone/)
    assert.match(text, /Skipped:\n- C: already finished/)
  })

  it("lists every remaining eligible child as not started after a stop and marks the batch complete", () => {
    let batch = opening()
    batch = {
      ...batch,
      eligible: [...batch.eligible, { id: "D", title: "Report" }],
    }
    batch = batchActivate(batch, "A", "2026-01-01T00:00:01.000Z")
    batch = batchPlanned(batch, "A", "2026-01-01T00:00:02.000Z")
    batch = batchActivate(batch, "B", "2026-01-01T00:00:03.000Z")
    batch = batchStopped(batch, "B", "dialogue failed", "2026-01-01T00:00:04.000Z")

    assert.equal(batch.status, "complete")
    assert.deepEqual(batch.notStarted, [{ id: "D", reason: "not started after a stop" }])
    assert.match(renderAutoPlanBatchReport(batch), /Not started:\n- D: not started after a stop/)
    assert.equal(batchNextChild(batch), undefined)

    const complete = batchComplete(opening(), "2026-01-01T00:00:05.000Z")
    assert.equal(complete.status, "complete")
    assert.equal(complete.current, undefined)
  })
})
