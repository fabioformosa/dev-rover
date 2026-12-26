import type { IncomingMessage, Server, ServerResponse } from "node:http"
import { createServer } from "node:http"
import type { ZodError } from "zod"
import {
  ACTIVE_PROJECT_PATH,
  ActiveProjectResponseSchema,
  AddProjectResponseSchema,
  BrowseResponseSchema,
  CONFIG_CONFLICT_STATUS,
  CONFIG_INVALID_STATUS,
  ConfigPreviewRequestSchema,
  ConnectionTestRequestSchema,
  ConnectionTestResultSchema,
  IntegrationCatalogSchema,
  ConfigPreviewResponseSchema,
  ConfigResponseSchema,
  ConfigSaveRequestSchema,
  ConfigSaveResponseSchema,
  DiagnosticsReportSchema,
  DiscoverySnapshotSchema,
  ERROR_CODES,
  ErrorDetailSchema,
  ErrorEnvelopeSchema,
  FOLDERS_BROWSE_PATH,
  FOLDERS_SUGGESTIONS_PATH,
  FolderTargetRequestSchema,
  INSPECT_PROJECT_PATH,
  InspectProjectResponseSchema,
  PROJECTS_PATH,
  ProjectIdSchema,
  ProjectsResponseSchema,
  RemoveProjectResponseSchema,
  RepositoriesResponseSchema,
  SESSION_COOKIE,
  STATUS_PATH,
  StatusResponseSchema,
  SuggestionsRequestSchema,
  SuggestionsResponseSchema,
  TOKEN_EXCHANGE_PATH,
  TokenExchangeRequestSchema,
  TokenExchangeResponseSchema,
  SetActiveProjectRequestSchema,
  WorkflowResponseSchema,
  type ConfigPreviewRequest,
  type ErrorCode,
  type ErrorDetail,
} from "../contracts/index.ts"
import type { ConfigEditService } from "../../application/config-edit-service.ts"
import type { ConfigReadService } from "../../application/config-service.ts"
import type { DiagnosticsService } from "../../application/diagnostics.ts"
import type { DiscoveryService } from "../../application/discovery.ts"
import type { RepositoriesService } from "../../application/repositories-service.ts"
import type { IntegrationService } from "../../application/integrations/connection-test.ts"
import type { AuthStore } from "./auth.ts"
import { notFoundError, RegistryCorruptError, UiServiceError } from "./errors.ts"
import { handleRehearsalApi } from "./rehearsal-routes.ts"
import { handleWorkItemsApi } from "./work-items-routes.ts"
import type { FolderBrowser } from "./folders.ts"
import type { UiHost } from "./host.ts"
import type { ProjectService } from "./projects.ts"
import { readAsset, resolveAsset } from "./static.ts"

/** Self-only policy: no inline scripts or styles, no framing, no external origins. */
export const CONTENT_SECURITY_POLICY = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self'",
  "font-src 'self'",
  "img-src 'self'",
  "connect-src 'self'",
  "object-src 'none'",
  "base-uri 'none'",
  "form-action 'self'",
  "frame-ancestors 'none'",
].join("; ")

const MAX_BODY_BYTES = 64 * 1024
const STATE_CHANGING_METHODS = new Set(["POST", "PUT", "PATCH", "DELETE"])

export interface HttpServerContext {
  readonly host: UiHost
  readonly auth: AuthStore
  readonly assetRoot: string
  readonly projects: ProjectService
  readonly folders: FolderBrowser
  readonly configs: ConfigReadService
  readonly configEdits: ConfigEditService
  readonly repositories: RepositoriesService
  readonly discoveries: DiscoveryService
  readonly integrations: IntegrationService
  readonly diagnostics: DiagnosticsService
  /** Actual loopback authority, `127.0.0.1:<port>`, known once the OS assigned the port. */
  readonly authority: () => string | undefined
  readonly origin: () => string | undefined
}

/** Creates the loopback HTTP server with Host/Origin checks, auth, status and safe static serving. */
export function createUiHttpServer(context: HttpServerContext): Server {
  return createServer((request, response) => {
    void handle(context, request, response).catch(() => {
      if (!response.headersSent) sendError(response, 500, "INTERNAL_ERROR", "Internal server error.")
      else response.destroy()
    })
  })
}

