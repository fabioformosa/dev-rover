import { useEffect, useMemo, useState, type KeyboardEvent } from "react"
import { useQueryClient } from "@tanstack/react-query"
import type {
  ConfigDoctorReport,
  ConfigPartialSaveResponse,
  ConfigPreviewRequest,
  ConfigResponse,
  ConfigValidationIssue,
  TemplateInventory,
  WorkItemsLifecycle,
} from "../../../src/ui/contracts/index.ts"
import { ApiError, conflictFilesOf, type FetchLike } from "../api.ts"
import { draftHasPendingChanges, useConfigDraftStore, type DraftState } from "../draftStore.ts"
import { errorMessage } from "../errors.ts"
import { LifecycleTab } from "../features/work-items/LifecycleTab.tsx"
import { TemplatesTab } from "../features/work-items/TemplatesTab.tsx"
import {
  invalidateDiagnosticsAfterConfigSave,
  useConfig,
  useDebouncedValue,
  usePostSaveDoctor,
  useSaveConfig,
  useTemplateInventory,
  useTemplateInventoryDraft,
  useWorkItemsLifecycle,
  useWorkItemsLifecyclePreview,
} from "../queries.ts"
import { useDraftPreview } from "../useDraftPreview.ts"
import { ConfigReviewModal } from "./ConfigReviewModal.tsx"

export interface WorkItemsViewProps {
  readonly fetchImpl?: FetchLike
  readonly activeProjectId: string | null
  readonly unavailableMessage?: string
}

type WorkItemsTabId = "lifecycle" | "templates"

const TABS: ReadonlyArray<{ readonly id: WorkItemsTabId; readonly label: string }> = [
  { id: "lifecycle", label: "Lifecycle" },
  { id: "templates", label: "Templates" },
]

function keyOf(value: unknown): string {
  return value === undefined ? "" : JSON.stringify(value)
}

function baseKeyFor(revisions: ConfigResponse["revisions"] | undefined, extra?: unknown): string {
  return `${keyOf(revisions ?? {})}|${keyOf(extra)}`
}

function plural(count: number, singular: string, pluralForm: string = `${singular}s`): string {
  return `${count} ${count === 1 ? singular : pluralForm}`
}

function draftRequestFor(activeProjectId: string | null, draft: Pick<DraftState, "edits" | "createInitial" | "creationShape" | "templateFiles">): ConfigPreviewRequest | null {
  if (!activeProjectId) return null
  if (draft.edits.length === 0 && !draft.createInitial && draft.templateFiles.length === 0) return null
  return {
    edits: draft.edits,
    ...(draft.createInitial ? { createInitial: true } : {}),
    ...(draft.createInitial && draft.creationShape ? { creationShape: draft.creationShape } : {}),
    ...(draft.templateFiles.length > 0 ? { templateFiles: draft.templateFiles } : {}),
  }
}

function existingProjectTemplateRefs(inventory: TemplateInventory | undefined): Set<string> {
  const refs = new Set<string>()
  for (const entry of inventory?.templates ?? []) {
    if (entry.kind === "project" && entry.exists) refs.add(entry.ref)
  }
  return refs
}

function WorkItemsTabs({
  activeId,
  onSelect,
}: {
  readonly activeId: WorkItemsTabId
  readonly onSelect: (id: WorkItemsTabId) => void
}) {
  const onKeyDown = (event: KeyboardEvent<HTMLButtonElement>, index: number) => {
    let next: number | undefined
    if (event.key === "ArrowRight") next = (index + 1) % TABS.length
    else if (event.key === "ArrowLeft") next = (index - 1 + TABS.length) % TABS.length
    else if (event.key === "Home") next = 0
    else if (event.key === "End") next = TABS.length - 1
    if (next === undefined) return
    event.preventDefault()
    const tab = TABS[next]!
    onSelect(tab.id)
    document.getElementById(`work-items-tab-${tab.id}`)?.focus()
  }
  return (
    <div className="settings-tabs" role="tablist" aria-label="Work items">
      {TABS.map((tab, index) => {
        const selected = tab.id === activeId
        return (
          <button
            key={tab.id}
            type="button"
            role="tab"
            id={`work-items-tab-${tab.id}`}
            aria-selected={selected}
            aria-controls={`work-items-panel-${tab.id}`}
            tabIndex={selected ? 0 : -1}
            className={`settings-tab${selected ? " is-active" : ""}`}
            onClick={() => onSelect(tab.id)}
            onKeyDown={(event) => onKeyDown(event, index)}
          >
            {tab.label}
          </button>
        )
      })}
    </div>
  )
}

