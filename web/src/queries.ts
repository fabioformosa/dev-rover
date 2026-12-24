import { useMutation, useQuery, useQueryClient, type QueryClient } from "@tanstack/react-query"
import type { FolderTargetRequest } from "../../src/ui/contracts/index.ts"
import {
  addProject,
  browseFolders,
  fetchConfig,
  fetchDiagnostics,
  fetchDiscovery,
  fetchProjects,
  inspectProject,
  refreshDiagnostics,
  refreshDiscovery,
  removeProject,
  selectActiveProject,
  suggestFolders,
  type FetchLike,
} from "./api.ts"
import { recordConfigurationSaved } from "./configuration-revision.ts"

export const queryKeys = {
  projects: ["projects"] as const,
  browse: (folderId?: string) => ["folders", "browse", folderId ?? "root"] as const,
  inspect: (folderId: string | null) => ["folders", "inspect", folderId ?? ""] as const,
  suggestions: (path: string | null) => ["folders", "suggestions", path ?? ""] as const,
  config: (projectId: string | null, repo?: string) => ["config", projectId ?? "", repo ?? ""] as const,
  discovery: (projectId: string | null) => ["discovery", projectId ?? ""] as const,
  diagnosticsPrefix: (projectId: string | null) => ["diagnostics", projectId ?? ""] as const,
  diagnostics: (projectId: string | null, revision: number) => ["diagnostics", projectId ?? "", revision] as const,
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

/** One shared diagnostics query, keyed by project and configuration revision for the badge and Doctor view. */
export function useDiagnostics(projectId: string | null, revision: number, fetchImpl?: FetchLike) {
  return useQuery({
    queryKey: queryKeys.diagnostics(projectId, revision),
    queryFn: () => fetchDiagnostics(projectId!, fetchImpl),
    enabled: Boolean(projectId),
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
