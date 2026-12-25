import { useEffect, useId, useState, type DragEvent } from "react"
import type {
  HumanReviewPoint,
  WorkflowCheckpoint,
  WorkflowCheckpointSlot,
  WorkflowLane,
  WorkflowLoop,
  WorkflowProvenance,
  WorkflowStep,
  WorkflowTab,
} from "../../../src/ui/contracts/index.ts"
import { originLabel, type WorkflowLens } from "../workflow-model.ts"

export function tabHasLensMatch(step: WorkflowStep, provenance: ReadonlyMap<string, WorkflowProvenance>, lens: WorkflowLens): boolean {
  if (lens === "all") return true
  if (step.source === "fixed") return false
  return step.keys.some((key) => provenance.get(key)?.origin === lens)
}

function stepOrigins(step: WorkflowStep, provenance: ReadonlyMap<string, WorkflowProvenance>): string[] {
  const origins = new Set<string>()
  for (const key of step.keys) {
    const origin = provenance.get(key)?.origin
    if (origin) origins.add(origin)
  }
  return [...origins]
}

function stepStateLabel(state: WorkflowStep["state"]): string {
  if (state === "off") return "Off"
  if (state === "conditional") return "Conditional"
  return "On"
}

function stepAriaLabel(step: WorkflowStep, stateLabel: string): string {
  const base = `${step.label}. ${step.summary}. ${stateLabel}`
  return step.reason ? base + ": " + step.reason : base
}

function StepCard({
  step,
  selected,
  provenance,
  lens,
  rehearsalActive,
  onSelect,
}: {
  readonly step: WorkflowStep
  readonly selected: boolean
  readonly provenance: ReadonlyMap<string, WorkflowProvenance>
  readonly lens: WorkflowLens
  readonly rehearsalActive: boolean
  readonly onSelect: () => void
}) {
  const matched = tabHasLensMatch(step, provenance, lens)
  const origins = stepOrigins(step, provenance)
  const stateLabel = stepStateLabel(step.state)
  return (
    <li className="workflow-step-item">
      <button
        type="button"
        className={[
          "workflow-step",
          `is-${step.state}`,
          selected ? "is-selected" : "",
          rehearsalActive ? "is-rehearsal-active" : "",
          matched ? "" : "is-dimmed",
        ].filter(Boolean).join(" ")}
        aria-pressed={selected}
        aria-label={stepAriaLabel(step, stateLabel)}
        data-step-id={step.id}
        data-state={step.state}
        data-lens-match={matched ? "true" : "false"}
        data-rehearsal-active={rehearsalActive ? "true" : "false"}
        onClick={onSelect}
      >
        <span className="workflow-step-heading">
          <strong>{step.label}</strong>
          <span className={`workflow-step-state is-${step.state}`}>{stateLabel}</span>
        </span>
        <span className="workflow-step-summary">{step.summary}</span>
        {origins.length > 0 ? (
          <span className="workflow-step-tags">
            {origins.map((origin) => <span key={origin} className={`workspace-origin-tag is-${origin}`}>{originLabel(origin as never)}</span>)}
          </span>
        ) : null}
      </button>
      {step.reason ? <p className="workflow-step-reason" data-reason-for={step.id}>{step.reason}</p> : null}
      {step.readOnlyExplanation ? <p className="workflow-step-readonly" data-readonly-for={step.id}>{step.readOnlyExplanation}</p> : null}
    </li>
  )
}

