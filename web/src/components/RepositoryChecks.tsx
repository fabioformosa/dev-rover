import { useState, type ReactNode } from "react"
import type { CheckDefinition, RepositoryCheck, WritableConfigLayer } from "../../../src/ui/contracts/index.ts"
import { removeCheck, upsertCheck, type DraftEdit } from "../repositoryDraft.ts"

interface CheckDraft {
  id: string
  run: string
  targeted: string
  when: "" | "always" | "before-merge"
  blocking: "" | "true" | "false"
  timeout: string
}

const EMPTY_DRAFT: CheckDraft = { id: "", run: "", targeted: "", when: "", blocking: "", timeout: "" }

function draftOf(check: CheckDefinition): CheckDraft {
  return {
    id: check.id,
    run: check.run,
    targeted: check.targeted ?? "",
    when: check.when ?? "",
    blocking: check.blocking === undefined ? "" : String(check.blocking) as "true" | "false",
    timeout: check.timeout ?? "",
  }
}

function definitionOf(draft: CheckDraft): CheckDefinition | undefined {
  const id = draft.id.trim()
  const run = draft.run.trim()
  if (!id || !run) return undefined
  const check: CheckDefinition = { id, run }
  if (draft.targeted.trim().length > 0) check.targeted = draft.targeted.trim()
  if (draft.when !== "") check.when = draft.when
  if (draft.blocking !== "") check.blocking = draft.blocking === "true"
  if (draft.timeout.trim().length > 0) check.timeout = draft.timeout.trim()
  return check
}

function CheckForm({
  initial,
  editing,
  onSubmit,
  onCancel,
}: {
  readonly initial: CheckDraft
  readonly editing: boolean
  readonly onSubmit: (check: CheckDefinition) => void
  readonly onCancel: () => void
}) {
  const [draft, setDraft] = useState<CheckDraft>(initial)
  const [error, setError] = useState<string | undefined>(undefined)
  const update = (patch: Partial<CheckDraft>) => setDraft((current) => ({ ...current, ...patch }))
  const submit = (event: { readonly preventDefault: () => void }) => {
    event.preventDefault()
    const check = definitionOf(draft)
    if (!check) {
      setError("Check id and command are required.")
      return
    }
    setError(undefined)
    onSubmit(check)
  }
  return (
    <form className="repo-check-form" onSubmit={submit} aria-label={editing ? `Edit check ${initial.id}` : "Add check"}>
      <label>
        <span>Check id</span>
        <input aria-label="Check id" value={draft.id} readOnly={editing} onChange={(event) => update({ id: event.target.value })} />
      </label>
      <label>
        <span>Check command</span>
        <input aria-label="Check command" value={draft.run} onChange={(event) => update({ run: event.target.value })} />
      </label>
      <label>
        <span>Targeted command</span>
        <input aria-label="Targeted command" value={draft.targeted} onChange={(event) => update({ targeted: event.target.value })} />
      </label>
      <label>
        <span>When to run</span>
        <select aria-label="When to run" value={draft.when} onChange={(event) => update({ when: event.target.value as CheckDraft["when"] })}>
          <option value="">(inherit/default)</option>
          <option value="always">always</option>
          <option value="before-merge">before-merge</option>
        </select>
      </label>
      <label>
        <span>Blocking</span>
        <select aria-label="Blocking" value={draft.blocking} onChange={(event) => update({ blocking: event.target.value as CheckDraft["blocking"] })}>
          <option value="">(inherit/default)</option>
          <option value="true">Blocking</option>
          <option value="false">Non-blocking</option>
        </select>
      </label>
      <label>
        <span>Check timeout</span>
        <input aria-label="Check timeout" placeholder="45m" value={draft.timeout} onChange={(event) => update({ timeout: event.target.value })} />
      </label>
      {error ? <p className="err-line" role="alert">{error}</p> : null}
      <div className="repo-check-form-actions">
        <button type="submit" className="btn pri sm">Save check</button>
        <button type="button" className="btn sm" onClick={onCancel}>Cancel</button>
      </div>
    </form>
  )
}

export interface RepositoryChecksProps {
  readonly effective: RepositoryCheck[]
  readonly explicitTarget: CheckDefinition[] | undefined
  readonly cleared: boolean
  readonly checksMode: "replace" | "merge"
  readonly targetLayer: WritableConfigLayer
  readonly targetLabel: string
  readonly issues: readonly { readonly path?: string; readonly message: string }[]
  readonly appendEdit: (edit: DraftEdit) => void
}

