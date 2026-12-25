import assert from "node:assert/strict"
import { describe, it } from "node:test"
import {
  eligibleLegIndices,
  firstEligibleTarget,
  fixtureApplicability,
  scenarioApplicability,
} from "../../src/application/rehearsal/applicability.ts"
import { fixtureById, legDependencies, REHEARSAL_FIXTURES } from "../../src/application/rehearsal/fixtures.ts"
import { REHEARSAL_SCENARIOS } from "../../src/application/rehearsal/scenarios.ts"
import type { RehearsalFixtureDefinition } from "../../src/application/rehearsal/types.ts"
import { settingsFor } from "./helpers.ts"

describe("rehearsal fixture catalog", () => {
  it("defines the four stable fixtures with synthetic labels and route dependencies", () => {
    assert.deepEqual(REHEARSAL_FIXTURES.map((fixture) => fixture.id), ["single-repo", "multi-repo-leg", "multi-leg-after", "release-leg"])
    const single = fixtureById("single-repo")
    assert.deepEqual(single.legs.map((leg) => leg.repos), [["fixture-repo"]])
    assert.equal(single.legs[0]!.release, false)

    const multiRepo = fixtureById("multi-repo-leg")
    assert.deepEqual(multiRepo.legs[0]!.repos, ["fixture-core", "fixture-api", "fixture-web"])

    const multiLeg = fixtureById("multi-leg-after")
    assert.equal(multiLeg.legs.length, 4)
    assert.deepEqual(legDependencies(multiLeg, 0), [])
    assert.deepEqual(legDependencies(multiLeg, 1), [0])
    assert.deepEqual(legDependencies(multiLeg, 2), [0])
    assert.deepEqual(legDependencies(multiLeg, 3), [1, 2])

    const release = fixtureById("release-leg")
    assert.equal(release.legs[0]!.release, true)
    assert.equal(release.legs[1]!.release, false)
    assert.deepEqual(legDependencies(release, 1), [0])
  })

  it("validates the [release] fixture against a configured release adapter", () => {
    const release = fixtureById("release-leg")
    const noAdapter = fixtureApplicability(release, settingsFor({}))
    assert.equal(noAdapter.applicable, false)
    assert.equal(noAdapter.reasons[0]!.settingPath, "release.adapter")
    assert.match(noAdapter.reasons[0]!.message, /release adapter/i)

    const withAdapter = fixtureApplicability(release, settingsFor({ release: { adapter: "command" } }))
    assert.equal(withAdapter.applicable, true)
    assert.deepEqual(withAdapter.reasons, [])

    assert.equal(fixtureApplicability(fixtureById("single-repo"), settingsFor({})).applicable, true)
  })
})