function SlotZone({
  slot,
  checkpoint,
  onPlace,
}: {
  readonly slot: WorkflowCheckpointSlot
  readonly checkpoint: WorkflowCheckpoint
  readonly onPlace: (slot: WorkflowCheckpointSlot) => void
}) {
  const reasonId = useId()
  const active = checkpoint.value === slot.value
  const [over, setOver] = useState(false)
  const onDragOver = (event: DragEvent<HTMLDivElement>) => {
    event.preventDefault()
    setOver(true)
  }
  const onDrop = (event: DragEvent<HTMLDivElement>) => {
    event.preventDefault()
    setOver(false)
    onPlace(slot)
  }
  const classes = ["workflow-slot", slot.valid ? "is-valid" : "is-invalid", active ? "is-active" : "", over ? "is-dragover" : ""].filter(Boolean).join(" ")
  return (
    <div className={classes} data-slot={slot.value} data-slot-valid={slot.valid ? "true" : "false"} aria-label={`Checkpoint slot: ${slot.label}`} role="group" onDragOver={onDragOver} onDragLeave={() => setOver(false)} onDrop={onDrop}>
      {slot.valid ? (
        <button
          type="button"
          className="workflow-slot-button"
          disabled={active}
          aria-label={active ? `Checkpoint at ${slot.label}` : `Move checkpoint to ${slot.label}`}
          onClick={() => onPlace(slot)}
        >
          {active ? `Checkpoint here: ${slot.label}` : `Move checkpoint to ${slot.label}`}
        </button>
      ) : (
        <button
          type="button"
          className="workflow-slot-button"
          disabled
          aria-label={`Cannot place checkpoint ${slot.label}`}
          aria-describedby={reasonId}
        >
          {slot.label} unavailable
        </button>
      )}
      <p className="workflow-slot-reason" id={reasonId}>
        {slot.valid ? slot.description : slot.reason}
      </p>
    </div>
  )
}

function legGateLabel(leg: "first" | "later" | "every"): string {
  if (leg === "every") return "Every leg"
  if (leg === "first") return "First leg"
  return "Later legs"
}

function CheckpointPanel({
  checkpoint,
  onMove,
}: {
  readonly checkpoint: WorkflowCheckpoint
  readonly onMove: (point: HumanReviewPoint, message: string) => void
}) {
  const onDragStart = (event: DragEvent<HTMLDivElement>) => {
    event.dataTransfer?.setData("text/plain", checkpoint.value)
    if (event.dataTransfer) event.dataTransfer.effectAllowed = "move"
  }
  return (
    <section className="workflow-checkpoint-panel" aria-labelledby="workflow-checkpoint-title" data-checkpoint-value={checkpoint.value}>
      <div className="workflow-checkpoint-head">
        <h3 id="workflow-checkpoint-title">Human checkpoint</h3>
        <span className={`workflow-step-state is-${checkpoint.active ? "on" : "off"}`}>{checkpoint.active ? "On" : "Off"}</span>
      </div>
      {checkpoint.active ? (
        <div className="workflow-gate" draggable onDragStart={onDragStart} aria-label="Human checkpoint drag handle" role="button" tabIndex={0} onKeyDown={(event) => {
          if (event.key === "Enter" || event.key === " ") event.preventDefault()
        }}>
          <strong>{checkpoint.label}</strong>
          <span>{`run.human_review_point: ${checkpoint.value}`}</span>
        </div>
      ) : null}
      <p className="workflow-checkpoint-summary">{checkpoint.summary}</p>
      <p className="workflow-checkpoint-explanation">{checkpoint.explanation}</p>
      {checkpoint.active ? (
        <button type="button" className="btn sm" onClick={() => onMove("never", "Human checkpoint removed (run.human_review_point: never).")}>
          Remove human checkpoint
        </button>
      ) : null}
      <ul className="workflow-leg-gates" aria-label="Multi-leg approval rule">
        {checkpoint.legGates.map((gate, index) => (
          <li key={`${gate.leg}-${index}`} data-leg-gate={gate.leg} data-derived={gate.derived ? "true" : "false"}>
            <b>{legGateLabel(gate.leg)}</b>: {gate.point}{gate.derived ? " (derived)" : ""} — {gate.explanation}
          </li>
        ))}
      </ul>
      {checkpoint.notes.length > 0 ? (
        <ul className="workflow-checkpoint-notes" aria-label="Checkpoint context">
          {checkpoint.notes.map((note) => <li key={note}>{note}</li>)}
        </ul>
      ) : null}
      {!checkpoint.active ? <p className="workflow-sr-status" role="status">No human checkpoint is active on a single-leg run.</p> : null}
    </section>
  )
}

function laneSteps(lane: WorkflowLane, steps: readonly WorkflowStep[]): WorkflowStep[] {
  return steps.filter((step) => step.lane === lane.id)
}

export interface WorkflowDiagramProps {
  readonly tab: WorkflowTab
  readonly provenance: ReadonlyMap<string, WorkflowProvenance>
  readonly lens: WorkflowLens
  readonly selectedStepId: string | undefined
  readonly onSelectStep: (stepId: string) => void
  readonly onCheckpointChange: (point: HumanReviewPoint) => void
  readonly announce: (message: string) => void
  readonly rehearsalHighlight?: { readonly nodeIds: readonly string[]; readonly loopIds: readonly string[] } | null
}

