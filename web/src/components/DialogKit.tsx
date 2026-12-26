import { useRef, type ReactNode } from "react"
import { useModalFocus } from "./useModalFocus.ts"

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