function ValidationNotice({ issues }: { readonly issues: readonly ConfigValidationIssue[] }) {
  if (issues.length === 0) return null
  return (
    <div className="settings-validation" role="alert">
      <b>Validation failed: save is blocked</b>
      <ul>
        {issues.map((issue, index) => (
          <li key={`${issue.source}-${issue.path ?? ""}-${index}`}>
            <code>{issue.path ?? issue.source}</code>: {issue.message}
          </li>
        ))}
      </ul>
    </div>
  )
}

function ConflictNotice({ conflict, reloading, onReload }: {
  readonly conflict: NonNullable<DraftState["conflict"]>
  readonly reloading: boolean
  readonly onReload: () => void
}) {
  return (
    <div className="settings-conflict" role="alert">
      <b>Configuration changed on disk</b>
      <p>{conflict.message}</p>
      <ul>
        {conflict.files.map((file) => <li key={file}><code>{file}</code></li>)}
      </ul>
      <button type="button" className="btn" onClick={onReload} disabled={reloading}>
        {reloading ? "Reloading…" : "Reload latest files"}
      </button>
    </div>
  )
}

function PartialNotice({ partial, reloading, onReload }: {
  readonly partial: ConfigPartialSaveResponse | undefined
  readonly reloading: boolean
  readonly onReload: () => void
}) {
  if (!partial) return null
  return (
    <div className="settings-partial" role="alert">
      <b>Partial save: some files were not written</b>
      <p>{partial.guidance}</p>
      <ul>
        {partial.files.map((file, index) => (
          <li key={`${file.source}-${index}`}>
            <code>{file.source}</code>: <b>{file.status}</b>
            {file.error ? ` — ${file.error}` : ""}
            {` (revision ${file.revision ?? "missing"})`}
          </li>
        ))}
      </ul>
      <button type="button" className="btn" onClick={onReload} disabled={reloading}>
        {reloading ? "Reloading…" : "Reload and review"}
      </button>
    </div>
  )
}

function DoctorNotice({ report }: { readonly report: ConfigDoctorReport | null }) {
  if (!report) return null
  return (
    <section className="settings-doctor" aria-label="Doctor findings" role="status">
      <h2>Doctor findings after the last save</h2>
      {report.findings.length === 0 ? (
        <p>No problems found by doctor.</p>
      ) : (
        <ul>
          {report.findings.map((finding, index) => (
            <li key={`${finding.area}-${index}`} className={`doctor-finding is-${finding.severity}`}>
              <b>{finding.severity === "error" ? "Error" : "Warning"} · {finding.area}</b>: {finding.action}
            </li>
          ))}
        </ul>
      )}
    </section>
  )
}

function WorkItemsDraftToolbar({
  draft,
  previewPending,
  affectedCount,
  previewCurrent,
  canReview,
  onDiscard,
  onReview,
}: {
  readonly draft: DraftState
  readonly previewPending: boolean
  readonly affectedCount: number
  readonly previewCurrent: boolean
  readonly canReview: boolean
  readonly onDiscard: () => void
  readonly onReview: () => void
}) {
  const templateChanges = draft.templateFiles.length
  return (
    <div className="settings-draftbar" role="toolbar" aria-label="Work items draft">
      <button type="button" className="btn sm" onClick={draft.undo} disabled={draft.actions.length === 0}>Undo</button>
      <button type="button" className="btn sm" onClick={draft.redo} disabled={draft.redoActions.length === 0}>Redo</button>
      <button type="button" className="btn sm" onClick={onDiscard} disabled={!draftHasPendingChanges(draft)}>Discard</button>
      <span className="settings-count" role="status">{`${plural(draft.edits.length + templateChanges, "pending edit")}`}</span>
      {templateChanges > 0 ? <span className="settings-count" role="status">{`${plural(templateChanges, "template change")}`}</span> : null}
      {previewPending ? <span className="settings-count" role="status">Updating preview…</span> : null}
      {previewCurrent ? <span className="settings-count">{plural(affectedCount, "affected file")}</span> : null}
      <span className="spacer" />
      <button type="button" className="btn pri" disabled={!canReview} onClick={onReview}>Review and save</button>
    </div>
  )
}

