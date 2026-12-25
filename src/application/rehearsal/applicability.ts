import type {
  RehearsalApplicability,
  RehearsalBlockingReason,
  RehearsalFixtureId,
  RehearsalScenarioId,
} from "../../ui/contracts/index.ts"
import { branchCiActive, effectiveGatePoint, settingsFromEffective, targetCiActive, type RehearsalFaultTarget, type RehearsalFixtureDefinition, type RehearsalSettings } from "./types.ts"
import { REHEARSAL_FIXTURES } from "./fixtures.ts"
import { scenarioById } from "./scenarios.ts"

export { settingsFromEffective }

const SETTING_LABELS: Record<string, string> = {
  "release.adapter": "Release adapter",
  "run.local_checks": "Local checks",
  "run.reviewers": "Independent reviewers",
  "run.review_gate": "Automated review gate",
  "run.max_dev_turns": "Max development turns",
  "run.max_check_fixes": "Max check fixes",
  "run.ci.max_fix_turns": "Max CI fix turns",
  "run.ci.run_on": "CI targets",
  "run.ci.on_red_main": "When CI fails on main",
  "run.human_review_point": "Human review point",
  "run.legs": "Multi-leg approval",
  "ci.adapter": "CI adapter",
  "vcs.merge.mode": "Merge mode",
  "vcs.push_branch": "Publish task branch",
  "forge.adapter": "Forge adapter",
}

function reason(code: string, settingPath: string, message: string): RehearsalBlockingReason {
  return {
    code,
    message,
    settingPath,
    settingLabel: SETTING_LABELS[settingPath] ?? settingPath,
  }
}

function noEligibleTarget(scenarioId: RehearsalScenarioId): RehearsalBlockingReason {
  return {
    code: "no-eligible-target",
    message: `Scenario ${scenarioId} has no eligible leg or repository on this route fixture.`,
    settingPath: null,
    settingLabel: null,
  }
}

/** Fixture applicability from the effective draft configuration. */
export function fixtureApplicability(fixture: RehearsalFixtureDefinition, settings: RehearsalSettings): RehearsalApplicability {
  const reasons: RehearsalBlockingReason[] = []
  if (fixture.legs.some((leg) => leg.release) && settings.releaseAdapter === "none") {
    reasons.push(reason(
      "release-adapter-missing",
      "release.adapter",
      "A [release] leg needs a release adapter other than none (release.adapter is none).",
    ))
  }
  return { applicable: reasons.length === 0, reasons }
}

/** Legs able to receive the scenario's injected fault, in route order. */
export function eligibleLegIndices(scenarioId: RehearsalScenarioId, fixture: RehearsalFixtureDefinition, settings: RehearsalSettings): number[] {
  if (scenarioId === "approval-stop") {
    return fixture.legs
      .filter((leg) => effectiveGatePoint(leg.index, fixture.legs.length, settings) !== "never")
      .map((leg) => leg.index)
  }
  return fixture.legs.filter((leg) => leg.repos.length > 0).map((leg) => leg.index)
}

/**
 * First eligible leg in route order, then first eligible repository in that leg's repository
 * order. A scenario without an eligible target is inapplicable.
 */
export function firstEligibleTarget(scenarioId: RehearsalScenarioId, fixture: RehearsalFixtureDefinition, settings: RehearsalSettings): RehearsalFaultTarget | undefined {
  const fault = scenarioById(scenarioId).fault
  if (fault === "none") return undefined
  for (const legIndex of eligibleLegIndices(scenarioId, fixture, settings)) {
    const leg = fixture.legs[legIndex]!
    if (leg.repos.length === 0) continue
    return { legIndex, repoIndex: 0, repo: leg.repos[0]! }
  }
  return undefined
}

function localCheckReasons(settings: RehearsalSettings): RehearsalBlockingReason[] {
  if (settings.localChecks) return []
  return [reason("local-checks-off", "run.local_checks", "Local checks are off (run.local_checks: off), so no local check can fail or need a fixer.")]
}

function reviewerReasons(settings: RehearsalSettings): RehearsalBlockingReason[] {
  if (settings.reviewers.length > 0) return []
  return [reason("no-reviewers", "run.reviewers", "At least one independent reviewer must be configured (run.reviewers is empty).")]
}

function branchCiReasons(settings: RehearsalSettings): RehearsalBlockingReason[] {
  const reasons: RehearsalBlockingReason[] = []
  if (settings.ciAdapter === "none") reasons.push(reason("ci-adapter-missing", "ci.adapter", "Branch CI failure needs a CI adapter other than none (ci.adapter is none)."))
  if (!settings.pushBranch) reasons.push(reason("branch-not-published", "vcs.push_branch", "Branch CI needs vcs.push_branch: true; the task branch is not published."))
  if (!settings.ciRunOn.includes("branch")) reasons.push(reason("branch-ci-not-watched", "run.ci.run_on", "Branch CI is not watched (run.ci.run_on omits branch)."))
  return reasons
}

