import { useEffect, useState } from "react"
import type {
  ConfigPropertyEdit,
  ConfigValidationIssue,
  LifecycleListControl,
  LifecycleScalarControl,
  LogicalStateMapping,
  WorkItemsLifecycle,
} from "../../../../src/ui/contracts/index.ts"
import { LOGICAL_STATES } from "../../../../src/ui/contracts/index.ts"
import { lastEditFor } from "./model.ts"

export interface LifecycleTabProps {
  readonly lifecycle: WorkItemsLifecycle
  readonly issues: readonly ConfigValidationIssue[]
  readonly edits: readonly ConfigPropertyEdit[]
  readonly appendEdit: (edit: ConfigPropertyEdit) => void
  readonly readOnly?: boolean
}

function issueFor(issues: readonly ConfigValidationIssue[], path: string): ConfigValidationIssue[] {
  return issues.filter((issue) => issue.path === path || issue.path?.startsWith(`${path}.`))
}

function FieldErrors({ issues, path }: { readonly issues: readonly ConfigValidationIssue[]; readonly path: string }) {
  const matches = issueFor(issues, path)
  if (matches.length === 0) return null
  return (
    <ul className="wi-field-errors" role="alert">
      {matches.map((issue, index) => (
        <li key={`${issue.path ?? ""}-${index}`}>
          <code>{issue.path ?? path}</code>: {issue.message}
        </li>
      ))}
    </ul>
  )
}

function stateValue(
  state: LogicalStateMapping,
  edits: readonly ConfigPropertyEdit[],
): { raw: string | null; commentOnly: boolean; explicitPending: boolean; removedPending: boolean } {
  const path = `tracker.states.${state.state}`
  const last = lastEditFor(edits, path)
  if (last?.kind === "set") {
    const value = typeof last.value === "string" ? last.value : null
    return { raw: value, commentOnly: value === null, explicitPending: true, removedPending: false }
  }
  if (last?.kind === "remove") {
    return { raw: state.effective, commentOnly: state.commentOnly, explicitPending: false, removedPending: true }
  }
  return { raw: state.effective, commentOnly: state.commentOnly, explicitPending: state.explicitInProject, removedPending: false }
}

function effectiveKindOf(raw: string | null, commentOnly: boolean): "comment-only" | "mapped" | "unmapped" {
  if (commentOnly) return "comment-only"
  if (raw !== null && raw.trim() !== "") return "mapped"
  return "unmapped"
}

function originTextFor(state: LogicalStateMapping, explicitPending: boolean): string {
  if (explicitPending) return "explicit in project configuration"
  if (state.origin === "inherited") return `inherited from ${state.source}`
  if (state.origin === "default") return "not set (default)"
  if (state.explicitInProject) return `explicit in ${state.source}`
  return "inherited"
}

function statusTextFor(kind: "comment-only" | "mapped" | "unmapped", originText: string): string {
  if (kind === "comment-only") return `Comment-only (null) · ${originText}`
  if (kind === "mapped") return `Mapped · ${originText}`
  return `Not mapped · ${originText}`
}