function WorkItemsNotices({
  draft,
  readOnly,
  previewError,
  validationIssues,
  partial,
  doctor,
  saveError,
  reloading,
  onDiscard,
  onReview,
  onReload,
  previewPending,
  affectedCount,
  previewCurrent,
  canReview,
}: {
  readonly draft: DraftState
  readonly readOnly: boolean
  readonly previewError: string | undefined
  readonly validationIssues: readonly ConfigValidationIssue[]
  readonly partial: ConfigPartialSaveResponse | undefined
  readonly doctor: ConfigDoctorReport | null
  readonly saveError: string | undefined
  readonly reloading: boolean
  readonly onDiscard: () => void
  readonly onReview: () => void
  readonly onReload: () => void
  readonly previewPending: boolean
  readonly affectedCount: number
  readonly previewCurrent: boolean
  readonly canReview: boolean
}) {
  return (
    <>
      {readOnly ? (
        <div className="settings-banner" role="status">
          <b>Project not configured</b>
          <p>Create the project configuration in All settings before editing work items. The inventory below shows the defaults.</p>
        </div>
      ) : null}
      <WorkItemsDraftToolbar
        draft={draft}
        previewPending={previewPending}
        affectedCount={affectedCount}
        previewCurrent={previewCurrent}
        canReview={canReview}
        onDiscard={onDiscard}
        onReview={onReview}
      />
      {previewError ? <p className="err-line" role="alert">{previewError}</p> : null}
      <ValidationNotice issues={validationIssues} />
      {draft.reapplyNotice ? <div className="settings-reapply" role="status">Latest files loaded. Review the updated diff and explicitly confirm saving again.</div> : null}
      {draft.conflict && !draft.reviewOpen ? <ConflictNotice conflict={draft.conflict} reloading={reloading} onReload={onReload} /> : null}
      <PartialNotice partial={partial} reloading={reloading} onReload={onReload} />
      <DoctorNotice report={doctor} />
      {saveError ? <p className="err-line" role="alert">{saveError}</p> : null}
    </>
  )
}

function LifecyclePanel({
  lifecycle,
  issues,
  edits,
  appendEdit,
  readOnly,
  error,
  onRetry,
}: {
  readonly lifecycle: WorkItemsLifecycle | undefined
  readonly issues: readonly ConfigValidationIssue[]
  readonly edits: DraftState["edits"]
  readonly appendEdit: (edit: ConfigPreviewRequest["edits"][number]) => void
  readonly readOnly: boolean
  readonly error: unknown
  readonly onRetry: () => void
}) {
  if (lifecycle) {
    return (
      <div className="settings-panel" id="work-items-panel-lifecycle" role="tabpanel" aria-labelledby="work-items-tab-lifecycle">
        <LifecycleTab lifecycle={lifecycle} issues={issues} edits={edits} appendEdit={appendEdit} readOnly={readOnly} />
      </div>
    )
  }
  return (
    <div className="settings-panel" id="work-items-panel-lifecycle" role="tabpanel" aria-labelledby="work-items-tab-lifecycle">
      {error ? (
        <div className="error-card" role="alert">
          <h2>Lifecycle could not be loaded</h2>
          <p>{errorMessage(error, "The local server could not read the lifecycle configuration.")}</p>
          <button type="button" className="btn" onClick={onRetry}>Retry</button>
        </div>
      ) : (
        <div className="status-card" role="status">Loading lifecycle…</div>
      )}
    </div>
  )
}

function TemplatesPanel({
  projectId,
  fetchImpl,
  inventory,
  edits,
  templateFiles,
  appendEdit,
  appendTemplateFile,
  applyAction,
  readOnly,
  error,
  onRetry,
}: {
  readonly projectId: string
  readonly fetchImpl?: FetchLike
  readonly inventory: TemplateInventory | undefined
  readonly edits: DraftState["edits"]
  readonly templateFiles: DraftState["templateFiles"]
  readonly appendEdit: (edit: ConfigPreviewRequest["edits"][number]) => void
  readonly appendTemplateFile: DraftState["appendTemplateFile"]
  readonly applyAction: DraftState["applyAction"]
  readonly readOnly: boolean
  readonly error: unknown
  readonly onRetry: () => void
}) {
  if (inventory) {
    return (
      <div className="settings-panel" id="work-items-panel-templates" role="tabpanel" aria-labelledby="work-items-tab-templates">
        <TemplatesTab
          projectId={projectId}
          fetchImpl={fetchImpl}
          inventory={inventory}
          edits={edits}
          templateFiles={templateFiles}
          appendEdit={appendEdit}
          appendTemplateFile={appendTemplateFile}
          applyAction={applyAction}
          readOnly={readOnly}
        />
      </div>
    )
  }
  return (
    <div className="settings-panel" id="work-items-panel-templates" role="tabpanel" aria-labelledby="work-items-tab-templates">
      {error ? (
        <div className="error-card" role="alert">
          <h2>Templates could not be loaded</h2>
          <p>{errorMessage(error, "The local server could not read the templates.")}</p>
          <button type="button" className="btn" onClick={onRetry}>Retry</button>
        </div>
      ) : (
        <div className="status-card" role="status">Loading templates…</div>
      )}
    </div>
  )
}

