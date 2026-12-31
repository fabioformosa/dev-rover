import assert from "node:assert/strict"
import { describe, it } from "node:test"
import { planContainer, runContainer, type ContainerEvent } from "../../src/engine/container.ts"
import type { WorkerInput } from "../../src/engine/types.ts"
import { done, FakeTracker, findings, go, harness, mustFix, testConfig, testTask } from "../support/fakes.ts"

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

  it("skips a child that is itself a container holding children", async () => {
    const { deps } = epic(1, (t) => {
      t.items.set("NESTED", testTask({ id: "NESTED", type: "Epic", parent: "EPIC" }))
      t.items.set("DEEP", testTask({ id: "DEEP", parent: "NESTED" }))
    })

    const plan = await planContainer(deps, "EPIC")

    assert.deepEqual(plan.skipped, [{ id: "NESTED", reason: "it is a container itself" }])
  })

  it("develops a container-typed child that holds no children", async () => {
    const { deps } = epic(1, (t) => {
      t.items.set("EMPTY", testTask({ id: "EMPTY", type: "Epic", parent: "EPIC" }))
      t.log.set("EMPTY", [{ marker: "Planned", body: "**[dev-rover] Planned**" }])
    })

    const plan = await planContainer(deps, "EPIC")

    assert.ok(plan.runnable.some(({ task }) => task.id === "EMPTY"))
  })

  it("refuses a container-typed work item that holds no children as a container", async () => {
    const { deps } = epic(1, (t) => {
      t.items.set("EMPTY", testTask({ id: "EMPTY", type: "Epic", parent: "EPIC" }))
    })

    await assert.rejects(planContainer(deps, "EMPTY"), /EMPTY is not a container/)
  })

  it("plans a container whose children are all done as nothing to develop", async () => {
    const { deps } = epic(1, (t) => {
      for (const id of ["A", "B", "C"]) t.items.set(id, testTask({ id, parent: "EPIC", status: "Done" }))
    })

    const plan = await planContainer(deps, "EPIC")

    assert.deepEqual(plan.done, ["A", "B", "C"])
    assert.deepEqual(plan.runnable, [])
  })
})