function targetCiReasons(settings: RehearsalSettings): RehearsalBlockingReason[] {
  const reasons: RehearsalBlockingReason[] = []
  if (settings.ciAdapter === "none") reasons.push(reason("ci-adapter-missing", "ci.adapter", "Target CI failure needs a CI adapter other than none (ci.adapter is none)."))
  if (!settings.ciRunOn.includes("main")) reasons.push(reason("target-ci-not-watched", "run.ci.run_on", "Target CI is not watched (run.ci.run_on omits main)."))
  return reasons
}

function approvalReasons(fixture: RehearsalFixtureDefinition, settings: RehearsalSettings): RehearsalBlockingReason[] {
  const hasGate = fixture.legs.some((leg) => effectiveGatePoint(leg.index, fixture.legs.length, settings) !== "never")
  if (hasGate) return []
  const multiNonstop = fixture.legs.length > 1 && settings.legs === "nonstop"
  const message = multiNonstop
    ? "No effective human gate: with run.legs: nonstop only the first leg uses run.human_review_point, which is never."
    : "No effective human gate: run.human_review_point is never."
  return [reason("no-effective-gate", "run.human_review_point", message)]
}

function manualPrReasons(settings: RehearsalSettings): RehearsalBlockingReason[] {
  const reasons: RehearsalBlockingReason[] = []
  if (settings.mergeMode !== "pull-request") reasons.push(reason("merge-mode-not-pr", "vcs.merge.mode", "Waiting for a manual pull-request merge needs vcs.merge.mode: pull-request."))
  if (settings.forgeAdapter === "none") reasons.push(reason("forge-adapter-missing", "forge.adapter", "A pull request needs a PR-capable forge adapter (forge.adapter is none)."))
  if (!settings.pushBranch) reasons.push(reason("branch-not-published", "vcs.push_branch", "A pull request needs vcs.push_branch: true; the task branch is not published."))
  return reasons
}

type ReasonBuilder = (fixture: RehearsalFixtureDefinition, settings: RehearsalSettings) => RehearsalBlockingReason[]

const REASON_BUILDERS: Partial<Record<RehearsalScenarioId, ReasonBuilder>> = {
  "local-checks-fail": (_fixture, settings) => localCheckReasons(settings),
  "budget-check-fixes": (_fixture, settings) => localCheckReasons(settings),
  "reviewer-findings": (_fixture, settings) => reviewerReasons(settings),
  "budget-dev-turns": (_fixture, settings) => reviewerReasons(settings),
  "branch-ci-fail": (_fixture, settings) => branchCiReasons(settings),
  "target-ci-fail": (_fixture, settings) => targetCiReasons(settings),
  "budget-target-ci-fixes": (_fixture, settings) => targetCiReasons(settings),
  "approval-stop": (fixture, settings) => approvalReasons(fixture, settings),
  "waiting-manual-pr-merge": (_fixture, settings) => manualPrReasons(settings),
}

function scenarioReasons(scenarioId: RehearsalScenarioId, fixture: RehearsalFixtureDefinition, settings: RehearsalSettings): RehearsalBlockingReason[] {
  const builder = REASON_BUILDERS[scenarioId]
  return builder ? builder(fixture, settings) : []
}

/** Applicability of one scenario on one fixture for the effective draft settings. */
export function scenarioApplicability(
  scenarioId: RehearsalScenarioId,
  fixture: RehearsalFixtureDefinition,
  settings: RehearsalSettings,
): RehearsalApplicability {
  const fixtureResult = fixtureApplicability(fixture, settings)
  const reasons: RehearsalBlockingReason[] = [...fixtureResult.reasons]
  const seen = new Set(reasons.map((entry) => `${entry.code}|${entry.settingPath}`))
  const push = (entry: RehearsalBlockingReason) => {
    const key = `${entry.code}|${entry.settingPath}`
    if (seen.has(key)) return
    seen.add(key)
    reasons.push(entry)
  }
  for (const entry of scenarioReasons(scenarioId, fixture, settings)) push(entry)
  const fault = scenarioById(scenarioId).fault
  if (fault !== "none" && firstEligibleTarget(scenarioId, fixture, settings) === undefined) push(noEligibleTarget(scenarioId))
  return { applicable: reasons.length === 0, reasons }
}

export function applicabilityForFixture(fixtureId: RehearsalFixtureId, settings: RehearsalSettings): RehearsalApplicability {
  const fixture = REHEARSAL_FIXTURES.find((entry) => entry.id === fixtureId)
  if (!fixture) return { applicable: false, reasons: [noEligibleTarget("happy-path")] }
  return fixtureApplicability(fixture, settings)
}

/** Settings preconditions used by tests and UI summaries. */
export function rehearsalCapabilities(settings: RehearsalSettings): { branchCi: boolean; targetCi: boolean } {
  return { branchCi: branchCiActive(settings), targetCi: targetCiActive(settings) }
}