async function reloadWorkItemsLatest(input: {
  readonly activeProjectId: string | null
  readonly fetchConfig: () => Promise<unknown>
  readonly fetchInventory: () => Promise<{ readonly data?: TemplateInventory }>
  readonly queryClient: ReturnType<typeof useQueryClient>
  readonly saveMutation: ReturnType<typeof useSaveConfig>
  readonly draft: DraftState
  readonly onFinally: () => void
}): Promise<void> {
  const { activeProjectId, fetchConfig, fetchInventory, queryClient, saveMutation, draft, onFinally } = input
  try {
    await fetchConfig()
    const refreshed = await fetchInventory()
    const existingRefs = existingProjectTemplateRefs(refreshed.data)
    if (existingRefs.size > 0) draft.reconcileTemplateFiles(existingRefs)
    await Promise.all([
      queryClient.invalidateQueries({ queryKey: ["config-preview", activeProjectId ?? ""] }),
      queryClient.invalidateQueries({ queryKey: ["work-items-lifecycle"] }),
      queryClient.invalidateQueries({ queryKey: ["work-items-lifecycle-preview"] }),
      queryClient.invalidateQueries({ queryKey: ["template-inventory"] }),
      queryClient.invalidateQueries({ queryKey: ["template-inventory-draft"] }),
      queryClient.invalidateQueries({ queryKey: ["template-preview"] }),
    ])
    saveMutation.reset()
    draft.clearConflict(true)
  } finally {
    onFinally()
  }
}

type SaveOutcome =
  | { readonly kind: "saved" }
  | { readonly kind: "conflict"; readonly files: readonly string[]; readonly message: string }
  | { readonly kind: "error"; readonly message: string }
  | { readonly kind: "none" }

async function saveWorkItemsDraft(input: {
  readonly previewCurrent: ReturnType<typeof useDraftPreview>["previewCurrent"]
  readonly draft: DraftState
  readonly saveMutation: ReturnType<typeof useSaveConfig>
  readonly postSaveDoctor: ReturnType<typeof usePostSaveDoctor>
  readonly configQuery: ReturnType<typeof useConfig>
  readonly queryClient: ReturnType<typeof useQueryClient>
  readonly activeProjectId: string | null
}): Promise<SaveOutcome> {
  const { previewCurrent, draft, saveMutation, postSaveDoctor, configQuery, queryClient, activeProjectId } = input
  if (!previewCurrent || !previewCurrent.valid || !draft.confirmed || previewCurrent.affectedFiles.length === 0) return { kind: "none" }
  try {
    const result = await saveMutation.mutateAsync({
      edits: draft.edits,
      ...(draft.createInitial ? { createInitial: true } : {}),
      ...(draft.createInitial && draft.creationShape ? { creationShape: draft.creationShape } : {}),
      ...(draft.templateFiles.length > 0 ? { templateFiles: draft.templateFiles } : {}),
      expectedRevisions: previewCurrent.revisions,
    })
    if (result.status !== "saved") {
      draft.closeReview()
      return { kind: "none" }
    }
    draft.clearAfterSave()
    postSaveDoctor.store(result.doctor)
    invalidateDiagnosticsAfterConfigSave(queryClient, activeProjectId)
    await configQuery.refetch()
    await Promise.all([
      queryClient.invalidateQueries({ queryKey: ["work-items-lifecycle"] }),
      queryClient.invalidateQueries({ queryKey: ["work-items-lifecycle-preview"] }),
      queryClient.invalidateQueries({ queryKey: ["template-inventory"] }),
      queryClient.invalidateQueries({ queryKey: ["template-inventory-draft"] }),
      queryClient.invalidateQueries({ queryKey: ["template-preview"] }),
    ])
    return { kind: "saved" }
  } catch (error) {
    if (error instanceof ApiError && error.status === 409) {
      const files = conflictFilesOf(error)
      return { kind: "conflict", files: files.length > 0 ? files : ["changed file"], message: error.message }
    }
    return { kind: "error", message: errorMessage(error, "The configuration could not be saved.") }
  }
}