async function handle(context: HttpServerContext, request: IncomingMessage, response: ServerResponse): Promise<void> {
  applySecurityHeaders(response)
  const method = (request.method ?? "GET").toUpperCase()
  const authority = context.authority()
  const origin = context.origin()
  if (!authority || !origin) {
    sendError(response, 500, "INTERNAL_ERROR", "Internal server error.")
    return
  }
  if (request.headers.host !== authority) {
    sendError(response, 403, "FORBIDDEN", "Invalid Host header.")
    return
  }
  if (STATE_CHANGING_METHODS.has(method) && request.headers.origin !== origin) {
    sendError(response, 403, "FORBIDDEN", "Invalid Origin header.")
    return
  }

  if (hasUnsafePath(request.url ?? "/")) {
    sendError(response, 403, "FORBIDDEN", "Invalid path.")
    return
  }

  let pathname: string
  try {
    pathname = new URL(request.url ?? "/", origin).pathname
  } catch {
    sendError(response, 400, "VALIDATION_ERROR", "Invalid request URL.")
    return
  }

  if (method === "OPTIONS") {
    sendError(response, 405, "METHOD_NOT_ALLOWED", "Method not allowed.")
    return
  }

  if (pathname === "/api" || pathname.startsWith("/api/")) {
    await handleApi(context, request, response, method, pathname)
    return
  }
  await handleStatic(context, request, response, method, pathname)
}

async function handleApi(
  context: HttpServerContext,
  request: IncomingMessage,
  response: ServerResponse,
  method: string,
  pathname: string,
): Promise<void> {
  if (pathname === TOKEN_EXCHANGE_PATH) {
    if (method !== "POST") {
      response.setHeader("Allow", "POST")
      sendError(response, 405, "METHOD_NOT_ALLOWED", "Method not allowed.")
      return
    }
    const raw = await readJsonBody(request)
    if (!raw.ok) {
      sendError(response, 400, "VALIDATION_ERROR", raw.message, raw.details)
      return
    }
    const parsed = TokenExchangeRequestSchema.safeParse(raw.value)
    if (!parsed.success) {
      sendError(response, 400, "VALIDATION_ERROR", "Invalid request body.", validationDetails(parsed.error))
      return
    }
    if (!context.auth.consumeToken(parsed.data.token)) {
      sendError(response, 401, "UNAUTHENTICATED", "Invalid or expired session token.")
      return
    }
    const session = context.auth.createSession()
    response.setHeader(
      "Set-Cookie",
      `${SESSION_COOKIE}=${session.value}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${session.maxAgeSeconds}`,
    )
    sendJson(response, 200, TokenExchangeResponseSchema.parse({ authenticated: true }))
    return
  }

  if (!context.auth.hasSession(sessionCookie(request.headers.cookie))) {
    sendError(response, 401, "UNAUTHENTICATED", "Authentication required.")
    return
  }

  try {
    await handleAuthenticatedApi(context, request, response, method, pathname)
  } catch (error) {
    if (error instanceof UiServiceError) {
      sendError(response, error.status, error.code, error.message, error.details)
      return
    }
    if (error instanceof RegistryCorruptError) {
      sendError(response, 500, "REGISTRY_CORRUPT", error.message)
      return
    }
    throw error
  }
}

async function handleAuthenticatedApi(
  context: HttpServerContext,
  request: IncomingMessage,
  response: ServerResponse,
  method: string,
  pathname: string,
): Promise<void> {
  if (pathname === STATUS_PATH) {
    if (method !== "GET") {
      response.setHeader("Allow", "GET")
      sendError(response, 405, "METHOD_NOT_ALLOWED", "Method not allowed.")
      return
    }
    const status = StatusResponseSchema.parse({
      project: { name: context.host.project.name, directory: context.host.project.directory },
      server: { version: context.host.version },
    })
    sendJson(response, 200, status)
    return
  }
  if (await handleWorkflowApi(context, request, response, method, pathname)) return
  if (await handleWorkItemsApi({
    configEdits: context.configEdits,
    readBody,
    sendJson,
    sendError,
    methodNotAllowed,
    mapConfigScopeError,
  }, request, response, method, pathname)) return
  if (await handleRehearsalApi({
    configEdits: context.configEdits,
    readBody,
    sendJson,
    sendError,
    methodNotAllowed,
    mapConfigScopeError,
  }, request, response, method, pathname)) return
  if (await handleConfigApi(context, request, response, method, pathname)) return
  if (await handleRepositoriesApi(context, request, response, method, pathname)) return
  if (await handleIntegrationApi(context, request, response, method, pathname)) return
  if (await handleDiscoveryApi(context, request, response, method, pathname)) return
  if (await handleDiagnosticsApi(context, request, response, method, pathname)) return
  if (await handleProjectsApi(context, request, response, method, pathname)) return
  if (await handleFoldersApi(context, request, response, method, pathname)) return
  sendError(response, 404, "NOT_FOUND", "Not found.")
}

type ConfigRoute = "read" | "preview" | "save"

interface ParsedConfigRoute {
  readonly id: string
  readonly repo: string | undefined
  readonly route: ConfigRoute
}

type ConfigRouteResult =
  | { kind: "not-config" }
  | { kind: "sent" }
  | { kind: "route"; route: ParsedConfigRoute }

