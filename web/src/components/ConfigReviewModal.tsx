import { useRef } from "react"
import type { ConfigPreviewResponse } from "../../../src/ui/contracts/index.ts"
import type { DraftConflict } from "../draftStore.ts"
import { useModalFocus } from "./useModalFocus.ts"

export interface ConfigReviewModalProps {
  readonly preview: ConfigPreviewResponse | undefined
  readonly previewCurrent: boolean
  readonly confirmed: boolean
  readonly saving: boolean
  readonly conflict: DraftConflict | undefined
  readonly saveError: string | undefined
  readonly onClose: () => void
  readonly onConfirmChange: (confirmed: boolean) => void
  readonly onSave: () => void
  readonly onReload: () => void
}

export function ConfigReviewModal({
  preview,
  previewCurrent,
  confirmed,
  saving,
  conflict,
  saveError,
  onClose,
  onConfirmChange,
  onSave,
  onReload,
}: ConfigReviewModalProps) {
  const dialogRef = useRef<HTMLDivElement>(null)
  useModalFocus(dialogRef, onClose)
  const affected = preview?.affectedFiles ?? []
  const valid = preview?.valid === true
  const canSave = previewCurrent && valid && affected.length > 0 && !conflict && !saving
  return (
    <div className="scrim" role="presentation">
      <div className="modal review-modal" role="dialog" aria-modal="true" aria-labelledby="config-review-title" tabIndex={-1} ref={dialogRef}>
        <h2 id="config-review-title">Review and save configuration</h2>
        {!previewCurrent ? (
          <p className="review-pending" role="status">Updating preview…</p>
        ) : null}
        {preview ? (
          <>
            <section className="review-section" aria-label="Validation state">
              <h3>Validation</h3>
              {preview.valid ? (
                <p className="review-valid" role="status">Validation passed through the configuration loader.</p>
              ) : (
                <div className="review-invalid" role="alert">
                  <b>Validation failed: nothing will be written.</b>
                  <ul>
                    {preview.issues.map((issue, index) => (
                      <li key={`${issue.source}-${issue.path ?? ""}-${index}`}>
                        <code>{issue.path ?? issue.source}</code>: {issue.message}
                      </li>
                    ))}
                  </ul>
                </div>
              )}
            </section>

            {preview.sensitiveChanges.length > 0 ? (
              <section className="review-sensitive" aria-label="Command-influencing warnings" role="alert">
                <h3>Command-influencing warnings</h3>
                <ul>
                  {preview.sensitiveChanges.map((change, index) => (
                    <li key={`${change.layer}-${change.path}-${change.operation}-${index}`}>{change.warning}</li>
                  ))}
                </ul>
              </section>
            ) : null}

            <section className="review-section" aria-label="Affected files">
              <h3>{`Affected files (${affected.length})`}</h3>
              {affected.length === 0 ? (
                <p>No file changes.</p>
              ) : affected.map((file) => (
                <div className="review-file" key={`${file.layer}-${file.source}`} aria-label={`Changes to ${file.source}`}>
                  <p className="review-file-head">
                    <b><code>{file.source}</code></b>
                    <span className="badge">{file.operation}</span>
                    {file.editable ? null : <span className="badge muted">read-only side effect</span>}
                  </p>
                  <p className="review-revision">
                    <span>{`base: ${file.previousRevision ?? "missing"}`}</span>
                    <span>{`new: ${file.revision ?? "missing"}`}</span>
                  </p>
                  <pre className="config-diff" aria-label={`Diff of ${file.source}`}>{file.diff}</pre>
                </div>
              ))}
            </section>
          </>
        ) : null}

        {conflict ? (
          <div className="settings-conflict" role="alert">
            <b>Configuration changed on disk</b>
            <p>{conflict.message}</p>
            <ul>
              {conflict.files.map((file) => <li key={file}><code>{file}</code></li>)}
            </ul>
            <button type="button" className="btn" onClick={onReload}>Reload latest files</button>
          </div>
        ) : null}

        {saveError ? <p className="err-line" role="alert">{saveError}</p> : null}

        <label className="review-confirm">
          <input
            type="checkbox"
            checked={confirmed}
            disabled={!canSave}
            onChange={(event) => onConfirmChange(event.target.checked)}
          />
          <span>I reviewed the affected files and confirm saving these changes.</span>
        </label>

        <div className="side-foot">
          <span className="spacer" />
          <button type="button" className="btn" onClick={onClose} disabled={saving}>Cancel</button>
          <button type="button" className="btn pri" onClick={onSave} disabled={!confirmed || !canSave}>
            {saving ? "Saving…" : "Save changes"}
          </button>
        </div>
      </div>
    </div>
  )
}
