import type { TemplateInventoryEntry } from "../../../../src/ui/contracts/index.ts"
import { usageLabel } from "./template-helpers.ts"

export interface TemplateInventorySidebarProps {
  readonly builtins: readonly TemplateInventoryEntry[]
  readonly projects: readonly TemplateInventoryEntry[]
  readonly selectedRef: string
  readonly busy: boolean
  readonly readOnly: boolean | undefined
  readonly newName: string
  readonly createError: string | undefined
  readonly onNewNameChange: (value: string) => void
  readonly onCreate: () => void
  readonly onSelect: (entry: TemplateInventoryEntry) => void
  readonly onOverride: (entry: TemplateInventoryEntry) => void
  readonly onCopy: (entry: TemplateInventoryEntry) => void
  readonly onReset: (entry: TemplateInventoryEntry) => void
  readonly onRemove: (entry: TemplateInventoryEntry) => void
}

function itemClass(selected: boolean): string {
  return `wi-template-item${selected ? " is-selected" : ""}`
}

function BuiltinTemplateItem({
  entry,
  selected,
  busy,
  readOnly,
  onSelect,
  onOverride,
  onCopy,
}: {
  readonly entry: TemplateInventoryEntry
  readonly selected: boolean
  readonly busy: boolean
  readonly readOnly: boolean | undefined
  readonly onSelect: (entry: TemplateInventoryEntry) => void
  readonly onOverride: (entry: TemplateInventoryEntry) => void
  readonly onCopy: (entry: TemplateInventoryEntry) => void
}) {
  return (
    <li className={itemClass(selected)}>
      <button
        type="button"
        className="wi-template-select"
        aria-pressed={selected}
        onClick={() => onSelect(entry)}
      >
        <strong>{entry.name}</strong>
        <code>{entry.ref}</code>
        <span className="badge muted">read-only</span>
        <span className="wi-usage">{usageLabel(entry.usage)}</span>
      </button>
      <div className="wi-template-actions">
        <button type="button" className="btn sm" disabled={busy || readOnly} onClick={() => onOverride(entry)}>
          {`Override ${entry.ref}`}
        </button>
        <button type="button" className="btn sm" aria-label={`Copy Markdown of ${entry.ref}`} onClick={() => onCopy(entry)}>
          Copy Markdown
        </button>
      </div>
    </li>
  )
}

function ProjectTemplateItem({
  entry,
  selected,
  busy,
  readOnly,
  onSelect,
  onReset,
  onRemove,
}: {
  readonly entry: TemplateInventoryEntry
  readonly selected: boolean
  readonly busy: boolean
  readonly readOnly: boolean | undefined
  readonly onSelect: (entry: TemplateInventoryEntry) => void
  readonly onReset: (entry: TemplateInventoryEntry) => void
  readonly onRemove: (entry: TemplateInventoryEntry) => void
}) {
  const deleteDisabled = busy || readOnly || entry.draftOperation === "delete"
  return (
    <li className={itemClass(selected)}>
      <button
        type="button"
        className="wi-template-select"
        aria-pressed={selected}
        onClick={() => onSelect(entry)}
      >
        <strong>{entry.name}</strong>
        <code>{entry.ref}</code>
        <span className="wi-template-path">{entry.source}</span>
        <span className="badge">editable</span>
        {entry.builtinOrigin ? <span className="badge">Override of {entry.builtinOrigin}</span> : null}
        {entry.draftOperation ? <span className="badge">{entry.draftOperation} pending</span> : null}
        <span className="wi-usage">{usageLabel(entry.usage)}</span>
      </button>
      <div className="wi-template-actions">
        {entry.builtinOrigin ? (
          <button type="button" className="btn sm" disabled={deleteDisabled} onClick={() => onReset(entry)}>
            {`Reset ${entry.ref}`}
          </button>
        ) : (
          <button type="button" className="btn sm" disabled={deleteDisabled} onClick={() => onRemove(entry)}>
            {`Delete ${entry.ref}`}
          </button>
        )}
      </div>
    </li>
  )
}

function NewTemplateForm({
  newName,
  createError,
  readOnly,
  onNewNameChange,
  onCreate,
}: {
  readonly newName: string
  readonly createError: string | undefined
  readonly readOnly: boolean | undefined
  readonly onNewNameChange: (value: string) => void
  readonly onCreate: () => void
}) {
  return (
    <section className="wi-panel" aria-labelledby="wi-new-template-title">
      <h2 id="wi-new-template-title">New template</h2>
      <form className="wi-create-form" onSubmit={(event) => { event.preventDefault(); onCreate() }}>
        <label className="wi-field-label">
          <span>New template name</span>
          <input
            type="text"
            value={newName}
            disabled={readOnly}
            placeholder="story"
            onChange={(event) => onNewNameChange(event.target.value)}
          />
        </label>
        <button type="submit" className="btn" disabled={readOnly}>Create template</button>
      </form>
      {createError ? <p className="wi-field-errors" role="alert">{createError}</p> : null}
      <p className="wi-control-note">
        Creates <code>.dev-rover/templates/&lt;safe-name&gt;.md</code> in the draft only; no file is written until you review and save.
      </p>
    </section>
  )
}

export function TemplateInventorySidebar({
  builtins,
  projects,
  selectedRef,
  busy,
  readOnly,
  newName,
  createError,
  onNewNameChange,
  onCreate,
  onSelect,
  onOverride,
  onCopy,
  onReset,
  onRemove,
}: TemplateInventorySidebarProps) {
  return (
    <aside className="wi-template-sidebar" aria-label="Template inventory">
      <NewTemplateForm
        newName={newName}
        createError={createError}
        readOnly={readOnly}
        onNewNameChange={onNewNameChange}
        onCreate={onCreate}
      />
      <section className="wi-panel" aria-labelledby="wi-builtins-title">
        <h2 id="wi-builtins-title">Shipped built-in templates</h2>
        <ul className="wi-template-list">
          {builtins.map((entry) => (
            <BuiltinTemplateItem
              key={entry.ref}
              entry={entry}
              selected={selectedRef === entry.ref}
              busy={busy}
              readOnly={readOnly}
              onSelect={onSelect}
              onOverride={onOverride}
              onCopy={onCopy}
            />
          ))}
        </ul>
      </section>
      <section className="wi-panel" aria-labelledby="wi-project-templates-title">
        <h2 id="wi-project-templates-title">Project templates</h2>
        {projects.length === 0 ? <p className="wi-control-note">No project template Markdown files under .dev-rover/ yet.</p> : null}
        <ul className="wi-template-list">
          {projects.map((entry) => (
            <ProjectTemplateItem
              key={entry.ref}
              entry={entry}
              selected={selectedRef === entry.ref}
              busy={busy}
              readOnly={readOnly}
              onSelect={onSelect}
              onReset={onReset}
              onRemove={onRemove}
            />
          ))}
        </ul>
      </section>
    </aside>
  )
}
