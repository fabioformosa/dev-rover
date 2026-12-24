import { z } from "zod"

/**
 * Shared transport contracts of the embedded dev-rover UI. The server and the React app both import
 * these schemas and the DTOs inferred from them; frontend code imports this module only, never the
 * server or any OpenCode module.
 */

export const SESSION_COOKIE = "dev_rover_ui_session"
export const TOKEN_EXCHANGE_PATH = "/api/session"
export const STATUS_PATH = "/api/status"

export const ERROR_CODES = {
  VALIDATION_ERROR: 400,
  UNAUTHENTICATED: 401,
  FORBIDDEN: 403,
  NOT_FOUND: 404,
  METHOD_NOT_ALLOWED: 405,
  INTERNAL_ERROR: 500,
} as const

export type ErrorCode = keyof typeof ERROR_CODES

export const ErrorCodeSchema = z.enum([
  "VALIDATION_ERROR",
  "UNAUTHENTICATED",
  "FORBIDDEN",
  "NOT_FOUND",
  "METHOD_NOT_ALLOWED",
  "INTERNAL_ERROR",
])

export const ErrorDetailSchema = z.object({
  path: z.string(),
  message: z.string(),
})

export const ErrorEnvelopeSchema = z.object({
  error: z.object({
    code: ErrorCodeSchema,
    message: z.string(),
    details: z.array(ErrorDetailSchema).optional(),
  }),
})

export type ErrorDetail = z.infer<typeof ErrorDetailSchema>
export type ErrorEnvelope = z.infer<typeof ErrorEnvelopeSchema>

/** Body of `POST /api/session`: the single-use bootstrap token taken from the URL fragment. */
export const TokenExchangeRequestSchema = z.object({
  token: z.string().min(1),
}).strict()

export type TokenExchangeRequest = z.infer<typeof TokenExchangeRequestSchema>

/** `POST /api/session` success: the session lives in the HttpOnly cookie the response sets. */
export const TokenExchangeResponseSchema = z.object({
  authenticated: z.literal(true),
})

export type TokenExchangeResponse = z.infer<typeof TokenExchangeResponseSchema>

/** `GET /api/status`: the host-resolved project and the installed server version. */
export const StatusResponseSchema = z.object({
  project: z.object({
    name: z.string().min(1),
    directory: z.string().min(1),
  }),
  server: z.object({
    version: z.string().min(1),
  }),
})

export type StatusResponse = z.infer<typeof StatusResponseSchema>