function definitionOfCheck(check: RepositoryCheck): CheckDefinition {
  return {
    id: check.id,
    run: check.run,
    ...(check.targeted !== undefined ? { targeted: check.targeted } : {}),
    ...(check.when !== undefined ? { when: check.when } : {}),
    ...(check.blocking !== undefined ? { blocking: check.blocking } : {}),
    ...(check.timeout !== undefined ? { timeout: check.timeout } : {}),
  }
}

function checkSummary(check: RepositoryCheck): string {
  const parts = [check.run]
  if (check.targeted) parts.push(`targeted: ${check.targeted}`)
  if (check.when) parts.push(`when: ${check.when}`)
  if (check.blocking !== undefined) parts.push(`blocking: ${check.blocking}`)
  if (check.timeout) parts.push(`timeout: ${check.timeout}`)
  return parts.join(" · ")
}

function CheckLayerBadge({ layer }: { readonly layer: RepositoryCheck["layer"] }) {
  if (layer === "hub") return <span className="badge">Hub override</span>
  if (layer === "repo") return <span className="badge">Repository</span>
  return null
}

function checksNote(completeList: boolean, targetLayer: WritableConfigLayer, targetLabel: string): ReactNode {
  if (completeList) {
    return (
      <>
        Checks replace detected and hub checks in <code>{targetLabel}</code>. Adding, editing or deleting a check writes the complete effective list; deleting the last check writes <code>checks: []</code>. Removing the <code>checks</code> key returns to inherited checks.
      </>
    )
  }
  if (targetLayer === "repo") {
    return (
      <>
        Merge mode: adding or editing a check writes only that explicit entry to <code>{targetLabel}</code>. Detected, hub and repository checks merge by id; reset removes the entry so lower-layer checks return.
      </>
    )
  }
  return (
    <>
      Adding or editing a check writes only that check entry to <code>{targetLabel}</code>. Detected and lower-layer checks merge by id; reset removes the entry from the edited layer so detected checks return.
    </>
  )
}

function removeLabel(completeList: boolean, check: RepositoryCheck, targetLayer: WritableConfigLayer): string {
  if (completeList) return "Remove"
  return check.detected || check.layer !== targetLayer ? "Reset" : "Remove"
}

function removeTitle(completeList: boolean, checkId: string, targetLabel: string, isLast: boolean): string {
  if (!completeList) return `Remove ${checkId} from ${targetLabel} so detected and lower-layer checks return`
  return `Remove ${checkId} from the complete checks list${isLast ? " (writes checks: [])" : ""}`
}

function CheckRow(props: {
  readonly check: RepositoryCheck
  readonly explicit: boolean
  readonly completeList: boolean
  readonly effectiveCount: number
  readonly targetLayer: WritableConfigLayer
  readonly targetLabel: string
  readonly onEdit: (check: RepositoryCheck) => void
  readonly onRemove: (check: RepositoryCheck) => void
}) {
  const { check, explicit, completeList, effectiveCount, targetLayer, targetLabel, onEdit, onRemove } = props
  const showRemove = completeList || explicit
  const label = removeLabel(completeList, check, targetLayer)
  return (
    <li className={`repo-check-row${explicit ? " is-explicit" : ""}`}>
      <div className="repo-check-main">
        <b>{check.id}</b>
        <code>{checkSummary(check)}</code>
        <div className="repo-badges">
          {check.detected ? <span className="badge">Detected</span> : null}
          {check.configured ? <span className="badge vi">Configured</span> : null}
          {check.overridden ? <span className="badge warn">Overrides detected</span> : null}
          <CheckLayerBadge layer={check.layer} />
          {explicit ? <span className="badge active-layer">In edited layer</span> : null}
          <span className="badge muted">{check.source}</span>
        </div>
      </div>
      <div className="repo-check-actions">
        <button
          type="button"
          className="btn sm"
          aria-label={`Edit check ${check.id}`}
          onClick={() => onEdit(check)}
        >
          Edit
        </button>
        {showRemove ? (
          <button
            type="button"
            className="btn sm"
            aria-label={`${label} check ${check.id}`}
            title={removeTitle(completeList, check.id, targetLabel, effectiveCount === 1)}
            onClick={() => onRemove(check)}
          >
            {label}
          </button>
        ) : null}
      </div>
    </li>
  )
}

