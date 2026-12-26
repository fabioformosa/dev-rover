import { useEffect, useMemo, useState } from "react"
import { useQueryClient, type UseQueryResult } from "@tanstack/react-query"
import type {
  ConfigPreviewResponse,
  ConfigProperty,
  ConfigPropertyEdit,
  ConfigResponse,
  ConnectionTestRequest,
  ConnectionTestResult,
  DiscoverySnapshot,
  IntegrationCatalog,
  IntegrationPort,
} from "../../../src/ui/contracts/index.ts"
import { ApiError, conflictFilesOf, type FetchLike } from "../api.ts"
import { draftHasPendingChanges, useConfigDraftStore, type DraftState } from "../draftStore.ts"
import { errorMessage } from "../errors.ts"
import {
  invalidateDraftQueriesAfterConfigChange,
  useConfig,
  useDiscovery,
  useIntegrationCatalog,
  useRefreshDiscovery,
  useSaveConfig,
  useTestConnection,
} from "../queries.ts"
import { useDraftPreview } from "../useDraftPreview.ts"
import { ConfigReviewModal } from "./ConfigReviewModal.tsx"
import { ConnectCard } from "./ConnectCard.tsx"
import { ConnectDiscoveryPanel } from "./ConnectDiscovery.tsx"
import { computeIntegrationBadge, resolvePortState } from "./connect/model.ts"
import { sanitizeConfigPreviewResponse, sanitizeConfigResponse } from "../redaction.ts"

export interface ConnectViewProps {
  readonly fetchImpl?: FetchLike
  readonly activeProjectId: string | null
  readonly unavailableMessage?: string
  readonly onOpenSettings?: () => void
}

function issuesSummary(preview: ConfigPreviewResponse | undefined): string[] {
  if (!preview || preview.valid) return []
  return preview.issues.map((issue) => {
    const prefix = issue.path ? `${issue.path}: ` : ""
    return `${prefix}${issue.message}`
  })
}

function connectionTestRequest(port: IntegrationPort, draft: DraftState, input: Pick<ConnectionTestRequest, "trackerWorkItemId">): ConnectionTestRequest {
  return {
    port,
    draft: {
      edits: draft.edits,
      ...(draft.createInitial ? { createInitial: true } : {}),
      ...(draft.templateFiles.length > 0 ? { templateFiles: draft.templateFiles } : {}),
    },
    ...(input.trackerWorkItemId ? { trackerWorkItemId: input.trackerWorkItemId } : {}),
  }
}

interface SaveFlow {
  readonly projectId: string
  readonly draft: DraftState
  readonly previewCurrent: ConfigPreviewResponse
  readonly configQuery: ReturnType<typeof useConfig>
  readonly queryClient: ReturnType<typeof useQueryClient>
  readonly saveMutation: ReturnType<typeof useSaveConfig>
  readonly setSaveError: (message: string | undefined) => void
  readonly setSavedNotice: (saved: boolean) => void
}

async function saveConnectDraft(flow: SaveFlow): Promise<void> {
  const { projectId, draft, previewCurrent, configQuery, queryClient, saveMutation, setSaveError, setSavedNotice } = flow
  if (!previewCurrent.valid || !draft.confirmed || previewCurrent.affectedFiles.length === 0) return
  setSaveError(undefined)
  try {
    const result = await saveMutation.mutateAsync({
      edits: draft.edits,
      ...(draft.createInitial ? { createInitial: true } : {}),
      ...(draft.templateFiles.length > 0 ? { templateFiles: draft.templateFiles } : {}),
      expectedRevisions: previewCurrent.revisions,
    })
    if (result.status === "saved") {
      draft.clearAfterSave()
      setSavedNotice(true)
      await configQuery.refetch()
      await invalidateDraftQueriesAfterConfigChange(queryClient, projectId)
      return
    }
    draft.closeReview()
  } catch (error) {
    if (error instanceof ApiError && error.status === 409) {
      const files = conflictFilesOf(error)
      draft.setConflict({
        files: files.length > 0 ? files : ["changed configuration file"],
        message: error.message,
      })
      return
    }
    setSaveError(errorMessage(error, "The configuration could not be saved."))
  }
}

