import type { RehearsalScenarioId } from "../../ui/contracts/index.ts"

export type RehearsalFaultKind =
  | "none"
  | "local-checks"
  | "reviewer-findings"
  | "branch-ci"
  | "target-ci"
  | "approval"
  | "manual-pr-wait"
  | "budget-check-fixes"
  | "budget-dev-turns"
  | "budget-target-ci-fixes"

export interface RehearsalScenarioDefinition {
  readonly id: RehearsalScenarioId
  readonly label: string
  readonly description: string
  readonly fault: RehearsalFaultKind
}

/** The fixed rehearsal scenario catalog. Route shape stays in the fixture catalog. */
export const REHEARSAL_SCENARIOS: readonly RehearsalScenarioDefinition[] = [
  {
    id: "happy-path",
    label: "Happy path",
    description: "No injected fault: every leg completes and the run finishes done.",
    fault: "none",
  },
  {
    id: "local-checks-fail",
    label: "Local checks fail once",
    description: "A blocking local check fails once, the check-fixer repairs it using run.max_check_fixes, then the run recovers.",
    fault: "local-checks",
  },
  {
    id: "reviewer-findings",
    label: "Reviewer findings",
    description: "Reviewers return one MUST-FIX and one NOTE; run.review_gate selects none, must-fix or all, then the next round passes.",
    fault: "reviewer-findings",
  },
  {
    id: "branch-ci-fail",
    label: "Branch CI fails once",
    description: "The first branch CI run is red; rework consumes run.max_dev_turns, then branch CI is green.",
    fault: "branch-ci",
  },
  {
    id: "target-ci-fail",
    label: "Target CI fails once",
    description: "The first target CI run is red; it recovers only in local merge mode with run.ci.on_red_main: fix-forward and remaining run.ci.max_fix_turns.",
    fault: "target-ci",
  },
  {
    id: "approval-stop",
    label: "Approval stop",
    description: "The human refuses at the first effective gate and the run stops without merging.",
    fault: "approval",
  },
  {
    id: "waiting-manual-pr-merge",
    label: "Waiting for manual PR merge",
    description: "A pull request opens and the run waits for a person to merge it.",
    fault: "manual-pr-wait",
  },
  {
    id: "budget-check-fixes",
    label: "Exhaust check-fixer budget",
    description: "A local check keeps failing until run.max_check_fixes is spent and the run stops with the engine check reason.",
    fault: "budget-check-fixes",
  },
  {
    id: "budget-dev-turns",
    label: "Exhaust development budget",
    description: "Reviewer MUST-FIX findings persist until run.max_dev_turns is spent (with review_gate none they are not actionable and the run finishes).",
    fault: "budget-dev-turns",
  },
  {
    id: "budget-target-ci-fixes",
    label: "Exhaust target CI fix budget",
    description: "Target CI stays red until run.ci.max_fix_turns is spent; pull-request mode and non-fix-forward policies stop immediately.",
    fault: "budget-target-ci-fixes",
  },
]

export function scenarioById(id: RehearsalScenarioId): RehearsalScenarioDefinition {
  const found = REHEARSAL_SCENARIOS.find((scenario) => scenario.id === id)
  if (!found) throw new Error(`Unknown rehearsal scenario: ${id}`)
  return found
}
