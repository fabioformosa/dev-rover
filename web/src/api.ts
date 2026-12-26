import {
  ACTIVE_PROJECT_PATH,
  ActiveProjectResponseSchema,
  AddProjectResponseSchema,
  BrowseResponseSchema,
  ConfigPreviewResponseSchema,
  ConfigResponseSchema,
  ConfigSaveResponseSchema,
  ConnectionTestRequestSchema,
  ConnectionTestResultSchema,
  DiagnosticsReportSchema,
  DiscoverySnapshotSchema,
  ErrorEnvelopeSchema,
  IntegrationCatalogSchema,
  FOLDERS_BROWSE_PATH,
  FOLDERS_SUGGESTIONS_PATH,
  FolderTargetRequestSchema,
  INSPECT_PROJECT_PATH,
  InspectProjectResponseSchema,
  PROJECTS_PATH,
  ProjectsResponseSchema,
  RehearsalCatalogResponseSchema,
  RehearsalSimulateResponseSchema,
  RemoveProjectResponseSchema,
  RepositoriesResponseSchema,
  STATUS_PATH,
  StatusResponseSchema,
  SuggestionsResponseSchema,
  TOKEN_EXCHANGE_PATH,
  TokenExchangeResponseSchema,
  TemplateInventorySchema,
  TemplateOverrideResponseSchema,
  TemplatePreviewSchema,
  TemplateRemoveResponseSchema,
  TemplateResetResponseSchema,
  WorkItemsLifecycleResponseSchema,
  WorkflowResponseSchema,
  projectConfigPath,
  projectConfigPreviewPath,
  projectConfigSavePath,
  projectDiagnosticsPath,
  projectDiagnosticsRefreshPath,
  projectDiscoveryPath,
  projectDiscoveryRefreshPath,
  projectIntegrationCatalogPath,
  projectIntegrationTestPath,
  projectRehearsalCatalogPath,
  projectRehearsalSimulatePath,
  projectRepositoriesPath,
  projectRepositoriesPreviewPath,
  projectWorkItemsLifecyclePath,
  projectWorkItemsLifecyclePreviewPath,
  projectWorkItemsTemplatesPath,
  projectWorkItemsTemplatesPreviewPath,
  projectWorkItemsTemplateOverridePath,
  projectWorkItemsTemplateRemovePath,
  projectWorkItemsTemplateResetPath,
  projectWorkflowPath,
  projectWorkflowPreviewPath,
  type ActiveProjectState,
  type AddProjectResponse,
  type BrowseResponse,
  type ConfigPreviewRequest,
  type ConfigPreviewResponse,
  type ConfigResponse,
  type ConfigSaveRequest,
  type ConfigSaveResponse,
  type ConnectionTestRequest,
  type ConnectionTestResult,
  type DiagnosticsReport,
  type DiscoverySnapshot,
  type IntegrationCatalog,
  type ErrorDetail,
  type FolderTargetRequest,
  type ProjectInspection,
  type ProjectsResponse,
  type RehearsalCatalogRequest,
  type RehearsalCatalogResponse,
  type RehearsalSimulateRequest,
  type RehearsalSimulateResponse,
  type RemoveProjectResponse,
  type RepositoriesResponse,
  type StatusResponse,
  type SuggestionsResponse,
  type TemplateInventory,
  type TemplateOverrideRequest,
  type TemplateOverrideResponse,
  type TemplatePreview,
  type TemplatePreviewRequest,
  type TemplateRemoveRequest,
  type TemplateRemoveResponse,
  type TemplateResetRequest,
  type TemplateResetResponse,
  type WorkItemsLifecycleResponse,
  type WorkflowResponse,
} from "../../src/ui/contracts/index.ts"
import {
  sanitizeConnectionTestResult,
  sanitizeIntegrationCatalog,
} from "./redaction.ts"

/** A structured error returned by the local server. */
export class ApiError extends Error {
  readonly status: number
  readonly code: string
  readonly details: ErrorDetail[]

