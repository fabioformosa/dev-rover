import { useEffect, useMemo, useState } from "react"
import { useQueryClient } from "@tanstack/react-query"
import type {
  ConfigDoctorReport,
  ConfigPartialSaveResponse,
  ConfigPreviewRequest,
  ConfigPreviewResponse,
  ConfigResponse,
  ConfigSaveResponse,
  ConfigValidationIssue,
  RepositoriesResponse,
  Repository,
  WritableConfigLayer,
} from "../../src/ui/contracts/index.ts"
import { ApiError, conflictFilesOf, type FetchLike } from "./api.ts"
import { useConfigDraftStore } from "./draftStore.ts"
import { errorMessage } from "./errors.ts"
import type { DraftEdit } from "./repositoryDraft.ts"
import {
  invalidateDiagnosticsAfterConfigSave,
  useConfig,
  useConfigPreview,
  useDebouncedValue,
  usePostSaveDoctor,
  useRepositories,
  useRepositoriesPreview,
  useSaveConfig,
} from "./queries.ts"

function previewRequestOf(activeProjectId: string | null, edits: readonly DraftEdit[]): ConfigPreviewRequest | null {
  if (!activeProjectId) return null
  if (edits.length === 0) return null
  return { edits: [...edits] }
}

function requestKeyOf(request: ConfigPreviewRequest | null): string {
  if (!request) return ""
  return JSON.stringify(request)
}

function revisionsKeyOf(revisions: ConfigResponse["revisions"] | undefined): string {
  if (!revisions) return ""
  return [revisions.project, revisions.hub, revisions.repo, revisions.gitignore].map((value) => value ?? "null").join("|")
}

function activeRequestOf(debounced: ConfigPreviewRequest | null, debouncedKey: string, requestKey: string): ConfigPreviewRequest | null {
  if (debouncedKey !== requestKey) return null
  return debounced
}

function currentPreviewOf(query: ReturnType<typeof useConfigPreview>, activeRequest: ConfigPreviewRequest | null, debouncedKey: string, requestKey: string, enabled: boolean): ConfigPreviewResponse | undefined {
  if (!enabled || !activeRequest) return undefined
  if (debouncedKey !== requestKey || query.isFetching) return undefined
  return query.data
}

function candidatePreviewOf(query: ReturnType<typeof useRepositoriesPreview>, activeRequest: ConfigPreviewRequest | null, debouncedKey: string, requestKey: string): RepositoriesResponse | undefined {
  if (!activeRequest || debouncedKey !== requestKey || query.isFetching) return undefined
  return query.data
}

function candidateErrorActiveOf(query: ReturnType<typeof useRepositoriesPreview>, activeRequest: ConfigPreviewRequest | null, debouncedKey: string, requestKey: string): boolean {
  if (!activeRequest || query.isFetching || debouncedKey !== requestKey) return false
  return query.error !== null
}

function candidateErrorIssuesOf(active: boolean, error: unknown): ConfigValidationIssue[] {
  if (!active || !error) return []
  if (error instanceof ApiError && error.status === 422) {
    return error.details.map((detail) => ({ source: "", path: detail.path, message: detail.message }))
  }
  return [{ source: "", message: errorMessage(error, "The candidate repository list could not be computed.") }]
}

function repositoriesErrorOf(query: ReturnType<typeof useRepositories>): unknown {
  if (query.data) return undefined
  return query.error ?? undefined
}

function repositoriesLoadingOf(query: ReturnType<typeof useRepositories>): boolean {
  return query.isPending || !query.data
}

function configErrorOf(query: ReturnType<typeof useConfig>): unknown {
  if (query.data || !query.error) return undefined
  return query.error
}

function configLoadingOf(query: ReturnType<typeof useConfig>): boolean {
  return query.isPending && !query.data
}

function displayedOf(candidate: RepositoriesResponse | undefined, readData: RepositoriesResponse): RepositoriesResponse {
  return candidate ?? readData
}

function selectedIdOf(displayed: RepositoriesResponse, selectedRepo: string | undefined): string | undefined {
  if (displayed.project.kind === "single") return displayed.repositories[0]?.id
  return selectedRepo
}

function selectedRepositoryOf(displayed: RepositoriesResponse, selectedId: string | undefined): Repository | undefined {
  if (!selectedId) return undefined
  return displayed.repositories.find((repository) => repository.id === selectedId)
}