function parseConfigRoute(pathname: string, url: URL, response: ServerResponse): ConfigRouteResult {
  const prefix = `${PROJECTS_PATH}/`
  if (!pathname.startsWith(prefix)) return { kind: "not-config" }
  const rest = pathname.slice(prefix.length)
  if (!/^[^/]+\/config(?:\/(?:preview|save))?$/.test(rest)) return { kind: "not-config" }
  const match = /^([^/]+)\/config(?:\/(preview|save))?$/.exec(rest)!
  const rawId = match[1]!
  let id: string
  try {
    id = decodeURIComponent(rawId)
  } catch {
    sendError(response, 400, "VALIDATION_ERROR", "Invalid project identifier.", [{ path: "id", message: "Invalid project identifier." }])
    return { kind: "sent" }
  }
  if (!ProjectIdSchema.safeParse(id).success) {
    sendError(response, 400, "VALIDATION_ERROR", "Invalid project identifier.", [{ path: "id", message: "Invalid project identifier." }])
    return { kind: "sent" }
  }
  for (const key of new Set(url.searchParams.keys())) {
    if (key !== "repo") {
      sendError(response, 400, "VALIDATION_ERROR", "Unsupported query parameter.", [{ path: key, message: "Unsupported query parameter." }])
      return { kind: "sent" }
    }
  }
  const repos = url.searchParams.getAll("repo")
  if (repos.length > 1) {
    sendError(response, 400, "VALIDATION_ERROR", "Invalid repository selector.", [{ path: "repo", message: "Specify one repository selector." }])
    return { kind: "sent" }
  }
  const repo = repos[0]
  if (repo !== undefined && repo.trim().length === 0) {
    sendError(response, 400, "VALIDATION_ERROR", "Invalid repository selector. Use a repository name, never a path.", [{ path: "repo", message: "Invalid repository selector. Use a repository name, never a path." }])
    return { kind: "sent" }
  }
  const route: ConfigRoute = match[2] === undefined ? "read" : match[2] as "preview" | "save"
  return { kind: "route", route: { id, repo, route } }
}

function mapConfigScopeError(outcome: { kind: "unknown-project" | "project-unavailable" | "unsafe-repository" | "unknown-repository"; message?: string }): never {
  switch (outcome.kind) {
    case "unknown-project":
      throw notFoundError("Project not found.")
    case "project-unavailable":
      throw notFoundError("Project is not available.")
    case "unsafe-repository":
      throw new UiServiceError(400, "VALIDATION_ERROR", outcome.message ?? "Invalid repository selector.", [{ path: "repo", message: outcome.message ?? "Invalid repository selector." }])
    case "unknown-repository":
      throw notFoundError("Repository not found.")
  }
}

function configInvalidError(issues: ReadonlyArray<{ source?: string; path?: string; message: string }>): UiServiceError {
  return new UiServiceError(CONFIG_INVALID_STATUS, "CONFIG_INVALID", "The configuration is invalid. Fix the reported settings and reload.", issues.map((issue) => ({
    path: issue.path ?? "config",
    message: issue.message,
  })))
}

interface ParsedWorkflowRoute {
  readonly id: string
  readonly repo: string | undefined
  readonly preview: boolean
}

function parseRepoSelector(url: URL, response: ServerResponse): { ok: true; repo: string | undefined } | { ok: false } {
  for (const key of new Set(url.searchParams.keys())) {
    if (key !== "repo") {
      sendError(response, 400, "VALIDATION_ERROR", "Unsupported query parameter.", [{ path: key, message: "Unsupported query parameter." }])
      return { ok: false }
    }
  }
  const repos = url.searchParams.getAll("repo")
  if (repos.length > 1) {
    sendError(response, 400, "VALIDATION_ERROR", "Invalid repository selector.", [{ path: "repo", message: "Specify one repository selector." }])
    return { ok: false }
  }
  const repo = repos[0]
  if (repo !== undefined && repo.trim().length === 0) {
    sendError(response, 400, "VALIDATION_ERROR", "Invalid repository selector. Use a repository name, never a path.", [{ path: "repo", message: "Invalid repository selector. Use a repository name, never a path." }])
    return { ok: false }
  }
  return { ok: true, repo }
}

function parseWorkflowRoute(pathname: string, url: URL, response: ServerResponse):
  | { kind: "not-workflow" }
  | { kind: "sent" }
  | { kind: "route"; route: ParsedWorkflowRoute } {
  const prefix = `${PROJECTS_PATH}/`
  if (!pathname.startsWith(prefix)) return { kind: "not-workflow" }
  const rest = pathname.slice(prefix.length)
  const match = /^([^/]+)\/workflow(?:\/(preview))?$/.exec(rest)
  if (!match) return { kind: "not-workflow" }
  let id: string
  try {
    id = decodeURIComponent(match[1]!)
  } catch {
    sendError(response, 400, "VALIDATION_ERROR", "Invalid project identifier.", [{ path: "id", message: "Invalid project identifier." }])
    return { kind: "sent" }
  }
  if (!ProjectIdSchema.safeParse(id).success) {
    sendError(response, 400, "VALIDATION_ERROR", "Invalid project identifier.", [{ path: "id", message: "Invalid project identifier." }])
    return { kind: "sent" }
  }
  const query = parseRepoSelector(url, response)
  if (!query.ok) return { kind: "sent" }
  return { kind: "route", route: { id, repo: query.repo, preview: match[2] === "preview" } }
}