function StateMappingRow({
  state,
  issues,
  edits,
  appendEdit,
  readOnly,
}: {
  readonly state: LogicalStateMapping
  readonly issues: readonly ConfigValidationIssue[]
  readonly edits: readonly ConfigPropertyEdit[]
  readonly appendEdit: (edit: ConfigPropertyEdit) => void
  readonly readOnly: boolean | undefined
}) {
  const path = `tracker.states.${state.state}`
  const current = stateValue(state, edits)
  const textValue = typeof current.raw === "string" ? current.raw : ""
  const errors = issueFor(issues, path)
  const effectiveKind = effectiveKindOf(current.raw, current.commentOnly)
  const originText = originTextFor(state, current.explicitPending)
  const statusText = statusTextFor(effectiveKind, originText)
  return (
    <article className="wi-state-row" aria-label={`${state.label} state mapping`}>
      <div className="wi-state-head">
        <div>
          <h3>{state.label}</h3>
          <code>{state.state}</code>
        </div>
        <span className="wi-state-kind" data-kind={effectiveKind}>{statusText}</span>
      </div>
      <label className="wi-field-label">
        <span>{`${state.label} tracker state`}</span>
        <input
          type="text"
          list="tracker-state-suggestions"
          value={textValue}
          disabled={readOnly}
          aria-invalid={errors.length > 0}
          aria-describedby="tracker-statuses-note"
          placeholder="Tracker status name (free text)"
          onChange={(event) => appendEdit({ kind: "set", layer: "project", path, value: event.target.value })}
        />
      </label>
      <label className="wi-checkbox">
        <input
          type="checkbox"
          checked={current.commentOnly}
          disabled={readOnly}
          onChange={(event) => {
            if (event.target.checked) appendEdit({ kind: "set", layer: "project", path, value: null })
            else appendEdit({ kind: "remove", layer: "project", path })
          }}
        />
        <span>{`${state.label}: comment only (null)`}</span>
      </label>
      <button
        type="button"
        className="btn sm"
        disabled={readOnly || (!state.explicitInProject && !current.explicitPending) || current.removedPending}
        onClick={() => appendEdit({ kind: "remove", layer: "project", path })}
      >
        {`Reset ${state.label} mapping`}
      </button>
      <FieldErrors issues={issues} path={path} />
    </article>
  )
}

function resetButtonLabel(control: { readonly path: string; readonly label: string }): string {
  return `Reset ${control.label} (${control.path})`
}

function MultiStateControl({
  control,
  edits,
  issues,
  appendEdit,
  readOnly,
}: {
  readonly control: LifecycleListControl
  readonly edits: readonly ConfigPropertyEdit[]
  readonly issues: readonly ConfigValidationIssue[]
  readonly appendEdit: (edit: ConfigPropertyEdit) => void
  readonly readOnly: boolean | undefined
}) {
  const last = lastEditFor(edits, control.path)
  const pendingValue = last?.kind === "set" && Array.isArray(last.value)
    ? last.value.filter((item): item is string => typeof item === "string")
    : undefined
  const current = pendingValue ?? control.value
  const allowed = control.allowedValues ?? [...LOGICAL_STATES]
  const removed = last?.kind === "remove"
  const explicit = control.explicitInProject || last?.kind === "set"
  const errors = issueFor(issues, control.path)
  const toggle = (state: string, checked: boolean) => {
    const next = allowed.filter((item) => checked ? current.includes(item) || item === state : current.includes(item) && item !== state)
    appendEdit({ kind: "set", layer: "project", path: control.path, value: next })
  }
  return (
    <fieldset className="wi-control" aria-invalid={errors.length > 0}>
      <legend>{control.label}</legend>
      <code>{control.path}</code>
      <p className="wi-control-note">{`Source: ${control.source}${control.explicitlyConfigured ? " (explicit)" : " (inherited default)"}`}</p>
      <div className="wi-checkbox-grid">
        {allowed.map((state) => (
          <label key={state} className="wi-checkbox">
            <input
              type="checkbox"
              checked={current.includes(state)}
              disabled={readOnly}
              onChange={(event) => toggle(state, event.target.checked)}
            />
            <span>{state}</span>
          </label>
        ))}
      </div>
      <button
        type="button"
        className="btn sm"
        disabled={readOnly || !explicit || removed}
        onClick={() => appendEdit({ kind: "remove", layer: "project", path: control.path })}
      >
        {resetButtonLabel(control)}
      </button>
      <FieldErrors issues={issues} path={control.path} />
    </fieldset>
  )
}

