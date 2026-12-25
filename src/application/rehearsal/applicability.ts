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

function scenarioReasons(scenarioId: RehearsalScenarioId, fixture: RehearsalFixtureDefinition, settings: RehearsalSettings): RehearsalBlockingReason[] {
  const reasons: RehearsalBlockingReason[] = []
  const add = (code: string, path: string, message: string) => reasons.push(reason(code, path, message))
  switch (scenarioId) {
    case "happy-path":
      break
    case "local-checks-fail":
    case "budget-check-fixes":
      if (!settings.localChecks) add("local-checks-off", "run.local_checks", "Local checks are off (run.local_checks: off), so no local check can fail or need a fixer.")
      break
    case "reviewer-findings":
    case "budget-dev-turns":
      if (settings.reviewers.length === 0) add("no-reviewers", "run.reviewers", "At least one independent reviewer must be configured (run.reviewers is empty).")
      break
    case "branch-ci-fail":
      if (settings.ciAdapter === "none") add("ci-adapter-missing", "ci.adapter", "Branch CI failure needs a CI adapter other than none (ci.adapter is none).")
      if (!settings.pushBranch) add("branch-not-published", "vcs.push_branch", "Branch CI needs vcs.push_branch: true; the task branch is not published.")
      if (!settings.ciRunOn.includes("branch")) add("branch-ci-not-watched", "run.ci.run_on", "Branch CI is not watched (run.ci.run_on omits branch).")
      break
    case "target-ci-fail":
    case "budget-target-ci-fixes":
      if (settings.ciAdapter === "none") add("ci-adapter-missing", "ci.adapter", "Target CI failure needs a CI adapter other than none (ci.adapter is none).")
      if (!settings.ciRunOn.includes("main")) add("target-ci-not-watched", "run.ci.run_on", "Target CI is not watched (run.ci.run_on omits main).")
      break
    case "approval-stop": {
      const hasGate = fixture.legs.some((leg) => effectiveGatePoint(leg.index, fixture.legs.length, settings) !== "never")
      if (!hasGate) {
        const multiNonstop = fixture.legs.length > 1 && settings.legs === "nonstop"
        add(
          "no-effective-gate",
          "run.human_review_point",
          multiNonstop
            ? "No effective human gate: with run.legs: nonstop only the first leg uses run.human_review_point, which is never."
            : "No effective human gate: run.human_review_point is never.",
        )
      }
      break
    }
    case "waiting-manual-pr-merge":
      if (settings.mergeMode !== "pull-request") add("merge-mode-not-pr", "vcs.merge.mode", "Waiting for a manual pull-request merge needs vcs.merge.mode: pull-request.")
      if (settings.forgeAdapter === "none") add("forge-adapter-missing", "forge.adapter", "A pull request needs a PR-capable forge adapter (forge.adapter is none).")
      if (!settings.pushBranch) add("branch-not-published", "vcs.push_branch", "A pull request needs vcs.push_branch: true; the task branch is not published.")
      break
  }
  return reasons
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
