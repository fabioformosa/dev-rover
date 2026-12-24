import type { ErrorCode, ErrorDetail } from "../contracts/index.ts"

/** A structured client-facing failure raised by the UI domain services. */
export class UiServiceError extends Error {
  readonly status: number
  readonly code: ErrorCode
  readonly details?: ErrorDetail[]

  constructor(status: number, code: ErrorCode, message: string, details?: ErrorDetail[]) {
    super(message)
    this.name = "UiServiceError"
    this.status = status
    this.code = code
    this.details = details
  }
}

export const REGISTRY_CORRUPT_MESSAGE = "The projects registry is malformed. Fix or remove projects.json before continuing."

/** The on-disk registry exists but cannot be parsed or does not match the registry schema. */
export class RegistryCorruptError extends Error {
  constructor() {
    super(REGISTRY_CORRUPT_MESSAGE)
    this.name = "RegistryCorruptError"
  }
}

export function validationError(message: string, path: string): UiServiceError {
  return new UiServiceError(400, "VALIDATION_ERROR", message, [{ path, message }])
}

export function notFoundError(message: string): UiServiceError {
  return new UiServiceError(404, "NOT_FOUND", message)
}

export function forbiddenError(message: string): UiServiceError {
  return new UiServiceError(403, "FORBIDDEN", message)
}
