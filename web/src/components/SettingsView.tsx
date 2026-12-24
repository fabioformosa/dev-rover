import { useEffect, useMemo, useRef, useState, type KeyboardEvent } from "react"
import { useQueryClient } from "@tanstack/react-query"
import type {
  ConfigDoctorReport,
  ConfigPartialSaveResponse,
  ConfigPreviewRequest,
  ConfigPreviewResponse,
  ConfigProperty,
  ConfigResponse,
  ConfigSetEdit,
  ConfigTab,
  ConfigTabId,
  ConfigValidationIssue,
  CreationShapeId,
  WritableConfigLayer,
} from "../../../src/ui/contracts/index.ts"
import { ApiError, conflictFilesOf, type FetchLike } from "../api.ts"
import { screenLabel, type DiagnosticFocus } from "../diagnostics-navigation.ts"
import { draftHasPendingChanges, useConfigDraftStore } from "../draftStore.ts"
import { errorMessage } from "../errors.ts"
import {
  invalidateDiagnosticsAfterConfigSave,
  useConfig,
  useConfigPreview,
  useDebouncedValue,
  usePostSaveDoctor,
  useSaveConfig,
} from "../queries.ts"
import { ConfigReviewModal } from "./ConfigReviewModal.tsx"
import { SettingRow, type SettingRowEditor } from "./SettingRow.tsx"

export interface SettingsViewProps {
  readonly fetchImpl?: FetchLike
  readonly activeProjectId: string | null
  readonly unavailableMessage?: string
  readonly focus?: DiagnosticFocus
}

const LAYER_RANK: Record<string, number> = {
  user: 0,
  project: 1,
  local: 2,
  detected: 3,
  hub: 4,
  repo: 5,
}