/** `GET /api/projects/{projectId}/workflow` and `POST .../workflow/preview`: the model of the draft. */
async function handleWorkflowApi(
  context: HttpServerContext,
  request: IncomingMessage,
  response: ServerResponse,
  method: string,
  pathname: string,
): Promise<boolean> {
  const url = new URL(request.url ?? "/", "http://127.0.0.1")
  const parsed = parseWorkflowRoute(pathname, url, response)
  if (parsed.kind === "not-workflow") return false
  if (parsed.kind === "sent") return true
  const route = parsed.route
  const allow = route.preview ? "POST" : "GET"
  if (method !== allow) {
    methodNotAllowed(response, allow)
    return true
  }
  let body: ConfigPreviewRequest | undefined
  if (route.preview) {
    body = await readBody(request, response, ConfigPreviewRequestSchema)
    if (!body) return true
  }
  const outcome = await context.configEdits.workflow(route.id, route.repo, body)
  if (outcome.kind === "response") {
    sendJson(response, 200, WorkflowResponseSchema.parse(outcome.response))
    return true
  }
  if (outcome.kind === "request-invalid") {
    throw new UiServiceError(400, "VALIDATION_ERROR", outcome.message, [{ path: outcome.path, message: outcome.message }])
  }
  mapConfigScopeError(outcome)
}

/** Configuration read, preview and save endpoints share the same server-side project and repository resolution. */
async function handleConfigApi(
  context: HttpServerContext,
  request: IncomingMessage,
  response: ServerResponse,
  method: string,
  pathname: string,
): Promise<boolean> {
  const url = new URL(request.url ?? "/", "http://127.0.0.1")
  const parsed = parseConfigRoute(pathname, url, response)
  if (parsed.kind === "not-config") return false
  if (parsed.kind === "sent") return true
  if (parsed.route.route === "read") return handleConfigRead(context, response, method, parsed.route)
  if (parsed.route.route === "preview") return handleConfigPreview(context, request, response, method, parsed.route)
  return handleConfigSave(context, request, response, method, parsed.route)
}

async function handleConfigRead(context: HttpServerContext, response: ServerResponse, method: string, parsed: ParsedConfigRoute): Promise<boolean> {
  if (method !== "GET") {
    methodNotAllowed(response, "GET")
    return true
  }
  const outcome = await context.configs.read(parsed.id, parsed.repo)
  if (outcome.kind === "response") {
    sendJson(response, 200, ConfigResponseSchema.parse(outcome.response))
    return true
  }
  if (outcome.kind === "invalid") throw configInvalidError(outcome.issues)
  mapConfigScopeError(outcome)
}

async function handleConfigPreview(context: HttpServerContext, request: IncomingMessage, response: ServerResponse, method: string, parsed: ParsedConfigRoute): Promise<boolean> {
  if (method !== "POST") {
    methodNotAllowed(response, "POST")
    return true
  }
  const body = await readBody(request, response, ConfigPreviewRequestSchema)
  if (!body) return true
  const outcome = await context.configEdits.preview(parsed.id, parsed.repo, body)
  if (outcome.kind === "response") {
    sendJson(response, 200, ConfigPreviewResponseSchema.parse(outcome.response))
    return true
  }
  if (outcome.kind === "request-invalid") {
    throw new UiServiceError(400, "VALIDATION_ERROR", outcome.message, [{ path: outcome.path, message: outcome.message }])
  }
  mapConfigScopeError(outcome)
}

async function handleConfigSave(context: HttpServerContext, request: IncomingMessage, response: ServerResponse, method: string, parsed: ParsedConfigRoute): Promise<boolean> {
  if (method !== "POST") {
    methodNotAllowed(response, "POST")
    return true
  }
  const body = await readBody(request, response, ConfigSaveRequestSchema)
  if (!body) return true
  const outcome = await context.configEdits.save(parsed.id, parsed.repo, body)
  switch (outcome.kind) {
    case "response":
      sendJson(response, 200, ConfigSaveResponseSchema.parse(outcome.response))
      return true
    case "conflict":
      throw new UiServiceError(CONFIG_CONFLICT_STATUS, "CONFIG_CONFLICT", outcome.message, outcome.files.map((file) => ({ path: file, message: `${file} changed on disk.` })))
    case "invalid":
      throw configInvalidError(outcome.issues)
    case "unchanged":
      throw new UiServiceError(400, "VALIDATION_ERROR", "There are no file changes to save.", [{ path: "edits", message: "There are no file changes to save." }])
    case "request-invalid":
      throw new UiServiceError(400, "VALIDATION_ERROR", outcome.message, [{ path: outcome.path, message: outcome.message }])
    default:
      mapConfigScopeError(outcome)
  }
}

