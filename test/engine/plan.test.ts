import assert from "node:assert/strict"
import { describe, it } from "node:test"
import type { CheckReadiness } from "../../src/engine/check-readiness.ts"
import { resumeRun, startRun } from "../../src/engine/engine.ts"
import { changedSections, PlanRefusedError, startPlan, submitPlan } from "../../src/engine/plan.ts"
import { SessionKindError } from "../../src/engine/sessions.ts"
import { FakeTracker, harness, MemoryStore, planHarness, refined, testConfig, testTask } from "../support/fakes.ts"

describe("plan — refining a work item", () => {
  it("selects the template of the work item's type, such as the bug template for a Bug", async () => {
    const h = planHarness({ task: testTask({ type: "Bug", status: "Draft" }) })

    const brief = await startPlan(h.deps, "ABC-1")

    assert.equal(brief.template.name, "builtin:bug")
  })

  it("echoes the work item with what it lacks against its template, writing nothing", async () => {
    const h = planHarness()

    const brief = await startPlan(h.deps, "ABC-1")

    assert.equal(brief.task.id, "ABC-1")
    assert.equal(brief.template.name, "builtin:work-item")
    assert.equal(brief.targetState, "Ready")
    assert.ok(brief.conformance.includes("text before the first section"))
    assert.ok(brief.conformance.includes('section "Acceptance criteria" is missing'))
    assert.equal(brief.amendment, undefined)
    assert.deepEqual(h.journal, [])
  })

  it("writes the plan after approval, moves the item to the run's entry state and records it", async () => {
    const h = planHarness()
    await startPlan(h.deps, "ABC-1")

    const outcome = await submitPlan(h.deps, refined)

    assert.deepEqual(outcome, { status: "written", id: "ABC-1", state: "Ready", amendment: false })
    assert.deepEqual(h.journal, ["gate:plan:yes", "update:ABC-1", "transition:Ready", "comment:Planned"])
    assert.match(h.tracker.updates[0]!.description, /^## Summary\n\nAccountants/)
    assert.match(h.tracker.comments[0]!.body, /\/dev-rover run ABC-1` in a new session/)
  })

  it("shows the human exactly what will be written", async () => {
    const h = planHarness()
    await startPlan(h.deps, "ABC-1")

    await submitPlan(h.deps, refined)

    assert.match(h.gate.summaries[0]!, /^Update ABC-1: Export invoices as CSV\n\nRepositories to modify: \.\n\n## Summary/)
    assert.ok(h.gate.summaries[0]!.endsWith(h.tracker.updates[0]!.description))
  })

  it("leaves the state alone when the item is already where run starts", async () => {
    const h = planHarness({ task: testTask({ status: "Ready" }) })
    await startPlan(h.deps, "ABC-1")

    await submitPlan(h.deps, refined)

    assert.deepEqual(h.tracker.transitions, [])
  })

  it("uses the configured target state", async () => {
    const config = testConfig((c) => {
      c.tracker.states.in_review = "Refined"
      c.tracker.entry_states = ["in_review"]
      c.plan.target_state = "in_review"
    })
    const h = planHarness({ config })
    await startPlan(h.deps, "ABC-1")

    await submitPlan(h.deps, refined)

    assert.deepEqual(h.tracker.transitions, ["Refined"])
  })

  it("records the plan even when the team turned tracker comments off", async () => {
    const h = planHarness({ config: testConfig((c) => { c.tracker.comments = "none" }) })
    await startPlan(h.deps, "ABC-1")

    await submitPlan(h.deps, refined)

    assert.deepEqual(h.tracker.written(), ["Planned"])
  })

  it("rejects a draft that does not fit the template, writing nothing", async () => {
    const h = planHarness()
    await startPlan(h.deps, "ABC-1")

    const outcome = await submitPlan(h.deps, { title: "Export", repos: ["."], sections: { Summary: "TBD", Risks: "none" } })

    assert.equal(outcome.status, "rejected")
    assert.ok(outcome.status === "rejected" && outcome.problems.some((p) => /Acceptance criteria" is missing/.test(p)))
    assert.deepEqual(h.journal, [])
  })

  it("rejects a malformed draft and a change of type", async () => {
    const h = planHarness()
    await startPlan(h.deps, "ABC-1")

    assert.deepEqual(await submitPlan(h.deps, "a plan in prose"), { status: "rejected", problems: ["the submission is not JSON"] })
    assert.equal((await submitPlan(h.deps, { title: "", sections: [] })).status, "rejected")
    const typed = await submitPlan(h.deps, { ...refined, type: "Bug" })
    assert.ok(typed.status === "rejected" && /does not change the type/.test(typed.problems[0]!))
  })

  it("names each non-string section value and its type instead of reporting the section missing", async () => {
    const h = planHarness()
    await startPlan(h.deps, "ABC-1")

    const outcome = await submitPlan(h.deps, {
      title: "Export invoices as CSV",
      repos: ["."],
      sections: { ...refined.sections, "Acceptance criteria": ["The invoice list has an Export CSV button"], Tasks: { item: "Add the endpoint" } },
    })

    assert.equal(outcome.status, "rejected")
    assert.ok(outcome.status === "rejected")
    assert.ok(outcome.problems.includes('section "Acceptance criteria" must be a string, not an array'), JSON.stringify(outcome.problems))
    assert.ok(outcome.problems.includes('section "Tasks" must be a string, not an object'), JSON.stringify(outcome.problems))
    assert.ok(!outcome.problems.some((problem) => /section "(Acceptance criteria|Tasks)" is missing/.test(problem)), "no misleading missing message")
    assert.deepEqual(h.tracker.updates, [])
  })

  it("writes the plan in HTML when the tracker writes HTML descriptions", async () => {
    const tracker = new FakeTracker(
      testTask({ status: "Draft", description: "Export invoices.", acceptanceCriteria: [] }),
      [],
      { planned: false, descriptionFormat: "html" },
    )
    const h = planHarness({ tracker })

    const brief = await startPlan(h.deps, "ABC-1")
    const outcome = await submitPlan(h.deps, {
      title: "Export invoices as CSV",
      repos: ["."],
      sections: {
        Summary: "<div data-type=\"panel-info\"><p>Accountants need the list outside the application.</p></div>",
        Context: "<p>The invoice list is the source.</p>",
        "Acceptance criteria": "<ul><li>The list has an Export CSV button</li><li>The file has one row per invoice</li></ul>",
        Tasks: "<ul data-type=\"task-list\"><li data-type=\"task-item\" data-checked=\"false\">Add the endpoint</li></ul>",
        Testability: "<p>Open the list and export it.</p>",
      },
    })

    assert.equal(brief.descriptionFormat, "html")
    assert.equal(outcome.status, "written")
    assert.match(h.tracker.updates[0]!.description, /^<h2>Summary<\/h2>\n\n<div data-type="panel-info">/)
    assert.match(h.tracker.updates[0]!.description, /<h2>Acceptance criteria<\/h2>\n\n<ul><li>The list has an Export CSV button<\/li>/)
    assert.deepEqual(h.tracker.items.get("ABC-1")!.acceptanceCriteria, ["The list has an Export CSV button", "The file has one row per invoice"])
  })

  it("reads a work item still written in Markdown in an HTML project", async () => {
    const description = [
      "## Summary",
      "",
      "Accountants need the list outside the application.",
      "",
      "## Context",
      "",
      "The invoice list is the source.",
      "",
      "## Acceptance criteria",
      "",
      "- The list has an Export CSV button",
      "- The file has one row per invoice",
      "",
      "## Tasks",
      "",
      "- [ ] Add the endpoint",
      "",
      "## Testability",
      "",
      "Open the list and export it.",
    ].join("\n")
    const tracker = new FakeTracker(
      testTask({ status: "Draft", description, acceptanceCriteria: [] }),
      [],
      { planned: false, descriptionFormat: "html" },
    )
    const h = planHarness({ tracker })

    const brief = await startPlan(h.deps, "ABC-1")

    assert.equal(brief.descriptionFormat, "html")
    assert.deepEqual(brief.conformance, [])
  })

  it("writes nothing when the human does not approve, and lets the planner try again", async () => {
    const h = planHarness()
    h.gate.answers = [false]
    await startPlan(h.deps, "ABC-1")

    assert.deepEqual(await submitPlan(h.deps, refined), { status: "not-approved" })
    assert.deepEqual(h.tracker.updates, [])

    assert.equal((await submitPlan(h.deps, refined)).status, "written")
  })
})

describe("plan — what it accepts", () => {
  it("refuses a container that holds children and points to explore", async () => {
    const epic = testTask({ id: "EPIC-1", type: "Epic", status: "Draft" })
    const child = testTask({ id: "ABC-2", parent: "EPIC-1", status: "Draft" })
    const h = planHarness({ tracker: new FakeTracker([epic, child], [], { planned: false }) })

    await assert.rejects(startPlan(h.deps, "EPIC-1"), /holds other work items.*\/dev-rover explore EPIC-1/)
  })

  it("plans a container-typed work item that holds no children", async () => {
    const h = planHarness({ task: testTask({ type: "Epic", status: "Draft" }) })

    const brief = await startPlan(h.deps, "ABC-1")
    const outcome = await submitPlan(h.deps, refined)

    assert.equal(brief.task.type, "Epic")
    assert.equal(brief.template.name, "builtin:work-item")
    assert.equal(outcome.status, "written")
  })

  it("refuses a container whose children are all done", async () => {
    const epic = testTask({ id: "EPIC-1", type: "Epic", status: "Draft" })
    const child = testTask({ id: "ABC-2", parent: "EPIC-1", status: "Done" })
    const h = planHarness({ tracker: new FakeTracker([epic, child], [], { planned: false }) })

    await assert.rejects(startPlan(h.deps, "EPIC-1"), /holds other work items/)
  })

  it("refuses a work item outside the plan's entry states", async () => {
    const h = planHarness({ task: testTask({ status: "Done" }) })

    await assert.rejects(startPlan(h.deps, "ABC-1"), /"Done"; a plan starts only from: Draft, Ready, In Progress, blocked/)
  })

  it("refuses while a run is active, here or on another machine", async () => {
    const store = new MemoryStore()
    const run = harness({ store })
    const observe = run.deps.observe
    let crashes = 1
    const deps = { ...run.deps, observe: (event: Parameters<NonNullable<typeof observe>>[0]) => {
      observe?.(event)
      if (event.type === "ci" && crashes-- > 0) throw new Error("connection lost")
    } }
    await assert.rejects(startRun(deps, "ABC-1"))

    await assert.rejects(startPlan(planHarness({ store, tracker: run.tracker }).deps, "ABC-1"), PlanRefusedError)
    await assert.rejects(startPlan(planHarness({ tracker: run.tracker }).deps, "ABC-1"), /a run on ABC-1 is active/)
  })

  it("gives the planner the parent, the other work items and the blockers", async () => {
    const parent = testTask({ id: "EPIC-1", type: "Epic", title: "Invoice exports", status: "Draft", description: "## Decisions\n\nCSV only." })
    const blocker = testTask({ id: "ABC-0", title: "Invoice list endpoint", status: "In Progress", parent: "EPIC-1" })
    const task = testTask({ status: "Draft", parent: "EPIC-1", blockedBy: ["ABC-0"] })
    const h = planHarness({ tracker: new FakeTracker([parent, blocker, task], [], { planned: false }) })

    const brief = await startPlan(h.deps, "ABC-1")

    assert.equal(brief.parent?.task.description, "## Decisions\n\nCSV only.")
    assert.deepEqual(brief.parent?.siblings, [{ id: "ABC-0", title: "Invoice list endpoint", status: "In Progress" }])
    assert.deepEqual(brief.blockedBy, [{ id: "ABC-0", title: "Invoice list endpoint", status: "In Progress" }])
  })
})

describe("plan — a route over several repositories", () => {
  const REPOS = ["billing-model", "billing-service"]
  const withRoute = (route: string) => ({ ...refined, sections: { ...refined.sections, Route: route } })

  it("gives the planner the repositories discovery found", async () => {
    const h = planHarness({ repos: REPOS })

    const brief = await startPlan(h.deps, "ABC-1")

    assert.deepEqual(brief.repos, ["billing-model", "billing-service"])
  })

  it("writes a route of discovered repositories, in the template's place", async () => {
    const h = planHarness({ repos: REPOS })
    await startPlan(h.deps, "ABC-1")

    const outcome = await submitPlan(h.deps, withRoute("1. billing-model [release]: adds the currency\n2. billing-service: shows it"))

    assert.equal(outcome.status, "written")
    assert.ok(h.tracker.updates[0]!.description.includes("## Acceptance criteria\n\n- The invoice list has an Export CSV button\n- The file contains one row per invoice\n\n## Route\n\n1. billing-model [release]: adds the currency\n2. billing-service: shows it\n\n## Tasks"))
  })

  it("rejects a malformed route, or one naming repositories discovery did not find", async () => {
    const h = planHarness({ repos: REPOS })
    await startPlan(h.deps, "ABC-1")

    const malformed = await submitPlan(h.deps, withRoute("1. billing-model"))
    const unknown = await submitPlan(h.deps, withRoute("1. billing-model: x\n2. ledger: y"))

    assert.ok(malformed.status === "rejected" && /section "Route": leg 1: expected/.test(malformed.problems[0]!))
    assert.ok(unknown.status === "rejected" && /not found under repos\.discovery\.roots: ledger; found: billing-model, billing-service/.test(unknown.problems[0]!))
    assert.deepEqual(h.tracker.updates, [])
  })

  it("rejects a route when discovery found no repository", async () => {
    const h = planHarness()
    await startPlan(h.deps, "ABC-1")

    const outcome = await submitPlan(h.deps, withRoute("1. billing-model: x"))

    assert.ok(outcome.status === "rejected" && /not found under repos\.discovery\.roots: billing-model; the project found none/.test(outcome.problems[0]!))
  })
})

describe("plan — the repository names written in the work item", () => {
  const REPOS = [{ name: "s-onboarding-service", names: ["s-onboarding-service"] }, { name: "onboarding-ui" }, { name: "billing-service" }]
  const withMentions = (mentions: string[], text = "Change the onboarding-service export and the billing-service one.") => ({
    ...refined,
    mentions,
    sections: { ...refined.sections, Context: text },
  })

  it("corrects a mention that resolved through an organizational prefix, and records it", async () => {
    const h = planHarness({ repos: REPOS })
    await startPlan(h.deps, "ABC-1")

    const outcome = await submitPlan(h.deps, withMentions(["onboarding-service", "billing-service"]))

    assert.equal(outcome.status, "written")
    const written = h.tracker.updates[0]!.description
    assert.match(written, /the s-onboarding-service export and the billing-service one/)
    const planned = h.tracker.comments.at(-1)!
    assert.equal(planned.marker, "Planned")
    assert.match(planned.body, /s-onboarding-service/)
    assert.deepEqual(planned.data?.repositories, { "onboarding-service": "s-onboarding-service" })
  })

  it("shows the mapping before the approval, in the text the human reads", async () => {
    const h = planHarness({ repos: REPOS })
    await startPlan(h.deps, "ABC-1")

    await submitPlan(h.deps, withMentions(["onboarding-service"]))

    assert.match(h.gate.summaries[0]!, /Repositories renamed: onboarding-service → s-onboarding-service/)
  })

  it("asks instead of editing when a mention could be two repositories", async () => {
    const h = planHarness({ repos: [{ name: "billing-service" }, { name: "billing-ui" }] })
    await startPlan(h.deps, "ABC-1")

    const outcome = await submitPlan(h.deps, withMentions(["billing"], "The billing change."))

    assert.ok(outcome.status === "rejected" && /"billing" matches no repository/.test(outcome.problems[0]!))
    assert.deepEqual(h.tracker.updates, [])
  })

  it("asks instead of editing when the name looks like a typo", async () => {
    const h = planHarness({ repos: REPOS })
    await startPlan(h.deps, "ABC-1")

    const outcome = await submitPlan(h.deps, withMentions(["onbaording-service"], "Fix onbaording-service."))

    assert.ok(outcome.status === "rejected" && /did you mean "s-onboarding-service"/.test(outcome.problems[0]!))
    assert.deepEqual(h.tracker.updates, [])
  })

  it("leaves a name that is already canonical alone", async () => {
    const h = planHarness({ repos: REPOS })
    await startPlan(h.deps, "ABC-1")

    const outcome = await submitPlan(h.deps, withMentions(["s-onboarding-service"], "Change s-onboarding-service."))

    assert.equal(outcome.status, "written")
    assert.match(h.tracker.updates[0]!.description, /Change s-onboarding-service\./)
    assert.doesNotMatch(h.tracker.updates[0]!.description, /s-s-onboarding-service/)
    assert.equal(h.tracker.comments.at(-1)!.data?.repositories, undefined)
    assert.deepEqual(h.tracker.comments.at(-1)!.data?.repos, ["."])
  })

  it("uses a configured alias for the prose, and rewrites it too", async () => {
    const h = planHarness({
      repos: REPOS,
      config: testConfig((c) => { c.repos = { discovery: { aliases: { "the portal": "onboarding-ui" } } } }),
    })
    await startPlan(h.deps, "ABC-1")

    const outcome = await submitPlan(h.deps, withMentions(["the portal"], "The portal changes."))

    assert.equal(outcome.status, "written")
    assert.match(h.tracker.updates[0]!.description, /Onboarding-ui changes\./)
  })
})

describe("plan — amendment after a stopped run", () => {
  async function stoppedRun() {
    const run = harness()
    run.worker.script("dev", { status: "BLOCKED", summary: "ambiguous", blocker: "Which currency format?" })
    await startRun(run.deps, "ABC-1")
    return run
  }

  it("turns the plan into an amendment, with the stop it answers", async () => {
    const run = await stoppedRun()
    const h = planHarness({ tracker: run.tracker })

    const brief = await startPlan(h.deps, "ABC-1")

    assert.match(brief.amendment!.stopReason!, /Which currency format/)
  })

  it("requires the amendment note, then records it without moving the work item", async () => {
    const run = await stoppedRun()
    const h = planHarness({ tracker: run.tracker })
    await startPlan(h.deps, "ABC-1")
    const before = run.tracker.transitions.length

    const missing = await submitPlan(h.deps, refined)
    const outcome = await submitPlan(h.deps, { ...refined, amendment: "Amounts are in EUR with two decimals." })

    assert.ok(missing.status === "rejected" && /amendment/.test(missing.problems[0]!))
    assert.equal(outcome.status === "written" && outcome.amendment, true)
    assert.equal(run.tracker.transitions.length, before)
    const amendment = run.tracker.comments.at(-1)!
    assert.equal(amendment.marker, "Plan amendment")
    assert.match(amendment.body, /EUR with two decimals[\s\S]*Sections changed: Summary, Context/)
  })

  it("resumes with a development turn on the amendment that does not count as rework", async () => {
    const run = await stoppedRun()
    const h = planHarness({ tracker: run.tracker })
    await startPlan(h.deps, "ABC-1")
    await submitPlan(h.deps, { ...refined, amendment: "Amounts are in EUR with two decimals." })

    const state = await resumeRun(run.deps, "ABC-1")

    assert.equal(state.status, "done")
    const turn = run.worker.callsOf("dev")[1]!
    assert.equal(turn.brief.turn, 1)
    assert.equal(turn.brief.changeRequest[0]!.source, "plan-amendment")
    assert.match(turn.brief.changeRequest[0]!.detail!, /EUR with two decimals/)
    assert.match(turn.brief.task.description, /Accountants copy the invoice list/)
  })

  it("lists the sections that changed", () => {
    assert.deepEqual(changedSections("## A\n\nx\n\n## B\n\ny", "## A\n\nx\n\n## B\n\nz\n\n## C\n\nw"), ["B", "C"])
  })
})

describe("plan and run — separate phases, separate sessions", () => {
  it("refuses to run a work item that has not been planned", async () => {
    const h = harness({ planned: false })

    const state = await startRun(h.deps, "ABC-1")

    assert.equal(state.status, "stopped")
    assert.match(state.stopReason!, /has not been planned: its tracker carries no "\[dev-rover\] Planned" comment[\s\S]*\/dev-rover plan ABC-1 in a separate session/)
    assert.equal(h.git.workspaces, 0)
    assert.deepEqual(h.tracker.transitions, [])
  })

  it("runs a work item planned in another session", async () => {
    const store = new MemoryStore()
    const plan = planHarness({ store, sessionId: "ses_plan" })
    await startPlan(plan.deps, "ABC-1")
    await submitPlan(plan.deps, refined)
    const run = harness({ store, tracker: plan.tracker, sessionId: "ses_run" })

    const state = await startRun(run.deps, "ABC-1")

    assert.equal(state.status, "done")
  })

  it("refuses to run in the session that planned, explaining why", async () => {
    const store = new MemoryStore()
    const plan = planHarness({ store, sessionId: "ses_1" })
    await startPlan(plan.deps, "ABC-1")
    const run = harness({ store, sessionId: "ses_1" })

    await assert.rejects(startRun(run.deps, "ABC-1"), (error: unknown) => {
      assert.ok(error instanceof SessionKindError)
      assert.match(error.message, /this session hosts a plan: start the run in a new session/)
      assert.match(error.message, /context/)
      return true
    })
    assert.equal(run.git.workspaces, 0)
  })

  it("refuses to plan in a session that hosts a run", async () => {
    const store = new MemoryStore()
    await startRun(harness({ store, sessionId: "ses_1" }).deps, "ABC-1")
    const plan = planHarness({ store, sessionId: "ses_1" })

    await assert.rejects(startPlan(plan.deps, "ABC-1"), /start the plan in a new session/)
  })

  it("does not bind a session to run when the run is refused", async () => {
    const store = new MemoryStore()
    await startRun(harness({ store, planned: false, sessionId: "ses_1" }).deps, "ABC-1")
    const plan = planHarness({ store, sessionId: "ses_1" })

    const brief = await startPlan(plan.deps, "ABC-1")

    assert.equal(brief.task.id, "ABC-1")
  })

  it("accepts a plan only from the session that started it", async () => {
    const store = new MemoryStore()
    await startPlan(planHarness({ store, sessionId: "ses_1" }).deps, "ABC-1")
    const other = planHarness({ store, sessionId: "ses_2" })

    await assert.rejects(submitPlan(other.deps, refined), /no plan in progress in this session/)
  })
})

describe("plan - the repository-entry check gate", () => {
  const draft = { ...refined, sections: { ...refined.sections, Route: "1. billing-model: adds the model" } }

  it("rejects a plan whose named repository has no ready check", async () => {
    const missing = (repo: string): CheckReadiness => ({
      repo, status: "missing", checks: [], derived: [], source: "default", blocking: true,
      message: `no check for ${repo}`,
    })
    const h = planHarness({ repos: ["billing-model"], readiness: missing })
    await startPlan(h.deps, "ABC-1")

    const outcome = await submitPlan(h.deps, draft)

    assert.ok(outcome.status === "rejected" && outcome.problems.includes("no check for billing-model"))
    assert.deepEqual(h.tracker.updates, [])
  })

  it("writes the plan when the named repository is ready", async () => {
    const ready = (repo: string): CheckReadiness => ({
      repo, status: "ready", checks: [{ id: "test", run: "npm test" }], derived: [{ id: "test", run: "npm test" }],
      source: ".dev-rover/repo.jsonc", blocking: false, message: `checks of ${repo} are current`,
    })
    const h = planHarness({ repos: ["billing-model"], readiness: ready })
    await startPlan(h.deps, "ABC-1")

    const outcome = await submitPlan(h.deps, draft)

    assert.equal(outcome.status, "written")
  })

  it("rejects a repos list naming a repository discovery did not find, without asking the repository for a check", async () => {
    const readiness = (repo: string): CheckReadiness => {
      throw new Error(`readiness asked for ${repo}`)
    }
    const h = planHarness({ repos: ["billing-model"], readiness })
    await startPlan(h.deps, "ABC-1")

    const outcome = await submitPlan(h.deps, { ...refined, repos: ["ledger"] })

    assert.ok(outcome.status === "rejected" && outcome.problems.some((problem) => /"ledger" matches no repository under repos\.discovery\.roots/.test(problem)))
    assert.deepEqual(h.tracker.updates, [])
  })
})