/** Checks editor: complete-list replacement in effective repository replace mode, explicit per-id overrides otherwise. */
export function RepositoryChecks({ effective, explicitTarget, cleared, checksMode, targetLayer, targetLabel, issues, appendEdit }: RepositoryChecksProps) {
  const completeList = targetLayer === "repo" && checksMode === "replace"
  const [form, setForm] = useState<{ mode: "add" } | { mode: "edit"; id: string; initial: CheckDraft } | undefined>(undefined)
  const setChecks = (checks: CheckDefinition[]) => appendEdit({ kind: "set", layer: targetLayer, path: "checks", value: checks })
  const removeChecksKey = () => appendEdit({ kind: "remove", layer: targetLayer, path: "checks" })
  const submitCheck = (check: CheckDefinition) => {
    const existing = completeList ? effective.map(definitionOfCheck) : explicitTarget ?? []
    const next = upsertCheck(existing, check)
    setChecks(next)
    setForm(undefined)
  }
  const resetOrRemove = (check: RepositoryCheck) => {
    if (completeList) {
      setChecks(effective.map(definitionOfCheck).filter((entry) => entry.id !== check.id))
      return
    }
    const next = removeCheck(explicitTarget, check.id)
    if (next === undefined) removeChecksKey()
    else setChecks(next)
  }
  const checkIssues = issues.filter((issue) => issue.path === "checks" || issue.path?.startsWith("checks."))
  return (
    <section className="repo-section" id="repo-setting-checks" tabIndex={-1} aria-labelledby="repo-checks-heading">
      <div className="repo-section-head">
        <h2 id="repo-checks-heading">Checks</h2>
        <span className="settings-count">{`${effective.length} effective`}</span>
      </div>
      <p className="repo-note" role="note">{checksNote(completeList, targetLayer, targetLabel)}</p>
      {cleared ? (
        <div className="repo-disabled-banner" role="status">
          <b>All checks are disabled</b>
          <p><code>checks: []</code> in <code>{targetLabel}</code> explicitly disables every detected and lower-layer check.</p>
          <button type="button" className="btn sm" onClick={removeChecksKey}>Remove explicit empty checks key</button>
        </div>
      ) : null}
      {effective.length === 0 && !cleared ? (
        <p className="empty-filter" role="status">No checks are detected or configured for this repository.</p>
      ) : null}
      {effective.length > 0 ? (
        <ul className="repo-check-list" aria-label="Effective checks">
          {effective.map((check) => (
            <CheckRow
              key={check.id}
              check={check}
              explicit={explicitTarget?.some((entry) => entry.id === check.id) ?? false}
              completeList={completeList}
              effectiveCount={effective.length}
              targetLayer={targetLayer}
              targetLabel={targetLabel}
              onEdit={(selected) => setForm({ mode: "edit", id: selected.id, initial: draftOf(selected) })}
              onRemove={resetOrRemove}
            />
          ))}
        </ul>
      ) : null}
      <div className="repo-check-toolbar">
        <button type="button" className="btn sm" onClick={() => setForm({ mode: "add" })}>Add check</button>
        <button type="button" className="btn sm" onClick={() => setChecks([])}>Disable all checks</button>
        {explicitTarget !== undefined && !cleared ? (
          <button type="button" className="btn sm" onClick={removeChecksKey}>Remove checks key</button>
        ) : null}
      </div>
      {form ? (
        <CheckForm
          key={form.mode === "edit" ? `edit-${form.id}` : "add"}
          initial={form.mode === "edit" ? form.initial : EMPTY_DRAFT}
          editing={form.mode === "edit"}
          onSubmit={submitCheck}
          onCancel={() => setForm(undefined)}
        />
      ) : null}
      {checkIssues.length > 0 ? (
        <div className="repo-issues" role="alert">
          <b>Check validation problems</b>
          <ul>
            {checkIssues.map((issue, index) => (
              <li key={`${issue.path ?? ""}-${index}`}><code>{issue.path ?? "checks"}</code>: {issue.message}</li>
            ))}
          </ul>
        </div>
      ) : null}
    </section>
  )
}