interface RepositoriesTarget {
  readonly rawId: string
  readonly preview: boolean
}

function repositoriesTarget(pathname: string): RepositoriesTarget | undefined {
  const prefix = `${PROJECTS_PATH}/`
  if (!pathname.startsWith(prefix)) return undefined
  const rest = pathname.slice(prefix.length)
  const preview = rest.endsWith("/repositories/preview")
  const suffix = preview ? "/repositories/preview" : "/repositories"
  if (!preview && !rest.endsWith("/repositories")) return undefined
  const rawId = rest.slice(0, -suffix.length)
  if (rawId.length === 0 || rawId.includes("/")) return undefined
  return { rawId, preview }
}

/** `GET /api/projects/{projectId}/repositories` and `POST /api/projects/{projectId}/repositories/preview`. */
async function handleRepositoriesApi(
  context: HttpServerContext,
  request: IncomingMessage,
  response: ServerResponse,
  method: string,
  pathname: string,
): Promise<boolean> {
  const target = repositoriesTarget(pathname)
  if (!target) return false
  const allow = target.preview ? "POST" : "GET"
  if (method !== allow) {
    methodNotAllowed(response, allow)
    return true
  }
  const id = decodedProjectId(target.rawId, response)
  if (id === undefined) return true
  const url = new URL(request.url ?? "/", "http://127.0.0.1")
  const query = parseRepoSelector(url, response)
  if (!query.ok) return true
  if (!target.preview) {
    const outcome = await context.repositories.list(id, query.repo)
    if (outcome.kind === "response") {
      sendJson(response, 200, RepositoriesResponseSchema.parse(outcome.response))
      return true
    }
    if (outcome.kind === "invalid") throw configInvalidError(outcome.issues)
    mapConfigScopeError(outcome)
  }
  const body = await readBody(request, response, ConfigPreviewRequestSchema)
  if (!body) return true
  const outcome = await context.repositories.preview(id, query.repo, body)
  if (outcome.kind === "response") {
    sendJson(response, 200, RepositoriesResponseSchema.parse(outcome.response))
    return true
  }
  if (outcome.kind === "request-invalid") {
    throw new UiServiceError(400, "VALIDATION_ERROR", outcome.message, [{ path: outcome.path, message: outcome.message }])
  }
  if (outcome.kind === "invalid") throw configInvalidError(outcome.issues)
  mapConfigScopeError(outcome)
}

interface DiscoveryTarget {
  readonly rawId: string
  readonly refresh: boolean
}

function discoveryTarget(pathname: string): DiscoveryTarget | undefined {
  const prefix = `${PROJECTS_PATH}/`
  if (!pathname.startsWith(prefix)) return undefined
  const rest = pathname.slice(prefix.length)
  const refresh = rest.endsWith("/discovery/refresh")
  const suffix = refresh ? "/discovery/refresh" : "/discovery"
  if (!refresh && !rest.endsWith("/discovery")) return undefined
  const rawId = rest.slice(0, -suffix.length)
  if (rawId.length === 0 || rawId.includes("/")) return undefined
  return { rawId, refresh }
}

function decodedProjectId(rawId: string, response: ServerResponse): string | undefined {
  let id: string
  try {
    id = decodeURIComponent(rawId)
  } catch {
    sendError(response, 400, "VALIDATION_ERROR", "Invalid project identifier.", [{ path: "id", message: "Invalid project identifier." }])
    return undefined
  }
  if (!ProjectIdSchema.safeParse(id).success) {
    sendError(response, 400, "VALIDATION_ERROR", "Invalid project identifier.", [{ path: "id", message: "Invalid project identifier." }])
    return undefined
  }
  return id
}

function rejectUnsupportedQuery(request: IncomingMessage, response: ServerResponse): boolean {
  const url = new URL(request.url ?? "/", "http://127.0.0.1")
  const keys = [...new Set(url.searchParams.keys())]
  if (keys.length === 0) return false
  const key = keys[0]!
  sendError(response, 400, "VALIDATION_ERROR", "Unsupported query parameter.", [{ path: key, message: "Unsupported query parameter." }])
  return true
}

async function rejectRefreshBody(request: IncomingMessage, response: ServerResponse): Promise<boolean> {
  if (!hasRequestBody(request)) return false
  const raw = await readJsonBody(request)
  if (!raw.ok) {
    sendError(response, 400, "VALIDATION_ERROR", raw.message, raw.details)
    return true
  }
  sendError(response, 400, "VALIDATION_ERROR", "This endpoint takes no request body.", [{ path: "body", message: "Unexpected request body." }])
  return true
}

interface IntegrationTarget {
  readonly rawId: string
  readonly action: "catalog" | "test"
}

