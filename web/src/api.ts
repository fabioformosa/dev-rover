import {
  ErrorEnvelopeSchema,
  STATUS_PATH,
  StatusResponseSchema,
  TOKEN_EXCHANGE_PATH,
  TokenExchangeResponseSchema,
  type StatusResponse,
} from "../../src/ui/contracts/index.ts"

/** A structured error returned by the local server. */
export class ApiError extends Error {
  readonly status: number
  readonly code: string

  constructor(status: number, code: string, message: string) {
    super(message)
    this.name = "ApiError"
    this.status = status
    this.code = code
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
    return new ApiError(response.status, parsed.data.error.code, parsed.data.error.message)
  }
  return new ApiError(response.status, "HTTP_ERROR", `The local server answered ${response.status}.`)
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
    throw new ApiError(response.status, "INVALID_RESPONSE", "The local server sent an unexpected response.")
  }
  if (!TokenExchangeResponseSchema.safeParse(body).success) {
    throw new ApiError(response.status, "INVALID_RESPONSE", "The local server sent an unexpected response.")
  }
}

/** Fetches the active project and server version with the session cookie. */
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
    throw new ApiError(response.status, "INVALID_RESPONSE", "The local server sent an unexpected response.")
  }
  const parsed = StatusResponseSchema.safeParse(body)
  if (!parsed.success) {
    throw new ApiError(response.status, "INVALID_RESPONSE", "The local server sent an unexpected response.")
  }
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