type ReloadFlow = Pick<SaveFlow, "projectId" | "draft" | "configQuery" | "queryClient" | "saveMutation" | "setSaveError">

async function reloadConnectLatest(flow: ReloadFlow, setReloading: (value: boolean) => void, reloading: boolean): Promise<void> {
  if (reloading) return
  setReloading(true)
  flow.setSaveError(undefined)
  try {
    await flow.configQuery.refetch()
    await invalidateDraftQueriesAfterConfigChange(flow.queryClient, flow.projectId)
    flow.saveMutation.reset()
    flow.draft.clearConflict(true)
  } finally {
    setReloading(false)
  }
}

function ConnectHeader() {
  return (
    <div className="connect-toolbar">
      <div>
        <p className="eyebrow">Connect</p>
        <h2 className="connect-title">Integrations</h2>
        <p className="connect-subtitle">Configure tracker, forge, CI and release adapters. Edits stay in the shared draft until you review and save them to <code>.dev-rover/config.jsonc</code>.</p>
      </div>
      <a className="connect-discovery-link" href="#opencode-discovery">OpenCode discovery</a>
    </div>
  )
}

function ConnectSetupBanners({ data, draft, onStartInitial }: {
  readonly data: ConfigResponse | undefined
  readonly draft: DraftState
  readonly onStartInitial: () => void
}) {
  if (draft.createInitial) {
    return (
      <div className="settings-initial" role="status">
        <b>Initial configuration draft</b>
        <p>Connect writes only the project adapter and option keys you edit; saving also creates the existing project scaffold in <code>.dev-rover/config.jsonc</code>.</p>
      </div>
    )
  }
  if (data?.status === "unconfigured") {
    return (
      <div className="settings-banner" role="status">
        <b>Project not configured</b>
        <p>{data.guidance}</p>
        <button type="button" className="btn pri" onClick={onStartInitial}>Create initial configuration</button>
      </div>
    )
  }
  return null
}

function ConnectDraftBar({ draft, previewPending, affectedCount, previewCurrent, canReview, onReview }: {
  readonly draft: DraftState
  readonly previewPending: boolean
  readonly affectedCount: number
  readonly previewCurrent: ConfigPreviewResponse | undefined
  readonly canReview: boolean
  readonly onReview: () => void
}) {
  const editLabel = draft.edits.length === 1 ? "1 pending edit" : `${draft.edits.length} pending edits`
  const fileLabel = affectedCount === 1 ? "1 affected file" : `${affectedCount} affected files`
  return (
    <div className="settings-draftbar" role="toolbar" aria-label="Connect draft">
      <button type="button" className="btn sm" onClick={draft.undo} disabled={draft.actions.length === 0}>Undo</button>
      <button type="button" className="btn sm" onClick={draft.redo} disabled={draft.redoActions.length === 0}>Redo</button>
      <button type="button" className="btn sm" onClick={draft.discard} disabled={!draftHasPendingChanges(draft)}>Discard</button>
      <span className="settings-count" role="status">{editLabel}</span>
      {previewPending ? <span className="settings-count" role="status">Validating…</span> : null}
      {previewCurrent ? <span className="settings-count">{fileLabel}</span> : null}
      <span className="spacer" />
      <button type="button" className="btn pri" disabled={!canReview} onClick={onReview}>Review and save</button>
    </div>
  )
}

function ConnectValidationNotices({ previewError, validationSummary, draft, reloading, onReload }: {
  readonly previewError: string | undefined
  readonly validationSummary: readonly string[]
  readonly draft: DraftState
  readonly reloading: boolean
  readonly onReload: () => void
}) {
  return (
    <>
      {previewError ? <p className="err-line" role="alert">{previewError}</p> : null}
      {validationSummary.length > 0 ? (
        <div className="settings-validation" role="alert">
          <b>Validation failed: fix these settings before saving</b>
          <ul>{validationSummary.map((line, index) => <li key={`${line}-${index}`}>{line}</li>)}</ul>
        </div>
      ) : null}
      {draft.reapplyNotice ? <div className="settings-reapply" role="status">Latest files loaded. Review the updated diff and explicitly confirm saving again.</div> : null}
      {draft.conflict && !draft.reviewOpen ? (
        <div className="settings-conflict" role="alert">
          <b>Configuration changed on disk</b>
          <p>{draft.conflict.message}</p>
          <ul>{draft.conflict.files.map((file) => <li key={file}><code>{file}</code></li>)}</ul>
          <button type="button" className="btn" onClick={onReload} disabled={reloading}>{reloading ? "Reloading…" : "Reload latest files"}</button>
        </div>
      ) : null}
    </>
  )
}

