import assert from "node:assert/strict"
import { describe, it } from "node:test"
import { planContainer, runContainer, type ContainerEvent } from "../../src/engine/container.ts"
import type { WorkerInput } from "../../src/engine/types.ts"
import { done, FakeTracker, findings, harness, mustFix, testConfig, testTask } from "../support/fakes.ts"

/** An epic with A and B independent, and C blocked by both. */
function epic(parallel: number, edit: (tracker: FakeTracker) => void = () => {}, config = testConfig((c) => { c.run.parallel.work_items = parallel })) {
  const tracker = new FakeTracker([
    testTask({ id: "EPIC", type: "Epic", title: "Invoices" }),
    testTask({ id: "A", parent: "EPIC", title: "Export" }),
    testTask({ id: "B", parent: "EPIC", title: "Import" }),
    testTask({ id: "C", parent: "EPIC", title: "Report", blockedBy: ["A", "B"] }),
  ], [])
  edit(tracker)
  const h = harness({ tracker, config })
  let inFlight = 0
  const overlap: string[] = []
  const developing: string[] = []
  h.worker.run = async (input: WorkerInput) => {
    h.worker.calls.push(structuredClone({ ...input, ledger: undefined }))
    if (input.role !== "dev") return input.role === "coordinator" || input.role.startsWith("reviewer") ? { status: "DONE", summary: "ok", verdict: "GO", findings: [] } : done()
    inFlight++
    developing.push(input.brief.task.id)
    if (inFlight > 1) overlap.push(input.brief.task.id)
    await new Promise((resolve) => setTimeout(resolve, 10))
    inFlight--
    return done()
  }
  const events: ContainerEvent[] = []
  const deps = { config: h.config, tracker, store: h.store, depsFor: () => h.deps, observe: (e: ContainerEvent) => events.push(e) }
  return { h, tracker, deps, events, overlap, developing }
}

describe("container — work items in parallel", () => {
  it("plans the planned children in an order of their blocks", async () => {
    const { deps } = epic(1, (t) => {
      t.items.set("D", testTask({ id: "D", parent: "EPIC", title: "Not planned" }))
      t.items.set("E", { ...testTask({ id: "E", parent: "EPIC" }), status: "Done" })
    })

    const plan = await planContainer(deps, "EPIC")

    assert.deepEqual(plan.runnable.map((r) => r.task.id), ["A", "B", "C"])
    assert.deepEqual(plan.done, ["E"])
    assert.deepEqual(plan.skipped, [{ id: "D", reason: `not planned (no "[dev-rover] Planned" comment): /dev-rover plan D` }])
    await assert.rejects(planContainer(deps, "A"), /A is not a container/)
  })

  it("develops independent work items together, and the blocked one after them", async () => {
    const { deps, tracker, overlap, developing } = epic(2)

    const outcome = await runContainer(deps, await planContainer(deps, "EPIC"))

    assert.deepEqual(outcome.done.toSorted((a, b) => a.localeCompare(b)), ["A", "B", "C"])
    assert.deepEqual(overlap, ["B"], "B starts while A is developed")
    assert.equal(developing.at(-1), "C")
    for (const id of ["A", "B", "C"]) assert.equal((await tracker.fetch(id)).status, "Done")
  })

  it("goes one at a time with parallel 1", async () => {
    const { deps, overlap, developing } = epic(1)

    await runContainer(deps, await planContainer(deps, "EPIC"))

    assert.deepEqual(overlap, [])
    assert.deepEqual(developing, ["A", "B", "C"])
  })

  it("starts nothing new after a stop, lets the running ones finish, and says what is left", async () => {
    const { deps, h, events } = epic(2)
    const reviews: Record<string, number> = {}
    h.worker.run = async (input: WorkerInput) => {
      if (input.role === "coordinator") {
        reviews[input.brief.task.id] = (reviews[input.brief.task.id] ?? 0) + 1
        return input.brief.task.id === "A" ? findings(mustFix("broken")) : { status: "DONE", summary: "ok", verdict: "GO", findings: [] }
      }
      return input.role.startsWith("reviewer") ? { status: "DONE", summary: "ok", verdict: "GO", findings: [] } : done()
    }

    const outcome = await runContainer(deps, await planContainer(deps, "EPIC"))

    assert.deepEqual(outcome.done, ["B"])
    assert.equal(outcome.stopped[0]!.id, "A")
    assert.deepEqual(outcome.left, [{ id: "C", reason: "not started after a stop" }])
    assert.ok(events.some((e) => e.type === "left"))
  })

  it("resumes a stopped work item instead of starting it again", async () => {
    const { deps, h } = epic(1)
    h.worker.run = async (input: WorkerInput) => {
      if (input.role === "coordinator" && input.brief.task.id === "A") return findings(mustFix("x"))
      if (input.role === "coordinator" || input.role.startsWith("reviewer")) return { status: "DONE", summary: "ok", verdict: "GO", findings: [] }
      return done()
    }
    await runContainer(deps, await planContainer(deps, "EPIC"))

    const plan = await planContainer(deps, "EPIC")

    assert.deepEqual(plan.runnable.map((r) => [r.task.id, r.resume]), [["A", true], ["B", false], ["C", false]])
  })
})