describe("container — resume flags reach the work items", () => {
  /** A container whose child A spent its only development turn, stopped by the review that asks for changes. */
  async function spentOnA() {
    const first = epic(1, () => {}, testConfig((c) => { c.run.max_dev_turns = 1 }))
    first.h.worker.run = async (input: WorkerInput) => {
      first.h.worker.calls.push(structuredClone({ ...input, ledger: undefined }))
      if (input.role === "coordinator" && input.brief.task.id === "A") return findings(mustFix("Missing header row"))
      if (input.role === "coordinator" || input.role.startsWith("reviewer")) return go()
      return done()
    }
    const outcome = await runContainer(first.deps, await planContainer(first.deps, "EPIC"))
    assert.deepEqual(outcome.stopped.map((item) => item.id), ["A"])
    assert.match(outcome.stopped[0]!.reason, /the development budget is spent/)
    assert.equal((await first.h.store.load("A"))!.status, "stopped")
    return first
  }

  it("continues a child stopped on its development budget when the resume raises it", async () => {
    const first = await spentOnA()

    // The second launch resumes the container with the higher budget: the flag must reach each child.
    const second = harness({ tracker: first.tracker, store: first.h.store, config: testConfig((c) => { c.run.max_dev_turns = 2 }), sessionId: "ses_b" })
    const deps = {
      config: second.config, tracker: second.tracker, store: second.store, depsFor: () => second.deps,
      overrides: [{ path: "run.max_dev_turns", value: 2, source: "flag --max-dev-turns" }],
    }
    const plan = await planContainer(deps, "EPIC")
    assert.deepEqual(plan.runnable.map(({ task, resume }) => [task.id, resume]), [["A", true], ["B", false], ["C", false]])

    const outcome = await runContainer(deps, plan)

    assert.deepEqual(outcome.stopped, [], "no child stops again")
    assert.deepEqual(outcome.done.toSorted((a, b) => a.localeCompare(b)), ["A", "B", "C"])
    assert.equal((await second.tracker.fetch("A")).status, "Done")
  })

  it("keeps a child stopped, with the existing message, when the override is still insufficient", async () => {
    const first = await spentOnA()

    const second = harness({ tracker: first.tracker, store: first.h.store, config: testConfig((c) => { c.run.max_dev_turns = 1 }), sessionId: "ses_b" })
    const deps = {
      config: second.config, tracker: second.tracker, store: second.store, depsFor: () => second.deps,
      overrides: [{ path: "run.max_dev_turns", value: 1, source: "flag --max-dev-turns" }],
    }

    const outcome = await runContainer(deps, await planContainer(deps, "EPIC"))

    assert.deepEqual(outcome.stopped.map((item) => item.id), ["A"])
    assert.match(outcome.stopped[0]!.reason, /stopped with its development budget spent/)
    assert.deepEqual(outcome.left.map((item) => item.id), ["B", "C"], "the container halts, recording what is left")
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

describe("container - routed work items", () => {
  function routed(route: string): string {
    return `## Summary\n\nGreet the user.\n\n## Route\n\n${route}\n\n## Tasks\n\n- [ ] greet\n`
  }

  it("runs a container child whose Route names a discovered repository and stops one naming an unknown repository", async () => {
    const tracker = new FakeTracker([
      testTask({ id: "EPIC", type: "Epic", title: "Routed greetings" }),
      testTask({ id: "OK", parent: "EPIC", title: "Say hi", description: routed("1. app: say hello") }),
      testTask({ id: "BAD", parent: "EPIC", title: "Say bye", description: routed("1. ledger: say bye") }),
    ], [])
    const h = harness({ tracker, repos: ["app"], config: testConfig((c) => { c.run.parallel.work_items = 1 }) })
    const deps = { config: h.config, tracker, store: h.store, depsFor: () => h.deps }

    const outcome = await runContainer(deps, await planContainer(deps, "EPIC"))

    assert.deepEqual(outcome.done, ["OK"])
    assert.equal(outcome.stopped.length, 1)
    assert.equal(outcome.stopped[0]!.id, "BAD")
    assert.match(outcome.stopped[0]!.reason, /repositories that were not found under repos\.discovery\.roots: ledger/)
    assert.deepEqual(h.git.created, ["app"], "only the discovered repository got a workspace")
  })

  it("resumes a container child whose unstarted Route leg was amended to a discovered repository", async () => {
    const initial = routed("1. helper: say hello\n2. legacy: finish the greeting")
    const amended = routed("1. helper: say hello\n2. app: finish the greeting")
    const tracker = new FakeTracker([
      testTask({ id: "EPIC", type: "Epic", title: "Routed resume" }),
      testTask({ id: "CHILD", parent: "EPIC", title: "Say hi", description: initial }),
    ], [])
    const h = harness({ tracker, repos: ["helper", "legacy", "app"], config: testConfig((c) => { c.run.parallel.work_items = 1 }) })
    h.worker.script("dev",
      { status: "BLOCKED", summary: "The greeting needs an owner.", blocker: "the greeting needs an owner" },
      done(),
      done(),
    )
    const deps = { config: h.config, tracker, store: h.store, depsFor: () => h.deps }

    const stopped = await runContainer(deps, await planContainer(deps, "EPIC"))
    assert.equal(stopped.stopped[0]!.id, "CHILD")
    assert.match(stopped.stopped[0]!.reason, /the greeting needs an owner/)
    assert.deepEqual(h.git.created, ["helper"], "the amended leg did not exist when the child stopped")

    await tracker.update("CHILD", { title: "Say hi", description: amended })
    await tracker.comment("CHILD", "Plan amendment", "**[dev-rover] Plan amendment**\n\nThe second leg belongs to app.")

    const resumed = await runContainer(deps, await planContainer(deps, "EPIC"))

    assert.deepEqual(resumed.done, ["CHILD"])
    assert.deepEqual(h.git.created, ["helper", "app"], "the amended second leg ran on app, not legacy")
    const dev = h.worker.callsOf("dev")
    assert.equal(dev[1]!.brief.changeRequest[0]!.source, "plan-amendment", "the resumed child addressed the plan amendment")
    assert.equal(dev[2]!.brief.leg?.number, 2)
    assert.deepEqual(dev[2]!.workspaces.map((workspace) => workspace.repo), ["app"])
  })
})
