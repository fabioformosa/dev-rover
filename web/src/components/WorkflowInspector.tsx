import type {
  ConfigProperty,
  ConfigPropertyEdit,
  ConfigValidationIssue,
  WritableConfigLayer,
  WorkflowProvenance,
  WorkflowStep,
} from "../../../src/ui/contracts/index.ts"
import { editorStateFor, originLabel, setEdit, removeEdit, type EditorState } from "../workflow-model.ts"
import { SettingEditor } from "./SettingEditor.tsx"

interface ControlProps {
  readonly property: ConfigProperty
  readonly layer: WritableConfigLayer
  readonly state: EditorState
  readonly editLabel: string
  readonly onSet: (value: unknown) => void
  readonly onReset: () => void
}

function stateInputText(value: unknown, isNull: boolean): string {
  if (isNull) return ""
  return typeof value === "string" ? value : ""
}

function StateControl({ property, layer, state, editLabel, onSet, onReset }: ControlProps) {
  const value = state.value
  const isNull = value === null
  const resetAvailable = state.explicitInTarget || state.hasPendingSet
  return (
    <div className="setting-editor" aria-label={`Edit ${property.label}`}>
      <div className="setting-editor-row">
        <span className="setting-editor-target">{`Editing ${editLabel} (${layer})`}</span>
        {state.pendingRemoved ? <span className="badge muted">Reset pending</span> : null}
        {state.hasPendingSet && !state.pendingRemoved ? <span className="badge vi">Pending edit</span> : null}
        {property.redacted ? (
          <p className="editor-note" role="note">Redacted values cannot be edited in the browser.</p>
        ) : (
          <>
            <input
              type="text"
              aria-label={`${property.label} value`}
              value={stateInputText(value, isNull)}
              placeholder="tracker state name"
              onChange={(event) => onSet(event.target.value)}
            />
            <label className="editor-checkbox">
              <input
                type="checkbox"
                aria-label={`${property.label} comment only`}
                checked={isNull}
                onChange={(event) => onSet(event.target.checked ? null : "")}
              />
              <span>Comment only (null)</span>
            </label>
          </>
        )}
        <button type="button" className="btn sm" disabled={!resetAvailable} onClick={onReset}>Reset to inherited/default</button>
      </div>
    </div>
  )
}

interface StepDetailsProps {
  readonly step: WorkflowStep
  readonly properties: ReadonlyMap<string, ConfigProperty>
  readonly provenance: ReadonlyMap<string, WorkflowProvenance>
  readonly edits: readonly ConfigPropertyEdit[]
  readonly issues: readonly ConfigValidationIssue[]
  readonly onSet: (path: string, layer: WritableConfigLayer, value: unknown) => void
  readonly onReset: (path: string, layer: WritableConfigLayer) => void
  readonly onClose: () => void
}

function issuesForStep(step: WorkflowStep, issues: readonly ConfigValidationIssue[]): ConfigValidationIssue[] {
  return issues.filter((issue) => issue.path !== undefined && step.keys.some((key) => issue.path === key || issue.path!.startsWith(`${key}.`) || key.startsWith(`${issue.path!}.`)))
}

function propertiesForStep(step: WorkflowStep, properties: ReadonlyMap<string, ConfigProperty>): ConfigProperty[] {
  const keys = step.keys.filter((key) => !(key === "tracker.states" && step.keys.some((other) => other.startsWith("tracker.states."))))
  return keys.map((key) => properties.get(key)).filter((property): property is ConfigProperty => property !== undefined)
}