describe("container — finished states", () => {
  const finished = () => testConfig((c) => {
    c.run.parallel.work_items = 1
    c.tracker.states.done = "Ready to Test"
    c.tracker.finished_states = ["Accepted"]
  })

  it("reports a child in a finished state as already done and never develops it", async () => {
    const { deps, developing } = epic(1, (t) => {
      t.items.set("A", testTask({ id: "A", parent: "EPIC", title: "Export", status: "Accepted" }))
    }, finished())

    const plan = await planContainer(deps, "EPIC")
    const outcome = await runContainer(deps, plan)

    assert.deepEqual(plan.done, ["A"])
    assert.deepEqual(plan.runnable.map(({ task }) => task.id), ["B", "C"])
    assert.deepEqual(developing, ["B", "C"])
    assert.deepEqual(outcome.stopped, [], "the container does not halt on a finished child")
    assert.deepEqual(outcome.done.toSorted((a, b) => a.localeCompare(b)), ["B", "C"])
  })

  it("still develops a child outside the finished states", async () => {
    const { deps, developing } = epic(1, (t) => {
      t.items.set("A", testTask({ id: "A", parent: "EPIC", title: "Export", status: "Ready" }))
    }, finished())

    const plan = await planContainer(deps, "EPIC")
    await runContainer(deps, plan)

    assert.deepEqual(plan.done, [])
    assert.deepEqual(developing, ["A", "B", "C"])
  })

  it("plans and develops a child whose blocker outside the container is finished", async () => {
    const { deps, developing } = epic(1, (t) => {
      t.items.set("A", testTask({ id: "A", parent: "EPIC", title: "Export", blockedBy: ["EXT"] }))
      t.items.set("EXT", testTask({ id: "EXT", title: "Outside", status: "Accepted" }))
    }, finished())

    const plan = await planContainer(deps, "EPIC")

    assert.deepEqual(plan.runnable.map(({ task }) => task.id), ["A", "B", "C"])
    assert.deepEqual(plan.skipped, [])
    await runContainer(deps, plan)
    assert.ok(developing.includes("A"))
  })

  it("still skips a child whose blocker outside the container is unfinished", async () => {
    const { deps, developing } = epic(1, (t) => {
      t.items.set("A", testTask({ id: "A", parent: "EPIC", title: "Export", blockedBy: ["EXT"] }))
      t.items.set("EXT", testTask({ id: "EXT", title: "Outside", status: "In Progress" }))
    }, finished())

    const plan = await planContainer(deps, "EPIC")

    assert.deepEqual(plan.skipped, [{ id: "A", reason: "blocked by work outside EPIC not done yet: EXT" }])
    assert.ok(!plan.runnable.some(({ task }) => task.id === "A"))
    await runContainer(deps, plan)
    assert.ok(!developing.includes("A"))
  })
})
