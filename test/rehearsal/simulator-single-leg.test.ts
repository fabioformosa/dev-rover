import assert from "node:assert/strict"
import { describe, it } from "node:test"
import { buildRehearsalWorkflowGraph } from "../../src/application/workflow-graph.ts"
import { buildWorkflowModel } from "../../src/application/workflow-model.ts"
import { defaults } from "../../src/config/defaults.ts"
import { fixtureById } from "../../src/application/rehearsal/fixtures.ts"
import { firstEligibleTarget } from "../../src/application/rehearsal/applicability.ts"
import { simulateRehearsalTimeline } from "../../src/application/rehearsal/simulator.ts"
import { settingsFor, simulateFor } from "./helpers.ts"

function allKeys(value: unknown, keys: string[] = []): string[] {
  if (Array.isArray(value)) {
    for (const item of value) allKeys(item, keys)
  } else if (value && typeof value === "object") {
    for (const [key, item] of Object.entries(value)) {
      keys.push(key)
      allKeys(item, keys)
    }
  }
  return keys
}

describe("single-leg rehearsal simulator", () => {
  it("runs the happy path to done and returns deeply equal deterministic logical-tick timelines", () => {
    const settings = settingsFor({})
    const first = simulateFor("happy-path", settings)
    const second = simulateFor("happy-path", settings)
    assert.equal(first.outcome.status, "done")
    assert.ok(first.ticks.length > 0)
    assert.ok(first.events.length >= first.ticks.length)
    assert.deepEqual(JSON.parse(JSON.stringify(first)), JSON.parse(JSON.stringify(second)))
    assert.equal(JSON.stringify(first), JSON.stringify(second))
    assert.equal(first.ticks.every((tick, index) => tick.index === index), true)
    assert.equal(first.budgets.devTurns.used, 1)
    assert.equal(first.budgets.devTurns.max, 3)
    assert.equal(first.retries.total, 0)
    const raw = JSON.stringify(first)
    assert.equal(/\d{4}-\d{2}-\d{2}T/.test(raw), false, "no wall-clock timestamps")
    assert.equal(allKeys(first).some((key) => /^(timestamp|duration|durationMs|elapsed|startedAt|finishedAt|generatedAt)$/i.test(key)), false)
    assert.equal(allKeys(first).some((key) => /duration|elapsed|timestamp/i.test(key)), false)
  })

  it("shares node and feedback-loop edge ids with slice 116's workflow model builder", () => {
    const model = buildWorkflowModel({
      status: "ok",
      context: { kind: "single", repository: { name: "fixture-repo", selected: true }, repositories: [{ name: "fixture-repo" }], repositoryPending: false },
      effective: defaults(),
      properties: [],
      valid: true,
      issues: [],
    })
    const run = model.tabs.find((tab) => tab.id === "run")!
    const graph = buildRehearsalWorkflowGraph(fixtureById("single-repo"))
    const byName = (a: string, b: string) => a.localeCompare(b)
    assert.deepEqual(
      graph.nodes.filter((node) => node.kind === "step").map((node) => node.id).sort(byName),
      run.steps.map((step) => step.id).sort(byName),
    )
    assert.deepEqual(
      graph.edges.filter((edge) => edge.kind === "feedback").map((edge) => edge.id).sort(byName),
      run.loops.map((loop) => loop.id).sort(byName),
    )
  })

  it("references only node and feedback-loop edge ids of the shared workflow graph", () => {
    const fixture = fixtureById("single-repo")
    const graph = buildRehearsalWorkflowGraph(fixture)
    const nodeIds = new Set(graph.nodes.map((node) => node.id))
    const loopIds = new Set(graph.edges.filter((edge) => edge.kind === "feedback").map((edge) => edge.id))
    for (const stepId of ["branch", "develop", "checks", "review", "push", "branch-ci", "checkpoint", "merge", "target-push", "target-ci", "release", "cleanup"]) {
      assert.ok(nodeIds.has(stepId), `graph has shared step id ${stepId}`)
    }
    for (const loopId of ["checks", "review", "branch-ci", "target-ci"]) {
      assert.ok(loopIds.has(loopId), `graph has shared loop edge ${loopId}`)
    }
    const timeline = simulateFor("branch-ci-fail", settingsFor({ ci: { adapter: "github-actions" } }))
    for (const event of timeline.events) {
      assert.ok(nodeIds.has(event.nodeId), `event node ${event.nodeId} exists in workflow graph`)
      if (event.loopId) assert.ok(loopIds.has(event.loopId), `event loop ${event.loopId} exists in workflow graph`)
    }
    for (const tick of timeline.ticks) {
      for (const id of tick.activeNodeIds) assert.ok(nodeIds.has(id))
      for (const id of tick.activeLoopIds) assert.ok(loopIds.has(id))
    }
  })

  it("recovers from one failing local check with check-fixer attempts that do not consume development turns", () => {
    const recovered = simulateFor("local-checks-fail", settingsFor({}))
    assert.equal(recovered.outcome.status, "done")
    assert.equal(recovered.budgets.checkFixes.used, 1)
    assert.equal(recovered.budgets.devTurns.used, 1)
    assert.equal(recovered.retries.checkFixes, 1)
    assert.equal(recovered.retries.devTurns, 0)
    const fixTicks = recovered.ticks.filter((tick) => tick.events.some((event) => /Check-fixer attempt 1 of 3/.test(event.message)))
    assert.equal(fixTicks.length, 1)
    assert.ok(fixTicks[0]!.activeLoopIds.includes("checks"))
    assert.ok(fixTicks[0]!.events.some((event) => event.nodeId === "checks"))

    const noBudget = simulateFor("local-checks-fail", settingsFor({ run: { max_check_fixes: 0 } }))
    assert.equal(noBudget.outcome.status, "stopped")
    assert.match(noBudget.outcome.reason ?? "", /checks still failing.*after 0 fix attempts: local-checks/)
    assert.equal(noBudget.budgets.checkFixes.used, 0)
    const withBudget = simulateFor("local-checks-fail", settingsFor({ run: { max_check_fixes: 1 } }))
    assert.equal(withBudget.outcome.status, "done")
  })

  it("account for reviewer findings distinctly with review_gate none, must-fix and all", () => {
    const none = simulateFor("reviewer-findings", settingsFor({ run: { review_gate: "none" } }))
    const mustFix = simulateFor("reviewer-findings", settingsFor({ run: { review_gate: "must-fix" } }))
    const all = simulateFor("reviewer-findings", settingsFor({ run: { review_gate: "all" } }))
    assert.deepEqual([none.findings.actionable, mustFix.findings.actionable, all.findings.actionable], [0, 1, 2])
    assert.deepEqual([none.findings.mustFix, none.findings.note], [1, 1])
    assert.deepEqual([none.findings.reworkRounds, mustFix.findings.reworkRounds, all.findings.reworkRounds], [0, 1, 1])
    assert.deepEqual([none.budgets.devTurns.used, mustFix.budgets.devTurns.used, all.budgets.devTurns.used], [1, 2, 2])
    assert.equal(none.events.some((event) => event.loopId === "review"), false)
    assert.ok(mustFix.ticks.some((tick) => tick.activeLoopIds.includes("review")))
    assert.ok(all.ticks.some((tick) => tick.activeLoopIds.includes("review")))
    assert.match(mustFix.events.find((event) => event.loopId === "review" && event.status === "rework")!.message, /review_gate must-fix selects 1 actionable finding/)
    assert.match(all.events.find((event) => event.loopId === "review" && event.status === "rework")!.message, /review_gate all selects 2 actionable finding/)
    assert.match(none.events.find((event) => event.step === "review")!.message, /review_gate none selects 0 actionable finding/)
    for (const timeline of [none, mustFix, all]) assert.equal(timeline.outcome.status, "done")

    const mustFixAtLimit = simulateFor("reviewer-findings", settingsFor({ run: { review_gate: "must-fix", max_dev_turns: 1 } }))
    assert.equal(mustFixAtLimit.outcome.status, "stopped")
    assert.match(mustFixAtLimit.outcome.reason ?? "", /the review still requires changes after 1 development turns: the development budget is spent/)
    const noneAtLimit = simulateFor("reviewer-findings", settingsFor({ run: { review_gate: "none", max_dev_turns: 1 } }))
    assert.equal(noneAtLimit.outcome.status, "done")
  })

  it("recovers from one red branch CI run within the shared development budget and stops when it is spent", () => {
    const settings = settingsFor({ ci: { adapter: "github-actions" }, run: { parallel: { legs: 2 } } })
    const recovered = simulateFor("branch-ci-fail", settings)
    assert.equal(recovered.outcome.status, "done")
    assert.equal(recovered.budgets.devTurns.used, 2)
    assert.equal(recovered.retries.devTurns, 1)
    assert.ok(recovered.ticks.some((tick) => tick.activeLoopIds.includes("branch-ci")))
    assert.ok(recovered.events.some((event) => event.step === "push"))
    assert.ok(recovered.events.some((event) => event.step === "branch-ci" && event.status === "rework"))

    const exhausted = simulateFor("branch-ci-fail", settingsFor({ ci: { adapter: "github-actions" }, run: { max_dev_turns: 1 } }))
    assert.equal(exhausted.outcome.status, "stopped")
    assert.match(exhausted.outcome.reason ?? "", /branch CI is still red on dev-rover\/SIM-1-rehearsal-change after 1 development turns: the development budget is spent/)
    assert.equal(exhausted.budgets.devTurns.used, 1)
  })

  it("recovers target CI only in local merge with fix-forward, and stops in PR/stop/revert or with no fix budget", () => {
    const ci = { adapter: "github-actions" }
    const recovered = simulateFor("target-ci-fail", settingsFor({ ci }))
    assert.equal(recovered.outcome.status, "done")
    assert.equal(recovered.budgets.targetCiFixes.used, 1)
    assert.equal(recovered.retries.targetCiFixes, 1)
    assert.ok(recovered.ticks.some((tick) => tick.activeLoopIds.includes("target-ci")))
    const reworkMessages = recovered.events.filter((event) => event.loopId === "target-ci").map((event) => event.message)
    assert.ok(reworkMessages.some((message) => /ci-fixer fix turn 1 of 3/.test(message)))
    assert.ok(recovered.events.some((event) => event.step === "target-ci" && event.status === "done"))
    const firstFixDev = recovered.events.findIndex((event) => event.step === "develop" && event.status === "rework")
    const firstFixChecks = recovered.events.findIndex((event, index) => index > firstFixDev && event.step === "checks")
    const firstFixReview = recovered.events.findIndex((event, index) => index > firstFixChecks && event.step === "review")
    const firstFixMerge = recovered.events.findIndex((event, index) => index > firstFixReview && event.step === "merge")
    assert.ok(firstFixDev > 0 && firstFixChecks > firstFixDev && firstFixReview > firstFixChecks && firstFixMerge > firstFixReview)

    const pr = simulateFor("target-ci-fail", settingsFor({ ci, forge: { adapter: "github" }, vcs: { merge: { mode: "pull-request" } } }))
    assert.equal(pr.outcome.status, "stopped")
    assert.match(pr.outcome.reason ?? "", /main is red: CI failed on .*Dev-rover will not push to main/)
    assert.equal(pr.budgets.targetCiFixes.used, 0)

    for (const policy of ["stop", "revert"] as const) {
      const stopped = simulateFor("target-ci-fail", settingsFor({ ci, run: { ci: { on_red_main: policy } } }))
      assert.equal(stopped.outcome.status, "stopped")
      assert.match(stopped.outcome.reason ?? "", new RegExp(`on_red_main is ${policy}`))
    }

    const noBudget = simulateFor("target-ci-fail", settingsFor({ ci, run: { ci: { max_fix_turns: 0 } } }))
    assert.equal(noBudget.outcome.status, "stopped")
    assert.match(noBudget.outcome.reason ?? "", /0 fix turn\(s\) used/)
  })

  it("stops at the configured effective approval gate without merging", () => {
    const beforeMerge = simulateFor("approval-stop", settingsFor({}))
    assert.equal(beforeMerge.outcome.status, "stopped")
    assert.equal(beforeMerge.outcome.reason, "merge not approved by the human")
    assert.ok(beforeMerge.events.some((event) => event.step === "checkpoint" && event.status === "stopped"))
    assert.equal(beforeMerge.events.some((event) => event.step === "merge"), false)

    const beforePush = simulateFor("approval-stop", settingsFor({ run: { human_review_point: "before-push" } }))
    assert.equal(beforePush.outcome.status, "stopped")
    assert.equal(beforePush.outcome.reason, "push not approved by the human")
    assert.equal(beforePush.events.some((event) => event.step === "target-push"), false)
    assert.ok(beforePush.events.some((event) => event.step === "merge"))

    const ordinary = simulateFor("happy-path", settingsFor({}))
    assert.ok(ordinary.events.some((event) => event.step === "checkpoint" && event.status === "gate"))
  })

  it("waits for a manual pull-request merge only in the explicit wait scenario", () => {
    const prSettings = settingsFor({ ci: { adapter: "github-actions" }, forge: { adapter: "github" }, vcs: { merge: { mode: "pull-request" } } })
    const waiting = simulateFor("waiting-manual-pr-merge", prSettings)
    assert.equal(waiting.outcome.status, "waiting")
    assert.match(waiting.outcome.reason ?? "", /waiting for a manual pull request merge: /)
    assert.ok(waiting.events.some((event) => event.status === "wait"))

    const ordinary = simulateFor("happy-path", prSettings)
    assert.equal(ordinary.outcome.status, "done")
    assert.ok(ordinary.events.some((event) => /manually merged and resumed/.test(event.message)))
    assert.equal(ordinary.events.some((event) => event.step === "target-push"), false)
    assert.ok(ordinary.events.some((event) => event.step === "target-ci" && event.status === "done"))
  })

  it("exhausts each budget with the real engine stop reason", () => {
    const checkBudget = simulateFor("budget-check-fixes", settingsFor({}))
    assert.equal(checkBudget.outcome.status, "stopped")
    assert.match(checkBudget.outcome.reason ?? "", /checks still failing after 3 fix attempts: local-checks/)
    assert.equal(checkBudget.budgets.checkFixes.used, 3)
    assert.equal(checkBudget.budgets.checkFixes.max, 3)
    assert.equal(checkBudget.retries.checkFixes, 3)
    assert.equal(checkBudget.budgets.devTurns.used, 1)
    const oneFix = simulateFor("budget-check-fixes", settingsFor({ run: { max_check_fixes: 1 } }))
    assert.match(oneFix.outcome.reason ?? "", /after 1 fix attempts/)
    assert.ok(oneFix.ticks.length < checkBudget.ticks.length)

    const devBudget = simulateFor("budget-dev-turns", settingsFor({}))
    assert.equal(devBudget.outcome.status, "stopped")
    assert.match(devBudget.outcome.reason ?? "", /the review still requires changes after 3 development turns: the development budget is spent/)
    assert.equal(devBudget.budgets.devTurns.used, 3)
    assert.equal(devBudget.retries.devTurns, 2)
    const oneDev = simulateFor("budget-dev-turns", settingsFor({ run: { max_dev_turns: 1 } }))
    assert.match(oneDev.outcome.reason ?? "", /after 1 development turns/)
    const noGate = simulateFor("budget-dev-turns", settingsFor({ run: { review_gate: "none" } }))
    assert.equal(noGate.outcome.status, "done")
    assert.equal(noGate.findings.actionable, 0)

    const targetBudget = simulateFor("budget-target-ci-fixes", settingsFor({ ci: { adapter: "github-actions" } }))
    assert.equal(targetBudget.outcome.status, "stopped")
    assert.match(targetBudget.outcome.reason ?? "", /main is red: CI failed on .*; 3 fix turn\(s\) used/)
    assert.equal(targetBudget.budgets.targetCiFixes.used, 3)
    assert.equal(targetBudget.retries.targetCiFixes, 3)
    const oneTargetFix = simulateFor("budget-target-ci-fixes", settingsFor({ ci: { adapter: "github-actions" }, run: { ci: { max_fix_turns: 1 } } }))
    assert.match(oneTargetFix.outcome.reason ?? "", /; 1 fix turn\(s\) used/)
    const prTarget = simulateFor("budget-target-ci-fixes", settingsFor({ ci: { adapter: "github-actions" }, forge: { adapter: "github" }, vcs: { merge: { mode: "pull-request" } } }))
    assert.equal(prTarget.outcome.status, "stopped")
    assert.match(prTarget.outcome.reason ?? "", /Dev-rover will not push to main/)
    assert.equal(prTarget.budgets.targetCiFixes.used, 0)
    const revertTarget = simulateFor("budget-target-ci-fixes", settingsFor({ ci: { adapter: "github-actions" }, run: { ci: { on_red_main: "revert" } } }))
    assert.match(revertTarget.outcome.reason ?? "", /on_red_main is revert/)
  })

  it("is pure: simulation input is not mutated and the simulator source has no I/O ports", async () => {
    const settings = settingsFor({ ci: { adapter: "github-actions" } })
    const fixture = fixtureById("single-repo")
    const faultTarget = firstEligibleTarget("branch-ci-fail", fixture, settings)
    const input = { settings, fixture, scenarioId: "branch-ci-fail" as const, ...(faultTarget ? { faultTarget } : {}) }
    const before = JSON.stringify(input)
    const timeline = simulateRehearsalTimeline(input)
    assert.equal(JSON.stringify(input), before)
    assert.equal(timeline.outcome.status, "done")
    const { readFileSync } = await import("node:fs")
    const simulator = readFileSync("src/application/rehearsal/simulator.ts", "utf8")
    assert.equal(/from ["'](node:fs|node:child_process|\.\.\/\.\.\/adapters|\.\.\/\.\.\/engine)/.test(simulator), false)
    assert.equal(/\b(Date\.now|new Date|Math\.random|fetch\()/.test(simulator), false)
  })
})
