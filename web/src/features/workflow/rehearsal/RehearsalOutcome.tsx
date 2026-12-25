import type { RehearsalBudgets, RehearsalFindings, RehearsalOutcome as RehearsalOutcomeModel, RehearsalRetries } from "../../../../../src/ui/contracts/index.ts"

export interface RehearsalOutcomeProps {
  readonly outcome: RehearsalOutcomeModel
  readonly findings: RehearsalFindings
  readonly budgets: RehearsalBudgets
  readonly retries: RehearsalRetries
}

function statusLabel(status: RehearsalOutcomeModel["status"]): string {
  if (status === "done") return "Done"
  if (status === "waiting") return "Waiting for a manual pull-request merge"
  return "Stopped"
}

/** The final outcome: done, stopped with the real engine reason, or waiting for a manual merge. */
export function RehearsalOutcome({ outcome, findings, budgets, retries }: RehearsalOutcomeProps) {
  const detail = outcome.reason ?? outcome.message
  return (
    <section className={`rehearsal-outcome is-${outcome.status}`} aria-label="Final outcome" data-outcome-status={outcome.status}>
      <h3>Final outcome</h3>
      <p className="rehearsal-outcome-status" data-testid="rehearsal-outcome-status">{statusLabel(outcome.status)}</p>
      <p className="rehearsal-outcome-detail" role="note">{detail}</p>
      <dl className="rehearsal-accounting" aria-label="Final budget and retry accounting">
        <div data-budget-key={budgets.devTurns.key}>
          <dt>{budgets.devTurns.label}</dt>
          <dd>{budgets.devTurns.used} / {budgets.devTurns.max}</dd>
        </div>
        <div data-budget-key={budgets.checkFixes.key}>
          <dt>{budgets.checkFixes.label}</dt>
          <dd>{budgets.checkFixes.used} / {budgets.checkFixes.max}</dd>
        </div>
        <div data-budget-key={budgets.targetCiFixes.key}>
          <dt>{budgets.targetCiFixes.label}</dt>
          <dd>{budgets.targetCiFixes.used} / {budgets.targetCiFixes.max}</dd>
        </div>
        <div data-retries-total={retries.total}>
          <dt>Retries</dt>
          <dd>{retries.total} (dev {retries.devTurns}, checks {retries.checkFixes}, target CI {retries.targetCiFixes})</dd>
        </div>
      </dl>
      <p className="rehearsal-findings" data-findings-actionable={findings.actionable}>
        Review gate <b>{findings.gate}</b>: {findings.actionable} actionable finding(s) from {findings.mustFix} MUST-FIX and {findings.note} NOTE over {findings.rounds} round(s), {findings.reworkRounds} rework round(s).
      </p>
    </section>
  )
}
