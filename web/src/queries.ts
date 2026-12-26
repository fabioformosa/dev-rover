import { useEffect, useState } from "react"
import { useMutation, useQuery, useQueryClient, type QueryClient } from "@tanstack/react-query"
import type {
  ConfigDoctorReport,
  ConfigPreviewRequest,
  ConfigSaveRequest,
  ConnectionTestRequest,
  FolderTargetRequest,
  TemplatePreviewRequest,
} from "../../src/ui/contracts/index.ts"
import {
  addProject,
  browseFolders,
  fetchConfig,
  fetchDiagnostics,
  fetchDiscovery,
  fetchIntegrationCatalog,
  fetchProjects,
  fetchRepositories,
  fetchTemplateInventory,
  fetchWorkItemsLifecycle,
  fetchWorkflow,
  inspectProject,
  loadTemplateInventory,
  previewConfig,
  previewRepositories,
  previewTemplateContent,
  previewWorkItemsLifecycle,
  previewWorkflow,
  refreshDiagnostics,
  refreshDiscovery,
  removeProject,
  saveConfig,
  selectActiveProject,
  suggestFolders,
  testIntegrationConnection,
  type FetchLike,
} from "./api.ts"
import { recordConfigurationSaved } from "./configuration-revision.ts"

export const queryKeys = {
  projects: ["projects"] as const,
  browse: (folderId?: string) => ["folders", "browse", folderId ?? "root"] as const,
  inspect: (folderId: string | null) => ["folders", "inspect", folderId ?? ""] as const,
  suggestions: (path: string | null) => ["folders", "suggestions", path ?? ""] as const,
  config: (projectId: string | null, repo?: string) => ["config", projectId ?? "", repo ?? ""] as const,
  configPreview: (projectId: string | null, repo: string | undefined, baseKey: string, requestKey: string) =>
    ["config-preview", projectId ?? "", repo ?? "", baseKey, requestKey] as const,
  configDoctor: (projectId: string | null, repo?: string) => ["config-doctor", projectId ?? "", repo ?? ""] as const,
  repositories: (projectId: string | null, repo?: string) => ["repositories", projectId ?? "", repo ?? ""] as const,
  repositoriesPreview: (projectId: string | null, repo: string | undefined, baseKey: string, requestKey: string) =>
    ["repositories-preview", projectId ?? "", repo ?? "", baseKey, requestKey] as const,
  workflow: (projectId: string | null, repo?: string) => ["workflow", projectId ?? "", repo ?? ""] as const,
  workflowPreview: (projectId: string | null, repo: string | undefined, baseKey: string, requestKey: string) =>
    ["workflow-preview", projectId ?? "", repo ?? "", baseKey, requestKey] as const,
  rehearsalCatalog: (projectId: string | null, repo: string | undefined, draftRevision: string, fixtureId: string, scenarioId: string) =>
    ["rehearsal-catalog", projectId ?? "", repo ?? "", draftRevision, fixtureId, scenarioId] as const,
  rehearsalTimeline: (projectId: string | null, repo: string | undefined, revision: string, fixtureId: string, scenarioId: string, nonce: number) =>
    ["rehearsal-timeline", projectId ?? "", repo ?? "", revision, fixtureId, scenarioId, nonce] as const,
  discovery: (projectId: string | null) => ["discovery", projectId ?? ""] as const,
  diagnosticsPrefix: (projectId: string | null) => ["diagnostics", projectId ?? ""] as const,
  diagnostics: (projectId: string | null, revision: number) => ["diagnostics", projectId ?? "", revision] as const,
  integrationCatalog: (projectId: string | null) => ["integration-catalog", projectId ?? ""] as const,
  workItemsLifecycle: (projectId: string | null, repo?: string) => ["work-items-lifecycle", projectId ?? "", repo ?? ""] as const,
  workItemsLifecyclePreview: (projectId: string | null, repo: string | undefined, baseKey: string, requestKey: string) =>
    ["work-items-lifecycle-preview", projectId ?? "", repo ?? "", baseKey, requestKey] as const,
  templateInventory: (projectId: string | null, repo?: string) => ["template-inventory", projectId ?? "", repo ?? ""] as const,
  templateInventoryDraft: (projectId: string | null, repo: string | undefined, baseKey: string, requestKey: string) =>
    ["template-inventory-draft", projectId ?? "", repo ?? "", baseKey, requestKey] as const,
  templatePreview: (projectId: string | null, repo: string | undefined, requestKey: string) =>
    ["template-preview", projectId ?? "", repo ?? "", requestKey] as const,
}