function ConnectProblems({ catalog, onOpenSettings }: { readonly catalog: IntegrationCatalog | undefined; readonly onOpenSettings?: () => void }) {
  if (!catalog || catalog.problems.length === 0) return null
  const problems = catalog.problems
  return (
    <div className="settings-warnings connect-problems" role="status">
      <b>Preset locations need attention (read-only)</b>
      <ul>
        {problems.map((problem, index) => (
          <li key={`${problem.location}-${index}`}><code>{problem.location}</code>: {problem.message}</li>
        ))}
      </ul>
      <p>Configured preset locations are edited in All settings; Connect never adds, installs or removes them.</p>
      {onOpenSettings ? <button type="button" className="btn sm" onClick={onOpenSettings}>Open All settings</button> : null}
    </div>
  )
}

function ConnectSavedNotice({ saved }: { readonly saved: boolean }) {
  if (!saved) return null
  return <p className="review-valid" role="status">Configuration saved to .dev-rover/config.jsonc.</p>
}

function ConnectDraftBarSection({ data, draft, previewPending, affectedCount, previewCurrent, canReview, onReview }: {
  readonly data: ConfigResponse | undefined
  readonly draft: DraftState
  readonly previewPending: boolean
  readonly affectedCount: number
  readonly previewCurrent: ConfigPreviewResponse | undefined
  readonly canReview: boolean
  readonly onReview: () => void
}) {
  const show = draftHasPendingChanges(draft) || Boolean(data && data.status !== "unconfigured")
  if (!show) return null
  return (
    <ConnectDraftBar
      draft={draft}
      previewPending={previewPending}
      affectedCount={affectedCount}
      previewCurrent={previewCurrent}
      canReview={canReview}
      onReview={onReview}
    />
  )
}

interface ConnectCardsProps {
  readonly catalog: IntegrationCatalog | undefined
  readonly data: ConfigResponse | undefined
  readonly previewProperties: ConfigProperty[] | undefined
  readonly previewIssues: ConfigPreviewResponse["issues"]
  readonly draft: DraftState
  readonly discovery: DiscoverySnapshot | undefined
  readonly onAppendEdits: (edits: ConfigPropertyEdit[]) => void
  readonly onCancelFieldEdits: (path: string) => void
  readonly onRemove: (path: string) => void
  readonly onOpenSettings?: () => void
  readonly runTest: (port: IntegrationPort) => (input: Pick<ConnectionTestRequest, "trackerWorkItemId">) => Promise<ConnectionTestResult>
}

function ConnectCards({ catalog, data, previewProperties, previewIssues, draft, discovery, onAppendEdits, onCancelFieldEdits, onRemove, onOpenSettings, runTest }: ConnectCardsProps) {
  if (!catalog) return null
  return (
    <div className="connect-cards">
      {catalog.ports.map((portView) => {
        const state = resolvePortState({
          port: portView.port,
          catalogPort: portView,
          baseProperties: data?.properties,
          previewProperties,
          previewCurrent: Boolean(previewProperties),
          edits: draft.edits,
        })
        const badge = computeIntegrationBadge({
          adapter: state.adapter,
          adapterName: state.adapterName,
          values: state.values,
          discovery,
        })
        return (
          <ConnectCard
            key={portView.port}
            portView={portView}
            state={state}
            badge={badge}
            issues={previewIssues}
            draftFingerprint={JSON.stringify(draft.edits)}
            onAppendEdits={onAppendEdits}
            onCancelFieldEdits={onCancelFieldEdits}
            onRemove={onRemove}
            onTest={runTest(portView.port)}
            {...(onOpenSettings ? { onOpenSettings } : {})}
          />
        )
      })}
    </div>
  )
}

