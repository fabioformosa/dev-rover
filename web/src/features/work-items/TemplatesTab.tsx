import { useMemo, useState } from "react"
import type {
  ConfigPropertyEdit,
  TemplateFileEdit,
  TemplateInventory,
  TemplateInventoryEntry,
} from "../../../../src/ui/contracts/index.ts"
import { ApiError, overrideTemplate, removeTemplate, resetTemplate, type FetchLike } from "../../api.ts"
import { errorMessage } from "../../errors.ts"
import { useDebouncedValue, useTemplatePreview } from "../../queries.ts"
import { TemplateAssignmentsPanel } from "./TemplateAssignmentsPanel.tsx"
import { TemplateEditorPanel } from "./TemplateEditorPanel.tsx"
import {
  draftOf,
  editorContentFor,
  lastTemplateOperation,
  previewRequestFor,
  removeNotice,
  resetNotice,
  SAFE_TEMPLATE_SLUG,
  syntheticDraftEntry,
  withDraftEntries,
} from "./template-helpers.ts"
import { TemplateInventorySidebar } from "./TemplateInventorySidebar.tsx"

export interface TemplatesTabProps {
  readonly projectId: string
  readonly repo?: string
  readonly fetchImpl?: FetchLike
  readonly inventory: TemplateInventory
  readonly edits: readonly ConfigPropertyEdit[]
  readonly templateFiles: readonly TemplateFileEdit[]
  readonly appendEdit: (edit: ConfigPropertyEdit) => void
  readonly appendTemplateFile: (file: TemplateFileEdit) => void
  readonly applyAction: (action: { edits?: ConfigPropertyEdit[]; templateFiles?: TemplateFileEdit[] }) => void
  readonly readOnly?: boolean
}

