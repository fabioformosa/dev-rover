import type {
  RehearsalBudgets,
  RehearsalGraphEdge,
  RehearsalRetries,
  RehearsalTick,
  RehearsalTimeline as RehearsalTimelineModel,
  RehearsalWorkflowGraph,
} from "../../../../../src/ui/contracts/index.ts"

export interface RehearsalTimelineProps {
  readonly timeline: RehearsalTimelineModel
  readonly workflow: RehearsalWorkflowGraph
  readonly currentTick: RehearsalTick | undefined
  readonly tickIndex: number
}

function loopLabel(edge: RehearsalGraphEdge): string {
  const kind = edge.loopKind ?? "loop"
  return `${kind} feedback loop (${edge.id})`
}

function statusLabel(status: RehearsalTick["events"][number]["status"]): string {
  switch (status) {
    case "done": return "Done"
    case "failed": return "Failed"
    case "rework": return "Rework"
    case "gate": return "Gate approved"
    case "wait": return "Waiting"
    case "stopped": return "Stopped"
    case "info": return "Info"
  }
}

function tickState(tickIndex: number, currentIndex: number): "current" | "past" | "upcoming" {
  if (tickIndex === currentIndex) return "current"
  return tickIndex < currentIndex ? "past" : "upcoming"
}

function Accounting({ budgets, retries }: { readonly budgets: RehearsalBudgets; readonly retries: RehearsalRetries }) {
  return (
    <section className="rehearsal-accounting-section" aria-label="Retry and budget accounting">
      <h3>Retries and budgets</h3>
      <dl className="rehearsal-accounting">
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
    </section>
  )
}

/**
 * Full workflow graph highlighting plus the tick timeline/log. Every active node and feedback-loop
 * edge of the current tick carries data-active/aria-current; all ticks keep leg/repository context.
 */
export function RehearsalTimeline({ timeline, workflow, currentTick, tickIndex }: RehearsalTimelineProps) {
  const activeNodeIds = currentTick?.activeNodeIds ?? []
  const activeLoopIds = currentTick?.activeLoopIds ?? []
  const stepNodes = workflow.nodes.filter((node) => node.kind === "step" || node.kind === "leg" || node.kind === "repo")
  const feedbackEdges = workflow.edges.filter((edge) => edge.kind === "feedback")
  const activeLabels = workflow.nodes
    .filter((node) => activeNodeIds.includes(node.id))
    .map((node) => node.repo ? `${node.label}` : node.label)
  const activeLoopLabels = feedbackEdges.filter((edge) => activeLoopIds.includes(edge.id)).map(loopLabel)
  const budgets = currentTick?.budgets ?? timeline.budgets
  const retries = currentTick?.retries ?? timeline.retries

  return (
    <div className="rehearsal-timeline">
      <section className="rehearsal-graph" aria-label="Rehearsal workflow highlighting">
        <h3>Active steps and loops</h3>
        <p className="rehearsal-active-summary" role="status">
          Tick {currentTick?.index ?? 0}: {activeLabels.length > 0 ? activeLabels.join(", ") : "no active step"}
          {activeLoopLabels.length > 0 ? ` - ${activeLoopLabels.join(", ")}` : ""}
        </p>
        <ul className="rehearsal-nodes" aria-label="Workflow nodes">
          {stepNodes.map((node) => {
            const active = activeNodeIds.includes(node.id)
            return (
              <li
                key={node.id}
                data-rehearsal-node-id={node.id}
                data-active={active ? "true" : "false"}
                aria-current={active ? "true" : undefined}
                className={`rehearsal-node is-${node.kind}${active ? " is-active" : ""}`}
              >
                <span>{node.label}</span>
                {node.repo ? <small>{node.repo}</small> : null}
              </li>
            )
          })}
        </ul>
        <h4>Feedback loops</h4>
        <ul className="rehearsal-loops" aria-label="Feedback loop edges">
          {feedbackEdges.map((edge) => {
            const active = activeLoopIds.includes(edge.id)
            return (
              <li
                key={edge.id}
                data-rehearsal-loop-id={edge.id}
                data-active={active ? "true" : "false"}
                aria-current={active ? "true" : undefined}
                className={`rehearsal-loop${active ? " is-active" : ""}`}
              >
                <span>{loopLabel(edge)}</span>
                <small>{edge.from} &rarr; {edge.to}</small>
              </li>
            )
          })}
        </ul>
      </section>

      <Accounting budgets={budgets} retries={retries} />

      <section className="rehearsal-log" aria-label="Rehearsal timeline log">
        <h3>Timeline</h3>
        <ol className="rehearsal-ticks">
          {timeline.ticks.map((tick) => {
            const state = tickState(tick.index, tickIndex)
            return (
              <li
                key={tick.index}
                className={`rehearsal-tick is-${state}`}
                data-tick-index={tick.index}
                data-tick-state={state}
                aria-current={tick.index === tickIndex ? "step" : undefined}
              >
                <header>
                  <b>Tick {tick.index}</b>
                  <span>{tick.retries.total} retr{tick.retries.total === 1 ? "y" : "ies"}</span>
                </header>
                <ul className="rehearsal-events">
                  {tick.events.map((event) => (
                    <li key={event.id} data-event-status={event.status} data-leg-index={event.legIndex}>
                      <span className="rehearsal-event-context">
                        Leg {event.legIndex + 1}{event.repo ? ` - ${event.repo}` : ""}
                      </span>
                      {event.loopId ? <span className="rehearsal-event-loop">loop {event.loopId}</span> : null}
                      <span className={`rehearsal-event-status is-${event.status}`}>{statusLabel(event.status)}</span>
                      <span className="rehearsal-event-message">{event.message}</span>
                    </li>
                  ))}
                </ul>
              </li>
            )
          })}
        </ol>
      </section>
    </div>
  )
}