function effectiveSelectorOf(isHub: boolean, requested: string | undefined, vanished: string | undefined): string | undefined {
  if (!isHub) return undefined
  if (requested && vanished === requested) return undefined
  return requested
}

function useVanishedSelectorEffects(input: {
  readonly activeProjectId: string | null
  readonly requested: string | undefined
  readonly vanished: string | undefined
  readonly selector: string | undefined
  readonly previewRequest: ConfigPreviewRequest | null
  readonly candidate: RepositoriesResponse | undefined
  readonly setVanished: (value: string | undefined) => void
}): void {
  const { activeProjectId, requested, vanished, selector, previewRequest, candidate, setVanished } = input
  useEffect(() => {
    setVanished(undefined)
  }, [activeProjectId, setVanished])
  useEffect(() => {
    if (!requested || !candidate || selector !== requested) return
    const stillListed = candidate.repositories.some((repository) => repository.id === requested)
    if (candidate.selectedRepository === null && !stillListed) setVanished(requested)
  }, [requested, selector, candidate, setVanished])
  useEffect(() => {
    if (!vanished) return
    if (requested !== vanished || !previewRequest) {
      setVanished(undefined)
      return
    }
    if (candidate?.repositories.some((repository) => repository.id === vanished)) setVanished(undefined)
  }, [vanished, requested, previewRequest, candidate, setVanished])
}

function readRepositoryOf(readData: RepositoriesResponse, selected: Repository | undefined): Repository | undefined {
  if (!selected) return undefined
  return readData.repositories.find((repository) => repository.id === selected.id) ?? selected
}

function previewErrorOf(request: ConfigPreviewRequest | null, error: unknown): string | undefined {
  if (!request || !error) return undefined
  return errorMessage(error, "The draft preview could not be computed.")
}

function previewPendingOf(request: ConfigPreviewRequest | null, current: ConfigPreviewResponse | undefined, error: string | undefined): boolean {
  return Boolean(request && !current && !error)
}

function canReviewOf(previewCurrent: ConfigPreviewResponse | undefined, affectedFiles: readonly unknown[], query: ReturnType<typeof useConfigPreview>, candidateErrorActive: boolean, candidateSettled: boolean): boolean {
  if (!previewCurrent || !previewCurrent.valid || affectedFiles.length === 0) return false
  if (query.isFetching || candidateErrorActive || !candidateSettled) return false
  return true
}

function partialOf(data: ConfigSaveResponse | undefined): ConfigPartialSaveResponse | undefined {
  if (data?.status !== "partial") return undefined
  return data
}

function targetLayerOf(editingHub: boolean): WritableConfigLayer {
  if (editingHub) return "hub"
  return "repo"
}

type LayerDescriptor = ConfigResponse["layers"][number]

function layerSourceById(layers: readonly LayerDescriptor[], id: string): string | undefined {
  return layers.find((layer) => layer.id === id)?.source
}

function targetLabelOf(editingHub: boolean, layers: readonly LayerDescriptor[], repository: Repository | undefined): string {
  if (editingHub) return layerSourceById(layers, "hub") ?? repository?.files.hub ?? ".dev-rover/repos/<repository>.jsonc"
  return layerSourceById(layers, "repo") ?? repository?.files.repo ?? ".dev-rover/repo.jsonc"
}

function editingHubOf(repository: Repository | undefined, editTarget: WritableConfigLayer): boolean {
  if (!repository || repository.kind !== "child" || !repository.hasHubLayer) return false
  return editTarget === "hub"
}

function affectedFilesOf(current: ConfigPreviewResponse | undefined): ConfigPreviewResponse["affectedFiles"] {
  return current?.affectedFiles ?? []
}

function sensitiveChangesOf(current: ConfigPreviewResponse | undefined): ConfigPreviewResponse["sensitiveChanges"] {
  return current?.sensitiveChanges ?? []
}

function displayedLayersOf(current: ConfigPreviewResponse | undefined, configData: ConfigResponse | undefined): readonly LayerDescriptor[] {
  if (current) return current.layers
  return configData?.layers ?? []
}

function uniqueIssues(issues: readonly ConfigValidationIssue[]): ConfigValidationIssue[] {
  const seen = new Set<string>()
  return issues.filter((issue) => {
    const key = `${issue.source ?? ""}|${issue.path ?? ""}|${issue.message}`
    if (seen.has(key)) return false
    seen.add(key)
    return true
  })
}