export function useProjects(fetchImpl?: FetchLike) {
  return useQuery({
    queryKey: queryKeys.projects,
    queryFn: () => fetchProjects(fetchImpl),
  })
}

export function useAddProject(fetchImpl?: FetchLike) {
  const client = useQueryClient()
  return useMutation({
    mutationFn: (target: FolderTargetRequest) => addProject(target, fetchImpl),
    onSuccess: () => client.invalidateQueries({ queryKey: queryKeys.projects }),
  })
}

export function useSelectActiveProject(fetchImpl?: FetchLike) {
  const client = useQueryClient()
  return useMutation({
    mutationFn: (id: string) => selectActiveProject(id, fetchImpl),
    onSuccess: () => client.invalidateQueries({ queryKey: queryKeys.projects }),
  })
}

export function useRemoveProject(fetchImpl?: FetchLike) {
  const client = useQueryClient()
  return useMutation({
    mutationFn: (id: string) => removeProject(id, fetchImpl),
    onSuccess: () => client.invalidateQueries({ queryKey: queryKeys.projects }),
  })
}

export function useBrowseFolders(folderId: string | undefined, fetchImpl?: FetchLike) {
  return useQuery({
    queryKey: queryKeys.browse(folderId),
    queryFn: () => browseFolders(folderId, fetchImpl),
  })
}

export function useInspectFolder(folderId: string | null, fetchImpl?: FetchLike) {
  return useQuery({
    queryKey: queryKeys.inspect(folderId),
    queryFn: () => inspectProject({ folderId: folderId! }, fetchImpl),
    enabled: Boolean(folderId),
  })
}

export function useSuggestions(path: string | null, fetchImpl?: FetchLike) {
  return useQuery({
    queryKey: queryKeys.suggestions(path),
    queryFn: () => suggestFolders(path!, fetchImpl),
    enabled: Boolean(path),
  })
}

export function useConfig(projectId: string | null, repo: string | undefined, fetchImpl?: FetchLike) {
  return useQuery({
    queryKey: queryKeys.config(projectId, repo),
    queryFn: () => fetchConfig(projectId!, repo, fetchImpl),
    enabled: Boolean(projectId),
  })
}

/** Debounces a value; the caller uses the debounced key so stale preview responses are never displayed. */
export function useDebouncedValue<T>(value: T, delayMs: number): T {
  const [debounced, setDebounced] = useState(value)
  useEffect(() => {
    const timer = setTimeout(() => setDebounced(value), delayMs)
    return () => clearTimeout(timer)
  }, [value, delayMs])
  return debounced
}

export function useConfigPreview(
  projectId: string | null,
  repo: string | undefined,
  request: ConfigPreviewRequest | null,
  requestKey: string,
  baseKey: string,
  fetchImpl?: FetchLike,
) {
  return useQuery({
    queryKey: queryKeys.configPreview(projectId, repo, baseKey, requestKey),
    queryFn: () => previewConfig(projectId!, repo, request!, fetchImpl),
    enabled: Boolean(projectId && request),
  })
}

export function useRepositories(projectId: string | null, repo: string | undefined, fetchImpl?: FetchLike) {
  return useQuery({
    queryKey: queryKeys.repositories(projectId, repo),
    queryFn: () => fetchRepositories(projectId!, repo, fetchImpl),
    enabled: Boolean(projectId),
  })
}