  constructor(status: number, code: string, message: string, details: ErrorDetail[] = []) {
    super(message)
    this.name = "ApiError"
    this.status = status
    this.code = code
    this.details = details
  }
}

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>

/** Reads the single-use bootstrap token from the URL fragment only. */
export function readBootstrapToken(hash = window.location.hash): string | null {
  const raw = hash.startsWith("#") ? hash.slice(1) : hash
  if (!raw) return null
  const params = new URLSearchParams(raw)
  const token = params.get("token")
  return token && token.length > 0 ? token : null
}

/** Removes the fragment with history.replaceState so the token never survives in the address bar. */
export function clearFragment(): void {
  if (window.location.hash) {
    window.history.replaceState(null, "", window.location.pathname + window.location.search)
  }
}

async function errorFrom(response: Response): Promise<ApiError> {
  let body: unknown
  try {
    body = await response.json()
  } catch {
    body = undefined
  }
  const parsed = ErrorEnvelopeSchema.safeParse(body)
  if (parsed.success) {
    return new ApiError(response.status, parsed.data.error.code, parsed.data.error.message, parsed.data.error.details ?? [])
  }
  return new ApiError(response.status, "HTTP_ERROR", `The local server answered ${response.status}.`)
}

function invalidResponse(status: number): ApiError {
  return new ApiError(status, "INVALID_RESPONSE", "The local server sent an unexpected response.")
}

interface ResponseParser<T> {
  safeParse(value: unknown): { success: true; data: T } | { success: false }
}

async function requestJson<T>(
  fetchImpl: FetchLike,
  path: string,
  init: RequestInit,
  schema: ResponseParser<T>,
): Promise<T> {
  let response: Response
  try {
    response = await fetchImpl(path, {
      credentials: "same-origin",
      ...init,
      headers: {
        Accept: "application/json",
        ...(init.body !== undefined ? { "Content-Type": "application/json" } : {}),
        ...(init.headers ?? {}),
      },
    })
  } catch {
    throw new ApiError(0, "NETWORK_ERROR", "The local dev-rover server is not reachable.")
  }
  if (!response.ok) throw await errorFrom(response)
  let body: unknown
  try {
    body = await response.json()
  } catch {
    throw invalidResponse(response.status)
  }
  const parsed = schema.safeParse(body)
  if (!parsed.success) throw invalidResponse(response.status)
  return parsed.data
}

/** Exchanges the single-use token in a JSON body for the HttpOnly session cookie. */
export async function exchangeToken(token: string, fetchImpl: FetchLike = fetch): Promise<void> {
  let response: Response
  try {
    response = await fetchImpl(TOKEN_EXCHANGE_PATH, {
      method: "POST",
      credentials: "same-origin",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ token }),
    })
  } catch {
    throw new ApiError(0, "NETWORK_ERROR", "The local dev-rover server is not reachable.")
  }
  if (!response.ok) throw await errorFrom(response)
  let body: unknown
  try {
    body = await response.json()
  } catch {
    throw invalidResponse(response.status)
  }
  if (!TokenExchangeResponseSchema.safeParse(body).success) throw invalidResponse(response.status)
}

/** Fetches the host-resolved project and server version with the session cookie. */
export async function fetchStatus(fetchImpl: FetchLike = fetch): Promise<StatusResponse> {
  let response: Response
  try {
    response = await fetchImpl(STATUS_PATH, {
      method: "GET",
      credentials: "same-origin",
      headers: { Accept: "application/json" },
    })
  } catch {
    throw new ApiError(0, "NETWORK_ERROR", "The local dev-rover server is not reachable.")
  }
  if (!response.ok) throw await errorFrom(response)
  let body: unknown
  try {
    body = await response.json()
  } catch {
    throw invalidResponse(response.status)
  }
  const parsed = StatusResponseSchema.safeParse(body)
  if (!parsed.success) throw invalidResponse(response.status)
  return parsed.data
}