function integrationTarget(pathname: string): IntegrationTarget | undefined {
  const prefix = `${PROJECTS_PATH}/`
  if (!pathname.startsWith(prefix)) return undefined
  const rest = pathname.slice(prefix.length)
  for (const action of ["catalog", "test"] as const) {
    const suffix = `/integrations/${action}`
    if (!rest.endsWith(suffix)) continue
    const rawId = rest.slice(0, -suffix.length)
    if (rawId.length > 0 && !rawId.includes("/")) return { rawId, action }
  }
  return undefined
}

/** `GET /api/projects/{projectId}/integrations/catalog` and `POST /api/projects/{projectId}/integrations/test`. */
async function handleIntegrationApi(
  context: HttpServerContext,
  request: IncomingMessage,
  response: ServerResponse,
  method: string,
  pathname: string,
): Promise<boolean> {
  const target = integrationTarget(pathname)
  if (!target) return false
  const allow = target.action === "catalog" ? "GET" : "POST"
  if (method !== allow) {
    methodNotAllowed(response, allow)
    return true
  }
  const id = decodedProjectId(target.rawId, response)
  if (id === undefined) return true
  if (rejectUnsupportedQuery(request, response)) return true
  if (target.action === "catalog") {
    const outcome = await context.integrations.catalog(id)
    switch (outcome.kind) {
      case "catalog":
        sendJson(response, 200, IntegrationCatalogSchema.parse(outcome.catalog))
        return true
      case "unknown-project":
        throw notFoundError("Project not found.")
      case "project-unavailable":
        throw notFoundError("Project is not available.")
    }
  }
  const body = await readBody(request, response, ConnectionTestRequestSchema)
  if (!body) return true
  const outcome = await context.integrations.testConnection(id, body, context.host)
  switch (outcome.kind) {
    case "result":
      sendJson(response, 200, ConnectionTestResultSchema.parse(outcome.result))
      return true
    case "request-invalid":
      throw new UiServiceError(400, "VALIDATION_ERROR", outcome.message, [{ path: outcome.path, message: outcome.message }])
    case "unknown-project":
      throw notFoundError("Project not found.")
    case "project-unavailable":
      throw notFoundError("Project is not available.")
  }
}

/** `GET /api/projects/{projectId}/discovery` and `POST /api/projects/{projectId}/discovery/refresh`. */
async function handleDiscoveryApi(
  context: HttpServerContext,
  request: IncomingMessage,
  response: ServerResponse,
  method: string,
  pathname: string,
): Promise<boolean> {
  const target = discoveryTarget(pathname)
  if (!target) return false
  const allow = target.refresh ? "POST" : "GET"
  if (method !== allow) {
    methodNotAllowed(response, allow)
    return true
  }
  const id = decodedProjectId(target.rawId, response)
  if (id === undefined) return true
  if (rejectUnsupportedQuery(request, response)) return true
  if (target.refresh && await rejectRefreshBody(request, response)) return true
  const outcome = await context.discoveries.discover(id, context.host)
  switch (outcome.kind) {
    case "snapshot":
      sendJson(response, 200, DiscoverySnapshotSchema.parse(outcome.snapshot))
      return true
    case "unknown-project":
      throw notFoundError("Project not found.")
    case "project-unavailable":
      throw notFoundError("Project is not available.")
  }
}

interface DiagnosticsTarget {
  readonly rawId: string
  readonly refresh: boolean
}

function diagnosticsTarget(pathname: string): DiagnosticsTarget | undefined {
  const prefix = `${PROJECTS_PATH}/`
  if (!pathname.startsWith(prefix)) return undefined
  const rest = pathname.slice(prefix.length)
  const refresh = rest.endsWith("/diagnostics/refresh")
  if (!refresh && !rest.endsWith("/diagnostics")) return undefined
  const suffix = refresh ? "/diagnostics/refresh" : "/diagnostics"
  const rawId = rest.slice(0, -suffix.length)
  if (rawId.length === 0 || rawId.includes("/")) return undefined
  return { rawId, refresh }
}

/** `GET /api/projects/{projectId}/diagnostics` and `POST /api/projects/{projectId}/diagnostics/refresh`. */
async function handleDiagnosticsApi(
  context: HttpServerContext,
  request: IncomingMessage,
  response: ServerResponse,
  method: string,
  pathname: string,
): Promise<boolean> {
  const target = diagnosticsTarget(pathname)
  if (!target) return false
  const allow = target.refresh ? "POST" : "GET"
  if (method !== allow) {
    methodNotAllowed(response, allow)
    return true
  }
  const id = decodedProjectId(target.rawId, response)
  if (id === undefined) return true
  if (rejectUnsupportedQuery(request, response)) return true
  if (target.refresh && await rejectRefreshBody(request, response)) return true
  const outcome = await context.diagnostics.diagnose(id, context.host)
  switch (outcome.kind) {
    case "report":
      sendJson(response, 200, DiagnosticsReportSchema.parse(outcome.report))
      return true
    case "unknown-project":
      throw notFoundError("Project not found.")
    case "project-unavailable":
      throw notFoundError("Project is not available.")
  }
}