export function useWorkflow(projectId: string | null, repo: string | undefined, fetchImpl?: FetchLike) {
  return useQuery({
    queryKey: queryKeys.workflow(projectId, repo),
    queryFn: () => fetchWorkflow(projectId!, repo, fetchImpl),
    enabled: Boolean(projectId),
  })
}

export function useRepositoriesPreview(
  projectId: string | null,
  repo: string | undefined,
  request: ConfigPreviewRequest | null,
  requestKey: string,
  baseKey: string,
  fetchImpl?: FetchLike,
) {
  return useQuery({
    queryKey: queryKeys.repositoriesPreview(projectId, repo, baseKey, requestKey),
    queryFn: () => previewRepositories(projectId!, repo, request!, fetchImpl),
    enabled: Boolean(projectId && request),
  })
}

export function useWorkflowPreview(
  projectId: string | null,
  repo: string | undefined,
  request: ConfigPreviewRequest | null,
  requestKey: string,
  baseKey: string,
  fetchImpl?: FetchLike,
) {
  return useQuery({
    queryKey: queryKeys.workflowPreview(projectId, repo, baseKey, requestKey),
    queryFn: () => previewWorkflow(projectId!, repo, request!, fetchImpl),
    enabled: Boolean(projectId && request),
  })
}

export function useSaveConfig(projectId: string | null, repo: string | undefined, fetchImpl?: FetchLike) {
  return useMutation({
    mutationFn: (request: ConfigSaveRequest) => saveConfig(projectId!, repo, request, fetchImpl),
  })
}

export function useWorkItemsLifecycle(projectId: string | null, repo: string | undefined, fetchImpl?: FetchLike) {
  return useQuery({
    queryKey: queryKeys.workItemsLifecycle(projectId, repo),
    queryFn: () => fetchWorkItemsLifecycle(projectId!, repo, fetchImpl),
    enabled: Boolean(projectId),
  })
}

export function useWorkItemsLifecyclePreview(
  projectId: string | null,
  repo: string | undefined,
  request: ConfigPreviewRequest | null,
  requestKey: string,
  baseKey: string,
  fetchImpl?: FetchLike,
) {
  return useQuery({
    queryKey: queryKeys.workItemsLifecyclePreview(projectId, repo, baseKey, requestKey),
    queryFn: () => previewWorkItemsLifecycle(projectId!, repo, request!, fetchImpl),
    enabled: Boolean(projectId && request),
  })
}

export function useTemplateInventory(projectId: string | null, repo: string | undefined, fetchImpl?: FetchLike) {
  return useQuery({
    queryKey: queryKeys.templateInventory(projectId, repo),
    queryFn: () => fetchTemplateInventory(projectId!, repo, fetchImpl),
    enabled: Boolean(projectId),
  })
}

export function useTemplateInventoryDraft(
  projectId: string | null,
  repo: string | undefined,
  request: ConfigPreviewRequest | null,
  requestKey: string,
  baseKey: string,
  fetchImpl?: FetchLike,
) {
  return useQuery({
    queryKey: queryKeys.templateInventoryDraft(projectId, repo, baseKey, requestKey),
    queryFn: () => loadTemplateInventory(projectId!, repo, request!, fetchImpl),
    enabled: Boolean(projectId && request),
  })
}

export function useTemplatePreview(
  projectId: string | null,
  repo: string | undefined,
  request: TemplatePreviewRequest | null,
  requestKey: string,
  fetchImpl?: FetchLike,
) {
  return useQuery({
    queryKey: queryKeys.templatePreview(projectId, repo, requestKey),
    queryFn: () => previewTemplateContent(projectId!, repo, request!, fetchImpl),
    enabled: Boolean(projectId && request),
  })
}

/** Stores and reads the post-save doctor report through the TanStack Query cache. */
export function usePostSaveDoctor(projectId: string | null, repo: string | undefined) {
  const client = useQueryClient()
  const key = queryKeys.configDoctor(projectId, repo)
  const query = useQuery<ConfigDoctorReport | null>({
    queryKey: key,
    queryFn: () => client.getQueryData<ConfigDoctorReport>(key) ?? null,
    enabled: false,
    initialData: null,
    staleTime: Infinity,
  })
  return {
    report: query.data ?? null,
    store(report: ConfigDoctorReport) {
      client.setQueryData(key, report)
    },
    clear() {
      client.setQueryData(key, null)
    },
  }
}

