import type { IncomingMessage, ServerResponse } from "node:http"
import {
  PROJECTS_PATH,
  ProjectIdSchema,
  RehearsalCatalogRequestSchema,
  RehearsalCatalogResponseSchema,
  RehearsalSimulateRequestSchema,
  RehearsalSimulateResponseSchema,
  type ErrorCode,
  type ErrorDetail,
  type RehearsalCatalogRequest,
  type RehearsalSimulateRequest,
} from "../contracts/index.ts"
import type { ConfigEditService, ConfigScopeError } from "../../application/config-edit-service.ts"
import { UiServiceError } from "./errors.ts"

interface BodySchema<T> {
  safeParse(value: unknown): { success: true; data: T } | { success: false; error: unknown }
}

export interface RehearsalRouteDeps {
  readonly configEdits: ConfigEditService
  readBody<T>(request: IncomingMessage, response: ServerResponse, schema: BodySchema<T>): Promise<T | undefined>
  sendJson(response: ServerResponse, status: number, body: unknown): void
  sendError(response: ServerResponse, status: number, code: ErrorCode, message: string, details?: ErrorDetail[]): void
  methodNotAllowed(response: ServerResponse, allow: string): void
  mapConfigScopeError(outcome: ConfigScopeError): never
}

type RehearsalRoute = { kind: "not-rehearsal" } | { kind: "sent" } | { kind: "route"; id: string; repo: string | undefined; route: "catalog" | "simulate" }

function parseRehearsalRoute(pathname: string, url: URL, response: ServerResponse, sendError: RehearsalRouteDeps["sendError"]): RehearsalRoute {
  const prefix = `${PROJECTS_PATH}/`
  if (!pathname.startsWith(prefix)) return { kind: "not-rehearsal" }
  const rest = pathname.slice(prefix.length)
  const match = /^([^/]+)\/rehearsal\/(catalog|simulate)$/.exec(rest)
  if (!match) return { kind: "not-rehearsal" }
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
  return { kind: "route", id, repo, route: match[2] as "catalog" | "simulate" }
}

type RehearsalTarget = Extract<RehearsalRoute, { kind: "route" }>

async function handleSimulateRoute(deps: RehearsalRouteDeps, request: IncomingMessage, response: ServerResponse, method: string, target: RehearsalTarget): Promise<void> {
  if (method !== "POST") {
    deps.methodNotAllowed(response, "POST")
    return
  }
  const body = await deps.readBody<RehearsalSimulateRequest>(request, response, RehearsalSimulateRequestSchema)
  if (!body) return
  const outcome = await deps.configEdits.rehearsalSimulate(target.id, target.repo, body)
  if (outcome.kind === "response") {
    deps.sendJson(response, 200, RehearsalSimulateResponseSchema.parse(outcome.response))
    return
  }
  if (outcome.kind === "request-invalid") {
    throw new UiServiceError(400, "VALIDATION_ERROR", outcome.message, [{ path: outcome.path, message: outcome.message }])
  }
  deps.mapConfigScopeError(outcome)
}

async function handleCatalogRoute(deps: RehearsalRouteDeps, request: IncomingMessage, response: ServerResponse, method: string, target: RehearsalTarget): Promise<void> {
  let body: RehearsalCatalogRequest | undefined
  if (method === "POST") {
    body = await deps.readBody<RehearsalCatalogRequest>(request, response, RehearsalCatalogRequestSchema)
    if (!body) return
  } else if (method !== "GET") {
    deps.methodNotAllowed(response, "GET, POST")
    return
  }
  const outcome = await deps.configEdits.rehearsalCatalog(target.id, target.repo, body)
  if (outcome.kind === "response") {
    deps.sendJson(response, 200, RehearsalCatalogResponseSchema.parse(outcome.response))
    return
  }
  if (outcome.kind === "request-invalid") {
    throw new UiServiceError(400, "VALIDATION_ERROR", outcome.message, [{ path: outcome.path, message: outcome.message }])
  }
  deps.mapConfigScopeError(outcome)
}

/**
 * `GET|POST /api/projects/{id}/rehearsal/catalog` and `POST .../rehearsal/simulate`.
 * Authentication, Host/Origin checks and body limits are enforced by the shared HTTP server.
 */
export async function handleRehearsalApi(
  deps: RehearsalRouteDeps,
  request: IncomingMessage,
  response: ServerResponse,
  method: string,
  pathname: string,
): Promise<boolean> {
  const url = new URL(request.url ?? "/", "http://127.0.0.1")
  const parsed = parseRehearsalRoute(pathname, url, response, deps.sendError)
  if (parsed.kind !== "route") return parsed.kind === "sent"
  if (parsed.route === "simulate") await handleSimulateRoute(deps, request, response, method, parsed)
  else await handleCatalogRoute(deps, request, response, method, parsed)
  return true
}