function hasRequestBody(request: IncomingMessage): boolean {
  const length = request.headers["content-length"]
  if (typeof length === "string" && length.trim() !== "" && length.trim() !== "0") return true
  return request.headers["transfer-encoding"] !== undefined
}

async function handleProjectsApi(
  context: HttpServerContext,
  request: IncomingMessage,
  response: ServerResponse,
  method: string,
  pathname: string,
): Promise<boolean> {
  if (pathname === PROJECTS_PATH) return handleProjectsCollection(context, request, response, method)
  if (pathname === ACTIVE_PROJECT_PATH) return handleActiveProject(context, request, response, method)
  if (pathname === INSPECT_PROJECT_PATH) return handleInspectProject(context, request, response, method)
  if (pathname.startsWith(`${PROJECTS_PATH}/`)) return handleRemoveProject(context, request, response, method, pathname)
  return false
}

async function handleProjectsCollection(
  context: HttpServerContext,
  request: IncomingMessage,
  response: ServerResponse,
  method: string,
): Promise<boolean> {
  if (method === "GET") {
    sendJson(response, 200, ProjectsResponseSchema.parse(await context.projects.list()))
    return true
  }
  if (method === "POST") {
    const body = await readBody(request, response, FolderTargetRequestSchema)
    if (!body) return true
    const result = await context.projects.add(body)
    sendJson(response, result.created ? 201 : 200, AddProjectResponseSchema.parse(result))
    return true
  }
  methodNotAllowed(response, "GET, POST")
  return true
}

async function handleActiveProject(
  context: HttpServerContext,
  request: IncomingMessage,
  response: ServerResponse,
  method: string,
): Promise<boolean> {
  if (method === "GET") {
    const active = await context.projects.active()
    sendJson(response, 200, ActiveProjectResponseSchema.parse({ active }))
    return true
  }
  if (method === "PUT" || method === "POST") {
    const body = await readBody(request, response, SetActiveProjectRequestSchema)
    if (!body) return true
    const active = await context.projects.select(body.id)
    sendJson(response, 200, ActiveProjectResponseSchema.parse({ active }))
    return true
  }
  methodNotAllowed(response, "GET, PUT")
  return true
}

async function handleInspectProject(
  context: HttpServerContext,
  request: IncomingMessage,
  response: ServerResponse,
  method: string,
): Promise<boolean> {
  if (method !== "POST") {
    methodNotAllowed(response, "POST")
    return true
  }
  const body = await readBody(request, response, FolderTargetRequestSchema)
  if (!body) return true
  const inspection = context.projects.inspect(body)
  sendJson(response, 200, InspectProjectResponseSchema.parse({ inspection }))
  return true
}

async function handleRemoveProject(
  context: HttpServerContext,
  request: IncomingMessage,
  response: ServerResponse,
  method: string,
  pathname: string,
): Promise<boolean> {
  if (method !== "DELETE") {
    methodNotAllowed(response, "DELETE")
    return true
  }
  const rawId = pathname.slice(PROJECTS_PATH.length + 1)
  let id: string
  try {
    id = decodeURIComponent(rawId)
  } catch {
    sendError(response, 400, "VALIDATION_ERROR", "Invalid project identifier.", [{ path: "id", message: "Invalid project identifier." }])
    return true
  }
  const result = await context.projects.remove(id)
  sendJson(response, 200, RemoveProjectResponseSchema.parse(result))
  return true
}

async function handleFoldersApi(
  context: HttpServerContext,
  request: IncomingMessage,
  response: ServerResponse,
  method: string,
  pathname: string,
): Promise<boolean> {
  if (pathname === FOLDERS_BROWSE_PATH) {
    if (method !== "GET") {
      methodNotAllowed(response, "GET")
      return true
    }
    const url = new URL(request.url ?? "/", "http://127.0.0.1")
    const ids = url.searchParams.getAll("id")
    if (ids.length > 1) {
      sendError(response, 400, "VALIDATION_ERROR", "Invalid folder identifier.", [{ path: "id", message: "Invalid folder identifier." }])
      return true
    }
    sendJson(response, 200, BrowseResponseSchema.parse(context.folders.browse(ids[0])))
    return true
  }
  if (pathname === FOLDERS_SUGGESTIONS_PATH) {
    if (method !== "POST") {
      methodNotAllowed(response, "POST")
      return true
    }
    const body = await readBody(request, response, SuggestionsRequestSchema)
    if (!body) return true
    const suggestions = context.projects.suggestions(body.path)
    sendJson(response, 200, SuggestionsResponseSchema.parse({ suggestions }))
    return true
  }
  return false
}

interface BodySchema<T> {
  safeParse(value: unknown): { success: true; data: T } | { success: false; error: ZodError }
}