function WorkItemsPanel({
  activeTab,
  lifecycleProps,
  templatesProps,
}: {
  readonly activeTab: WorkItemsTabId
  readonly lifecycleProps: Parameters<typeof LifecyclePanel>[0]
  readonly templatesProps: Parameters<typeof TemplatesPanel>[0]
}) {
  if (activeTab === "lifecycle") return <LifecyclePanel {...lifecycleProps} />
  return <TemplatesPanel {...templatesProps} />
}

/** Work items: the Lifecycle state mapping tab and the Templates inventory/editor tab over the shared draft. */
export function WorkItemsView({ fetchImpl, activeProjectId, unavailableMessage }: WorkItemsViewProps) {
  const draft = useConfigDraftStore()
  const queryClient = useQueryClient()
  const [activeTab, setActiveTab] = useState<WorkItemsTabId>("lifecycle")
  const [saveError, setSaveError] = useState<string | undefined>(undefined)
  const [reloading, setReloading] = useState(false)

  const configQuery = useConfig(activeProjectId, undefined, fetchImpl)
  const saveMutation = useSaveConfig(activeProjectId, undefined, fetchImpl)
  const postSaveDoctor = usePostSaveDoctor(activeProjectId, undefined)

  useEffect(() => {
    useConfigDraftStore.getState().resetForProject(activeProjectId ?? "")
  }, [activeProjectId])

  useEffect(() => {
    saveMutation.reset()
    setSaveError(undefined)
    postSaveDoctor.clear()
  }, [activeProjectId])

  const data = configQuery.data
  const draftRequest = useMemo(
    () => draftRequestFor(activeProjectId, draft),
    [activeProjectId, draft],
  )
  const draftRequestKey = keyOf(draftRequest)
  const debouncedDraftRequest = useDebouncedValue(draftRequest, 120)
  const debouncedDraftKey = keyOf(debouncedDraftRequest)
  const activeDraftRequest = debouncedDraftKey === draftRequestKey ? debouncedDraftRequest : null

  const { previewQuery, previewCurrent } = useDraftPreview(
    activeProjectId,
    undefined,
    draft.edits,
    draft.createInitial,
    draft.creationShape,
    data?.revisions,
    fetchImpl,
    draft.templateFiles,
  )

  const baseLifecycleQuery = useWorkItemsLifecycle(activeProjectId, undefined, fetchImpl)
  const lifecyclePreviewQuery = useWorkItemsLifecyclePreview(
    activeProjectId,
    undefined,
    debouncedDraftRequest,
    debouncedDraftKey,
    baseKeyFor(data?.revisions),
    fetchImpl,
  )
  const lifecyclePreviewCurrent = lifecyclePreviewQuery.data && debouncedDraftKey === draftRequestKey && activeDraftRequest !== null && !lifecyclePreviewQuery.isFetching
    ? lifecyclePreviewQuery.data
    : undefined
  const currentLifecycle = lifecyclePreviewCurrent?.lifecycle ?? baseLifecycleQuery.data?.lifecycle

  const baseInventoryQuery = useTemplateInventory(activeProjectId, undefined, fetchImpl)
  const inventoryBaseKey = baseKeyFor(data?.revisions, baseInventoryQuery.data?.templates.map((entry) => [entry.ref, entry.revision]))
  const draftInventoryQuery = useTemplateInventoryDraft(
    activeProjectId,
    undefined,
    debouncedDraftRequest,
    debouncedDraftKey,
    inventoryBaseKey,
    fetchImpl,
  )
  const draftInventoryCurrent = draftInventoryQuery.data && debouncedDraftKey === draftRequestKey && activeDraftRequest !== null && !draftInventoryQuery.isFetching
    ? draftInventoryQuery.data
    : undefined
  const inventory = draftInventoryCurrent ?? baseInventoryQuery.data

  if (!activeProjectId) {
    return (
      <section className="view work-items-view" aria-labelledby="view-title">
        <div className="status-card" role="status">
          {unavailableMessage ?? "Select or add a project to configure its work items."}
        </div>
      </section>
    )
  }
  if (configQuery.error && !data) {
    return (
      <section className="view work-items-view" aria-labelledby="view-title">
        <div className="error-card" role="alert">
          <h2>Configuration could not be loaded</h2>
          <p>{errorMessage(configQuery.error, "The local server could not read the configuration.")}</p>
          <button type="button" className="btn" onClick={() => { void configQuery.refetch() }}>Retry</button>
        </div>
      </section>
    )
  }
  if (configQuery.isPending || !data) {
    return (
      <section className="view work-items-view" aria-labelledby="view-title">
        <div className="status-card" role="status">Loading work items…</div>
      </section>
    )
  }

  const affectedFiles = previewCurrent?.affectedFiles ?? []
  const validationIssues = previewCurrent?.issues ?? lifecyclePreviewCurrent?.preview.issues ?? []
  const previewError = draftRequest && previewQuery.error ? errorMessage(previewQuery.error, "The draft preview could not be computed.") : undefined
  const previewPending = Boolean(draftRequest && !previewCurrent && !previewError)
  const canReview = Boolean(previewCurrent && previewCurrent.valid && affectedFiles.length > 0 && !previewQuery.isFetching)
  const partial = saveMutation.data?.status === "partial" ? saveMutation.data : undefined
  const readOnly = data.status === "unconfigured"

  const appendEdit = (edit: ConfigPreviewRequest["edits"][number]) => {
    setSaveError(undefined)
    draft.appendEdit(edit)
  }
  const appendTemplateFile: typeof draft.appendTemplateFile = (file) => {
    setSaveError(undefined)
    draft.appendTemplateFile(file)
  }
  const applyAction: typeof draft.applyAction = (action) => {
    setSaveError(undefined)
    draft.applyAction(action)
  }
  const discardDraft = () => {
    setSaveError(undefined)
    saveMutation.reset()
    postSaveDoctor.clear()
    draft.discard()
  }
  const reloadLatest = () => {
    if (reloading) return
    setReloading(true)
    setSaveError(undefined)
    void reloadWorkItemsLatest({
      activeProjectId,
      fetchConfig: () => configQuery.refetch(),
      fetchInventory: () => baseInventoryQuery.refetch(),
      queryClient,
      saveMutation,
      draft,
      onFinally: () => { setReloading(false) },
    })
  }
  const saveDraft = () => {
    setSaveError(undefined)
    void saveWorkItemsDraft({ previewCurrent, draft, saveMutation, postSaveDoctor, configQuery, queryClient, activeProjectId }).then((outcome) => {
      if (outcome.kind === "conflict") draft.setConflict({ files: outcome.files, message: outcome.message })
      else if (outcome.kind === "error") setSaveError(outcome.message)
    })
  }

  return (
    <section className="view work-items-view" aria-labelledby="view-title">
      <WorkItemsNotices
        draft={draft}
        readOnly={readOnly}
        previewError={previewError}
        validationIssues={validationIssues}
        partial={partial}
        doctor={postSaveDoctor.report}
        saveError={saveError}
        reloading={reloading}
        onDiscard={discardDraft}
        onReview={() => { setSaveError(undefined); draft.openReview() }}
        onReload={reloadLatest}
        previewPending={previewPending}
        affectedCount={affectedFiles.length}
        previewCurrent={Boolean(previewCurrent)}
        canReview={canReview}
      />
      <WorkItemsTabs activeId={activeTab} onSelect={setActiveTab} />
      <WorkItemsPanel
        activeTab={activeTab}
        lifecycleProps={{
          lifecycle: currentLifecycle,
          issues: validationIssues,
          edits: draft.edits,
          appendEdit,
          readOnly,
          error: baseLifecycleQuery.error,
          onRetry: () => { void baseLifecycleQuery.refetch() },
        }}
        templatesProps={{
          projectId: activeProjectId,
          fetchImpl,
          inventory,
          edits: draft.edits,
          templateFiles: draft.templateFiles,
          appendEdit,
          appendTemplateFile,
          applyAction,
          readOnly,
          error: baseInventoryQuery.error,
          onRetry: () => { void baseInventoryQuery.refetch() },
        }}
      />
      {draft.reviewOpen ? (
        <ConfigReviewModal
          preview={previewCurrent}
          previewCurrent={Boolean(previewCurrent)}
          confirmed={draft.confirmed}
          saving={saveMutation.isPending}
          conflict={draft.conflict}
          saveError={saveError}
          onClose={() => { setSaveError(undefined); draft.closeReview() }}
          onConfirmChange={draft.setConfirmed}
          onSave={saveDraft}
          onReload={reloadLatest}
        />
      ) : null}
    </section>
  )
}