function ConnectCatalogNotice({ query, onRetry }: {
  readonly query: UseQueryResult<IntegrationCatalog>
  readonly onRetry: () => void
}) {
  if (query.isPending) return <div className="status-card" role="status">Loading integration catalog…</div>
  if (query.error) {
    return (
      <div className="error-card" role="alert">
        <h2>Integration catalog could not be loaded</h2>
        <p>{errorMessage(query.error, "The local server could not read the integration catalog.")}</p>
        <button type="button" className="btn" onClick={onRetry}>Retry</button>
      </div>
    )
  }
  return null
}

function ConnectConfigNotice({ query, onRetry }: {
  readonly query: ReturnType<typeof useConfig>
  readonly onRetry: () => void
}) {
  if (!query.error || query.data) return null
  const details = query.error instanceof ApiError ? query.error.details : []
  return (
    <div className="error-card" role="alert">
      <h2>Configuration could not be loaded</h2>
      <p>{errorMessage(query.error, "The local server could not read the configuration.")}</p>
      {details.length > 0 ? (
        <ul className="settings-error-details">
          {details.map((detail, index) => (
            <li key={`${detail.path}-${index}`}><code>{detail.path}</code>: {detail.message}</li>
          ))}
        </ul>
      ) : null}
      <button type="button" className="btn" onClick={onRetry}>Retry</button>
    </div>
  )
}

function ConnectReviewDialog({ draft, previewCurrent, saveMutation, saveError, onClose, onSave, onReload }: {
  readonly draft: DraftState
  readonly previewCurrent: ConfigPreviewResponse | undefined
  readonly saveMutation: ReturnType<typeof useSaveConfig>
  readonly saveError: string | undefined
  readonly onClose: () => void
  readonly onSave: () => void
  readonly onReload: () => void
}) {
  if (!draft.reviewOpen) return null
  return (
    <ConfigReviewModal
      preview={previewCurrent}
      previewCurrent={Boolean(previewCurrent)}
      confirmed={draft.confirmed}
      saving={saveMutation.isPending}
      conflict={draft.conflict}
      saveError={saveError}
      onClose={onClose}
      onConfirmChange={draft.setConfirmed}
      onSave={onSave}
      onReload={onReload}
    />
  )
}