function ScalarStateControl({
  control,
  edits,
  issues,
  appendEdit,
  readOnly,
}: {
  readonly control: LifecycleScalarControl
  readonly edits: readonly ConfigPropertyEdit[]
  readonly issues: readonly ConfigValidationIssue[]
  readonly appendEdit: (edit: ConfigPropertyEdit) => void
  readonly readOnly: boolean | undefined
}) {
  const last = lastEditFor(edits, control.path)
  const current = last?.kind === "set" && typeof last.value === "string" ? last.value : control.value
  const removed = last?.kind === "remove"
  const explicit = control.explicitInProject || last?.kind === "set"
  const errors = issueFor(issues, control.path)
  return (
    <div className="wi-control">
      <label className="wi-field-label">
        <span>{control.label}</span>
        <select
          value={current}
          disabled={readOnly}
          aria-invalid={errors.length > 0}
          onChange={(event) => appendEdit({ kind: "set", layer: "project", path: control.path, value: event.target.value })}
        >
          {control.allowedValues.map((state) => <option key={state} value={state}>{state}</option>)}
        </select>
      </label>
      <code>{control.path}</code>
      <p className="wi-control-note">{`Source: ${control.source}${control.explicitlyConfigured ? " (explicit)" : " (inherited default)"}`}</p>
      <button
        type="button"
        className="btn sm"
        disabled={readOnly || !explicit || removed}
        onClick={() => appendEdit({ kind: "remove", layer: "project", path: control.path })}
      >
        {resetButtonLabel(control)}
      </button>
      <FieldErrors issues={issues} path={control.path} />
    </div>
  )
}

function FinishedStatesControl({
  control,
  edits,
  issues,
  appendEdit,
  readOnly,
}: {
  readonly control: LifecycleListControl
  readonly edits: readonly ConfigPropertyEdit[]
  readonly issues: readonly ConfigValidationIssue[]
  readonly appendEdit: (edit: ConfigPropertyEdit) => void
  readonly readOnly: boolean | undefined
}) {
  const last = lastEditFor(edits, control.path)
  const pendingValue = last?.kind === "set" && Array.isArray(last.value)
    ? last.value.filter((item): item is string => typeof item === "string")
    : undefined
  const current = pendingValue ?? control.value
  const valueKey = current.join("\u0000")
  const [text, setText] = useState(current.join(", "))
  useEffect(() => {
    setText(current.join(", "))
  }, [valueKey])
  const removed = last?.kind === "remove"
  const explicit = control.explicitInProject || last?.kind === "set"
  const errors = issueFor(issues, control.path)
  return (
    <div className="wi-control">
      <label className="wi-field-label">
        <span>{control.label}</span>
        <input
          type="text"
          value={text}
          disabled={readOnly}
          aria-invalid={errors.length > 0}
          placeholder="Comma-separated tracker state names (for example Closed, Cancelled)"
          onChange={(event) => {
            const nextText = event.target.value
            setText(nextText)
            const values = nextText.split(",").map((item) => item.trim()).filter((item) => item.length > 0)
            appendEdit({ kind: "set", layer: "project", path: control.path, value: values })
          }}
        />
      </label>
      <code>{control.path}</code>
      <p className="wi-control-note">{`Source: ${control.source}${control.explicitlyConfigured ? " (explicit)" : " (inherited default)"}. Extra tracker state names that count as finished beside tracker.states.done.`}</p>
      <button
        type="button"
        className="btn sm"
        disabled={readOnly || !explicit || removed}
        onClick={() => appendEdit({ kind: "remove", layer: "project", path: control.path })}
      >
        {resetButtonLabel(control)}
      </button>
      <FieldErrors issues={issues} path={control.path} />
    </div>
  )
}

