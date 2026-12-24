import type { IncomingMessage, Server, ServerResponse } from "node:http"
import { createServer } from "node:http"
import type { ZodError } from "zod"
import {
  ErrorDetailSchema,
  ErrorEnvelopeSchema,
  ERROR_CODES,
  SESSION_COOKIE,
  STATUS_PATH,
  StatusResponseSchema,
  TOKEN_EXCHANGE_PATH,
  TokenExchangeRequestSchema,
  TokenExchangeResponseSchema,
  type ErrorCode,
  type ErrorDetail,
} from "../contracts/index.ts"
import type { AuthStore } from "./auth.ts"
import type { UiHost } from "./host.ts"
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

  sendError(response, 404, "NOT_FOUND", "Not found.")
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
  if (ERROR_CODES[code] !== status) {
    status = ERROR_CODES[code]
  }
  sendJson(response, status, ErrorEnvelopeSchema.parse({ error: { code, message, ...(details && details.length > 0 ? { details } : {}) } }))
}