/** Connect: integration cards driven by the shared server catalog, shared draft, safe tests and discovery. */
export function ConnectView({ fetchImpl, activeProjectId, unavailableMessage, onOpenSettings }: ConnectViewProps) {
  const draft = useConfigDraftStore()
  const queryClient = useQueryClient()
  const catalogQuery = useIntegrationCatalog(activeProjectId, fetchImpl)
  const configQuery = useConfig(activeProjectId, undefined, fetchImpl)
  const discovery = useDiscovery(activeProjectId, fetchImpl)
  const refresh = useRefreshDiscovery(fetchImpl)
  const saveMutation = useSaveConfig(activeProjectId, undefined, fetchImpl)
  const testMutation = useTestConnection(activeProjectId, fetchImpl)
  const [saveError, setSaveError] = useState<string | undefined>(undefined)
  const [reloading, setReloading] = useState(false)
  const [savedNotice, setSavedNotice] = useState(false)

  useEffect(() => {
    useConfigDraftStore.getState().resetForProject(activeProjectId ?? "")
    return () => {
      useConfigDraftStore.getState().reset()
    }
  }, [activeProjectId])

  useEffect(() => {
    saveMutation.reset()
    setSaveError(undefined)
    setSavedNotice(false)
  }, [activeProjectId])

  const data = useMemo(() => configQuery.data ? sanitizeConfigResponse(configQuery.data) : undefined, [configQuery.data])
  const { previewRequest, previewQuery, previewCurrent: rawPreviewCurrent } = useDraftPreview(
    activeProjectId,
    undefined,
    draft.edits,
    draft.createInitial,
    undefined,
    data?.revisions,
    fetchImpl,
    draft.templateFiles,
  )
  const previewCurrent = useMemo(
    () => rawPreviewCurrent ? sanitizeConfigPreviewResponse(rawPreviewCurrent) : undefined,
    [rawPreviewCurrent],
  )

  if (!activeProjectId) {
    return (
      <section className="view connect-view" aria-labelledby="discovered-title">
        <div className="status-card" role="status">
          {unavailableMessage ?? "Select or add a project to discover its OpenCode environment."}
        </div>
      </section>
    )
  }

  const refreshForProject = refresh.variables === activeProjectId
  const refreshing = refresh.isPending && refreshForProject
  const refreshError = refreshForProject ? refresh.error : undefined
  const discoveryError = discovery.error ?? refreshError
  const refreshDiscovery = () => refresh.mutate(activeProjectId)
  const retryDiscovery = () => {
    if (refreshError) refresh.mutate(activeProjectId)
    else void discovery.refetch()
  }
  const previewProperties = previewCurrent && previewCurrent.properties.length > 0 ? previewCurrent.properties : undefined
  const previewIssues = previewCurrent?.issues ?? []
  const affectedFiles = previewCurrent?.affectedFiles ?? []
  const previewError = previewRequest && previewQuery.error ? errorMessage(previewQuery.error, "The draft preview could not be computed.") : undefined
  const previewPending = Boolean(previewRequest && !previewCurrent && !previewError)
  const canReview = Boolean(previewCurrent && previewCurrent.valid && affectedFiles.length > 0 && !previewQuery.isFetching)
  const validationSummary = issuesSummary(previewCurrent)
  const catalog = catalogQuery.data

  const appendEdits = (edits: ConfigPropertyEdit[]) => {
    setSaveError(undefined)
    setSavedNotice(false)
    if (edits.length === 1) draft.appendEdit(edits[0]!)
    else draft.appendBatch(edits)
  }
  const runTest = (port: IntegrationPort) => async (input: Pick<ConnectionTestRequest, "trackerWorkItemId">): Promise<ConnectionTestResult> =>
    testMutation.mutateAsync(connectionTestRequest(port, draft, input))
  const reload = () => { void reloadConnectLatest({ projectId: activeProjectId, draft, configQuery, queryClient, saveMutation, setSaveError }, setReloading, reloading) }
  const onSave = () => {
    if (previewCurrent) void saveConnectDraft({ projectId: activeProjectId, draft, previewCurrent, configQuery, queryClient, saveMutation, setSaveError, setSavedNotice })
  }

  return (
    <section className="view connect-view" aria-labelledby="view-title">
      <ConnectHeader />
      <ConnectSetupBanners data={data} draft={draft} onStartInitial={() => { setSaveError(undefined); setSavedNotice(false); draft.startInitial() }} />
      <ConnectDraftBarSection
        data={data}
        draft={draft}
        previewPending={previewPending}
        affectedCount={affectedFiles.length}
        previewCurrent={previewCurrent}
        canReview={canReview}
        onReview={() => { setSaveError(undefined); draft.openReview() }}
      />
      <ConnectSavedNotice saved={savedNotice} />
      <ConnectValidationNotices previewError={previewError} validationSummary={validationSummary} draft={draft} reloading={reloading} onReload={reload} />
      <ConnectProblems catalog={catalog} {...(onOpenSettings ? { onOpenSettings } : {})} />
      <ConnectCatalogNotice query={catalogQuery} onRetry={() => { void catalogQuery.refetch() }} />
      <ConnectConfigNotice query={configQuery} onRetry={() => { void configQuery.refetch() }} />
      <ConnectCards
        catalog={catalog}
        data={data}
        previewProperties={previewProperties}
        previewIssues={previewIssues}
        draft={draft}
        discovery={discovery.data}
        onAppendEdits={appendEdits}
        onCancelFieldEdits={(path) => {
          setSaveError(undefined)
          setSavedNotice(false)
          draft.cancelFieldEdits(path)
        }}
        onRemove={(path) => appendEdits([{ kind: "remove", layer: "project", path }])}
        {...(onOpenSettings ? { onOpenSettings } : {})}
        runTest={runTest}
      />
      <ConnectDiscoveryPanel
        snapshot={discovery.data}
        pending={discovery.isPending}
        error={discoveryError}
        refreshing={refreshing}
        onRefresh={refreshDiscovery}
        onRetry={retryDiscovery}
      />
      <ConnectReviewDialog
        draft={draft}
        previewCurrent={previewCurrent}
        saveMutation={saveMutation}
        saveError={saveError}
        onClose={() => { setSaveError(undefined); draft.closeReview() }}
        onSave={onSave}
        onReload={reload}
      />
    </section>
  )
}
