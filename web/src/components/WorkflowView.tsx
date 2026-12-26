import { useEffect, useMemo, useState, type KeyboardEvent } from "react"
import { useQueryClient } from "@tanstack/react-query"
import type {
  ConfigPartialSaveResponse,
  ConfigPreviewRequest,
  ConfigValidationIssue,
  HumanReviewPoint,
  RehearsalDraftRequest,
  WritableConfigLayer,
  WorkflowCreationShape,
  WorkflowModel,
  WorkflowResponse,
  WorkflowTabId,
  WorkflowUnavailable,
} from "../../../src/ui/contracts/index.ts"
import { RehearsalDrawer } from "../features/workflow/rehearsal/RehearsalDrawer.tsx"
import type { RehearsalHighlight } from "../features/workflow/rehearsal/useRehearsal.ts"
import { ApiError, conflictFilesOf, type FetchLike } from "../api.ts"
import { draftHasPendingChanges, useConfigDraftStore } from "../draftStore.ts"
import { errorMessage } from "../errors.ts"
import {
  invalidateDiagnosticsAfterConfigSave,
  invalidateDraftQueriesAfterConfigChange,
  useDebouncedValue,
  useSaveConfig,
  useWorkflow,
  useWorkflowPreview,
} from "../queries.ts"
import {
  lastEditFor,
  provenanceMapOf,
  propertyMapOf,
  setEdit,
  workflowPreviewRequest,
  type WorkflowLens,
} from "../workflow-model.ts"
import { ConfigReviewModal } from "./ConfigReviewModal.tsx"
import { WorkflowDiagram } from "./WorkflowDiagram.tsx"
import { WorkflowInspector, applyPropertyReset, applyPropertySet } from "./WorkflowInspector.tsx"

export interface WorkflowViewProps {
  readonly fetchImpl?: FetchLike
  readonly activeProjectId: string | null
  readonly unavailableMessage?: string
  readonly onOpenSetting?: (path: string) => void
}

const TAB_LABELS: readonly WorkflowTabId[] = ["run", "review", "plan", "capture", "explore"]
const LENSES: ReadonlyArray<{ readonly id: WorkflowLens; readonly label: string }> = [
  { id: "all", label: "All" },
  { id: "explicit", label: "Explicit" },
  { id: "inherited", label: "Inherited" },
  { id: "detected", label: "Detected" },
  { id: "default", label: "Default" },
]

function TabList({
  tabs,
  activeId,
  onSelect,
}: {
  readonly tabs: WorkflowModel["tabs"]
  readonly activeId: WorkflowTabId
  readonly onSelect: (id: WorkflowTabId) => void
}) {
  const ordered = TAB_LABELS.map((id) => tabs.find((tab) => tab.id === id)).filter((tab): tab is WorkflowModel["tabs"][number] => tab !== undefined)
  const onKeyDown = (event: KeyboardEvent<HTMLButtonElement>, index: number) => {
    let next: number | undefined
    if (event.key === "ArrowRight") next = (index + 1) % ordered.length
    else if (event.key === "ArrowLeft") next = (index - 1 + ordered.length) % ordered.length
    else if (event.key === "Home") next = 0
    else if (event.key === "End") next = ordered.length - 1
    if (next === undefined) return
    event.preventDefault()
    const target = ordered[next]!
    onSelect(target.id)
    document.getElementById(`workflow-tab-${target.id}`)?.focus()
  }
  return (
    <div className="tabs workflow-tabs" role="tablist" aria-label="Workflows">
      {ordered.map((tab, index) => {
        const selected = tab.id === activeId
        return (
          <button
            key={tab.id}
            type="button"
            role="tab"
            id={`workflow-tab-${tab.id}`}
            aria-selected={selected}
            aria-controls="workflow-panel"
            tabIndex={selected ? 0 : -1}
            className={`workflow-tab${selected ? " is-active" : ""}`}
            onClick={() => onSelect(tab.id)}
            onKeyDown={(event) => onKeyDown(event, index)}
          >
            <span>{tab.label}</span>
            <small>{tab.command}</small>
          </button>
        )
      })}
    </div>
  )
}