/**
 * On load: when the URL carries a fragment token, removes the fragment before exchanging it, then
 * fetches the status. A reload without a fragment uses the existing HttpOnly session cookie.
 */
export async function bootstrapSession(fetchImpl: FetchLike = fetch): Promise<StatusResponse> {
  const token = readBootstrapToken()
  if (token) {
    clearFragment()
    await exchangeToken(token, fetchImpl)
  }
  return fetchStatus(fetchImpl)
}

/** Lists the personal project registry and the re-validated active project state. */
export function fetchProjects(fetchImpl: FetchLike = fetch): Promise<ProjectsResponse> {
  return requestJson(fetchImpl, PROJECTS_PATH, { method: "GET" }, ProjectsResponseSchema)
}

/** Reads the active project state on its own; always re-validated by the server. */
export async function fetchActiveProject(fetchImpl: FetchLike = fetch): Promise<ActiveProjectState> {
  const response = await requestJson(fetchImpl, ACTIVE_PROJECT_PATH, { method: "GET" }, ActiveProjectResponseSchema)
  return response.active
}

/** Inspects a folder by typed path or server-issued picker identifier, without reading config contents. */
export async function inspectProject(target: FolderTargetRequest, fetchImpl: FetchLike = fetch): Promise<ProjectInspection> {
  const request = FolderTargetRequestSchema.parse(target)
  const response = await requestJson(
    fetchImpl,
    INSPECT_PROJECT_PATH,
    { method: "POST", body: JSON.stringify(request) },
    InspectProjectResponseSchema,
  )
  return response.inspection
}

/** Adds a folder to the personal registry by typed path or picker identifier; duplicates return the existing entry. */
export function addProject(target: FolderTargetRequest, fetchImpl: FetchLike = fetch): Promise<AddProjectResponse> {
  const request = FolderTargetRequestSchema.parse(target)
  return requestJson(
    fetchImpl,
    PROJECTS_PATH,
    { method: "POST", body: JSON.stringify(request) },
    AddProjectResponseSchema,
  )
}

/** Switches the active project by registry id; the server re-validates it before persisting. */
export async function selectActiveProject(id: string, fetchImpl: FetchLike = fetch): Promise<ActiveProjectState> {
  const response = await requestJson(
    fetchImpl,
    ACTIVE_PROJECT_PATH,
    { method: "PUT", body: JSON.stringify({ id }) },
    ActiveProjectResponseSchema,
  )
  return response.active
}

/** Removes one registry entry only; files on disk are untouched. */
export function removeProject(id: string, fetchImpl: FetchLike = fetch): Promise<RemoveProjectResponse> {
  return requestJson(
    fetchImpl,
    `${PROJECTS_PATH}/${encodeURIComponent(id)}`,
    { method: "DELETE" },
    RemoveProjectResponseSchema,
  )
}

/** Browses the folder picker from its home root or from a server-issued directory identifier. */
export function browseFolders(folderId?: string, fetchImpl: FetchLike = fetch): Promise<BrowseResponse> {
  const query = folderId === undefined ? "" : `?id=${encodeURIComponent(folderId)}`
  return requestJson(fetchImpl, `${FOLDERS_BROWSE_PATH}${query}`, { method: "GET" }, BrowseResponseSchema)
}

/** Suggests nearby Git/hub folders around a typed path parent through the same inspection. */
export function suggestFolders(path: string, fetchImpl: FetchLike = fetch): Promise<SuggestionsResponse> {
  return requestJson(
    fetchImpl,
    FOLDERS_SUGGESTIONS_PATH,
    { method: "POST", body: JSON.stringify({ path }) },
    SuggestionsResponseSchema,
  )
}

/** Reads the layered configuration and provenance for a registry project; a hub needs an explicit repository name. */
export function fetchConfig(projectId: string, repo?: string, fetchImpl: FetchLike = fetch): Promise<ConfigResponse> {
  const query = repo === undefined ? "" : `?repo=${encodeURIComponent(repo)}`
  return requestJson(fetchImpl, `${projectConfigPath(projectId)}${query}`, { method: "GET" }, ConfigResponseSchema)
}