async function readBody<T>(
  request: IncomingMessage,
  response: ServerResponse,
  schema: BodySchema<T>,
): Promise<T | undefined> {
  const raw = await readJsonBody(request)
  if (!raw.ok) {
    sendError(response, 400, "VALIDATION_ERROR", raw.message, raw.details)
    return undefined
  }
  const parsed = schema.safeParse(raw.value)
  if (!parsed.success) {
    sendError(response, 400, "VALIDATION_ERROR", "Invalid request body.", validationDetails(parsed.error))
    return undefined
  }
  return parsed.data
}

function methodNotAllowed(response: ServerResponse, allow: string): void {
  response.setHeader("Allow", allow)
  sendError(response, 405, "METHOD_NOT_ALLOWED", "Method not allowed.")
}

async function handleStatic(
  context: HttpServerContext,
  request: IncomingMessage,
  response: ServerResponse,
  method: string,
  pathname: string,
): Promise<void> {
  if (method !== "GET" && method !== "HEAD") {
    response.setHeader("Allow", "GET, HEAD")
    sendError(response, 405, "METHOD_NOT_ALLOWED", "Method not allowed.")
    return
  }
  const resolution = await resolveAsset(context.assetRoot, pathname)
  if (resolution.kind === "forbidden") {
    sendError(response, 403, "FORBIDDEN", "Invalid path.")
    return
  }
  if (resolution.kind === "not-found") {
    sendError(response, 404, "NOT_FOUND", "Not found.")
    return
  }
  const body = await readAsset(resolution)
  response.statusCode = 200
  response.setHeader("Content-Type", resolution.contentType)
  response.setHeader("Content-Length", String(body.byteLength))
  response.setHeader("Cache-Control", "no-cache")
  if (method === "HEAD") {
    response.end()
    return
  }
  response.end(body)
}

function applySecurityHeaders(response: ServerResponse): void {
  response.setHeader("Content-Security-Policy", CONTENT_SECURITY_POLICY)
  response.setHeader("X-Frame-Options", "DENY")
  response.setHeader("X-Content-Type-Options", "nosniff")
  response.setHeader("Referrer-Policy", "no-referrer")
}

type BodyResult =
  | { ok: true; value: unknown }
  | { ok: false; message: string; details?: ErrorDetail[] }

async function readJsonBody(request: IncomingMessage): Promise<BodyResult> {
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of request) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    size += buffer.byteLength
    if (size > MAX_BODY_BYTES) {
      return { ok: false, message: "Request body is too large.", details: [{ path: "body", message: "Request body is too large." }] }
    }
    chunks.push(buffer)
  }
  const text = Buffer.concat(chunks).toString("utf8")
  try {
    return { ok: true, value: JSON.parse(text) as unknown }
  } catch {
    return { ok: false, message: "Invalid JSON body.", details: [{ path: "body", message: "Invalid JSON." }] }
  }
}

function validationDetails(error: ZodError): ErrorDetail[] {
  return error.issues.flatMap((issue) => {
    const keys = (issue as { keys?: unknown }).keys
    if (issue.code === "unrecognized_keys" && Array.isArray(keys) && keys.length > 0) {
      return keys.map((key) => ErrorDetailSchema.parse({ path: String(key), message: "Unrecognized key." }))
    }
    return [ErrorDetailSchema.parse({
      path: issue.path.map((part) => String(part)).join("."),
      message: issue.message,
    })]
  })
}

/** Detects traversal in the raw request path before the WHATWG URL parser normalizes dot segments away. */
function hasUnsafePath(rawUrl: string): boolean {
  const rawPath = rawUrl.split(/[?#]/, 1)[0] ?? "/"
  let decoded: string
  try {
    decoded = decodeURIComponent(rawPath)
  } catch {
    return true
  }
  if (!decoded.startsWith("/") || decoded.includes("\0") || decoded.includes("\\")) return true
  return decoded.split("/").some((segment) => segment === "..")
}

function sessionCookie(header: string | undefined): string | undefined {
  if (!header) return undefined
  for (const part of header.split(";")) {
    const trimmed = part.trim()
    const index = trimmed.indexOf("=")
    if (index === -1) continue
    if (trimmed.slice(0, index) === SESSION_COOKIE) return trimmed.slice(index + 1)
  }
  return undefined
}

function sendJson(response: ServerResponse, status: number, body: unknown): void {
  const payload = Buffer.from(JSON.stringify(body), "utf8")
  response.statusCode = status
  response.setHeader("Content-Type", "application/json; charset=utf-8")
  response.setHeader("Content-Length", String(payload.byteLength))
  response.setHeader("Cache-Control", "no-store")
  response.end(payload)
}

function sendError(
  response: ServerResponse,
  status: number,
  code: ErrorCode,
  message: string,
  details?: ErrorDetail[],
): void {
  const mapped = (ERROR_CODES as Record<string, number>)[code]
  if (mapped !== undefined && mapped !== status) {
    status = mapped
  }
  sendJson(response, status, ErrorEnvelopeSchema.parse({ error: { code, message, ...(details && details.length > 0 ? { details } : {}) } }))
}
