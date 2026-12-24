import { describe, expect, it, vi } from "vitest"
import { ApiError, bootstrapSession, clearFragment, exchangeToken, fetchStatus, readBootstrapToken } from "./api.ts"

function response(body: unknown, status = 200): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
  } as Response
}

describe("UI bootstrap API", () => {
  it("reads the token only from the fragment and clears the fragment with replaceState", () => {
    expect(readBootstrapToken("#token=abc")).toBe("abc")
    expect(readBootstrapToken("")).toBeNull()
    expect(readBootstrapToken("#other=1")).toBeNull()
    window.history.replaceState(null, "", "/projects?x=1#token=abc")
    clearFragment()
    expect(window.location.pathname).toBe("/projects")
    expect(window.location.search).toBe("?x=1")
    expect(window.location.hash).toBe("")
  })

  it("removes the fragment before exchanging the token and then fetches the status", async () => {
    window.history.replaceState(null, "", "/#token=secret-token")
    const calls: Array<{ url: string; init?: RequestInit; hash: string }> = []
    const fetchImpl = vi.fn(async (url: string, init?: RequestInit) => {
      calls.push({ url, init, hash: window.location.hash })
      if (url === "/api/session") return response({ authenticated: true })
      return response({ project: { name: "demo", directory: "C:\\work\\demo" }, server: { version: "1.0.0" } })
    })

    const status = await bootstrapSession(fetchImpl)

    expect(status.project.name).toBe("demo")
    expect(calls.map((call) => call.url)).toEqual(["/api/session", "/api/status"])
    expect(calls[0]!.hash, "the fragment is gone before the exchange request").toBe("")
    expect(calls[0]!.init?.method).toBe("POST")
    expect(calls[0]!.init?.credentials).toBe("same-origin")
    expect(JSON.parse(String(calls[0]!.init?.body))).toEqual({ token: "secret-token" })
    expect(calls[1]!.init?.credentials).toBe("same-origin")
    expect(window.location.hash).toBe("")
    expect(window.location.href).not.toContain("secret-token")
  })

  it("uses an existing cookie session on reload when there is no fragment", async () => {
    const fetchImpl = vi.fn(async () => response({ project: { name: "demo", directory: "C:\\work\\demo" }, server: { version: "1.0.0" } }))
    await bootstrapSession(fetchImpl)
    expect(fetchImpl).toHaveBeenCalledTimes(1)
    expect(fetchImpl).toHaveBeenCalledWith("/api/status", expect.objectContaining({ method: "GET", credentials: "same-origin" }))
  })

  it("maps structured errors to ApiError and tolerates malformed responses", async () => {
    const unauthorized = vi.fn(async () => response({ error: { code: "UNAUTHENTICATED", message: "Authentication required." } }, 401))
    await expect(fetchStatus(unauthorized)).rejects.toMatchObject({ status: 401, code: "UNAUTHENTICATED", message: "Authentication required." })

    const malformed = vi.fn(async () => response({ nope: true }))
    await expect(fetchStatus(malformed)).rejects.toMatchObject({ code: "INVALID_RESPONSE" })

    const network = vi.fn(async () => {
      throw new TypeError("fetch failed")
    })
    await expect(exchangeToken("t", network)).rejects.toBeInstanceOf(ApiError)
  })
})