/** Previews a draft as editable property edits against the latest files; never writes anything. */
export function previewConfig(
  projectId: string,
  repo: string | undefined,
  request: ConfigPreviewRequest,
  fetchImpl: FetchLike = fetch,
): Promise<ConfigPreviewResponse> {
  const query = repo === undefined ? "" : `?repo=${encodeURIComponent(repo)}`
  return requestJson(
    fetchImpl,
    `${projectConfigPreviewPath(projectId)}${query}`,
    { method: "POST", body: JSON.stringify(request) },
    ConfigPreviewResponseSchema,
  )
}

/** Reads the workflow model and preview for the current effective configuration. */
export function fetchWorkflow(projectId: string, repo?: string, fetchImpl: FetchLike = fetch): Promise<WorkflowResponse> {
  const query = repo === undefined ? "" : `?repo=${encodeURIComponent(repo)}`
  return requestJson(fetchImpl, `${projectWorkflowPath(projectId)}${query}`, { method: "GET" }, WorkflowResponseSchema)
}

/** Previews the workflow model from the draft edits; never writes anything. */
export function previewWorkflow(
  projectId: string,
  repo: string | undefined,
  request: ConfigPreviewRequest,
  fetchImpl: FetchLike = fetch,
): Promise<WorkflowResponse> {
  const query = repo === undefined ? "" : `?repo=${encodeURIComponent(repo)}`
  return requestJson(
    fetchImpl,
    `${projectWorkflowPreviewPath(projectId)}${query}`,
    { method: "POST", body: JSON.stringify(request) },
    WorkflowResponseSchema,
  )
}

/** Loads the rehearsal fixture and scenario catalogs computed from the current candidate draft. */
export function fetchRehearsalCatalog(
  projectId: string,
  repo: string | undefined,
  request: RehearsalCatalogRequest,
  fetchImpl: FetchLike = fetch,
  signal?: AbortSignal,
): Promise<RehearsalCatalogResponse> {
  const query = repo === undefined ? "" : `?repo=${encodeURIComponent(repo)}`
  return requestJson(
    fetchImpl,
    `${projectRehearsalCatalogPath(projectId)}${query}`,
    { method: "POST", body: JSON.stringify(request), ...(signal ? { signal } : {}) },
    RehearsalCatalogResponseSchema,
  )
}

/** Runs one deterministic, side-effect free rehearsal simulation for the candidate draft. */
export function simulateRehearsal(
  projectId: string,
  repo: string | undefined,
  request: RehearsalSimulateRequest,
  fetchImpl: FetchLike = fetch,
  signal?: AbortSignal,
): Promise<RehearsalSimulateResponse> {
  const query = repo === undefined ? "" : `?repo=${encodeURIComponent(repo)}`
  return requestJson(
    fetchImpl,
    `${projectRehearsalSimulatePath(projectId)}${query}`,
    { method: "POST", body: JSON.stringify(request), ...(signal ? { signal } : {}) },
    RehearsalSimulateResponseSchema,
  )
}

/** Reads the Work items lifecycle model and configuration preview from the current effective configuration. */
export function fetchWorkItemsLifecycle(projectId: string, repo?: string, fetchImpl: FetchLike = fetch): Promise<WorkItemsLifecycleResponse> {
  const query = repo === undefined ? "" : `?repo=${encodeURIComponent(repo)}`
  return requestJson(fetchImpl, `${projectWorkItemsLifecyclePath(projectId)}${query}`, { method: "GET" }, WorkItemsLifecycleResponseSchema)
}

/** Previews the Work items lifecycle model and validation from the draft edits; never writes. */
export function previewWorkItemsLifecycle(
  projectId: string,
  repo: string | undefined,
  request: ConfigPreviewRequest,
  fetchImpl: FetchLike = fetch,
): Promise<WorkItemsLifecycleResponse> {
  const query = repo === undefined ? "" : `?repo=${encodeURIComponent(repo)}`
  return requestJson(
    fetchImpl,
    `${projectWorkItemsLifecyclePreviewPath(projectId)}${query}`,
    { method: "POST", body: JSON.stringify(request) },
    WorkItemsLifecycleResponseSchema,
  )
}