export function useDiscovery(projectId: string | null, fetchImpl?: FetchLike) {
  return useQuery({
    queryKey: queryKeys.discovery(projectId),
    queryFn: () => fetchDiscovery(projectId!, fetchImpl),
    enabled: Boolean(projectId),
  })
}

export function useRefreshDiscovery(fetchImpl?: FetchLike) {
  const client = useQueryClient()
  return useMutation({
    mutationFn: (projectId: string) => refreshDiscovery(projectId, fetchImpl),
    onSuccess: (snapshot, projectId) => {
      client.setQueryData(queryKeys.discovery(projectId), snapshot)
    },
  })
}

export function useIntegrationCatalog(projectId: string | null, fetchImpl?: FetchLike) {
  return useQuery({
    queryKey: queryKeys.integrationCatalog(projectId),
    queryFn: () => fetchIntegrationCatalog(projectId!, fetchImpl),
    enabled: Boolean(projectId),
  })
}

/** One shared diagnostics query, keyed by project and configuration revision for the badge and Doctor view. */
export function useDiagnostics(projectId: string | null, revision: number, fetchImpl?: FetchLike) {
  return useQuery({
    queryKey: queryKeys.diagnostics(projectId, revision),
    queryFn: () => fetchDiagnostics(projectId!, fetchImpl),
    enabled: Boolean(projectId),
  })
}

export function useTestConnection(projectId: string | null, fetchImpl?: FetchLike) {
  return useMutation({
    mutationFn: (request: ConnectionTestRequest) => testIntegrationConnection(projectId!, request, fetchImpl),
  })
}

/** Re-run: refreshes discovery before doctor on the server, then updates the shared query and discovery caches. */
export function useRerunDiagnostics(projectId: string | null, revision: number, fetchImpl?: FetchLike) {
  const client = useQueryClient()
  return useMutation({
    mutationFn: (id: string) => refreshDiagnostics(id, fetchImpl),
    onSuccess: (report, id) => {
      client.setQueryData(queryKeys.diagnostics(id, revision), report)
      client.setQueryData(queryKeys.discovery(id), report.discovery)
    },
    onError: (_error, id) => {
      void client.invalidateQueries({ queryKey: queryKeys.diagnostics(id, revision) })
    },
  })
}

/**
 * Post-save hook: a successful configuration save calls this so the revision-keyed diagnostics
 * query (header badge and Doctor view) and the shared discovery cache refresh without a reload.
 */
export function invalidateDiagnosticsAfterConfigSave(client: QueryClient, projectId: string | null): void {
  recordConfigurationSaved()
  if (!projectId) return
  void client.invalidateQueries({ queryKey: queryKeys.diagnosticsPrefix(projectId) })
  void client.invalidateQueries({ queryKey: queryKeys.discovery(projectId) })
}

/** Refreshes every project query derived from configuration files and template Markdown after a reload or save. */
export async function invalidateDraftQueriesAfterConfigChange(client: QueryClient, projectId: string | null): Promise<void> {
  if (!projectId) return
  await Promise.all([
    client.invalidateQueries({ queryKey: ["config-preview", projectId] }),
    client.invalidateQueries({ queryKey: ["workflow", projectId] }),
    client.invalidateQueries({ queryKey: ["workflow-preview", projectId] }),
    client.invalidateQueries({ queryKey: ["work-items-lifecycle", projectId] }),
    client.invalidateQueries({ queryKey: ["work-items-lifecycle-preview", projectId] }),
    client.invalidateQueries({ queryKey: ["template-inventory", projectId] }),
    client.invalidateQueries({ queryKey: ["template-inventory-draft", projectId] }),
    client.invalidateQueries({ queryKey: ["template-preview", projectId] }),
  ])
}
