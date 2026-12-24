import type { StaleReason } from "../../src/ui/contracts/index.ts"
import { ApiError } from "./api.ts"

/** A safe user-facing message: structured server errors keep their message, anything else gets fallback. */
export function errorMessage(error: unknown, fallback: string): string {
  if (error instanceof ApiError) return error.message
  return fallback
}

export function staleReasonMessage(reason: StaleReason): string {
  switch (reason) {
    case "missing":
      return "The active project folder no longer exists."
    case "not-a-directory":
      return "The active project path is no longer a directory."
    case "not-a-repository":
      return "The active project folder no longer contains a Git repository."
    case "unreadable":
      return "The active project folder cannot be read."
    case "path-changed":
      return "The active project folder changed on disk."
  }
}