/** Reads the template inventory and assignments from the persisted project configuration. */
export function fetchTemplateInventory(projectId: string, repo?: string, fetchImpl: FetchLike = fetch): Promise<TemplateInventory> {
  const query = repo === undefined ? "" : `?repo=${encodeURIComponent(repo)}`
  return requestJson(fetchImpl, `${projectWorkItemsTemplatesPath(projectId)}${query}`, { method: "GET" }, TemplateInventorySchema)
}

/** Builds the template inventory, usage and assignments from the draft config and template files. */
export function loadTemplateInventory(
  projectId: string,
  repo: string | undefined,
  request: ConfigPreviewRequest,
  fetchImpl: FetchLike = fetch,
): Promise<TemplateInventory> {
  const query = repo === undefined ? "" : `?repo=${encodeURIComponent(repo)}`
  return requestJson(
    fetchImpl,
    `${projectWorkItemsTemplatesPath(projectId)}${query}`,
    { method: "POST", body: JSON.stringify(request) },
    TemplateInventorySchema,
  )
}

/** Runs the server-side template parser and acceptance-criteria check over draft Markdown. */
export function previewTemplateContent(
  projectId: string,
  repo: string | undefined,
  request: TemplatePreviewRequest,
  fetchImpl: FetchLike = fetch,
): Promise<TemplatePreview> {
  const query = repo === undefined ? "" : `?repo=${encodeURIComponent(repo)}`
  return requestJson(
    fetchImpl,
    `${projectWorkItemsTemplatesPreviewPath(projectId)}${query}`,
    { method: "POST", body: JSON.stringify(request) },
    TemplatePreviewSchema,
  )
}

/** Computes the atomic draft action creating an override of a built-in template. */
export function overrideTemplate(
  projectId: string,
  repo: string | undefined,
  request: TemplateOverrideRequest,
  fetchImpl: FetchLike = fetch,
): Promise<TemplateOverrideResponse> {
  const query = repo === undefined ? "" : `?repo=${encodeURIComponent(repo)}`
  return requestJson(
    fetchImpl,
    `${projectWorkItemsTemplateOverridePath(projectId)}${query}`,
    { method: "POST", body: JSON.stringify(request) },
    TemplateOverrideResponseSchema,
  )
}

/** Computes the reset action for a built-in override, keeping still-referenced files. */
export function resetTemplate(
  projectId: string,
  repo: string | undefined,
  request: TemplateResetRequest,
  fetchImpl: FetchLike = fetch,
): Promise<TemplateResetResponse> {
  const query = repo === undefined ? "" : `?repo=${encodeURIComponent(repo)}`
  return requestJson(
    fetchImpl,
    `${projectWorkItemsTemplateResetPath(projectId)}${query}`,
    { method: "POST", body: JSON.stringify(request) },
    TemplateResetResponseSchema,
  )
}

/** Computes the removal action for an unreferenced custom template, reporting remaining references. */
export function removeTemplate(
  projectId: string,
  repo: string | undefined,
  request: TemplateRemoveRequest,
  fetchImpl: FetchLike = fetch,
): Promise<TemplateRemoveResponse> {
  const query = repo === undefined ? "" : `?repo=${encodeURIComponent(repo)}`
  return requestJson(
    fetchImpl,
    `${projectWorkItemsTemplateRemovePath(projectId)}${query}`,
    { method: "POST", body: JSON.stringify(request) },
    TemplateRemoveResponseSchema,
  )
}

/** Saves a draft with the expected base revisions for every affected file. */
export function saveConfig(
  projectId: string,
  repo: string | undefined,
  request: ConfigSaveRequest,
  fetchImpl: FetchLike = fetch,
): Promise<ConfigSaveResponse> {
  const query = repo === undefined ? "" : `?repo=${encodeURIComponent(repo)}`
  return requestJson(
    fetchImpl,
    `${projectConfigSavePath(projectId)}${query}`,
    { method: "POST", body: JSON.stringify(request) },
    ConfigSaveResponseSchema,
  )
}

