import type { TemplateInventoryEntry, TemplatePreview } from "../../../../src/ui/contracts/index.ts"

export interface TemplateEditorPanelProps {
  readonly entry: TemplateInventoryEntry | undefined
  readonly editorContent: string
  readonly readOnly: boolean | undefined
  readonly previewPending: boolean
  readonly previewError: string | undefined
  readonly previewCurrent: TemplatePreview | undefined
  readonly onContentChange: (content: string) => void
}

function editorTitle(entry: TemplateInventoryEntry): string {
  if (entry.kind === "builtin") return `${entry.ref} (read-only)`
  return entry.source
}

function editorNote(entry: TemplateInventoryEntry): string {
  if (entry.kind === "builtin") {
    return "Shipped templates are read-only reference content. Override copies it to .dev-rover/templates/ in the draft and re-points the keys that use this built-in."
  }
  return `Path: ${entry.source}. Saving validates every selected template through the real parser before writing; the acceptance-criteria requirement applies only to templates referenced by plan.templates.`
}

function validStatusText(preview: TemplatePreview): string {
  if (preview.acceptanceCriteriaRequired) return "Template parsed successfully and satisfies tracker.require_acceptance_criteria."
  return "Template parsed successfully. Acceptance criteria is enforced only for templates referenced by plan.templates."
}

function PreviewErrors({ preview }: { readonly preview: TemplatePreview }) {
  if (preview.errors.length === 0) return <p className="review-valid" role="status">{validStatusText(preview)}</p>
  return (
    <div className="wi-template-errors" role="alert">
      <b>Template invalid: save is blocked</b>
      <ul>
        {preview.errors.map((error, index) => <li key={`${error}-${index}`}>{error}</li>)}
      </ul>
    </div>
  )
}

function PreviewTemplateBody({ preview }: { readonly preview: TemplatePreview }) {
  if (!preview.template) return null
  const template = preview.template
  return (
    <div className="wi-template-preview">
      <section aria-label="Template preamble">
        <h3>Preamble guidance</h3>
        <p>{template.guidance || "No preamble guidance."}</p>
      </section>
      <h3>Sections in order</h3>
      <ol className="wi-section-list">
        {template.sections.map((section, index) => (
          <li key={`${section.title}-${index}`} className="wi-template-section">
            <h4>{section.title}</h4>
            <div className="wi-badges">
              <span className="badge">{section.required ? "required" : "optional"}</span>
              {section.acceptanceCriteria ? <span className="badge">acceptance-criteria</span> : null}
              {section.route ? <span className="badge">route</span> : null}
            </div>
            <p>{section.guidance || "No section guidance."}</p>
          </li>
        ))}
      </ol>
    </div>
  )
}

function LivePreviewSection({
  previewPending,
  previewError,
  previewCurrent,
  hasRequest,
}: {
  readonly previewPending: boolean
  readonly previewError: string | undefined
  readonly previewCurrent: TemplatePreview | undefined
  readonly hasRequest: boolean
}) {
  return (
    <section className="wi-panel" aria-labelledby="wi-preview-title">
      <h2 id="wi-preview-title">Live preview</h2>
      {previewPending ? <p role="status">Updating preview…</p> : null}
      {previewError && hasRequest ? <p className="err-line" role="alert">{previewError}</p> : null}
      {previewCurrent ? (
        <>
          <PreviewErrors preview={previewCurrent} />
          <PreviewTemplateBody preview={previewCurrent} />
        </>
      ) : null}
    </section>
  )
}

function EditorBody({
  entry,
  editorContent,
  readOnly,
  onContentChange,
}: {
  readonly entry: TemplateInventoryEntry
  readonly editorContent: string
  readonly readOnly: boolean | undefined
  readonly onContentChange: (content: string) => void
}) {
  if (entry.kind === "builtin") {
    return <pre className="wi-template-viewer" aria-label={`Template content of ${entry.ref}`}>{editorContent}</pre>
  }
  return (
    <>
      {entry.draftOperation === "delete" ? (
        <p className="wi-note" role="status">Deletion pending in draft. Undo or discard to restore this file.</p>
      ) : null}
      <label className="wi-field-label">
        <span>{`Template Markdown for ${entry.ref}`}</span>
        <textarea
          className="wi-template-editor"
          rows={18}
          spellCheck={false}
          value={editorContent}
          disabled={readOnly}
          onChange={(event) => onContentChange(event.target.value)}
        />
      </label>
    </>
  )
}

export function TemplateEditorPanel({
  entry,
  editorContent,
  readOnly,
  previewPending,
  previewError,
  previewCurrent,
  onContentChange,
}: TemplateEditorPanelProps) {
  if (!entry) {
    return (
      <section className="wi-panel" aria-label="Template preview">
        <p>Select a template to view or edit it.</p>
      </section>
    )
  }
  return (
    <>
      <section className="wi-panel" aria-labelledby="wi-editor-title">
        <h2 id="wi-editor-title">{editorTitle(entry)}</h2>
        <EditorBody
          entry={entry}
          editorContent={editorContent}
          readOnly={readOnly}
          onContentChange={onContentChange}
        />
        <p className="wi-control-note">{editorNote(entry)}</p>
      </section>
      <LivePreviewSection
        previewPending={previewPending}
        previewError={previewError}
        previewCurrent={previewCurrent}
        hasRequest={Boolean(entry)}
      />
    </>
  )
}