function issuesOf(previewCurrent: ConfigPreviewResponse | undefined, candidateErrorIssues: readonly ConfigValidationIssue[]): ConfigValidationIssue[] {
  return uniqueIssues([...(previewCurrent?.issues ?? []), ...candidateErrorIssues])
}

function resetDraftOnProject(activeProjectId: string | null): void {
  useConfigDraftStore.getState().resetForProject(activeProjectId ?? "")
}

function useProjectDraftReset(activeProjectId: string | null): void {
  useEffect(() => {
    resetDraftOnProject(activeProjectId)
    return () => {
      useConfigDraftStore.getState().reset()
    }
  }, [activeProjectId])
}

function selectDefaultHubRepository(readData: RepositoriesResponse | undefined): void {
  if (!readData || readData.project.kind !== "hub") return
  const state = useConfigDraftStore.getState()
  const current = state.selectedRepo
  if (current && readData.repositories.some((repository) => repository.id === current)) return
  const first = readData.selectedRepository ?? readData.repositories[0]?.id
  if (first) state.setSelectedRepo(first)
}

function useDefaultHubRepository(readData: RepositoriesResponse | undefined): void {
  useEffect(() => {
    selectDefaultHubRepository(readData)
  }, [readData])
}

export interface RepositoriesController {
  readonly activeProjectId: string | null
  readonly draft: ReturnType<typeof useConfigDraftStore.getState>
  readonly repositoriesQuery: ReturnType<typeof useRepositories>
  readonly configQuery: ReturnType<typeof useConfig>
  readonly saveMutation: ReturnType<typeof useSaveConfig>
  readonly postSaveDoctor: ReturnType<typeof usePostSaveDoctor>
  readonly repositoriesError: unknown
  readonly repositoriesLoading: boolean
  readonly configError: unknown
  readonly configLoading: boolean
  readonly readData: RepositoriesResponse | undefined
  readonly displayed: RepositoriesResponse | undefined
  readonly selectedRepository: Repository | undefined
  readonly readRepository: Repository | undefined
  readonly configData: ConfigResponse | undefined
  readonly previewCurrent: ConfigPreviewResponse | undefined
  readonly previewError: string | undefined
  readonly previewPending: boolean
  readonly allIssues: ConfigValidationIssue[]
  readonly affectedFiles: ConfigPreviewResponse["affectedFiles"]
  readonly sensitiveChanges: ConfigPreviewResponse["sensitiveChanges"]
  readonly canReview: boolean
  readonly partial: ConfigPartialSaveResponse | undefined
  readonly saveError: string | undefined
  readonly reloading: boolean
  readonly doctorReport: ConfigDoctorReport | null
  readonly targetLayer: WritableConfigLayer
  readonly targetLabel: string
  readonly appendEdit: (edit: DraftEdit) => void
  readonly discardDraft: () => void
  readonly selectRepository: (id: string) => void
  readonly openReview: () => void
  readonly closeReview: () => void
  readonly setConfirmed: (confirmed: boolean) => void
  readonly reloadLatest: () => void
  readonly saveDraft: () => void
}

interface RepositoriesActionInput {
  readonly activeProjectId: string | null
  readonly draft: ReturnType<typeof useConfigDraftStore.getState>
  readonly previewCurrent: ConfigPreviewResponse | undefined
  readonly affectedFiles: readonly unknown[]
  readonly displayed: RepositoriesResponse | undefined
  readonly saveMutation: ReturnType<typeof useSaveConfig>
  readonly postSaveDoctor: ReturnType<typeof usePostSaveDoctor>
  readonly repositoriesQuery: ReturnType<typeof useRepositories>
  readonly configQuery: ReturnType<typeof useConfig>
  readonly queryClient: ReturnType<typeof useQueryClient>
}

async function invalidateRepositoryQueries(queryClient: RepositoriesActionInput["queryClient"], projectId: string | null): Promise<void> {
  await Promise.all([
    queryClient.invalidateQueries({ queryKey: ["config", projectId] }),
    queryClient.invalidateQueries({ queryKey: ["repositories", projectId] }),
    queryClient.invalidateQueries({ queryKey: ["config-preview", projectId] }),
    queryClient.invalidateQueries({ queryKey: ["repositories-preview", projectId] }),
  ])
}

