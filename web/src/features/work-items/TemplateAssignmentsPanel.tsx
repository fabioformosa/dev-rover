import { useState } from "react"
import type {
  ConfigPropertyEdit,
  PlanTemplateAssignment,
  TemplateInventory,
  TemplateInventoryEntry,
} from "../../../../src/ui/contracts/index.ts"
import {
  exploreAssignmentDisplay,
  planAssignmentDisplay,
  SAFE_WORK_ITEM_TYPE,
  templateOptionsFor,
} from "./template-helpers.ts"

export interface TemplateAssignmentsPanelProps {
  readonly inventory: TemplateInventory
  readonly entries: readonly TemplateInventoryEntry[]
  readonly edits: readonly ConfigPropertyEdit[]
  readonly readOnly: boolean | undefined
  readonly appendEdit: (edit: ConfigPropertyEdit) => void
}

function planOptionValue(value: string): string | null {
  if (value === "__null__") return null
  return value
}

function PlanAssignmentRow({
  assignment,
  display,
  readOnly,
  appendEdit,
}: {
  readonly assignment: PlanTemplateAssignment
  readonly display: ReturnType<typeof planAssignmentDisplay>
  readonly readOnly: boolean | undefined
  readonly appendEdit: (edit: ConfigPropertyEdit) => void
}) {
  return (
    <div className="wi-assignment-row">
      <div className="wi-assignment-label">
        <b>{assignment.type === "*" ? "* (fallback, required)" : assignment.type}</b>
        <code>{assignment.path}</code>
      </div>
      <label className="wi-field-label">
        <span>{`Plan template for ${assignment.type}`}</span>
        <select
          value={display.value}
          disabled={readOnly}
          onChange={(event) => appendEdit({
            kind: "set",
            layer: "project",
            path: assignment.path,
            value: planOptionValue(event.target.value),
          })}
        >
          {display.options.map((option) => <option key={option} value={option}>{option}</option>)}
          {assignment.type !== "*" ? <option value="__null__">null — remove inherited entry</option> : null}
        </select>
      </label>
      <span className="wi-control-note">{display.note}</span>
      {assignment.type !== "*" ? (
        <button
          type="button"
          className="btn sm"
          disabled={readOnly || !display.explicit}
          onClick={() => appendEdit({ kind: "remove", layer: "project", path: assignment.path })}
        >
          {`Reset plan template for ${assignment.type}`}
        </button>
      ) : <span className="badge">required fallback</span>}
    </div>
  )
}

function ExploreAssignmentRow({
  keyName,
  path,
  source,
  display,
  readOnly,
  appendEdit,
}: {
  readonly keyName: "container" | "item"
  readonly path: string
  readonly source: string
  readonly display: ReturnType<typeof exploreAssignmentDisplay>
  readonly readOnly: boolean | undefined
  readonly appendEdit: (edit: ConfigPropertyEdit) => void
}) {
  const label = keyName === "container" ? "Explore container template" : "Explore item template"
  return (
    <div className="wi-assignment-row">
      <div className="wi-assignment-label">
        <b>{keyName}</b>
        <code>{path}</code>
      </div>
      <label className="wi-field-label">
        <span>{label}</span>
        <select
          value={display.value}
          disabled={readOnly}
          onChange={(event) => appendEdit({ kind: "set", layer: "project", path, value: event.target.value })}
        >
          {display.options.map((option) => <option key={option} value={option}>{option}</option>)}
        </select>
      </label>
      <span className="wi-control-note">{display.explicit ? `Explicit · ${source}` : `Inherited (${source})`}</span>
      <button
        type="button"
        className="btn sm"
        disabled={readOnly || !display.explicit}
        onClick={() => appendEdit({ kind: "remove", layer: "project", path })}
      >
        {`Reset ${label}`}
      </button>
    </div>
  )
}

function AddTypeForm({
  existingTypes,
  options,
  readOnly,
  onAdd,
}: {
  readonly existingTypes: readonly string[]
  readonly options: readonly string[]
  readonly readOnly: boolean | undefined
  readonly onAdd: (type: string, template: string) => void
}) {
  const [newType, setNewType] = useState("")
  const [newTypeTemplate, setNewTypeTemplate] = useState(options[0] ?? "builtin:work-item")
  const [error, setError] = useState<string | undefined>(undefined)
  const submit = () => {
    setError(undefined)
    const type = newType.trim()
    if (!SAFE_WORK_ITEM_TYPE.test(type) || type === "*") {
      setError("Use a simple work item type name (letters, digits, - or _) other than the * fallback.")
      return
    }
    const lower = type.toLowerCase()
    if (existingTypes.some((existing) => existing.toLowerCase() === lower)) {
      setError(`Work item type "${type}" already has an assignment.`)
      return
    }
    onAdd(type, newTypeTemplate)
    setNewType("")
  }
  return (
    <>
      {error ? <p className="alert-line" role="alert">{error}</p> : null}
      <form className="wi-create-form" onSubmit={(event) => { event.preventDefault(); submit() }}>
        <label className="wi-field-label">
          <span>New work item type</span>
          <input type="text" value={newType} disabled={readOnly} placeholder="story" onChange={(event) => setNewType(event.target.value)} />
        </label>
        <label className="wi-field-label">
          <span>Template for new type</span>
          <select value={newTypeTemplate} disabled={readOnly} onChange={(event) => setNewTypeTemplate(event.target.value)}>
            {options.map((option) => <option key={option} value={option}>{option}</option>)}
          </select>
        </label>
        <button type="submit" className="btn" disabled={readOnly}>Add type assignment</button>
      </form>
    </>
  )
}

export function TemplateAssignmentsPanel({
  inventory,
  entries,
  edits,
  readOnly,
  appendEdit,
}: TemplateAssignmentsPanelProps) {
  const addTypeAssignment = (type: string, template: string): void => {
    appendEdit({ kind: "set", layer: "project", path: `plan.templates.${type}`, value: template })
  }
  const planDisplays = inventory.assignments.plan.map((assignment) => ({
    assignment,
    display: planAssignmentDisplay(assignment, edits, entries),
  }))
  const exploreDisplays = (["container", "item"] as const).map((keyName) => {
    const assignment = inventory.assignments.explore[keyName]
    return { keyName, assignment, display: exploreAssignmentDisplay(assignment, edits, entries) }
  })
  return (
    <section className="wi-panel" aria-labelledby="wi-assignments-title">
      <h2 id="wi-assignments-title">Template assignments</h2>
      <p className="wi-section-intro">
        Assign available built-in and project templates to the real <code>plan.templates</code> and{" "}
        <code>explore.templates</code> keys. Resetting removes explicit project overrides without materialising defaults.
      </p>
      <h3>Explore templates</h3>
      <div className="wi-assignments">
        {exploreDisplays.map(({ keyName, assignment, display }) => (
          <ExploreAssignmentRow
            key={keyName}
            keyName={keyName}
            path={assignment.path}
            source={assignment.source}
            display={display}
            readOnly={readOnly}
            appendEdit={appendEdit}
          />
        ))}
      </div>
      <h3>Plan templates</h3>
      <div className="wi-assignments">
        {planDisplays.map(({ assignment, display }) => (
          <PlanAssignmentRow
            key={assignment.path}
            assignment={assignment}
            display={display}
            readOnly={readOnly}
            appendEdit={appendEdit}
          />
        ))}
      </div>
      <AddTypeForm
        existingTypes={inventory.assignments.plan.map((assignment) => assignment.type)}
        options={templateOptionsFor(entries, null)}
        readOnly={readOnly}
        onAdd={addTypeAssignment}
      />
    </section>
  )
}