export function LifecycleTab({ lifecycle, issues, edits, appendEdit, readOnly }: LifecycleTabProps) {
  return (
    <div className="wi-lifecycle">
      <section className="wi-panel" aria-labelledby="wi-integration-title">
        <h2 id="wi-integration-title">Tracker integration</h2>
        <p className="wi-integration-line">
          <b>{lifecycle.integration.label}</b>
          {lifecycle.integration.adapter ? <code>{lifecycle.integration.adapter}</code> : null}
          <span className="badge">{lifecycle.integration.source}</span>
        </p>
        <p>{lifecycle.integration.description}</p>
        <p className="wi-note" id="tracker-statuses-note" role="note">{lifecycle.integration.statusesNote}</p>
        <p className="wi-note" role="note">{lifecycle.integration.mutationNote}</p>
        <p className="wi-integration-explanation">{lifecycle.integration.explanation}</p>
        <datalist id="tracker-state-suggestions">
          {lifecycle.suggestions.map((suggestion) => <option key={suggestion} value={suggestion} />)}
        </datalist>
        <p className="wi-suggestions" role="status">
          {lifecycle.suggestions.length > 0
            ? `Configured tracker.states suggestions: ${lifecycle.suggestions.join(", ")}.`
            : "No tracker.states values are configured yet; suggestions will appear as you map states."}
        </p>
      </section>

      <section className="wi-panel" aria-labelledby="wi-states-title">
        <h2 id="wi-states-title">Logical states</h2>
        <p className="wi-section-intro">
          Map the six real dev-rover logical states to tracker state names. Leave a field blank or mark it comment-only
          (explicit null) to skip transitioning that state; resetting removes the project override without writing an invented key.
        </p>
        <div className="wi-state-list">
          {lifecycle.states.map((state) => (
            <StateMappingRow
              key={state.state}
              state={state}
              issues={issues}
              edits={edits}
              appendEdit={appendEdit}
              readOnly={readOnly}
            />
          ))}
        </div>
      </section>

      <section className="wi-panel" aria-labelledby="wi-controls-title">
        <h2 id="wi-controls-title">Entry, target and finished settings</h2>
        <div className="wi-controls-grid">
          <MultiStateControl control={lifecycle.trackerEntryStates} edits={edits} issues={issues} appendEdit={appendEdit} readOnly={readOnly} />
          <FinishedStatesControl control={lifecycle.trackerFinishedStates} edits={edits} issues={issues} appendEdit={appendEdit} readOnly={readOnly} />
          <ScalarStateControl control={lifecycle.exploreTargetState} edits={edits} issues={issues} appendEdit={appendEdit} readOnly={readOnly} />
          <MultiStateControl control={lifecycle.planEntryStates} edits={edits} issues={issues} appendEdit={appendEdit} readOnly={readOnly} />
          <ScalarStateControl control={lifecycle.planTargetState} edits={edits} issues={issues} appendEdit={appendEdit} readOnly={readOnly} />
        </div>
      </section>

      <section className="wi-panel" aria-labelledby="wi-derived-title">
        <h2 id="wi-derived-title">Derived steps (read-only)</h2>
        <p className="wi-section-intro">
          explored and planned are read-only derived steps, not editable LogicalState values. They show how the real
          explore/plan target and entry settings connect.
        </p>
        <div className="wi-derived-list">
          {[lifecycle.derived.explored, lifecycle.derived.planned].map((step) => (
            <article key={step.id} className="wi-derived-step" aria-label={`${step.id} derived step`}>
              <h3>{step.label}</h3>
              <p>{step.description}</p>
              <dl>
                <dt>{step.targetPath}</dt>
                <dd><code>{step.targetState}</code></dd>
                <dt>{step.acceptedEntryPath}</dt>
                <dd>{step.acceptedEntryStates.map((state) => <code key={state} className="wi-code-chip">{state}</code>)}</dd>
                <dt>Accepted</dt>
                <dd>{step.accepted ? "Accepted by the entry states" : "Not accepted by the entry states"}</dd>
              </dl>
            </article>
          ))}
        </div>
      </section>

      <section className="wi-panel wi-unsupported" aria-labelledby="wi-unsupported-title">
        <h2 id="wi-unsupported-title">Unavailable lifecycle modes</h2>
        <p className="wi-section-intro">
          These mockup-only controls have no dev-rover schema or engine equivalent and stay disabled.
        </p>
        <ul>
          {lifecycle.unsupported.map((mode) => (
            <li key={mode.id}>
              <label className="wi-checkbox" aria-disabled="true">
                <input type="checkbox" disabled />
                <span>{mode.label}</span>
              </label>
              <p className="wi-control-note">{mode.reason}</p>
            </li>
          ))}
        </ul>
      </section>
    </div>
  )
}