function ControlRow({
  property,
  step,
  provenance,
  edits,
  onSet,
  onReset,
}: {
  readonly property: ConfigProperty
  readonly step: WorkflowStep
  readonly provenance: ReadonlyMap<string, WorkflowProvenance>
  readonly edits: readonly ConfigPropertyEdit[]
  readonly onSet: StepDetailsProps["onSet"]
  readonly onReset: StepDetailsProps["onReset"]
}) {
  const entry = provenance.get(property.path)
  const layer = entry?.layer ?? "project"
  const state = editorStateFor(property, layer, edits)
  const editLabel = layer === "repo" ? ".dev-rover/repo.jsonc" : ".dev-rover/config.jsonc"
  const origin = entry?.origin ?? "default"
  return (
    <article className="workflow-control" aria-label={property.label} id={`workflow-control-${step.id}-${property.path}`}>
      <header className="workflow-control-head">
        <b>{property.label}</b>
        <code>{property.path}</code>
        <span className={`workspace-origin-tag is-${origin}`} data-origin={origin}>{originLabel(origin)}</span>
        <span className="workflow-control-source">{property.source}</span>
      </header>
      {property.description ? <p className="workflow-control-description">{property.description}</p> : null}
      {property.path.startsWith("tracker.states.") ? (
        <StateControl
          property={property}
          layer={layer}
          state={state}
          editLabel={editLabel}
          onSet={(value) => onSet(property.path, layer, value)}
          onReset={() => onReset(property.path, layer)}
        />
      ) : (
        <SettingEditor
          property={property}
          target={layer}
          targetLabel={editLabel}
          value={state.value}
          hasPendingSet={state.hasPendingSet}
          pendingRemoved={state.pendingRemoved}
          explicitInTarget={state.explicitInTarget}
          onSet={(value) => onSet(property.path, layer, value)}
          onReset={() => onReset(property.path, layer)}
        />
      )}
      {step.keys.includes(property.path) && entry?.resetAvailable === false && !state.explicitInTarget ? (
        <p className="workflow-control-note" role="note">No explicit value in this file yet; changing it writes the real key to {editLabel}.</p>
      ) : null}
    </article>
  )
}

export function WorkflowInspector(props: StepDetailsProps) {
  const { step, properties, provenance, edits, issues, onSet, onReset, onClose } = props
  const controls = propertiesForStep(step, properties)
  const stepIssues = issuesForStep(step, issues)
  return (
    <aside className="workflow-inspector side-p" aria-label="Step details">
      <div className="workflow-inspector-head">
        <div>
          <h2>{step.label}</h2>
          <p className="workflow-inspector-summary">{step.summary}</p>
        </div>
        <button type="button" className="btn sm" onClick={onClose} aria-label="Close step details">Close</button>
      </div>
      <p className="workflow-inspector-description">{step.description}</p>
      {step.state !== "on" && step.reason ? <p className="workflow-inspector-state" data-state-reason>{step.reason}</p> : null}
      {step.source === "fixed" || step.readOnlyExplanation ? (
        <div className="notebox workflow-readonly" role="note">
          <b>Read-only step</b>
          <p>{step.readOnlyExplanation ?? step.description}</p>
        </div>
      ) : null}
      {stepIssues.length > 0 ? (
        <div className="settings-validation" role="alert">
          <b>Loader validation</b>
          <ul>
            {stepIssues.map((issue, index) => (
              <li key={`${issue.path ?? issue.source}-${index}`}><code>{issue.path ?? issue.source}</code>: {issue.message}</li>
            ))}
          </ul>
        </div>
      ) : null}
      {controls.map((property) => (
        <ControlRow
          key={property.path}
          property={property}
          step={step}
          provenance={provenance}
          edits={edits}
          onSet={onSet}
          onReset={onReset}
        />
      ))}
      {step.source !== "fixed" && controls.length === 0 ? (
        <p className="workflow-control-note" role="note">This step has no editable configuration key in this slice.</p>
      ) : null}
    </aside>
  )
}

export function applyPropertySet(
  appendEdit: (edit: ConfigPropertyEdit) => void,
  path: string,
  layer: WritableConfigLayer,
  value: unknown,
): void {
  appendEdit(setEdit(path, layer, value))
}

export function applyPropertyReset(
  appendEdit: (edit: ConfigPropertyEdit) => void,
  path: string,
  layer: WritableConfigLayer,
): void {
  appendEdit(removeEdit(path, layer))
}