describe("rehearsal scenario applicability", () => {
  const single = fixtureById("single-repo")
  const multiLeg = fixtureById("multi-leg-after")
  const release = fixtureById("release-leg")

  it("exposes every scenario with structured blocking reasons and setting links", () => {
    assert.deepEqual(REHEARSAL_SCENARIOS.map((scenario) => scenario.id), [
      "happy-path",
      "local-checks-fail",
      "reviewer-findings",
      "branch-ci-fail",
      "target-ci-fail",
      "approval-stop",
      "waiting-manual-pr-merge",
      "budget-check-fixes",
      "budget-dev-turns",
      "budget-target-ci-fixes",
    ])
    const settings = settingsFor({})
    assert.equal(scenarioApplicability("happy-path", single, settings).applicable, true)
    assert.equal(scenarioApplicability("happy-path", release, settings).applicable, false)
  })

  it("requires local checks, reviewers and both CI targets for their scenarios", () => {
    const offSettings = settingsFor({
      run: { local_checks: "off", reviewers: [], ci: { run_on: [] } },
      ci: { adapter: "none" },
      vcs: { push_branch: false },
    })
    const checks = scenarioApplicability("local-checks-fail", single, offSettings)
    assert.equal(checks.applicable, false)
    assert.ok(checks.reasons.some((reason) => reason.settingPath === "run.local_checks"))
    assert.ok(scenarioApplicability("budget-check-fixes", single, offSettings).reasons.some((reason) => reason.settingPath === "run.local_checks"))

    const review = scenarioApplicability("reviewer-findings", single, offSettings)
    assert.equal(review.applicable, false)
    assert.ok(review.reasons.some((reason) => reason.settingPath === "run.reviewers"))
    assert.ok(scenarioApplicability("budget-dev-turns", single, offSettings).reasons.some((reason) => reason.settingPath === "run.reviewers"))

    const branch = scenarioApplicability("branch-ci-fail", single, offSettings)
    assert.equal(branch.applicable, false)
    const branchPaths = branch.reasons.map((reason) => reason.settingPath)
    assert.ok(branchPaths.includes("ci.adapter"))
    assert.ok(branchPaths.includes("run.ci.run_on"))
    assert.ok(branchPaths.includes("vcs.push_branch"))

    const target = scenarioApplicability("target-ci-fail", single, offSettings)
    assert.equal(target.applicable, false)
    assert.ok(target.reasons.some((reason) => reason.settingPath === "ci.adapter"))
    assert.ok(target.reasons.some((reason) => reason.settingPath === "run.ci.run_on"))
  })

  it("applies budget-target-ci-fixes only with a CI adapter and main watched", () => {
    const noCi = settingsFor({ ci: { adapter: "none" }, run: { ci: { run_on: ["main"] } } })
    const missingAdapter = scenarioApplicability("budget-target-ci-fixes", single, noCi)
    assert.equal(missingAdapter.applicable, false)
    const adapterReason = missingAdapter.reasons.find((reason) => reason.settingPath === "ci.adapter")
    assert.ok(adapterReason)
    assert.equal(adapterReason.code, "ci-adapter-missing")
    assert.match(adapterReason.message, /CI adapter other than none/i)

    const noMain = settingsFor({ ci: { adapter: "github-actions" }, run: { ci: { run_on: ["branch"] } } })
    const missingMain = scenarioApplicability("budget-target-ci-fixes", single, noMain)
    assert.equal(missingMain.applicable, false)
    const runOnReason = missingMain.reasons.find((reason) => reason.settingPath === "run.ci.run_on")
    assert.ok(runOnReason)
    assert.equal(runOnReason.code, "target-ci-not-watched")
    assert.match(runOnReason.message, /omits main/i)

    const valid = settingsFor({ ci: { adapter: "github-actions" }, run: { ci: { run_on: ["main"] } } })
    const applicable = scenarioApplicability("budget-target-ci-fixes", single, valid)
    assert.equal(applicable.applicable, true)
    assert.deepEqual(applicable.reasons, [])
  })

  it("applies branch CI only with push_branch true and target CI only with main watched", () => {
    const notPushed = settingsFor({ ci: { adapter: "github-actions" }, run: { ci: { run_on: ["branch", "main"] } }, vcs: { push_branch: false } })
    const branch = scenarioApplicability("branch-ci-fail", single, notPushed)
    assert.equal(branch.applicable, false)
    assert.ok(branch.reasons.some((reason) => reason.settingPath === "vcs.push_branch"))

    const onlyBranch = settingsFor({ ci: { adapter: "github-actions" }, run: { ci: { run_on: ["branch"] } } })
    assert.equal(scenarioApplicability("branch-ci-fail", single, onlyBranch).applicable, true)
    const target = scenarioApplicability("target-ci-fail", single, onlyBranch)
    assert.equal(target.applicable, false)
    assert.ok(target.reasons.some((reason) => reason.settingPath === "run.ci.run_on"))

    const onlyMain = settingsFor({ ci: { adapter: "github-actions" }, run: { ci: { run_on: ["main"] } } })
    assert.equal(scenarioApplicability("target-ci-fail", single, onlyMain).applicable, true)
    assert.equal(scenarioApplicability("branch-ci-fail", single, onlyMain).applicable, false)
  })

  it("computes the effective gate point for single, multi-leg halt and nonstop routes", () => {
    const never = settingsFor({ run: { human_review_point: "never", legs: "halt" } })
    assert.equal(scenarioApplicability("approval-stop", single, never).applicable, false)
    assert.ok(scenarioApplicability("approval-stop", single, never).reasons.some((reason) => reason.settingPath === "run.human_review_point"))
    // Multi-leg halt derives before-merge at every leg even when human_review_point is never.
    assert.equal(scenarioApplicability("approval-stop", multiLeg, never).applicable, true)
    assert.deepEqual(eligibleLegIndices("approval-stop", multiLeg, never), [0, 1, 2, 3])

    const nonstopNever = settingsFor({ run: { human_review_point: "never", legs: "nonstop" } })
    assert.equal(scenarioApplicability("approval-stop", multiLeg, nonstopNever).applicable, false)
    assert.match(scenarioApplicability("approval-stop", multiLeg, nonstopNever).reasons[0]!.message, /run\.legs: nonstop/)

    const nonstopBeforeMerge = settingsFor({ run: { human_review_point: "before-merge", legs: "nonstop" } })
    assert.equal(scenarioApplicability("approval-stop", multiLeg, nonstopBeforeMerge).applicable, true)
    assert.deepEqual(eligibleLegIndices("approval-stop", multiLeg, nonstopBeforeMerge), [0])

    const beforePush = settingsFor({ run: { human_review_point: "before-push" } })
    assert.equal(scenarioApplicability("approval-stop", single, beforePush).applicable, true)
  })

  it("requires pull-request mode, a PR-capable forge and a pushed branch for manual PR wait", () => {
    const local = settingsFor({ forge: { adapter: "github" } })
    const localReasons = scenarioApplicability("waiting-manual-pr-merge", single, local)
    assert.equal(localReasons.applicable, false)
    assert.ok(localReasons.reasons.some((reason) => reason.settingPath === "vcs.merge.mode"))

    const prNoForge = settingsFor({ vcs: { merge: { mode: "pull-request" } }, forge: { adapter: "none" } })
    const noForge = scenarioApplicability("waiting-manual-pr-merge", single, prNoForge)
    assert.equal(noForge.applicable, false)
    assert.ok(noForge.reasons.some((reason) => reason.settingPath === "forge.adapter"))

    const prNotPushed = settingsFor({ vcs: { merge: { mode: "pull-request" }, push_branch: false }, forge: { adapter: "github" } })
    const notPushed = scenarioApplicability("waiting-manual-pr-merge", single, prNotPushed)
    assert.equal(notPushed.applicable, false)
    assert.deepEqual(notPushed.reasons.map((reason) => reason.settingPath), ["vcs.push_branch"])
    assert.equal(notPushed.reasons[0]!.code, "branch-not-published")

    const pr = settingsFor({ vcs: { merge: { mode: "pull-request" }, push_branch: true }, forge: { adapter: "github" } })
    // push_branch true.
    assert.equal(scenarioApplicability("waiting-manual-pr-merge", single, pr).applicable, true)
    assert.equal(scenarioApplicability("waiting-manual-pr-merge", release, pr).applicable, false, "release fixture still needs a release adapter")
  })

  it("targets the first eligible leg in route order and the first eligible repository", () => {
    const multiRepo = fixtureById("multi-repo-leg")
    const settings = settingsFor({ ci: { adapter: "github-actions" } })
    assert.deepEqual(firstEligibleTarget("branch-ci-fail", multiRepo, settings), { legIndex: 0, repoIndex: 0, repo: "fixture-core" })
    assert.deepEqual(firstEligibleTarget("branch-ci-fail", multiLeg, settings), { legIndex: 0, repoIndex: 0, repo: "fixture-foundation" })
    // In nonstop mode later legs have no gate, so the only eligible target is the first leg.
    const nonstop = settingsFor({ run: { legs: "nonstop" } })
    assert.deepEqual(eligibleLegIndices("approval-stop", multiLeg, nonstop), [0])
    // A fixture with no repositories has no eligible target.
    const empty = { id: multiLeg.id, label: multiLeg.label, description: multiLeg.description, legs: [{ index: 0, repos: [], release: false, after: [], summary: "empty" }] } as unknown as RehearsalFixtureDefinition
    const emptyResult = scenarioApplicability("branch-ci-fail", empty, settings)
    assert.equal(emptyResult.applicable, false)
    assert.ok(emptyResult.reasons.some((reason) => reason.code === "no-eligible-target"))
  })
})