/** Reads the discovered repositories, merged checks, hook, overrides and problems for a project. */
export function fetchRepositories(projectId: string, repo?: string, fetchImpl: FetchLike = fetch): Promise<RepositoriesResponse> {
  const query = repo === undefined ? "" : `?repo=${encodeURIComponent(repo)}`
  return requestJson(fetchImpl, `${projectRepositoriesPath(projectId)}${query}`, { method: "GET" }, RepositoriesResponseSchema)
}

/** Builds the candidate Repositories model from draft edits in memory without writing or executing anything. */
export function previewRepositories(
  projectId: string,
  repo: string | undefined,
  request: ConfigPreviewRequest,
  fetchImpl: FetchLike = fetch,
): Promise<RepositoriesResponse> {
  const query = repo === undefined ? "" : `?repo=${encodeURIComponent(repo)}`
  return requestJson(
    fetchImpl,
    `${projectRepositoriesPreviewPath(projectId)}${query}`,
    { method: "POST", body: JSON.stringify(request) },
    RepositoriesResponseSchema,
  )
}

/** A save conflict's changed file names from the structured 409 error details. */
export function conflictFilesOf(error: unknown): string[] {
  if (!(error instanceof ApiError) || error.status !== 409) return []
  return [...new Set(error.details.map((detail) => detail.path))]
}

/** Reads a fresh environment discovery snapshot for a registry project. */
export function fetchDiscovery(projectId: string, fetchImpl: FetchLike = fetch): Promise<DiscoverySnapshot> {
  return requestJson(fetchImpl, projectDiscoveryPath(projectId), { method: "GET" }, DiscoverySnapshotSchema)
}

/** Explicitly refreshes environment discovery: re-queries the host and returns a new snapshot. */
export function refreshDiscovery(projectId: string, fetchImpl: FetchLike = fetch): Promise<DiscoverySnapshot> {
  return requestJson(fetchImpl, projectDiscoveryRefreshPath(projectId), { method: "POST" }, DiscoverySnapshotSchema)
}

/** Reads the shared doctor diagnostics report and the discovery snapshot that fed it. */
export function fetchDiagnostics(projectId: string, fetchImpl: FetchLike = fetch): Promise<DiagnosticsReport> {
  return requestJson(fetchImpl, projectDiagnosticsPath(projectId), { method: "GET" }, DiagnosticsReportSchema)
}

/** Explicitly re-runs discovery and then doctor, returning the fresh report and snapshot. */
export function refreshDiagnostics(projectId: string, fetchImpl: FetchLike = fetch): Promise<DiagnosticsReport> {
  return requestJson(fetchImpl, projectDiagnosticsRefreshPath(projectId), { method: "POST" }, DiagnosticsReportSchema)
}

/** Reads the shared integration catalog (built-ins, discovered presets, fields and problems) for one project. */
export function fetchIntegrationCatalog(projectId: string, fetchImpl: FetchLike = fetch): Promise<IntegrationCatalog> {
  return requestJson(fetchImpl, projectIntegrationCatalogPath(projectId), { method: "GET" }, IntegrationCatalogSchema)
    .then(sanitizeIntegrationCatalog)
}

/** Runs a read-only connection test of the unsaved config-edit candidate draft for one port. */
export function testIntegrationConnection(
  projectId: string,
  request: ConnectionTestRequest,
  fetchImpl: FetchLike = fetch,
): Promise<ConnectionTestResult> {
  const body = ConnectionTestRequestSchema.parse(request)
  return requestJson(
    fetchImpl,
    projectIntegrationTestPath(projectId),
    { method: "POST", body: JSON.stringify(body) },
    ConnectionTestResultSchema,
  ).then(sanitizeConnectionTestResult)
}
