import { describe, expect, it, vi } from "vitest"
import {
  ApiError,
  addProject,
  bootstrapSession,
  browseFolders,
  clearFragment,
  exchangeToken,
  fetchActiveProject,
  fetchProjects,
  fetchStatus,
  inspectProject,
  readBootstrapToken,
  removeProject,
  selectActiveProject,
  suggestFolders,
} from "./api.ts"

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

describe("project and folder API client", () => {
  const entry = {
    id: "p_1",
    name: "alpha",
    path: "/home/u/dev/alpha",
    kind: "single",
    metadata: { repositoryCount: 1, maxDepth: 0, hasConfig: true },
  }
  const inspection = {
    canonicalPath: "/home/u/dev/alpha",
    name: "alpha",
    kind: "single",
    repositoryCount: 1,
    maxDepth: 0,
    hasConfig: true,
  }
  const active = { state: "usable", project: entry }

  it("reads projects and the active project with the session cookie", async () => {
    const fetchImpl = vi.fn(async (url: string) => {
      if (url === "/api/projects") return response({ projects: [entry], active })
      return response({ active })
    })
    expect(await fetchProjects(fetchImpl)).toEqual({ projects: [entry], active })
    expect(await fetchActiveProject(fetchImpl)).toEqual(active)
    expect(fetchImpl).toHaveBeenNthCalledWith(1, "/api/projects", expect.objectContaining({ method: "GET", credentials: "same-origin" }))
    expect(fetchImpl).toHaveBeenNthCalledWith(2, "/api/projects/active", expect.objectContaining({ method: "GET", credentials: "same-origin" }))
  })

  it("posts typed paths and picker identifiers for inspect, add, select, remove, browse and suggestions", async () => {
    const calls: Array<{ url: string; init?: RequestInit }> = []
    const fetchImpl = vi.fn(async (url: string, init?: RequestInit) => {
      calls.push({ url, init })
      if (url === "/api/projects/inspect") return response({ inspection })
      if (url === "/api/projects") return response({ project: entry, created: true }, 201)
      if (url === "/api/projects/active") return response({ active })
      if (url.startsWith("/api/projects/")) return response({ removedId: "p_1", active: { state: "none" } })
      if (url.startsWith("/api/folders/browse")) {
        return response({
          roots: [{ id: "d_home", label: "Home", kind: "home" }],
          current: { id: "d_home", name: "~", marker: null },
          crumbs: [{ id: "d_home", name: "~" }],
          entries: [{ id: "d_repo", name: "alpha", marker: "git", navigable: true }],
          suggestions: [],
        })
      }
      return response({ suggestions: [inspection] })
    })

    expect(await inspectProject({ path: "~/dev/alpha" }, fetchImpl)).toEqual(inspection)
    expect(await inspectProject({ folderId: "d_repo" }, fetchImpl)).toEqual(inspection)
    expect(await addProject({ folderId: "d_repo" }, fetchImpl)).toEqual({ project: entry, created: true })
    expect(await selectActiveProject("p_1", fetchImpl)).toEqual(active)
    expect(await removeProject("p_1", fetchImpl)).toEqual({ removedId: "p_1", active: { state: "none" } })
    expect(await removeProject("../escape", fetchImpl)).toMatchObject({ removedId: "p_1" })
    expect((await browseFolders(undefined, fetchImpl)).entries).toHaveLength(1)
    expect((await browseFolders("d_repo", fetchImpl)).current.id).toBe("d_home")
    expect(await suggestFolders("~/dev", fetchImpl)).toEqual({ suggestions: [inspection] })

    const byUrl = (url: string) => calls.find((call) => call.url === url)!
    expect(byUrl("/api/projects/inspect").init).toMatchObject({ method: "POST", credentials: "same-origin" })
    expect(JSON.parse(String(calls[0]!.init?.body))).toEqual({ path: "~/dev/alpha" })
    expect(JSON.parse(String(calls[1]!.init?.body))).toEqual({ folderId: "d_repo" })
    expect(byUrl("/api/projects/active").init).toMatchObject({ method: "PUT" })
    expect(JSON.parse(String(byUrl("/api/projects/active").init?.body))).toEqual({ id: "p_1" })
    expect(calls.find((call) => call.url === "/api/projects/p_1")?.init).toMatchObject({ method: "DELETE" })
    expect(calls.some((call) => call.url === "/api/projects/..%2Fescape" && call.init?.method === "DELETE")).toBe(true)
    expect(byUrl("/api/folders/browse?id=d_repo").init).toMatchObject({ method: "GET" })
    expect(JSON.parse(String(byUrl("/api/folders/suggestions").init?.body))).toEqual({ path: "~/dev" })
  })

  it("maps structured project errors and malformed responses to ApiError", async () => {
    const corrupt = vi.fn(async () => response({ error: { code: "REGISTRY_CORRUPT", message: "The projects registry is malformed." } }, 500))
    await expect(fetchProjects(corrupt)).rejects.toMatchObject({ status: 500, code: "REGISTRY_CORRUPT", message: "The projects registry is malformed." })
    const invalid = vi.fn(async () => response({ projects: "nope" }))
    await expect(fetchProjects(invalid)).rejects.toMatchObject({ code: "INVALID_RESPONSE" })
    const rejected = vi.fn(async () => response({ error: { code: "VALIDATION_ERROR", message: "Folder not found." } }, 400))
    await expect(addProject({ path: "~/missing" }, rejected)).rejects.toMatchObject({ status: 400, code: "VALIDATION_ERROR", message: "Folder not found." })
    const network = vi.fn(async () => {
      throw new TypeError("fetch failed")
    })
    await expect(browseFolders(undefined, network)).rejects.toMatchObject({ code: "NETWORK_ERROR" })
  })
})