function LayerTabs({ tabs, activeId, onSelect }: { readonly tabs: readonly ConfigTab[]; readonly activeId: ConfigTabId; readonly onSelect: (id: ConfigTabId) => void }) {
  const onKeyDown = (event: KeyboardEvent<HTMLButtonElement>, index: number) => {
    let next: number | undefined
    if (event.key === "ArrowRight") next = (index + 1) % tabs.length
    else if (event.key === "ArrowLeft") next = (index - 1 + tabs.length) % tabs.length
    else if (event.key === "Home") next = 0
    else if (event.key === "End") next = tabs.length - 1
    if (next === undefined) return
    event.preventDefault()
    const nextTab = tabs[next]!
    onSelect(nextTab.id)
    document.getElementById(`config-tab-${nextTab.id}`)?.focus()
  }
  return (
    <div className="settings-tabs" role="tablist" aria-label="Configuration layers">
      {tabs.map((tab, index) => {
        const selected = tab.id === activeId
        return (
          <button
            key={tab.id}
            type="button"
            role="tab"
            id={`config-tab-${tab.id}`}
            aria-selected={selected}
            aria-controls="config-panel"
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

function SettingsNotices({
  data,
  selectedRepo,
  onSelectRepo,
}: {
  readonly data: { readonly context: ConfigResponse["context"]; readonly warnings: readonly string[] }
  readonly selectedRepo: string | undefined
  readonly onSelectRepo: (repo: string | undefined) => void
}) {
  return (
    <>
      {data.context.kind === "hub" ? (
        <div className="settings-toolbar">
          <label className="settings-repo-label">
            <span>Repository</span>
            <select
              aria-label="Repository"
              value={selectedRepo ?? ""}
              onChange={(event) => onSelectRepo(event.target.value === "" ? undefined : event.target.value)}
            >
              <option value="">Select a repository…</option>
              {data.context.repositories.map((repository) => (
                <option key={repository.name} value={repository.name}>{repository.name}</option>
              ))}
            </select>
          </label>
          {data.context.repository ? (
            <span className="pill vi">{`Selected repository: ${data.context.repository.name}`}</span>
          ) : null}
        </div>
      ) : null}
      {data.warnings.length > 0 ? (
        <div className="settings-warnings" role="status">
          <b>Warnings</b>
          <ul>
            {data.warnings.map((warning, index) => <li key={`${warning}-${index}`}>{warning}</li>)}
          </ul>
        </div>
      ) : null}
    </>
  )
}

function matchesSearch(property: ConfigProperty, needle: string): boolean {
  if (!needle) return true
  const haystack = [
    property.path,
    property.label,
    property.groupLabel,
    property.description,
    property.consequences,
    property.source,
    property.type,
    JSON.stringify(property.value ?? null),
    JSON.stringify(property.defaultValue ?? null),
    ...property.examples,
    ...property.provenance.map((entry) => `${entry.layer} ${entry.source} ${JSON.stringify(entry.value)}`),
  ].join("\n").toLowerCase()
  return haystack.includes(needle)
}

interface PropertyGroup {
  readonly id: string
  readonly label: string
  readonly properties: ConfigProperty[]
}

function groupedProperties(properties: readonly ConfigProperty[]): PropertyGroup[] {
  const groups = new Map<string, PropertyGroup>()
  for (const property of properties) {
    const existing = groups.get(property.groupLabel)
    if (existing) existing.properties.push(property)
    else groups.set(property.groupLabel, { id: property.group, label: property.groupLabel, properties: [property] })
  }
  return [...groups.values()]
}

type FocusMatch =
  | { readonly kind: "property"; readonly property: ConfigProperty }
  | { readonly kind: "section"; readonly group: string }

function higherOverrideExplanation(property: ConfigProperty, target: WritableConfigLayer): string | undefined {
  const effective = property.provenance.find((entry) => entry.isEffective)
  if (!effective) return undefined
  const effectiveRank = LAYER_RANK[effective.layer] ?? -1
  const targetRank = LAYER_RANK[target] ?? -1
  if (effective.layer === target || effectiveRank <= targetRank) return undefined
  return `Effective value comes from ${effective.source} (${effective.layer}), a higher-priority layer; saving ${target} may not change the effective value.`
}

function editorValues(
  property: ConfigProperty,
  target: WritableConfigLayer,
  edits: ConfigPreviewRequest["edits"],
): { value: unknown; hasPendingSet: boolean; pendingRemoved: boolean; explicitInTarget: boolean } {
  let lastEdit: ConfigPreviewRequest["edits"][number] | undefined
  for (const edit of edits) {
    if (edit.layer === target && edit.path === property.path) lastEdit = edit
  }
  const hasPendingSet = lastEdit?.kind === "set"
  const pendingRemoved = lastEdit?.kind === "remove"
  let value: unknown
  if (lastEdit?.kind === "set") {
    value = lastEdit.value
  } else if (pendingRemoved) {
    value = undefined
  } else {
    const entries = property.provenance.filter((entry) => entry.layer === target)
    const leafLike = !["object", "map", "list"].includes(property.control)
    const lastEntry = entries.at(-1)
    if (leafLike && lastEntry) value = lastEntry.removed ? undefined : lastEntry.value
    else if (property.valuePresent) value = property.value
    else value = property.defaultValue
  }
  return {
    value,
    hasPendingSet,
    pendingRemoved,
    explicitInTarget: property.provenance.some((entry) => entry.layer === target),
  }
}

function resolveEditableTarget(
  activeTabId: ConfigTabId,
  status: ConfigResponse["status"],
  createInitial: boolean,
  context: ConfigResponse["context"],
  editTarget: WritableConfigLayer,
): WritableConfigLayer | undefined {
  if (activeTabId === "project" && (status !== "unconfigured" || createInitial)) return "project"
  if (activeTabId !== "repo") return undefined
  if (context.repositoryPending || context.repository === null) return undefined
  if (editTarget === "hub" && context.kind === "hub") return "hub"
  return "repo"
}

function targetLabelFor(target: WritableConfigLayer | undefined, layerSource: (id: string) => string | undefined): string {
  if (target === "project") return layerSource("project") ?? ".dev-rover/config.jsonc"
  if (target === "hub") return layerSource("hub") ?? ".dev-rover/repos/<repository>.jsonc"
  if (target === "repo") return layerSource("repo") ?? ".dev-rover/repo.jsonc"
  return ""
}

interface PanelNote {
  readonly className: "settings-readonly" | "settings-edit-note"
  readonly text: string
}

function panelNoteFor(activeTab: ConfigTab, editableTarget: WritableConfigLayer | undefined, status: ConfigResponse["status"]): PanelNote | undefined {
  if (activeTab.id === "global" || activeTab.id === "local") {
    return {
      className: "settings-readonly",
      text: `Read-only view: ${activeTab.label} is a provenance source and cannot be edited here. Only the project, selected repository and hub override files are writable.`,
    }
  }
  if (editableTarget) {
    const what = activeTab.id === "project" ? "Editing the project configuration." : "Editing selected repository-scoped configuration."
    return {
      className: "settings-edit-note",
      text: `${what} Changes stay in a local draft with live preview until you review and confirm saving.`,
    }
  }
  if (status === "unconfigured") {
    return {
      className: "settings-readonly",
      text: "Read-only view until the initial configuration is created. Nothing here changes your files.",
    }
  }
  return undefined
}

interface DisplayedSettings {
  readonly properties: ConfigProperty[]
  readonly layers: ConfigResponse["layers"]
  readonly status: ConfigResponse["status"]
  readonly context: ConfigResponse["context"]
  readonly warnings: string[]
  readonly guidance: string | undefined
}

function displayedFor(previewCurrent: ConfigPreviewResponse | undefined, data: ConfigResponse): DisplayedSettings {
  if (!previewCurrent) {
    return {
      properties: data.properties,
      layers: data.layers,
      status: data.status,
      context: data.context,
      warnings: data.warnings,
      guidance: data.guidance,
    }
  }
  return {
    properties: previewCurrent.valid ? previewCurrent.properties : data.properties,
    layers: previewCurrent.layers,
    status: previewCurrent.status,
    context: previewCurrent.context,
    warnings: previewCurrent.warnings,
    guidance: previewCurrent.guidance,
  }
}

function rowEditorFor(
  property: ConfigProperty,
  target: WritableConfigLayer | undefined,
  targetLabel: string,
  edits: ConfigPreviewRequest["edits"],
  appendEdit: (edit: ConfigPreviewRequest["edits"][number]) => void,
): SettingRowEditor | undefined {
  if (!target) return undefined
  const state = editorValues(property, target, edits)
  const higherOverride = higherOverrideExplanation(property, target)
  return {
    target,
    targetLabel,
    value: state.value,
    hasPendingSet: state.hasPendingSet,
    pendingRemoved: state.pendingRemoved,
    explicitInTarget: state.explicitInTarget,
    ...(higherOverride ? { higherOverrideExplanation: higherOverride } : {}),
    onSet: (value) => appendEdit({ kind: "set", layer: target, path: property.path, value: value as ConfigSetEdit["value"] }),
    onReset: () => appendEdit({ kind: "remove", layer: target, path: property.path }),
  }
}

function useDraftPreview(
  activeProjectId: string | null,
  selectedRepo: string | undefined,
  edits: ConfigPreviewRequest["edits"],
  createInitial: boolean,
  creationShape: CreationShapeId | undefined,
  revisions: ConfigResponse["revisions"] | undefined,
  fetchImpl: FetchLike | undefined,
) {
  const previewRequest = useMemo<ConfigPreviewRequest | null>(() => {
    if (!activeProjectId) return null
    if (edits.length === 0 && !createInitial) return null
    return {
      edits,
      ...(createInitial ? { createInitial: true } : {}),
      ...(createInitial && creationShape ? { creationShape } : {}),
    }
  }, [activeProjectId, edits, createInitial, creationShape])
  const requestKey = previewRequest ? JSON.stringify(previewRequest) : ""
  const debouncedRequest = useDebouncedValue(previewRequest, 120)
  const debouncedRequestKey = debouncedRequest ? JSON.stringify(debouncedRequest) : ""
  const baseKey = revisions
    ? [revisions.project, revisions.hub, revisions.repo, revisions.gitignore].map((value) => value ?? "null").join("|")
    : ""
  const activeRequest = debouncedRequestKey === requestKey ? debouncedRequest : null
  const previewQuery = useConfigPreview(activeProjectId, selectedRepo, activeRequest, debouncedRequestKey, baseKey, fetchImpl)
  const previewCurrent = previewQuery.data && debouncedRequestKey === requestKey && !previewQuery.isFetching && activeRequest !== null
    ? previewQuery.data
    : undefined
  return { previewRequest, previewQuery, previewCurrent }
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
    <div className="settings-draftbar" role="toolbar" aria-label="Configuration draft">
      <button type="button" className="btn sm" onClick={draft.undo} disabled={draft.edits.length === 0}>Undo</button>
      <button type="button" className="btn sm" onClick={draft.redo} disabled={draft.redoStack.length === 0}>Redo</button>
      <button type="button" className="btn sm" onClick={onDiscard} disabled={!draftHasPendingChanges(draft)}>Discard</button>
      <span className="settings-count" role="status">{editLabel}</span>
      {previewPending ? <span className="settings-count" role="status">Updating preview…</span> : null}
      {current ? <span className="settings-count">{fileLabel}</span> : null}
      <span className="spacer" />
      <button type="button" className="btn pri" disabled={!canReview} onClick={onReview}>Review and save</button>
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

function SensitiveNotice({ changes }: { readonly changes: ConfigPreviewResponse["sensitiveChanges"] }) {
  if (changes.length === 0) return null
  return (
    <div className="settings-sensitive" role="note">
      <b>Command-influencing changes</b>
      <ul>
        {changes.map((change, index) => (
          <li key={`${change.layer}-${change.path}-${change.operation}-${index}`}>{change.warning}</li>
        ))}
      </ul>
    </div>
  )
}

function ConflictNotice({ conflict, reloading, onReload }: {
  readonly conflict: NonNullable<ReturnType<typeof useConfigDraftStore.getState>["conflict"]>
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
        {partial.files.map((file) => (
          <li key={file.layer}>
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

function PanelNoteView({ note }: { readonly note: PanelNote | undefined }) {
  if (!note) return null
  return <p className={note.className} role="note">{note.text}</p>
}

function PropertyGroups({
  groups,
  activeLayers,
  editTarget,
  targetLabel,
  edits,
  appendEdit,
  focusedProperty,
}: {
  readonly groups: ReadonlyArray<PropertyGroup>
  readonly activeLayers: ReadonlySet<ConfigTab["layers"][number]>
  readonly editTarget: WritableConfigLayer | undefined
  readonly targetLabel: string
  readonly edits: ConfigPreviewRequest["edits"]
  readonly appendEdit: (edit: ConfigPreviewRequest["edits"][number]) => void
  readonly focusedProperty?: string
}) {
  if (groups.length === 0) return null
  return (
    <>
      {groups.map((group) => (
        <section className="settings-group" key={group.label} aria-labelledby={`settings-group-${group.id}`}>
          <h2 id={`settings-group-${group.id}`} tabIndex={-1}>{group.label}</h2>
          <div className="settings-rows">
            {group.properties.map((property) => (
              <SettingRow
                key={`${property.path}-${property.adapter?.adapter ?? ""}-${property.dynamic ? "d" : "s"}`}
                property={property}
                activeLayerIds={activeLayers}
                focused={focusedProperty === property.path}
                {...(rowEditorFor(property, editTarget, targetLabel, edits, appendEdit) ? { editor: rowEditorFor(property, editTarget, targetLabel, edits, appendEdit) } : {})}
              />
            ))}
          </div>
        </section>
      ))}
    </>
  )
}

/** All settings: layer tabs, metadata-driven draft editing, live preview, review and save. */
export function SettingsView({ fetchImpl, activeProjectId, unavailableMessage, focus }: SettingsViewProps) {
  const draft = useConfigDraftStore()
  const queryClient = useQueryClient()
  const selectedRepo = draft.scope === activeProjectId ? draft.selectedRepo : undefined
  const configQuery = useConfig(activeProjectId, selectedRepo, fetchImpl)
  const saveMutation = useSaveConfig(activeProjectId, selectedRepo, fetchImpl)
  const postSaveDoctor = usePostSaveDoctor(activeProjectId, selectedRepo)
  const [saveError, setSaveError] = useState<string | undefined>(undefined)
  const [reloading, setReloading] = useState(false)

  useEffect(() => {
    const store = useConfigDraftStore.getState()
    store.resetForProject(activeProjectId ?? "")
    store.setActiveTab("project")
    store.setSearch("")
  }, [activeProjectId])

  useEffect(() => {
    saveMutation.reset()
    setSaveError(undefined)
    postSaveDoctor.clear()
  }, [activeProjectId, selectedRepo])

  useEffect(() => {
    if (!focus) return
    const store = useConfigDraftStore.getState()
    store.setSearch("")
    if (focus.repository) {
      store.setSelectedRepo(focus.repository)
      store.setActiveTab("repo")
    } else {
      store.setActiveTab("project")
    }
  }, [focus, activeProjectId])

  const data = configQuery.data
  const { previewRequest, previewQuery, previewCurrent } = useDraftPreview(
    activeProjectId,
    selectedRepo,
    draft.edits,
    draft.createInitial,
    draft.creationShape,
    data?.revisions,
    fetchImpl,
  )
  const activeTab = useMemo(() => {
    if (!data) return undefined
    return data.tabs.find((tab) => tab.id === draft.activeTabId) ?? data.tabs[0]
  }, [data, draft.activeTabId])

  const focusMatch = useMemo<FocusMatch | undefined>(() => {
    if (!data || !focus) return undefined
    const visible = data.properties.filter((property) => property.conditional.visible)
    if (focus.property) {
      const exact = visible.find((property) => property.path === focus.property)
      if (exact) return { kind: "property", property: exact }
      const nested = visible.find((property) => property.path.startsWith(`${focus.property}.`))
      if (nested) return { kind: "property", property: nested }
    }
    if (focus.section) {
      const property = visible.find((candidate) => candidate.group === focus.section)
      if (property) return { kind: "section", group: property.group }
    }
    return undefined
  }, [data, focus])

  const appliedFocus = useRef<DiagnosticFocus | undefined>(undefined)
  useEffect(() => {
    if (!focus || !data || !focusMatch) {
      if (!data || !focusMatch) appliedFocus.current = undefined
      return
    }
    if (appliedFocus.current === focus) return
    if (focusMatch.kind === "property") {
      const row = document.getElementById(`setting-${focusMatch.property.path}`)
      if (!row) return
      appliedFocus.current = focus
      row.scrollIntoView?.({ block: "center" })
      row.querySelector<HTMLButtonElement>(".setting-summary")?.focus()
      return
    }
    const heading = document.getElementById(`settings-group-${focusMatch.group}`)
    if (!heading) return
    appliedFocus.current = focus
    heading.scrollIntoView?.({ block: "start" })
    heading.focus()
  }, [focus, data, focusMatch, draft.search])

  if (!activeProjectId) {
    return (
      <section className="view settings-view" aria-labelledby="view-title">
        <div className="status-card" role="status">
          {unavailableMessage ?? "Select or add a project to inspect its configuration."}
        </div>
      </section>
    )
  }
  if (configQuery.error && !data) return <ConfigLoadError error={configQuery.error} onRetry={() => { void configQuery.refetch() }} />
  if (configQuery.isPending || !data || !activeTab) return <ConfigLoading />

  const displayed = displayedFor(previewCurrent, data)
  const displayedProperties = displayed.properties
  const displayedLayers = displayed.layers
  const displayedStatus = displayed.status
  const displayedContext = displayed.context
  const displayedWarnings = displayed.warnings
  const displayedGuidance = displayed.guidance
  const activeLayers = new Set(activeTab.layers)
  const needle = draft.search.trim().toLowerCase()
  const visible = displayedProperties.filter((property) => property.conditional.visible && matchesSearch(property, needle))
  const groups = groupedProperties(visible)
  const editableTarget = resolveEditableTarget(activeTab.id, displayedStatus, draft.createInitial, displayedContext, draft.editTarget)
  const layerSource = (id: string) => displayedLayers.find((layer) => layer.id === id)?.source
  const targetLabel = targetLabelFor(editableTarget, layerSource)
  const validationIssues = previewCurrent?.issues ?? []
  const affectedFiles = previewCurrent?.affectedFiles ?? []
  const sensitiveChanges = previewCurrent?.sensitiveChanges ?? []
  const previewError = previewRequest && previewQuery.error ? errorMessage(previewQuery.error, "The draft preview could not be computed.") : undefined
  const previewPending = Boolean(previewRequest && !previewCurrent && !previewError)
  const canReview = Boolean(previewCurrent && previewCurrent.valid && affectedFiles.length > 0 && !previewQuery.isFetching)
  const partial = saveMutation.data?.status === "partial" ? saveMutation.data : undefined
  const note = panelNoteFor(activeTab, editableTarget, displayedStatus)

  const appendEdit = (edit: ConfigPreviewRequest["edits"][number]) => {
    setSaveError(undefined)
    draft.appendEdit(edit)
  }
  const startInitial = () => {
    setSaveError(undefined)
    saveMutation.reset()
    postSaveDoctor.clear()
    draft.startInitial()
  }
  const discardDraft = () => {
    setSaveError(undefined)
    saveMutation.reset()
    postSaveDoctor.clear()
    draft.discard()
  }
  const reloadLatest = async () => {
    if (reloading) return
    setReloading(true)
    setSaveError(undefined)
    try {
      await configQuery.refetch()
      await queryClient.invalidateQueries({ queryKey: ["config-preview", activeProjectId, selectedRepo ?? ""] })
      saveMutation.reset()
      draft.clearConflict(true)
    } finally {
      setReloading(false)
    }
  }
  const saveDraft = async () => {
    if (!previewCurrent || !previewCurrent.valid || !draft.confirmed || affectedFiles.length === 0) return
    setSaveError(undefined)
    try {
      const result = await saveMutation.mutateAsync({
        edits: draft.edits,
        ...(draft.createInitial ? { createInitial: true } : {}),
        ...(draft.createInitial && draft.creationShape ? { creationShape: draft.creationShape } : {}),
        expectedRevisions: previewCurrent.revisions,
      })
      if (result.status === "saved") {
        draft.clearAfterSave()
        postSaveDoctor.store(result.doctor)
        invalidateDiagnosticsAfterConfigSave(queryClient, activeProjectId)
        await configQuery.refetch()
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

  const focusedProperty = focusMatch?.kind === "property" ? focusMatch.property.path : undefined

  return (
    <section className="view settings-view" aria-labelledby="view-title">
      {focus?.fallbackScreen ? (
        <p className="settings-focus-note" role="note">
          {screenLabel(focus.fallbackScreen)} arrives in a later slice; All settings focused the matching setting instead.
        </p>
      ) : null}
      {focus && !focusMatch && (focus.property || focus.section) ? (
        <p className="settings-focus-note" role="status">
          The referenced setting or section is not available in this configuration.
        </p>
      ) : null}
      <SettingsHeaderNotices
        tabs={data.tabs}
        activeTab={activeTab}
        draft={draft}
        status={displayedStatus}
        guidance={displayedGuidance}
        context={displayedContext}
        warnings={displayedWarnings}
        previewError={previewError}
        validationIssues={validationIssues}
        sensitiveChanges={sensitiveChanges}
        previewPending={previewPending}
        previewCurrent={previewCurrent}
        affectedCount={affectedFiles.length}
        canReview={canReview}
        partial={partial}
        doctor={postSaveDoctor.report}
        reloading={reloading}
        onStartInitial={startInitial}
        onDiscard={discardDraft}
        onReview={() => { setSaveError(undefined); draft.openReview() }}
        onReload={() => { void reloadLatest() }}
      />
      <SettingsPanelContent
        activeTab={activeTab}
        note={note}
        layers={displayedLayers}
        context={displayedContext}
        editableTarget={editableTarget}
        layerSource={layerSource}
        targetLabel={targetLabel}
        properties={displayedProperties}
        visible={visible}
        groups={groups}
        activeLayers={activeLayers}
        draft={draft}
        appendEdit={appendEdit}
        focusedProperty={focusedProperty}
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
          onSave={() => { void saveDraft() }}
          onReload={() => { void reloadLatest() }}
        />
      ) : null}
    </section>
  )
}

interface SettingsHeaderNoticesProps {
  readonly tabs: readonly ConfigTab[]
  readonly activeTab: ConfigTab
  readonly draft: ReturnType<typeof useConfigDraftStore.getState>
  readonly status: ConfigResponse["status"]
  readonly guidance: string | undefined
  readonly context: ConfigResponse["context"]
  readonly warnings: readonly string[]
  readonly previewError: string | undefined
  readonly validationIssues: readonly ConfigValidationIssue[]
  readonly sensitiveChanges: ConfigPreviewResponse["sensitiveChanges"]
  readonly previewPending: boolean
  readonly previewCurrent: ConfigPreviewResponse | undefined
  readonly affectedCount: number
  readonly canReview: boolean
  readonly partial: ConfigPartialSaveResponse | undefined
  readonly doctor: ConfigDoctorReport | null
  readonly reloading: boolean
  readonly onStartInitial: () => void
  readonly onDiscard: () => void
  readonly onReview: () => void
  readonly onReload: () => void
}

function SettingsHeaderNotices(props: SettingsHeaderNoticesProps) {
  const { draft, status, previewCurrent } = props
  const showToolbar = draftHasPendingChanges(draft) || status !== "unconfigured"
  return (
    <>
      {status === "unconfigured" && !draft.createInitial ? (
        <div className="settings-banner" role="status">
          <b>Project not configured</b>
          <p>{props.guidance}</p>
          <button type="button" className="btn pri" onClick={props.onStartInitial}>Create initial configuration</button>
        </div>
      ) : null}
      {draft.createInitial ? (
        <div className="settings-initial" role="status">
          <b>Initial configuration draft</b>
          <p>The existing project scaffold will be created in <code>.dev-rover/config.jsonc</code>; <code>.gitignore</code> is updated only when <code>.dev-rover/config.local.jsonc</code> is absent. User and local layers stay untouched.</p>
        </div>
      ) : null}
      {showToolbar ? (
        <DraftToolbar
          draft={draft}
          previewPending={props.previewPending}
          affectedCount={props.affectedCount}
          current={Boolean(previewCurrent)}
          canReview={props.canReview}
          onDiscard={props.onDiscard}
          onReview={props.onReview}
        />
      ) : null}
      {props.previewError ? <p className="err-line" role="alert">{props.previewError}</p> : null}
      <ValidationNotice issues={props.validationIssues} />
      <SensitiveNotice changes={props.sensitiveChanges} />
      {draft.reapplyNotice ? <div className="settings-reapply" role="status">Latest files loaded. Review the updated diff and explicitly confirm saving again.</div> : null}
      {draft.conflict && !draft.reviewOpen ? <ConflictNotice conflict={draft.conflict} reloading={props.reloading} onReload={props.onReload} /> : null}
      <PartialNotice partial={props.partial} reloading={props.reloading} onReload={props.onReload} />
      <DoctorNotice report={props.doctor} />
      <SettingsNotices data={{ context: props.context, warnings: props.warnings }} selectedRepo={draft.selectedRepo} onSelectRepo={draft.setSelectedRepo} />
      <LayerTabs tabs={props.tabs} activeId={props.activeTab.id} onSelect={draft.setActiveTab} />
    </>
  )
}

interface SettingsPanelContentProps {
  readonly activeTab: ConfigTab
  readonly note: PanelNote | undefined
  readonly layers: ConfigResponse["layers"]
  readonly context: ConfigResponse["context"]
  readonly editableTarget: WritableConfigLayer | undefined
  readonly layerSource: (id: string) => string | undefined
  readonly targetLabel: string
  readonly properties: readonly ConfigProperty[]
  readonly visible: readonly ConfigProperty[]
  readonly groups: ReadonlyArray<PropertyGroup>
  readonly activeLayers: ReadonlySet<ConfigTab["layers"][number]>
  readonly draft: ReturnType<typeof useConfigDraftStore.getState>
  readonly appendEdit: (edit: ConfigPreviewRequest["edits"][number]) => void
  readonly focusedProperty?: string
}

function SettingsPanelContent(props: SettingsPanelContentProps) {
  const { activeTab, context, editableTarget, draft } = props
  const targetSelectable = activeTab.id === "repo" && editableTarget !== undefined && context.kind === "hub" && context.repository !== null
  const pending = activeTab.id === "repo" && context.repositoryPending
  const shown = props.properties.filter((property) => property.conditional.visible).length
  return (
    <div className="settings-panel" id="config-panel" role="tabpanel" aria-labelledby={`config-tab-${activeTab.id}`}>
      <PanelNoteView note={props.note} />
      <p className="settings-tab-description">
        <b>{activeTab.label}:</b> {activeTab.description}{" "}
        {props.layers.filter((layer) => activeTab.layers.includes(layer.id)).map((layer) => (
          <span key={layer.id} className={`layer-pill${layer.present ? " is-present" : ""}`}>
            {`${layer.label}: ${layer.source}${layer.present ? "" : " (absent)"}`}
          </span>
        ))}
      </p>
      {targetSelectable ? (
        <div className="settings-toolbar">
          <label className="settings-repo-label">
            <span>Edit target</span>
            <select aria-label="Edit target" value={editableTarget} onChange={(event) => draft.setEditTarget(event.target.value as WritableConfigLayer)}>
              <option value="repo">{`Repository (${props.layerSource("repo") ?? ".dev-rover/repo.jsonc"})`}</option>
              <option value="hub">{`Hub override (${props.layerSource("hub") ?? ".dev-rover/repos/<repository>.jsonc"})`}</option>
            </select>
          </label>
        </div>
      ) : null}
      {pending ? (
        <div className="settings-pending" role="status">
          <b>Repository required</b>
          <p>{context.repositoryPrompt ?? "Select a repository to inspect repository-scoped layers."}</p>
        </div>
      ) : null}
      <div className="settings-search">
        <label htmlFor="settings-search-input">Search settings</label>
        <input
          id="settings-search-input"
          type="search"
          placeholder="Search every setting in this tab"
          value={draft.search}
          onChange={(event) => draft.setSearch(event.target.value)}
        />
        <span className="settings-count" role="status">{`${props.visible.length} of ${shown} settings shown`}</span>
      </div>
      {props.groups.length === 0 ? (
        <p className="empty-filter" role="status">No settings match “{draft.search.trim()}”.</p>
      ) : (
        <PropertyGroups
          groups={props.groups}
          activeLayers={props.activeLayers}
          editTarget={editableTarget}
          targetLabel={props.targetLabel}
          edits={draft.edits}
          appendEdit={props.appendEdit}
          focusedProperty={props.focusedProperty}
        />
      )}
    </div>
  )
}

function ConfigLoadError({ error, onRetry }: { readonly error: unknown; readonly onRetry: () => void }) {
  const details = error instanceof ApiError ? error.details : []
  return (
    <section className="view settings-view" aria-labelledby="view-title">
      <div className="error-card" role="alert">
        <h2>Configuration could not be loaded</h2>
        <p>{errorMessage(error, "The local server could not read the configuration.")}</p>
        {details.length > 0 ? (
          <ul className="settings-error-details">
            {details.map((detail, index) => (
              <li key={`${detail.path}-${index}`}><code>{detail.path}</code>: {detail.message}</li>
            ))}
          </ul>
        ) : null}
        <button type="button" className="btn" onClick={onRetry}>Retry</button>
      </div>
    </section>
  )
}

function ConfigLoading() {
  return (
    <section className="view settings-view" aria-labelledby="view-title">
      <div className="status-card" role="status">Loading configuration…</div>
    </section>
  )
}
