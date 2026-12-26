import type { IncomingMessage, ServerResponse } from "node:http"
import {
  CONFIG_CONFLICT_STATUS,
  ConfigPreviewRequestSchema,
  PROJECTS_PATH,
  ProjectIdSchema,
  TemplateInventorySchema,
  TemplateOverrideRequestSchema,
  TemplateOverrideResponseSchema,
  TemplatePreviewRequestSchema,
  TemplatePreviewSchema,
  TemplateRemoveRequestSchema,
  TemplateRemoveResponseSchema,
  TemplateResetRequestSchema,
  TemplateResetResponseSchema,
  WorkItemsLifecycleResponseSchema,
  type ConfigPreviewRequest,
  type ErrorCode,
  type ErrorDetail,
  type TemplateOverrideRequest,
  type TemplateRemoveRequest,
  type TemplateResetRequest,
} from "../contracts/index.ts"
import type { ConfigEditService, ConfigScopeError } from "../../application/config-edit-service.ts"
import { UiServiceError } from "./errors.ts"

interface BodySchema<T> {
  safeParse(value: unknown): { success: true; data: T } | { success: false; error: unknown }
}

export interface WorkItemsRouteDeps {
  readonly configEdits: ConfigEditService
  readBody<T>(request: IncomingMessage, response: ServerResponse, schema: BodySchema<T>): Promise<T | undefined>
  sendJson(response: ServerResponse, status: number, body: unknown): void
  sendError(response: ServerResponse, status: number, code: ErrorCode, message: string, details?: ErrorDetail[]): void
  methodNotAllowed(response: ServerResponse, allow: string): void
  mapConfigScopeError(outcome: ConfigScopeError): never
}

type WorkItemsRoute =
  | { kind: "not-work-items" }
  | { kind: "sent" }
  | {
    kind: "route"
    id: string
    repo: string | undefined
    action: "lifecycle" | "lifecycle-preview" | "templates" | "templates-preview" | "override" | "reset" | "remove"
  }