export function WorkflowDiagram({ tab, provenance, lens, selectedStepId, onSelectStep, onCheckpointChange, announce, rehearsalHighlight }: WorkflowDiagramProps) {
  const checkpoint = tab.checkpoint
  const [rejection, setRejection] = useState<string | undefined>(undefined)

  useEffect(() => {
    setRejection(undefined)
  }, [tab.id])

  const placeOnSlot = (slot: WorkflowCheckpointSlot) => {
    if (!slot.valid) {
      const message = `Cannot move the human checkpoint to ${slot.label}: ${slot.reason ?? "this position is not valid for the current configuration."}`
      setRejection(message)
      announce(message)
      return
    }
    setRejection(undefined)
    const message = `Human checkpoint placed at ${slot.label} (run.human_review_point: ${slot.value}).`
    announce(message)
    if (checkpoint?.value !== slot.value) onCheckpointChange(slot.value)
  }

  const moveCheckpoint = (point: HumanReviewPoint, message: string) => {
    setRejection(undefined)
    announce(message)
    onCheckpointChange(point)
  }

  const slotsAfter = (stepId: string) => checkpoint?.slots.filter((slot) => slot.afterStepId === stepId) ?? []

  return (
    <div className="workflow-diagram">
      {checkpoint ? <CheckpointPanel checkpoint={checkpoint} onMove={moveCheckpoint} /> : null}
      {rejection ? <p className="workflow-slot-rejection" role="alert">{rejection}</p> : null}
      <div className="workflow-lanes" style={{ gridTemplateColumns: `repeat(${tab.lanes.length}, minmax(0, 1fr))` }}>
        {tab.lanes.map((lane) => (
          <section className="workflow-lane" key={lane.id} aria-label={`Lane ${lane.label}`} data-lane={lane.id}>
            <header className="workflow-lane-head">
              <h3>{lane.label}</h3>
              <p>{lane.description}</p>
            </header>
            <ol className="workflow-steps">
              {laneSteps(lane, tab.steps).map((step) => (
                <div key={step.id} className="workflow-step-block">
                  <StepCard
                    step={step}
                    selected={selectedStepId === step.id}
                    provenance={provenance}
                    lens={lens}
                    rehearsalActive={Boolean(rehearsalHighlight?.nodeIds.includes(step.id))}
                    onSelect={() => onSelectStep(step.id)}
                  />
                  {slotsAfter(step.id).map((slot) => (
                    <SlotZone key={slot.value} slot={slot} checkpoint={checkpoint!} onPlace={placeOnSlot} />
                  ))}
                </div>
              ))}
            </ol>
          </section>
        ))}
      </div>
      {tab.loops.length > 0 ? <LoopList loops={tab.loops} activeLoopIds={rehearsalHighlight?.loopIds ?? []} /> : null}
    </div>
  )
}

function loopDetail(loop: WorkflowLoop): string {
  if (!loop.active) return loop.reason ?? ""
  if (!loop.to) return loop.limit ?? "no return step"
  const parts = [`→ ${loop.to}`]
  if (loop.limit) parts.push(loop.limit)
  return parts.join(" · ")
}

export function LoopList({ loops, activeLoopIds = [] }: { readonly loops: readonly WorkflowLoop[]; readonly activeLoopIds?: readonly string[] }) {
  return (
    <section className="workflow-loops" aria-labelledby="workflow-loops-title">
      <h3 id="workflow-loops-title">Feedback loops</h3>
      <ul>
        {loops.map((loop) => {
          const rehearsalActive = activeLoopIds.includes(loop.id)
          return (
            <li
              key={loop.id}
              data-loop-id={loop.id}
              data-loop-active={loop.active ? "true" : "false"}
              data-rehearsal-active={rehearsalActive ? "true" : "false"}
              className={[loop.active ? "is-active" : "is-inactive", rehearsalActive ? "is-rehearsal-active" : ""].filter(Boolean).join(" ")}
            >
              <b>{loop.label}</b>
              <span>{loopDetail(loop)}</span>
            </li>
          )
        })}
      </ul>
    </section>
  )
}
