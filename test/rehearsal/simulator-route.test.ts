import assert from "node:assert/strict"
import { describe, it } from "node:test"
import { buildRehearsalWorkflowGraph } from "../../src/application/workflow-graph.ts"
import { scenarioApplicability } from "../../src/application/rehearsal/applicability.ts"
import { fixtureById } from "../../src/application/rehearsal/fixtures.ts"
import { simulateRehearsalTimeline } from "../../src/application/rehearsal/simulator.ts"
import type { RehearsalFixtureDefinition } from "../../src/application/rehearsal/types.ts"
import { settingsFor, simulateFor } from "./helpers.ts"

function eventTicks(timeline: ReturnType<typeof simulateFor>, predicate: (event: ReturnType<typeof simulateFor>["events"][number]) => boolean): number[] {
  return timeline.events.filter(predicate).map((event) => event.tick)
}

describe("multi-repo, multi-leg and release rehearsal routes", () => {
  it("overlaps repository development sessions up to run.parallel.repos and then runs leg-level steps", () => {
    const sequential = simulateFor("happy-path", settingsFor({ run: { parallel: { repos: 1 } } }), "multi-repo-leg")
    const parallelTwo = simulateFor("happy-path", settingsFor({ run: { parallel: { repos: 2 } } }), "multi-repo-leg")
    const parallelThree = simulateFor("happy-path", settingsFor({ run: { parallel: { repos: 3 } } }), "multi-repo-leg")
    for (const timeline of [sequential, parallelTwo, parallelThree]) assert.equal(timeline.outcome.status, "done")

    const devTicks = (timeline: ReturnType<typeof simulateFor>) => timeline.events.filter((event) => event.step === "develop").map((event) => event.tick)
    const seqTicks = devTicks(sequential)
    assert.equal(new Set(seqTicks).size, 3, "sequential dev has one repository per tick")
    const two = devTicks(parallelTwo)
    assert.equal(two[0], two[1], "first two repositories share a tick")
    assert.notEqual(two[1], two[2], "third repository follows on its own tick")
    const three = devTicks(parallelThree)
    assert.equal(new Set(three).size, 1, "all three repositories overlap on one tick")
    assert.equal(new Set(sequential.events.filter((event) => event.step === "develop").map((event) => event.repo)).size, 3)

    const devActive = parallelTwo.ticks.find((tick) => tick.events.filter((event) => event.step === "develop").length === 2)!
    assert.ok(devActive.activeNodeIds.includes("leg1:fixture-core:develop"))
    assert.ok(devActive.activeNodeIds.includes("leg1:fixture-api:develop"))
    assert.equal(devActive.activeNodeIds.includes("leg1:fixture-web:develop"), false)
    const checksTick = parallelTwo.events.find((event) => event.step === "checks")!.tick
    assert.ok(checksTick > Math.max(...three), "checks wait until every repository development session finishes")
  })

  it("schedules fork and join legs by (after ...) dependencies at widths 1 and 2", () => {
    const sequential = simulateFor("happy-path", settingsFor({ run: { parallel: { legs: 1 } } }), "multi-leg-after")
    const parallel = simulateFor("happy-path", settingsFor({ run: { parallel: { legs: 2 } } }), "multi-leg-after")
    assert.equal(sequential.outcome.status, "done")
    assert.equal(parallel.outcome.status, "done")
    assert.equal(new Set(parallel.events.filter((event) => event.step === "branch").map((event) => event.legIndex)).size, 4)

    const branchTicks = (timeline: ReturnType<typeof simulateFor>, legIndex: number) =>
      timeline.events.find((event) => event.step === "branch" && event.legIndex === legIndex)!.tick
    const cleanupTicks = (timeline: ReturnType<typeof simulateFor>, legIndex: number) =>
      timeline.events.find((event) => event.step === "cleanup" && event.legIndex === legIndex)!.tick

    // Sequential: each leg starts strictly after the previous leg's cleanup.
    for (let leg = 1; leg < 4; leg++) {
      assert.ok(branchTicks(sequential, leg) > cleanupTicks(sequential, leg - 1), `leg ${leg + 1} starts after leg ${leg} finishes`)
    }
    // Parallel width 2: api and web (legs 2 and 3) start on the same tick once foundation is done.
    assert.ok(branchTicks(parallel, 1) > cleanupTicks(parallel, 0))
    assert.equal(branchTicks(parallel, 1), branchTicks(parallel, 2))
    assert.ok(branchTicks(parallel, 2) < branchTicks(parallel, 1) + 3)
    // Integration (leg 4) waits for both fork legs.
    assert.ok(branchTicks(parallel, 3) > cleanupTicks(parallel, 1))
    assert.ok(branchTicks(parallel, 3) > cleanupTicks(parallel, 2))
    assert.equal(branchTicks(parallel, 3) > cleanupTicks(parallel, 1) && branchTicks(parallel, 3) > cleanupTicks(parallel, 2), true)

    // Fork legs share ticks in route order when width allows.
    const setupOne = parallel.ticks.find((tick) => tick.events.some((event) => event.legIndex === 1 && event.step === "branch"))!
    assert.ok(setupOne.activeNodeIds.includes("leg2:branch"))
    assert.ok(setupOne.activeNodeIds.includes("leg3:branch"))
    assert.deepEqual(setupOne.events.filter((event) => event.step === "branch").map((event) => event.legIndex), [1, 2])
  })

  it("places gates at every leg for halt, at the first leg only for nonstop, and honors before-push placement", () => {
    const haltGates = simulateFor("happy-path", settingsFor({ run: { legs: "halt", human_review_point: "before-merge" } }), "multi-leg-after")
    assert.deepEqual(new Set(haltGates.events.filter((event) => event.step === "checkpoint" && event.status === "gate").map((event) => event.legIndex)), new Set([0, 1, 2, 3]))
    const haltDerived = simulateFor("happy-path", settingsFor({ run: { legs: "halt", human_review_point: "never" } }), "multi-leg-after")
    assert.equal(haltDerived.events.filter((event) => event.step === "checkpoint" && event.status === "gate").length, 4)

    const nonstopGates = simulateFor("happy-path", settingsFor({ run: { legs: "nonstop", human_review_point: "before-merge" } }), "multi-leg-after")
    const gateLegs = nonstopGates.events.filter((event) => event.step === "checkpoint").map((event) => event.legIndex)
    assert.deepEqual([...new Set(gateLegs)], [0])

    const beforePush = simulateFor("happy-path", settingsFor({ run: { human_review_point: "before-push" } }))
    const mergeTick = beforePush.events.find((event) => event.step === "merge")!.tick
    const gateTick = beforePush.events.find((event) => event.step === "checkpoint" && event.status === "gate")!.tick
    const targetPushTick = beforePush.events.find((event) => event.step === "target-push")!.tick
    assert.ok(gateTick > mergeTick && targetPushTick > gateTick)

    const approvalHaltNever = simulateFor("approval-stop", settingsFor({ run: { legs: "halt", human_review_point: "never" } }), "multi-leg-after")
    assert.equal(approvalHaltNever.outcome.status, "stopped")
    assert.equal(approvalHaltNever.outcome.reason, "merge not approved by the human")
    assert.ok(approvalHaltNever.events.some((event) => event.step === "checkpoint" && event.status === "stopped" && event.legIndex === 0))
  })

  it("releases only a [release] leg after target CI and before dependent legs", () => {
    const fixture = fixtureById("release-leg")
    const settings = settingsFor({ release: { adapter: "command" }, ci: { adapter: "github-actions" } })
    assert.equal(scenarioApplicability("happy-path", fixture, settings).applicable, true)
    const timeline = simulateFor("happy-path", settings, "release-leg")
    assert.equal(timeline.outcome.status, "done")
    const releaseEvents = timeline.events.filter((event) => event.step === "release")
    assert.equal(releaseEvents.length, 1)
    assert.equal(releaseEvents[0]!.legIndex, 0)
    assert.match(releaseEvents[0]!.message, /command.*assumed successful/)
    const targetCiTick = timeline.events.find((event) => event.step === "target-ci" && event.legIndex === 0)!.tick
    const releaseTick = releaseEvents[0]!.tick
    const legTwoSetupTick = timeline.events.find((event) => event.step === "branch" && event.legIndex === 1)!.tick
    assert.ok(releaseTick > targetCiTick && legTwoSetupTick > releaseTick)
    const graph = buildRehearsalWorkflowGraph(fixture)
    assert.ok(graph.nodes.some((node) => node.id === releaseEvents[0]!.nodeId))

    const withoutAdapter = scenarioApplicability("happy-path", fixture, settingsFor({ ci: { adapter: "github-actions" } }))
    assert.equal(withoutAdapter.applicable, false)
    assert.ok(withoutAdapter.reasons.some((reason) => reason.settingPath === "release.adapter"))
  })

  it("targets faults at the first eligible leg and repository", () => {
    const multiRepo = simulateFor("local-checks-fail", settingsFor({ ci: { adapter: "github-actions" }, run: { parallel: { repos: 1 } } }), "multi-repo-leg")
    const failedCheck = multiRepo.events.find((event) => event.step === "checks" && event.status === "failed")!
    assert.equal(failedCheck.repo, "fixture-core")
    const checkFix = multiRepo.events.find((event) => event.loopId === "leg1:checks" && event.status === "rework")!
    assert.equal(checkFix.repo, "fixture-core")

    const branchRepo = simulateFor("branch-ci-fail", settingsFor({ ci: { adapter: "github-actions" }, run: { parallel: { repos: 1 } } }), "multi-repo-leg")
    const reworkDev = branchRepo.events.filter((event) => event.step === "develop" && event.status === "rework")
    assert.ok(reworkDev.length > 0)
    assert.deepEqual([...new Set(reworkDev.map((event) => event.repo))], ["fixture-core"])

    const multiLeg = simulateFor("branch-ci-fail", settingsFor({ ci: { adapter: "github-actions" }, run: { parallel: { legs: 2 } } }), "multi-leg-after")
    const branchRed = multiLeg.events.find((event) => event.step === "branch-ci" && event.status === "rework")!
    assert.equal(branchRed.legIndex, 0)
    assert.equal(branchRed.repo, "fixture-foundation")
  })

  it("stops new work on stop while sibling legs finish the in-flight tick", () => {
    const independent: RehearsalFixtureDefinition = {
      id: "multi-leg-after",
      label: "Independent legs",
      description: "Two legs with no dependencies.",
      legs: [
        { index: 0, repos: ["fixture-a"], release: false, after: [], summary: "a" },
        { index: 1, repos: ["fixture-b"], release: false, after: [], summary: "b" },
      ],
    }
    const settings = settingsFor({ ci: { adapter: "github-actions" }, run: { parallel: { legs: 2 }, max_check_fixes: 3 } })
    const timeline = simulateRehearsalTimeline({ settings, fixture: independent, scenarioId: "budget-check-fixes", faultTarget: { legIndex: 0, repoIndex: 0, repo: "fixture-a" } })
    assert.equal(timeline.outcome.status, "stopped")
    assert.match(timeline.outcome.reason ?? "", /checks still failing.*after 3 fix attempts/)
    const lastTick = timeline.ticks.at(-1)!
    const stopEvent = lastTick.events.find((event) => event.status === "stopped" && event.legIndex === 0)!
    assert.ok(stopEvent)
    // Sibling leg 1 was active in the same tick and finished its in-flight step before the run ended.
    const siblingEvents = lastTick.events.filter((event) => event.legIndex === 1)
    assert.ok(siblingEvents.length > 0, "sibling leg finishes its in-flight step in the stop tick")
    const afterStop = timeline.ticks.filter((tick) => tick.index > lastTick.index)
    assert.equal(afterStop.length, 0, "no new tick starts after the stop")
    assert.equal(timeline.events.some((event) => event.legIndex === 1 && event.tick > lastTick.index), false)
  })
})
