import { useRef, type ReactNode } from "react"
import { useModalFocus } from "./useModalFocus.ts"

export function FolderGlyph() {
  return (
    <svg viewBox="0 0 24 24" aria-hidden="true" focusable="false">
      <path d="M3 6h6l2 2h10v11H3z" />
      <path d="M12 11v5M9.5 13.5h5" />
    </svg>
  )
}

export function RepoGlyph() {
  return (
    <svg viewBox="0 0 24 24" aria-hidden="true" focusable="false">
      <rect x="4" y="4" width="16" height="16" rx="2" />
      <path d="M8 9h8M8 13h5" />
    </svg>
  )
}

export interface ConfirmDialogProps {
  readonly title: string
  readonly message: ReactNode
  readonly confirmLabel: string
  readonly busy?: boolean
  readonly error?: string | null
  readonly onConfirm: () => void
  readonly onCancel: () => void
}

export function ConfirmDialog({ title, message, confirmLabel, busy = false, error, onConfirm, onCancel }: ConfirmDialogProps) {
  const dialogRef = useRef<HTMLDivElement>(null)
  useModalFocus(dialogRef, onCancel)
  return (
    <div className="scrim" role="presentation">
      <div className="modal confirm-modal" role="dialog" aria-modal="true" aria-labelledby="confirm-dialog-title" tabIndex={-1} ref={dialogRef}>
        <h2 id="confirm-dialog-title">{title}</h2>
        <p className="why">{message}</p>
        {error ? <p className="err-line" role="alert">{error}</p> : null}
        <div className="side-foot">
          <span className="spacer" />
          <button type="button" className="btn" onClick={onCancel} disabled={busy}>Cancel</button>
          <button type="button" className="btn danger" onClick={onConfirm} disabled={busy}>{busy ? "Removing…" : confirmLabel}</button>
        </div>
      </div>
    </div>
  )
}