export function TemplatesTab({
  projectId,
  repo,
  fetchImpl,
  inventory,
  edits,
  templateFiles,
  appendEdit,
  appendTemplateFile,
  applyAction,
  readOnly,
}: TemplatesTabProps) {
  const [selectedRef, setSelectedRef] = useState("builtin:work-item")
  const [newName, setNewName] = useState("")
  const [createError, setCreateError] = useState<string | undefined>(undefined)
  const [actionError, setActionError] = useState<string | undefined>(undefined)
  const [notice, setNotice] = useState<string | undefined>(undefined)
  const [busy, setBusy] = useState(false)

  const allEntries = useMemo(() => withDraftEntries(inventory, templateFiles), [inventory, templateFiles])
  const builtins = allEntries.filter((entry) => entry.kind === "builtin")
  const projects = allEntries.filter((entry) => entry.kind === "project")
  const selected = allEntries.find((entry) => entry.ref === selectedRef)
  const selectedOp = selected ? lastTemplateOperation(templateFiles, selected.ref) : undefined
  const editorContent = editorContentFor(selected, selectedOp)
  const draft = draftOf(edits, templateFiles)
  const previewRequest = previewRequestFor(selected, editorContent, draft)
  const previewRequestKey = previewRequest ? JSON.stringify(previewRequest) : ""
  const debouncedPreviewRequest = useDebouncedValue(previewRequest, 150)
  const debouncedPreviewKey = debouncedPreviewRequest ? JSON.stringify(debouncedPreviewRequest) : ""
  const activePreviewRequest = debouncedPreviewKey === previewRequestKey ? debouncedPreviewRequest : null
  const previewQuery = useTemplatePreview(projectId, repo, activePreviewRequest, debouncedPreviewKey, fetchImpl)
  const previewCurrent = previewQuery.data && debouncedPreviewKey === previewRequestKey && !previewQuery.isFetching && activePreviewRequest
    ? previewQuery.data
    : undefined
  const previewError = previewQuery.error && debouncedPreviewKey === previewRequestKey
    ? errorMessage(previewQuery.error, "The template preview could not be computed.")
    : undefined
  const previewPending = Boolean(previewRequest) && !previewCurrent && !previewError && activePreviewRequest !== null
  const selectedEntryForDraft = useMemo(() => {
    if (selected) return selected
    if (!selectedRef) return undefined
    const op = lastTemplateOperation(templateFiles, selectedRef)
    return op ? syntheticDraftEntry(selectedRef, op, inventory) : undefined
  }, [selected, selectedRef, templateFiles, inventory])

  const resetMessages = () => {
    setActionError(undefined)
    setNotice(undefined)
    setCreateError(undefined)
  }
  const selectEntry = (ref: string) => {
    resetMessages()
    setSelectedRef(ref)
  }
  const createTemplate = () => {
    resetMessages()
    const name = newName.trim()
    if (!SAFE_TEMPLATE_SLUG.test(name)) {
      setCreateError("Use a safe lowercase slug (a-z, 0-9 and hyphens), with no folders, traversal or .md suffix.")
      return
    }
    const canonicalRef = `templates/${name}.md`
    if (allEntries.some((entry) => entry.ref === canonicalRef && entry.kind === "project")) {
      setCreateError(`A template already exists at .dev-rover/${canonicalRef}. Choose another name.`)
      return
    }
    appendTemplateFile({ path: canonicalRef, content: "", create: true })
    setSelectedRef(canonicalRef)
    setNewName("")
    setNotice(`Draft targets .dev-rover/${canonicalRef}. No file is written until you review and save.`)
  }
  const runAction = async (work: () => Promise<void>) => {
    if (busy) return
    setBusy(true)
    resetMessages()
    try {
      await work()
    } catch (error) {
      const fallback = error instanceof ApiError ? error.message : "The template action could not be prepared."
      setActionError(errorMessage(error, fallback))
    } finally {
      setBusy(false)
    }
  }
  const startOverride = (entry: TemplateInventoryEntry) => {
    void runAction(async () => {
      const result = await overrideTemplate(projectId, repo, { ref: entry.ref, ...(draft ? { draft } : {}) }, fetchImpl)
      applyAction({ edits: result.edits, templateFiles: [result.templateFile] })
      setSelectedRef(result.templateFile.path)
      setNotice(`Draft adds .dev-rover/${result.templateFile.path} and re-points the keys referencing ${entry.ref}.`)
    })
  }
  const startReset = (entry: TemplateInventoryEntry) => {
    void runAction(async () => {
      const result = await resetTemplate(projectId, repo, { path: entry.ref, ...(draft ? { draft } : {}) }, fetchImpl)
      applyAction({ edits: result.edits, templateFiles: result.templateFile ? [result.templateFile] : [] })
      setNotice(resetNotice(entry, result))
    })
  }
  const startRemove = (entry: TemplateInventoryEntry) => {
    void runAction(async () => {
      const result = await removeTemplate(projectId, repo, { path: entry.ref, ...(draft ? { draft } : {}) }, fetchImpl)
      if (!result.kept && result.templateFile) applyAction({ templateFiles: [result.templateFile] })
      setNotice(removeNotice(entry, result))
    })
  }
  const copyMarkdown = (entry: TemplateInventoryEntry) => {
    void (async () => {
      resetMessages()
      try {
        if (typeof navigator !== "undefined" && navigator.clipboard && typeof navigator.clipboard.writeText === "function") {
          await navigator.clipboard.writeText(entry.content)
          setNotice(`Copied Markdown of ${entry.ref}.`)
        } else {
          setNotice("Clipboard is not available in this browser; select the Markdown text to copy it manually.")
        }
      } catch {
        setNotice("Clipboard is not available in this browser; select the Markdown text to copy it manually.")
      }
    })()
  }
  const updateContent = (content: string) => {
    if (!selectedEntryForDraft) return
    appendTemplateFile({
      path: selectedEntryForDraft.ref,
      content,
      ...(selectedEntryForDraft.exists === false ? { create: true } : {}),
    })
  }
  return (
    <div className="wi-templates">
      {actionError ? <p className="alert-line" role="alert">{actionError}</p> : null}
      {notice ? <p className="wi-notice" role="status">{notice}</p> : null}
      <div className="wi-template-layout">
        <TemplateInventorySidebar
          builtins={builtins}
          projects={projects}
          selectedRef={selectedRef}
          busy={busy}
          readOnly={readOnly}
          newName={newName}
          createError={createError}
          onNewNameChange={setNewName}
          onCreate={createTemplate}
          onSelect={(entry) => selectEntry(entry.ref)}
          onOverride={startOverride}
          onCopy={copyMarkdown}
          onReset={startReset}
          onRemove={startRemove}
        />
        <div className="wi-template-main">
          <TemplateEditorPanel
            entry={selectedEntryForDraft}
            editorContent={editorContent}
            readOnly={readOnly}
            previewPending={previewPending}
            previewError={previewError}
            previewCurrent={previewCurrent}
            onContentChange={updateContent}
          />
          <TemplateAssignmentsPanel
            inventory={inventory}
            entries={allEntries}
            edits={edits}
            readOnly={readOnly}
            appendEdit={appendEdit}
          />
        </div>
      </div>
    </div>
  )
}