function LensBar({
  active,
  counts,
  onSelect,
}: {
  readonly active: WorkflowLens
  readonly counts: WorkflowModel["lensCounts"]
  readonly onSelect: (lens: WorkflowLens) => void
}) {
  return (
    <div className="workflow-lens" role="group" aria-label="Where values come from">
      <span className="workflow-lens-title">Values from</span>
      {LENSES.map((lens) => (
        <button
          key={lens.id}
          type="button"
          className={`workflow-lens-button${active === lens.id ? " is-active" : ""}`}
          aria-pressed={active === lens.id}
          data-lens={lens.id}
          onClick={() => onSelect(lens.id)}
        >
          {lens.label}
          {lens.id === "all" ? null : <b>{counts[lens.id]}</b>}
        </button>
      ))}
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

function UnavailableSection({ items }: { readonly items: readonly WorkflowUnavailable[] }) {
  if (items.length === 0) return null
  return (
    <section className="workflow-unavailable" aria-labelledby="workflow-unavailable-title">
      <h3 id="workflow-unavailable-title">Unavailable controls in this slice</h3>
      <ul>
        {items.map((item) => (
          <li key={item.id} aria-disabled="true" data-unavailable-id={item.id}>
            <span className="badge muted">Unavailable</span>
            <b>{item.label}</b>
            <span>{item.reason}</span>
          </li>
        ))}
      </ul>
    </section>
  )
}

function CreationScreen({
  model,
  onChoose,
}: {
  readonly model: WorkflowModel
  readonly onChoose: (shape: WorkflowCreationShape) => void
}) {
  return (
    <div className="workflow-create">
      <h2 id="workflow-create-title">Create a workflow</h2>
      <p>{model.creation.guidance}</p>
      <ul className="workflow-shapes" aria-label="Creation shapes">
        {model.creation.shapes.map((shape) => (
          <li key={shape.id}>
            <button type="button" className="workflow-shape" aria-label={`Choose ${shape.label}`} data-shape={shape.id} onClick={() => onChoose(shape)}>
              <b>{shape.label}</b>
              <span>{shape.description}</span>
              <code>{shape.keys.length > 0 ? shape.keys.join(", ") : "no project overrides"}</code>
              {!shape.saveable ? <small className="workflow-shape-disabled">{shape.reason}</small> : null}
            </button>
          </li>
        ))}
      </ul>
    </div>
  )
}

function BlankAdapterControl({
  edits,
  onSet,
}: {
  readonly edits: ConfigPreviewRequest["edits"]
  readonly onSet: (value: string) => void
}) {
  const pending = lastEditFor(edits, "project", "tracker.adapter")
  const value = pending?.kind === "set" && typeof pending.value === "string" ? pending.value : ""
  return (
    <label className="workflow-blank-adapter">
      <span>Tracker adapter (required to validate and save)</span>
      <input
        type="text"
        aria-label="Tracker adapter"
        value={value}
        placeholder="local-md"
        onChange={(event) => onSet(event.target.value)}
      />
    </label>
  )
}

function DraftToolbar({
  draft,
  previewPending,
  affectedCount,
  current,
  canReview,
  onDiscard,
  onReview,
}: {
  readonly draft: ReturnType<typeof useConfigDraftStore.getState>
  readonly previewPending: boolean
  readonly affectedCount: number
  readonly current: boolean
  readonly canReview: boolean
  readonly onDiscard: () => void
  readonly onReview: () => void
}) {
  const editLabel = draft.edits.length === 1 ? "1 pending edit" : `${draft.edits.length} pending edits`
  const fileLabel = affectedCount === 1 ? "1 affected file" : `${affectedCount} affected files`
  return (
    <div className="settings-draftbar" role="toolbar" aria-label="Workflow draft">
      <button type="button" className="btn sm" onClick={draft.undo} disabled={draft.actions.length === 0}>Undo</button>
      <button type="button" className="btn sm" onClick={draft.redo} disabled={draft.redoActions.length === 0}>Redo</button>
      <button type="button" className="btn sm" onClick={onDiscard} disabled={!draftHasPendingChanges(draft)}>Discard</button>
      <span className="settings-count" role="status">{editLabel}</span>
      {previewPending ? <span className="settings-count" role="status">Updating workflow…</span> : null}
      {current ? <span className="settings-count">{fileLabel}</span> : null}
      <span className="spacer" />
      <button type="button" className="btn pri" disabled={!canReview} onClick={onReview}>Review and save</button>
    </div>
  )
}

function useWorkflowDraftPreview(
  activeProjectId: string | null,
  draft: ReturnType<typeof useConfigDraftStore.getState>,
  selectedRepo: string | undefined,
  revisions: WorkflowResponse["preview"]["revisions"] | undefined,
  fetchImpl: FetchLike | undefined,
) {
  const previewRequest = useMemo(
    () => workflowPreviewRequest({ edits: draft.edits, createInitial: draft.createInitial, creationShape: draft.creationShape, templateFiles: draft.templateFiles }),
    [draft.edits, draft.createInitial, draft.creationShape, draft.templateFiles],
  )
  const requestKey = previewRequest ? JSON.stringify(previewRequest) : ""
  const debouncedRequest = useDebouncedValue(previewRequest, 120)
  const debouncedRequestKey = debouncedRequest ? JSON.stringify(debouncedRequest) : ""
  const baseKey = revisions
    ? [revisions.project, revisions.hub, revisions.repo, revisions.gitignore, revisions.templates ? JSON.stringify(revisions.templates) : "{}"]
      .map((value) => value ?? "null").join("|")
    : ""
  const activeRequest = debouncedRequestKey === requestKey ? debouncedRequest : null
  const previewQuery = useWorkflowPreview(activeProjectId, selectedRepo, activeRequest, debouncedRequestKey, baseKey, fetchImpl)
  const previewCurrent = previewQuery.data && debouncedRequestKey === requestKey && !previewQuery.isFetching && activeRequest !== null
    ? previewQuery.data
    : undefined
  return { previewRequest, previewQuery, previewCurrent }
}

function ShapeBanner({
  shape,
  draft,
  onTrackerAdapterChange,
}: {
  readonly shape: WorkflowCreationShape | undefined
  readonly draft: ReturnType<typeof useConfigDraftStore.getState>
  readonly onTrackerAdapterChange: (value: string) => void
}) {
  if (!draft.createInitial) return null
  const requiresTrackerAdapter = draft.creationShape === "blank" || draft.creationShape === "defaults"
  return (
    <div className="settings-initial workflow-initial" role="status">
      <b>{shape ? `Creation draft: ${shape.label}` : "Initial configuration draft"}</b>
      <p>{shape ? shape.description : "The project configuration is scaffolded in .dev-rover/config.jsonc."}</p>
      {requiresTrackerAdapter ? <BlankAdapterControl edits={draft.edits} onSet={onTrackerAdapterChange} /> : null}
    </div>
  )
}

interface WorkflowNoticesProps {
  readonly draft: ReturnType<typeof useConfigDraftStore.getState>
  readonly previewError: string | undefined
  readonly issues: readonly ConfigValidationIssue[]
  readonly partial: ConfigPartialSaveResponse | undefined
  readonly reloading: boolean
  readonly onReload: () => void
}

function WorkflowNotices({ draft, previewError, issues, partial, reloading, onReload }: WorkflowNoticesProps) {
  const partialSave = partial ? (
    <div className="settings-partial" role="alert">
      <b>Partial save: some files were not written</b>
      <p>{partial.guidance}</p>
      <button type="button" className="btn" onClick={onReload} disabled={reloading}>Reload and review</button>
    </div>
  ) : null
  const conflict = draft.conflict && !draft.reviewOpen ? (
    <div className="settings-conflict" role="alert">
      <b>Configuration changed on disk</b>
      <p>{draft.conflict.message}</p>
      <button type="button" className="btn" onClick={onReload} disabled={reloading}>{reloading ? "Reloading…" : "Reload latest files"}</button>
    </div>
  ) : null
  return (
    <>
      {previewError ? <p className="err-line" role="alert">{previewError}</p> : null}
      <ValidationNotice issues={issues} />
      {draft.reapplyNotice ? <div className="settings-reapply" role="status">Latest files loaded. Review the updated diff and explicitly confirm saving again.</div> : null}
      {conflict}
      {partialSave}
    </>
  )
}

function RepositorySelector({ draft, preview }: { readonly draft: ReturnType<typeof useConfigDraftStore.getState>; readonly preview: WorkflowResponse["preview"] }) {
  if (preview.context.kind !== "hub") return null
  return (
    <div className="settings-toolbar">
      <label className="settings-repo-label">
        <span>Repository</span>
        <select aria-label="Repository" value={draft.selectedRepo ?? ""} onChange={(event) => draft.setSelectedRepo(event.target.value === "" ? undefined : event.target.value)}>
          <option value="">Select a repository…</option>
          {preview.context.repositories.map((repository) => <option key={repository.name} value={repository.name}>{repository.name}</option>)}
        </select>
      </label>
    </div>
  )
}

interface WorkflowBoardProps {
  readonly model: WorkflowModel
  readonly preview: WorkflowResponse["preview"]
  readonly activeTab: WorkflowModel["tabs"][number] | undefined
  readonly selectedStep: WorkflowModel["tabs"][number]["steps"][number] | undefined
  readonly selectedStepId: string | undefined
  readonly lens: WorkflowLens
  readonly draft: ReturnType<typeof useConfigDraftStore.getState>
  readonly onSelectTab: (id: WorkflowTabId) => void
  readonly onSelectLens: (lens: WorkflowLens) => void
  readonly onSelectStep: (stepId: string) => void
  readonly onCloseStep: () => void
  readonly onCheckpointChange: (point: HumanReviewPoint) => void
  readonly onSet: (path: string, layer: WritableConfigLayer, value: unknown) => void
  readonly onReset: (path: string, layer: WritableConfigLayer) => void
  readonly announce: (message: string) => void
  readonly rehearsalHighlight: RehearsalHighlight | null
}

function WorkflowBoard(props: WorkflowBoardProps) {
  const { model, preview, activeTab, selectedStep, lens, draft, announce } = props
  const properties = propertyMapOf(preview.properties)
  const provenance = provenanceMapOf(model.provenance)
  const activeId = activeTab?.id ?? "run"
  if (model.tabs.length === 0) {
    return <div className="status-card" role="status">The draft is not valid yet: fix the validation issues above to show the workflow diagram.</div>
  }
  return (
    <>
      <TabList tabs={model.tabs} activeId={activeId} onSelect={props.onSelectTab} />
      <RepositorySelector draft={draft} preview={preview} />
      <div className="workflow-toolbar">
        <LensBar active={lens} counts={model.lensCounts} onSelect={props.onSelectLens} />
        <span className="workflow-tab-description">{activeTab?.description}</span>
      </div>
      <div className={`stage${selectedStep ? " side" : ""}`}>
        <div className="workflow-board" id="workflow-panel" role="tabpanel" aria-labelledby={`workflow-tab-${activeId}`}>
          {activeTab ? (
            <WorkflowDiagram
              tab={activeTab}
              provenance={provenance}
              lens={lens}
              selectedStepId={props.selectedStepId}
              onSelectStep={props.onSelectStep}
              onCheckpointChange={props.onCheckpointChange}
              announce={announce}
              rehearsalHighlight={props.rehearsalHighlight}
            />
          ) : null}
        </div>
        {selectedStep ? (
          <WorkflowInspector
            step={selectedStep}
            properties={properties}
            provenance={provenance}
            edits={draft.edits}
            issues={preview.issues}
            onSet={props.onSet}
            onReset={props.onReset}
            onClose={props.onCloseStep}
          />
        ) : null}
      </div>
      <UnavailableSection items={model.unavailable} />
    </>
  )
}

interface SaveOutcome {
  readonly savedMessage?: string
  readonly conflict?: { files: string[]; message: string }
  readonly error?: string
  readonly closedReview?: boolean
}

async function persistWorkflowDraft(input: {
  readonly draft: ReturnType<typeof useConfigDraftStore.getState>
  readonly saveMutation: ReturnType<typeof useSaveConfig>
  readonly queryClient: ReturnType<typeof useQueryClient>
  readonly activeProjectId: string
  readonly preview: WorkflowResponse["preview"]
  readonly refetch: () => Promise<unknown>
}): Promise<SaveOutcome> {
  const { draft, saveMutation, queryClient, activeProjectId, preview, refetch } = input
  if (!draft.confirmed || preview.affectedFiles.length === 0 || !preview.valid) return {}
  try {
    const request = {
      edits: draft.edits,
      ...(draft.createInitial ? { createInitial: true } : {}),
      ...(draft.createInitial && draft.creationShape ? { creationShape: draft.creationShape } : {}),
      ...(draft.templateFiles.length > 0 ? { templateFiles: draft.templateFiles } : {}),
      expectedRevisions: preview.revisions,
    }
    const result = await saveMutation.mutateAsync(request)
    if (result.status !== "saved") return { closedReview: true }
    draft.clearAfterSave()
    invalidateDiagnosticsAfterConfigSave(queryClient, activeProjectId)
    await refetch()
    await invalidateDraftQueriesAfterConfigChange(queryClient, activeProjectId)
    const savedMessage = result.doctor.findings.length === 0
      ? "Configuration saved. Doctor found no problems."
      : `Configuration saved with ${result.doctor.findings.length} doctor finding(s).`
    return { savedMessage }
  } catch (error) {
    if (error instanceof ApiError && error.status === 409) {
      const files = conflictFilesOf(error)
      return { conflict: { files: files.length > 0 ? files : ["changed configuration file"], message: error.message } }
    }
    return { error: errorMessage(error, "The configuration could not be saved.") }
  }
}

function rehearsalDraftRequest(draft: ReturnType<typeof useConfigDraftStore.getState>): RehearsalDraftRequest {
  const request: { edits: RehearsalDraftRequest["edits"]; createInitial?: boolean; creationShape?: NonNullable<RehearsalDraftRequest["creationShape"]> } = { edits: draft.edits }
  if (draft.createInitial) request.createInitial = true
  if (draft.createInitial && draft.creationShape) request.creationShape = draft.creationShape
  return request
}

function rehearsalRevisionFor(
  revisions: WorkflowResponse["preview"]["revisions"] | undefined,
  draft: RehearsalDraftRequest,
): string {
  const files = [revisions?.project, revisions?.hub, revisions?.repo, revisions?.gitignore]
  return `${files.map((value) => value ?? "null").join("|")}|${JSON.stringify(draft)}`
}

function RehearsalLayer(props: {
  readonly open: boolean
  readonly activeProjectId: string
  readonly repo: string | undefined
  readonly draft: RehearsalDraftRequest
  readonly draftRevision: string
  readonly fetchImpl: FetchLike | undefined
  readonly onClose: () => void
  readonly onOpenSetting?: (path: string) => void
  readonly onHighlightChange: (highlight: RehearsalHighlight | null) => void
}) {
  if (!props.open) return null
  return (
    <RehearsalDrawer
      activeProjectId={props.activeProjectId}
      repo={props.repo}
      draft={props.draft}
      draftRevision={props.draftRevision}
      fetchImpl={props.fetchImpl}
      onClose={props.onClose}
      onOpenSetting={props.onOpenSetting}
      onHighlightChange={props.onHighlightChange}
    />
  )
}

function WorkflowViewState({ activeProjectId, fetchImpl, onOpenSetting }: { readonly activeProjectId: string; readonly fetchImpl: FetchLike | undefined; readonly onOpenSetting?: (path: string) => void }) {
  const draft = useConfigDraftStore()
  const queryClient = useQueryClient()
  const selectedRepo = draft.scope === activeProjectId ? draft.selectedRepo : undefined
  const dataQuery = useWorkflow(activeProjectId, selectedRepo, fetchImpl)
  const saveMutation = useSaveConfig(activeProjectId, selectedRepo, fetchImpl)
  const [tabId, setTabId] = useState<WorkflowTabId>("run")
  const [selectedStepId, setSelectedStepId] = useState<string | undefined>(undefined)
  const [lens, setLens] = useState<WorkflowLens>("all")
  const [announcement, setAnnouncement] = useState("")
  const [savedMessage, setSavedMessage] = useState<string | undefined>(undefined)
  const [saveError, setSaveError] = useState<string | undefined>(undefined)
  const [reloading, setReloading] = useState(false)
  const [rehearsalOpen, setRehearsalOpen] = useState(false)
  const [rehearsalHighlight, setRehearsalHighlight] = useState<RehearsalHighlight | null>(null)
  const baseRevisions = dataQuery.data?.preview.revisions
  const { previewRequest, previewQuery, previewCurrent } = useWorkflowDraftPreview(activeProjectId, draft, selectedRepo, baseRevisions, fetchImpl)
  const displayed = previewCurrent ?? dataQuery.data
  const previewError = previewRequest && previewQuery.error ? errorMessage(previewQuery.error, "The workflow preview could not be computed.") : undefined
  const previewPending = Boolean(previewRequest && !previewCurrent && !previewError)

  useEffect(() => {
    useConfigDraftStore.getState().resetForProject(activeProjectId)
  }, [activeProjectId])

  useEffect(() => {
    saveMutation.reset()
    setSaveError(undefined)
    setSavedMessage(undefined)
  }, [activeProjectId, selectedRepo])

  const announce = (message: string) => {
    setAnnouncement((current) => (current === message ? `${message} ` : message))
  }

  if (dataQuery.error && !dataQuery.data) {
    return (
      <section className="view workflow-view" aria-labelledby="view-title">
        <div className="error-card" role="alert">
          <h2>Workflow could not be loaded</h2>
          <p>{errorMessage(dataQuery.error, "The local server could not read the workflow configuration.")}</p>
          <button type="button" className="btn" onClick={() => { void dataQuery.refetch() }}>Retry</button>
        </div>
      </section>
    )
  }
  if (dataQuery.isPending || !displayed) {
    return (
      <section className="view workflow-view" aria-labelledby="view-title">
        <div className="status-card" role="status">Loading workflow…</div>
      </section>
    )
  }

  const model = displayed.model
  const preview = previewCurrent?.preview ?? displayed.preview
  const rehearsalDraft = rehearsalDraftRequest(draft)
  const rehearsalRevision = rehearsalRevisionFor(baseRevisions, rehearsalDraft)
  const activeTab = model.tabs.find((tab) => tab.id === tabId) ?? model.tabs[0]
  const selectedStep = activeTab?.steps.find((step) => step.id === selectedStepId)
  const canReview = Boolean(previewCurrent && preview.valid && preview.affectedFiles.length > 0 && !previewQuery.isFetching)
  const creationShape = draft.creationShape ? model.creation.shapes.find((shape) => shape.id === draft.creationShape) : undefined
  const partial = saveMutation.data?.status === "partial" ? saveMutation.data : undefined

  const resetFeedback = () => {
    setSaveError(undefined)
    setSavedMessage(undefined)
  }
  const appendEdit = (edit: ConfigPreviewRequest["edits"][number]) => {
    resetFeedback()
    draft.appendEdit(edit)
  }
  const chooseShape = (shape: WorkflowCreationShape) => {
    resetFeedback()
    saveMutation.reset()
    useConfigDraftStore.getState().startCreation(shape.id)
    for (const edit of shape.edits) useConfigDraftStore.getState().appendEdit(edit)
    setSelectedStepId(undefined)
    setTabId("run")
    announce(`Started the ${shape.label} draft through preview; review and save to write it.`)
  }
  const discardDraft = () => {
    resetFeedback()
    saveMutation.reset()
    draft.discard()
    setSelectedStepId(undefined)
    announce("Draft discarded.")
  }
  const selectTab = (nextId: WorkflowTabId) => {
    setTabId(nextId)
    setSelectedStepId(undefined)
    announce(`Showing ${model.tabs.find((tab) => tab.id === nextId)?.label ?? nextId} workflow.`)
  }
  const selectStep = (stepId: string) => {
    const step = activeTab?.steps.find((entry) => entry.id === stepId)
    setSelectedStepId((current) => (current === stepId ? undefined : stepId))
    announce(`${step?.label ?? stepId} controls opened.`)
  }
  const reloadLatest = async () => {
    if (reloading) return
    setReloading(true)
    setSaveError(undefined)
    try {
      await dataQuery.refetch()
      await invalidateDraftQueriesAfterConfigChange(queryClient, activeProjectId)
      saveMutation.reset()
      draft.clearConflict(true)
    } finally {
      setReloading(false)
    }
  }
  const saveDraft = async () => {
    if (!previewCurrent) return
    setSaveError(undefined)
    const outcome = await persistWorkflowDraft({
      draft,
      saveMutation,
      queryClient,
      activeProjectId,
      preview: previewCurrent.preview,
      refetch: () => dataQuery.refetch(),
    })
    if (outcome.conflict) draft.setConflict(outcome.conflict)
    if (outcome.closedReview) draft.closeReview()
    if (outcome.error) setSaveError(outcome.error)
    if (outcome.savedMessage) {
      setSelectedStepId(undefined)
      setSavedMessage(outcome.savedMessage)
      announce("Configuration saved.")
    }
  }
  const setTrackerAdapter = (value: string) => appendEdit(setEdit("tracker.adapter", "project", value))
  const onReview = () => {
    setSaveError(undefined)
    draft.openReview()
  }
  const onReload = () => { void reloadLatest() }
  const onSave = () => { void saveDraft() }
  const onSetProperty = (path: string, layer: WritableConfigLayer, value: unknown) => {
    applyPropertySet(appendEdit, path, layer, value)
    announce(`Updated ${path} in the workflow draft.`)
  }
  const onResetProperty = (path: string, layer: WritableConfigLayer) => {
    applyPropertyReset(appendEdit, path, layer)
    announce(`Reset ${path} to inherited/default.`)
  }
  const selectingShape = preview.status === "unconfigured" && !draft.createInitial

  const creation = (
    <>
      <CreationScreen model={model} onChoose={chooseShape} />
      <UnavailableSection items={model.unavailable} />
    </>
  )
  const editor = (
    <>
      <ShapeBanner shape={creationShape} draft={draft} onTrackerAdapterChange={setTrackerAdapter} />
      <DraftToolbar
        draft={draft}
        previewPending={previewPending}
        affectedCount={preview.affectedFiles.length}
        current={Boolean(previewCurrent)}
        canReview={canReview}
        onDiscard={discardDraft}
        onReview={onReview}
      />
      <div className="workflow-actions">
        <button
          type="button"
          className="btn pri"
          onClick={() => {
            setRehearsalOpen(true)
            announce("Rehearse a run opened.")
          }}
        >
          Rehearse a run
        </button>
      </div>
      <WorkflowNotices
        draft={draft}
        previewError={previewError}
        issues={preview.issues}
        partial={partial}
        reloading={reloading}
        onReload={onReload}
      />
      <WorkflowBoard
        model={model}
        preview={preview}
        activeTab={activeTab}
        selectedStep={selectedStep}
        selectedStepId={selectedStepId}
        lens={lens}
        draft={draft}
        onSelectTab={selectTab}
        onSelectLens={(next) => { setLens(next); announce(`Lens: ${next}.`) }}
        onSelectStep={selectStep}
        onCloseStep={() => { setSelectedStepId(undefined); announce("Step details closed.") }}
        onCheckpointChange={(point) => appendEdit(setEdit("run.human_review_point", "project", point))}
        onSet={onSetProperty}
        onReset={onResetProperty}
        announce={announce}
        rehearsalHighlight={rehearsalHighlight}
      />
    </>
  )

  return (
    <section className="view workflow-view" aria-labelledby="view-title">
      <div className="workflow-live" role="status" aria-live="polite">{announcement}</div>
      {savedMessage ? <p className="workflow-saved" role="status">{savedMessage}</p> : null}
      {selectingShape ? creation : editor}
      <RehearsalLayer
        open={rehearsalOpen}
        activeProjectId={activeProjectId}
        repo={selectedRepo}
        draft={rehearsalDraft}
        draftRevision={rehearsalRevision}
        fetchImpl={fetchImpl}
        onClose={() => {
          setRehearsalOpen(false)
          setRehearsalHighlight(null)
        }}
        onOpenSetting={onOpenSetting}
        onHighlightChange={setRehearsalHighlight}
      />
      {draft.reviewOpen ? (
        <ConfigReviewModal
          preview={previewCurrent?.preview}
          previewCurrent={Boolean(previewCurrent)}
          confirmed={draft.confirmed}
          saving={saveMutation.isPending}
          conflict={draft.conflict}
          saveError={saveError}
          onClose={() => { setSaveError(undefined); draft.closeReview() }}
          onConfirmChange={draft.setConfirmed}
          onSave={onSave}
          onReload={onReload}
        />
      ) : null}
    </section>
  )
}

export function WorkflowView({ fetchImpl, activeProjectId, unavailableMessage, onOpenSetting }: WorkflowViewProps) {
  if (!activeProjectId) {
    return (
      <section className="view workflow-view" aria-labelledby="view-title">
        <div className="status-card" role="status">{unavailableMessage ?? "Select or add a project to design its workflow."}</div>
      </section>
    )
  }
  return <WorkflowViewState activeProjectId={activeProjectId} fetchImpl={fetchImpl} onOpenSetting={onOpenSetting} />
}