async function refreshAfterReload(input: RepositoriesActionInput): Promise<void> {
  await input.repositoriesQuery.refetch()
  await input.configQuery.refetch()
  await invalidateRepositoryQueries(input.queryClient, input.activeProjectId)
  input.saveMutation.reset()
  input.draft.clearConflict(true)
}

async function performSave(input: RepositoriesActionInput, preview: ConfigPreviewResponse, setSaveError: (message: string | undefined) => void): Promise<void> {
  try {
    const result = await input.saveMutation.mutateAsync({
      edits: input.draft.edits,
      expectedRevisions: preview.revisions,
    })
    if (result.status === "saved") {
      input.draft.clearAfterSave()
      input.postSaveDoctor.store(result.doctor)
      invalidateDiagnosticsAfterConfigSave(input.queryClient, input.activeProjectId)
      await invalidateRepositoryQueries(input.queryClient, input.activeProjectId)
      await Promise.all([input.repositoriesQuery.refetch(), input.configQuery.refetch()])
      return
    }
    input.draft.closeReview()
  } catch (error) {
    handleSaveError(error, input.draft, setSaveError)
  }
}

function handleSaveError(error: unknown, draft: ReturnType<typeof useConfigDraftStore.getState>, setSaveError: (message: string | undefined) => void): void {
  if (error instanceof ApiError && error.status === 409) {
    const files = conflictFilesOf(error)
    let conflictFiles = files
    if (files.length === 0) conflictFiles = ["changed configuration file"]
    draft.setConflict({ files: conflictFiles, message: error.message })
    return
  }
  setSaveError(errorMessage(error, "The configuration could not be saved."))
}

function useSaveStateReset(input: RepositoriesActionInput, setSaveError: (message: string | undefined) => void): void {
  useEffect(() => {
    input.saveMutation.reset()
    setSaveError(undefined)
    input.postSaveDoctor.clear()
  }, [input.activeProjectId, input.draft.selectedRepo])
}

function useRepositoriesActions(input: RepositoriesActionInput) {
  const [saveError, setSaveError] = useState<string | undefined>(undefined)
  const [reloading, setReloading] = useState(false)
  useSaveStateReset(input, setSaveError)
  const reloadLatest = () => {
    if (reloading) return
    setReloading(true)
    setSaveError(undefined)
    void refreshAfterReload(input).finally(() => setReloading(false))
  }
  const saveDraft = () => {
    const preview = input.previewCurrent
    if (!preview || !preview.valid || !input.draft.confirmed || input.affectedFiles.length === 0) return
    setSaveError(undefined)
    void performSave(input, preview, setSaveError)
  }
  const appendEdit = (edit: DraftEdit) => {
    setSaveError(undefined)
    input.draft.appendEdit(edit)
  }
  const discardDraft = () => {
    setSaveError(undefined)
    input.saveMutation.reset()
    input.postSaveDoctor.clear()
    input.draft.discard()
  }
  const selectRepository = (id: string) => {
    if (input.displayed?.project.kind !== "hub") return
    setSaveError(undefined)
    input.saveMutation.reset()
    input.postSaveDoctor.clear()
    input.draft.setSelectedRepo(id)
  }
  const clearSaveError = () => setSaveError(undefined)
  return { saveError, reloading, appendEdit, discardDraft, selectRepository, reloadLatest, saveDraft, clearSaveError }
}