function validateRepoQuery(url: URL, response: ServerResponse, sendError: WorkItemsRouteDeps["sendError"]): { ok: true; repo: string | undefined } | { ok: false } {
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

const ACTION_BY_SUB: Record<"lifecycle" | "templates", Record<string, Extract<WorkItemsRoute, { kind: "route" }>["action"]>> = {
  lifecycle: { "": "lifecycle", preview: "lifecycle-preview" },
  templates: { "": "templates", preview: "templates-preview", override: "override", reset: "reset", remove: "remove" },
}

function parseRoute(pathname: string, url: URL, response: ServerResponse, sendError: WorkItemsRouteDeps["sendError"]): WorkItemsRoute {
  const prefix = `${PROJECTS_PATH}/`
  if (!pathname.startsWith(prefix)) return { kind: "not-work-items" }
  const match = /^([^/]+)\/work-items\/(lifecycle|templates)(?:\/(preview|override|reset|remove))?$/.exec(pathname.slice(prefix.length))
  if (!match) return { kind: "not-work-items" }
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
  const query = validateRepoQuery(url, response, sendError)
  if (!query.ok) return { kind: "sent" }
  const resource = match[2] as "lifecycle" | "templates"
  const action = ACTION_BY_SUB[resource][match[3] ?? ""]
  if (!action) return { kind: "not-work-items" }
  return { kind: "route", id, repo: query.repo, action }
}

function throwMapping(deps: WorkItemsRouteDeps, outcome: { kind: "request-invalid"; message: string; path: string } | { kind: "conflict"; files: string[]; message: string } | ConfigScopeError): never {
  if (outcome.kind === "request-invalid") {
    throw new UiServiceError(400, "VALIDATION_ERROR", outcome.message, [{ path: outcome.path, message: outcome.message }])
  }
  if (outcome.kind === "conflict") {
    throw new UiServiceError(CONFIG_CONFLICT_STATUS, "CONFIG_CONFLICT", outcome.message, outcome.files.map((file) => ({ path: file, message: `${file} already exists.` })))
  }
  deps.mapConfigScopeError(outcome)
}

async function handleLifecycle(deps: WorkItemsRouteDeps, request: IncomingMessage, response: ServerResponse, method: string, route: Extract<WorkItemsRoute, { kind: "route" }>): Promise<void> {
  let body: ConfigPreviewRequest | undefined
  if (route.action === "lifecycle-preview") {
    if (method !== "POST") {
      deps.methodNotAllowed(response, "POST")
      return
    }
    body = await deps.readBody<ConfigPreviewRequest>(request, response, ConfigPreviewRequestSchema)
    if (!body) return
  } else if (method !== "GET") {
    deps.methodNotAllowed(response, "GET")
    return
  }
  const outcome = await deps.configEdits.workItemsLifecycle(route.id, route.repo, body)
  if (outcome.kind === "response") {
    deps.sendJson(response, 200, WorkItemsLifecycleResponseSchema.parse(outcome.response))
    return
  }
  throwMapping(deps, outcome)
}

async function handleTemplatePreview(deps: WorkItemsRouteDeps, request: IncomingMessage, response: ServerResponse, method: string, route: Extract<WorkItemsRoute, { kind: "route" }>): Promise<void> {
  if (method !== "POST") {
    deps.methodNotAllowed(response, "POST")
    return
  }
  const body = await deps.readBody(request, response, TemplatePreviewRequestSchema)
  if (!body) return
  const outcome = await deps.configEdits.templatePreview(route.id, route.repo, body)
  if (outcome.kind === "response") {
    deps.sendJson(response, 200, TemplatePreviewSchema.parse(outcome.response))
    return
  }
  throwMapping(deps, outcome)
}

async function handleTemplateAction(
  deps: WorkItemsRouteDeps,
  request: IncomingMessage,
  response: ServerResponse,
  method: string,
  route: Extract<WorkItemsRoute, { kind: "route" }>,
): Promise<void> {
  if (method !== "POST") {
    deps.methodNotAllowed(response, "POST")
    return
  }
  if (route.action === "override") {
    const body = await deps.readBody<TemplateOverrideRequest>(request, response, TemplateOverrideRequestSchema)
    if (!body) return
    const outcome = await deps.configEdits.overrideTemplate(route.id, route.repo, body)
    if (outcome.kind === "response") {
      deps.sendJson(response, 200, TemplateOverrideResponseSchema.parse(outcome.response))
      return
    }
    throwMapping(deps, outcome)
    return
  }
  if (route.action === "reset") {
    const body = await deps.readBody<TemplateResetRequest>(request, response, TemplateResetRequestSchema)
    if (!body) return
    const outcome = await deps.configEdits.resetTemplate(route.id, route.repo, body)
    if (outcome.kind === "response") {
      deps.sendJson(response, 200, TemplateResetResponseSchema.parse(outcome.response))
      return
    }
    throwMapping(deps, outcome)
    return
  }
  const body = await deps.readBody<TemplateRemoveRequest>(request, response, TemplateRemoveRequestSchema)
  if (!body) return
  const outcome = await deps.configEdits.removeTemplate(route.id, route.repo, body)
  if (outcome.kind === "response") {
    deps.sendJson(response, 200, TemplateRemoveResponseSchema.parse(outcome.response))
    return
  }
  throwMapping(deps, outcome)
}

async function handleTemplates(deps: WorkItemsRouteDeps, request: IncomingMessage, response: ServerResponse, method: string, route: Extract<WorkItemsRoute, { kind: "route" }>): Promise<void> {
  let body: ConfigPreviewRequest | undefined
  if (method === "POST") {
    body = await deps.readBody<ConfigPreviewRequest>(request, response, ConfigPreviewRequestSchema)
    if (!body) return
  } else if (method !== "GET") {
    deps.methodNotAllowed(response, "GET, POST")
    return
  }
  const outcome = await deps.configEdits.templatesInventory(route.id, route.repo, body)
  if (outcome.kind === "response") {
    deps.sendJson(response, 200, TemplateInventorySchema.parse(outcome.response))
    return
  }
  throwMapping(deps, outcome)
}

/**
 * Work items lifecycle and template endpoints. Authentication, Host/Origin checks and body limits are
 * enforced by the shared HTTP server.
 */
export async function handleWorkItemsApi(
  deps: WorkItemsRouteDeps,
  request: IncomingMessage,
  response: ServerResponse,
  method: string,
  pathname: string,
): Promise<boolean> {
  const url = new URL(request.url ?? "/", "http://127.0.0.1")
  const parsed = parseRoute(pathname, url, response, deps.sendError)
  if (parsed.kind === "not-work-items") return false
  if (parsed.kind === "sent") return true
  if (parsed.action === "lifecycle" || parsed.action === "lifecycle-preview") await handleLifecycle(deps, request, response, method, parsed)
  else if (parsed.action === "templates") await handleTemplates(deps, request, response, method, parsed)
  else if (parsed.action === "templates-preview") await handleTemplatePreview(deps, request, response, method, parsed)
  else await handleTemplateAction(deps, request, response, method, parsed)
  return true
}