export function useRepositoriesController(activeProjectId: string | null, fetchImpl?: FetchLike): RepositoriesController {
  const draft = useConfigDraftStore()
  const queryClient = useQueryClient()
  useProjectDraftReset(activeProjectId)
  const repositoriesQuery = useRepositories(activeProjectId, undefined, fetchImpl)
  const readData = repositoriesQuery.data
  const isHub = readData?.project.kind === "hub"
  const requestedSelector = isHub ? draft.selectedRepo : undefined
  const [vanishedSelector, setVanishedSelector] = useState<string | undefined>(undefined)
  const repoSelector = effectiveSelectorOf(isHub, requestedSelector, vanishedSelector)

  const previewRequest = useMemo(() => previewRequestOf(activeProjectId, draft.edits), [activeProjectId, draft.edits])
  const requestKey = requestKeyOf(previewRequest)
  const debouncedRequest = useDebouncedValue(previewRequest, 120)
  const debouncedRequestKey = requestKeyOf(debouncedRequest)
  const activeRequest = activeRequestOf(debouncedRequest, debouncedRequestKey, requestKey)
  const repositoriesBaseKey = revisionsKeyOf(readData?.revisions)
  const repositoriesPreviewQuery = useRepositoriesPreview(activeProjectId, repoSelector, activeRequest, debouncedRequestKey, repositoriesBaseKey, fetchImpl)
  const candidateCurrent = candidatePreviewOf(repositoriesPreviewQuery, activeRequest, debouncedRequestKey, requestKey)
  const candidateErrorActive = candidateErrorActiveOf(repositoriesPreviewQuery, activeRequest, debouncedRequestKey, requestKey)
  const candidateErrorIssues = candidateErrorIssuesOf(candidateErrorActive, repositoriesPreviewQuery.error)
  useVanishedSelectorEffects({
    activeProjectId,
    requested: requestedSelector,
    vanished: vanishedSelector,
    selector: repoSelector,
    previewRequest,
    candidate: candidateCurrent,
    setVanished: setVanishedSelector,
  })

  const configQuery = useConfig(activeProjectId, repoSelector, fetchImpl)
  const saveMutation = useSaveConfig(activeProjectId, repoSelector, fetchImpl)
  const postSaveDoctor = usePostSaveDoctor(activeProjectId, repoSelector)
  useDefaultHubRepository(readData)
  const configBaseKey = revisionsKeyOf(configQuery.data?.revisions)
  const configPreviewQuery = useConfigPreview(activeProjectId, repoSelector, activeRequest, debouncedRequestKey, configBaseKey, fetchImpl)
  const previewCurrent = currentPreviewOf(configPreviewQuery, activeRequest, debouncedRequestKey, requestKey, Boolean(configQuery.data))

  const displayed = readData ? displayedOf(candidateCurrent, readData) : undefined
  const selectedId = displayed ? selectedIdOf(displayed, draft.selectedRepo) : undefined
  const selectedRepository = displayed ? selectedRepositoryOf(displayed, selectedId) : undefined
  const readRepository = readData ? readRepositoryOf(readData, selectedRepository) : undefined
  const configData = configQuery.data
  const allIssues = issuesOf(previewCurrent, candidateErrorIssues)
  const previewError = previewErrorOf(previewRequest, configPreviewQuery.error)
  const previewPending = previewPendingOf(previewRequest, previewCurrent, previewError)
  const affectedFiles = affectedFilesOf(previewCurrent)
  const candidateSettled = !previewRequest || Boolean(candidateCurrent) || candidateErrorActive
  const canReview = canReviewOf(previewCurrent, affectedFiles, configPreviewQuery, candidateErrorActive, candidateSettled)
  const displayedLayers = displayedLayersOf(previewCurrent, configData)
  const editingHub = editingHubOf(selectedRepository, draft.editTarget)
  const targetLayer = targetLayerOf(editingHub)
  const targetLabel = targetLabelOf(editingHub, displayedLayers, selectedRepository)
  const actions = useRepositoriesActions({
    activeProjectId,
    draft,
    previewCurrent,
    affectedFiles,
    displayed,
    saveMutation,
    postSaveDoctor,
    repositoriesQuery,
    configQuery,
    queryClient,
  })
  return {
    activeProjectId,
    draft,
    repositoriesQuery,
    configQuery,
    saveMutation,
    postSaveDoctor,
    repositoriesError: repositoriesErrorOf(repositoriesQuery),
    repositoriesLoading: repositoriesLoadingOf(repositoriesQuery),
    configError: configErrorOf(configQuery),
    configLoading: configLoadingOf(configQuery),
    readData,
    displayed,
    selectedRepository,
    readRepository,
    configData,
    previewCurrent,
    previewError,
    previewPending,
    allIssues,
    affectedFiles,
    sensitiveChanges: sensitiveChangesOf(previewCurrent),
    canReview,
    partial: partialOf(saveMutation.data),
    saveError: actions.saveError,
    reloading: actions.reloading,
    doctorReport: postSaveDoctor.report,
    targetLayer,
    targetLabel,
    appendEdit: actions.appendEdit,
    discardDraft: actions.discardDraft,
    selectRepository: actions.selectRepository,
    openReview: () => { actions.clearSaveError(); draft.openReview() },
    closeReview: () => { actions.clearSaveError(); draft.closeReview() },
    setConfirmed: draft.setConfirmed,
    reloadLatest: actions.reloadLatest,
    saveDraft: actions.saveDraft,
  }
}

