import { act, render, screen, waitFor, within } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { describe, expect, it, vi } from "vitest"
import type { ActiveProjectState, DiscoverySnapshot, ProjectEntry } from "../../src/ui/contracts/index.ts"
import { App } from "./App.tsx"

const STATUS = {
  project: { name: "demo-project", directory: "C:\\work\\demo-project" },
  server: { version: "1.2.3" },
}

const PROJECT: ProjectEntry = {
  id: "p_single",
  name: "configured",
  path: "/home/u/configured",
  kind: "single",
  metadata: { repositoryCount: 1, maxDepth: 0, hasConfig: true },
}

function snapshot(overrides: Partial<DiscoverySnapshot> = {}): DiscoverySnapshot {
  return {
    generatedAt: "2026-12-24T10:00:00.000Z",
    sections: {
      mcp: {
        status: "ok",
        items: [
          {
            name: "tracker-mcp",
            title: "Tracker server",
            status: "connected",
            tools: ["get_issue", "move_issue"],
            requiredBy: [{ port: "tracker", server: "tracker-mcp" }],
          },
          {
            name: "ci-mcp",
            status: "auth_required",
            tools: [],
            requiredBy: [{ port: "ci", scope: "alpha", server: "ci-mcp" }],
            error: "401 Unauthorized",
          },
          {
            name: "forge-mcp",
            status: "failed",
            tools: ["get_pull"],
            error: "connection refused",
          },
        ],
      },
      skills: {
        status: "ok",
        items: [
          { id: "test-driven-development", name: "Test Driven Development", description: "Red, green, refactor.", installed: true, required: true, requiredBy: ["dev"] },
          { id: "fixture-release", name: "fixture-release", installed: false, required: true, requiredBy: ["release"] },
        ],
      },
      models: {
        status: "ok",
        items: [
          { providerID: "fake", name: "Fake Provider", models: [{ id: "fast", name: "Fake fast" }, { id: "alternate", name: "Fake alternate" }] },
        ],
        configured: [
          { layer: "default", ref: "fake/alternate", offered: true },
          { layer: "cruise", ref: "fake/missing", offered: false },
          { layer: "router", ref: "fake/fast", offered: true },
        ],
      },
      prerequisites: {
        status: "ok",
        items: [
          { id: "tracker.adapter", port: "tracker", status: "ok", message: "tracker: mcp: 2 tools found" },
          { id: "forge.adapter", port: "forge", status: "error", message: "MCP server \"forge-mcp\" lacks: get_diff", action: "Enable the required tools, then run doctor again." },
          { id: "skills.required", port: "skills", status: "warning", message: "missing skills: fixture-release", action: "Install the missing skills." },
        ],
      },
    },
    ...overrides,
  }
}

function response(body: unknown, status = 200): Response {
  const payload = JSON.stringify(body)
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => JSON.parse(payload) as unknown,
  } as Response
}

const EMPTY_CATALOG = { ports: [], problems: [] }

function emptyConfig() {
  return {
    status: "ok",
    context: { kind: "single", repository: { name: "configured", selected: true }, repositories: [{ name: "configured" }], repositoryPending: false },
    tabs: [],
    layers: [],
    properties: [],
    warnings: [],
    revisions: { project: null, hub: null, repo: null, gitignore: null },
  }
}

function baseFetch(discoveryHandler: (url: string, init?: RequestInit) => Promise<Response> | Response) {
  return vi.fn(async (url: string, init?: RequestInit) => {
    if (url === "/api/session") return response({ authenticated: true })
    if (url === "/api/status") return response(STATUS)
    if (url === "/api/projects") return response({ projects: [PROJECT], active: { state: "usable", project: PROJECT } })
    if (url === "/api/folders/suggestions") return response({ suggestions: [] })
    if (url === "/api/projects/p_single/integrations/catalog") return response(EMPTY_CATALOG)
    if (url === "/api/projects/p_single/config") return response(emptyConfig())
    if (url === "/api/projects/p_single/discovery" && (init?.method ?? "GET") === "GET") return discoveryHandler(url, init)
    if (url === "/api/projects/p_single/discovery/refresh" && init?.method === "POST") return discoveryHandler(url, init)
    return response({ error: { code: "NOT_FOUND", message: "Not found." } }, 404)
  })
}

async function openConnect(fetchImpl: ReturnType<typeof baseFetch>) {
  const user = userEvent.setup()
  render(<App fetchImpl={fetchImpl} />)
  const nav = await screen.findByRole("navigation", { name: "Main navigation" })
  await user.click(within(nav).getByRole("button", { name: "Connect" }))
  return user
}

const OTHER_PROJECT: ProjectEntry = {
  id: "p_other",
  name: "other-project",
  path: "/home/u/other-project",
  kind: "single",
  metadata: { repositoryCount: 1, maxDepth: 0, hasConfig: true },
}

function projectSnapshot(serverName: string, serverTitle: string, generatedAt = "2026-12-24T10:00:00.000Z"): DiscoverySnapshot {
  return snapshot({
    generatedAt,
    sections: {
      ...snapshot().sections,
      mcp: {
        status: "ok",
        items: [{ name: serverName, title: serverTitle, status: "connected", tools: [`${serverName}_tool`], requiredBy: [{ port: "tracker", server: serverName }] }],
      },
    },
  })
}

function twoProjectFetch(handleRefresh: (url: string, init?: RequestInit) => Promise<Response> | Response) {
  let active: ActiveProjectState = { state: "usable", project: PROJECT }
  const selectActive = (body: unknown): Response => {
    const id = (JSON.parse(String(body)) as { id: string }).id
    active = { state: "usable", project: id === OTHER_PROJECT.id ? OTHER_PROJECT : PROJECT }
    return response({ active })
  }
  const handleRefreshUrl = (url: string, init?: RequestInit): Response | Promise<Response> | undefined => {
    if (url === "/api/projects/p_single/discovery/refresh") return handleRefresh(url, init)
    if (url === "/api/projects/p_other/discovery/refresh") {
      return response(projectSnapshot("beta-mcp", "Beta server refreshed", "2026-12-24T10:20:00.000Z"))
    }
    return undefined
  }
  return vi.fn(async (url: string, init?: RequestInit) => {
    const method = (init?.method ?? "GET").toUpperCase()
    if (url === "/api/session") return response({ authenticated: true })
    if (url === "/api/status") return response(STATUS)
    if (url === "/api/projects" && method === "GET") return response({ projects: [PROJECT, OTHER_PROJECT], active })
    if (url === "/api/projects/active" && method === "PUT") return selectActive(init?.body)
    if (url === "/api/projects/p_single/discovery" && method === "GET") return response(projectSnapshot("alpha-mcp", "Alpha server"))
    if (url === "/api/projects/p_other/discovery" && method === "GET") return response(projectSnapshot("beta-mcp", "Beta server"))
    if (url === "/api/projects/p_single/integrations/catalog" || url === "/api/projects/p_other/integrations/catalog") return response(EMPTY_CATALOG)
    if (url === "/api/projects/p_single/config" || url === "/api/projects/p_other/config") return response(emptyConfig())
    if (method === "POST") {
      const handled = handleRefreshUrl(url, init)
      if (handled) return handled
    }
    return response({ error: { code: "NOT_FOUND", message: "Not found." } }, 404)
  })
}

async function switchProject(user: ReturnType<typeof userEvent.setup>, from: RegExp, to: RegExp) {
  const topbar = document.querySelector<HTMLElement>(".topbar")
  if (!topbar) throw new Error("topbar not rendered")
  await user.click(within(topbar).getByRole("button", { name: from }))
  await user.click(screen.getByRole("menuitemradio", { name: to }))
}

describe("Connect: Discovered in OpenCode panel", () => {
  it("shows a loading state and renders MCP servers, skills, models, configured references, prerequisites and guidance", async () => {
    let resolve!: (result: Response) => void
    const pending = new Promise<Response>((done) => { resolve = done })
    const fetchImpl = baseFetch(() => pending)
    await openConnect(fetchImpl)
    expect(await screen.findByText(/Discovering your OpenCode environment/)).toBeInTheDocument()
    expect(screen.getByRole("heading", { level: 2, name: "Discovered in OpenCode" })).toBeInTheDocument()
    expect(screen.getByRole("note")).toHaveTextContent(/Read-only discovery/)
    expect(screen.getByRole("note")).toHaveTextContent(/Integration editing/i)
    expect(screen.getByRole("note")).toHaveTextContent(/connection tests/i)

    resolve(response(snapshot()))
    expect(await screen.findByRole("heading", { level: 3, name: /MCP servers/ })).toBeInTheDocument()
    expect(screen.getByText(/Last refreshed:/)).toHaveTextContent("2026-12-24T10:00:00.000Z")
    expect(screen.getByText("2026-12-24T10:00:00.000Z")).toHaveAttribute("datetime", "2026-12-24T10:00:00.000Z")

    const mcp = screen.getByRole("heading", { level: 3, name: /MCP servers/ }).closest("section")!
    expect(within(mcp).getByText("Tracker server")).toBeInTheDocument()
    expect(within(mcp).getByText("Connected")).toBeInTheDocument()
    expect(within(mcp).getByText("get_issue")).toBeInTheDocument()
    expect(within(mcp).getByText("move_issue")).toBeInTheDocument()
    const trackerServer = within(mcp).getByText("Tracker server").closest("li")!
    expect(within(trackerServer).getByText(/Required by:/).parentElement).toHaveTextContent("Required by: tracker")
    const ci = within(mcp).getByText("ci-mcp").closest("li")!
    expect(within(ci).getByText("Sign-in required")).toBeInTheDocument()
    expect(within(ci).getByText(/Sign in to this MCP server in OpenCode/)).toBeInTheDocument()
    expect(within(ci).getByText("401 Unauthorized")).toBeInTheDocument()
    const forge = within(mcp).getByText("forge-mcp").closest("li")!
    expect(within(forge).getByText("Failed")).toBeInTheDocument()
    expect(within(forge).getByText("connection refused")).toBeInTheDocument()
    expect(within(forge).getByText(/Check this MCP server in OpenCode/)).toBeInTheDocument()

    const skills = screen.getByRole("heading", { level: 3, name: /Agent skills/ }).closest("section")!
    expect(within(skills).getByText("Test Driven Development")).toBeInTheDocument()
    expect(within(skills).getByText("Red, green, refactor.")).toBeInTheDocument()
    expect(within(skills).getByText("Installed")).toBeInTheDocument()
    const missingSkill = within(skills).getByText("fixture-release", { selector: "b" }).closest("li")!
    expect(within(missingSkill).getByText("Missing")).toBeInTheDocument()
    expect(within(missingSkill).getByText("Required")).toBeInTheDocument()
    expect(within(skills).getByText(/npx skills add addyosmani\/agent-skills/)).toBeInTheDocument()

    const models = screen.getByRole("heading", { level: 3, name: /Models/ }).closest("section")!
    expect(within(models).getByText("Fake Provider")).toBeInTheDocument()
    expect(within(models).getByText("Fake fast")).toBeInTheDocument()
    expect(within(models).getByText("Fake alternate")).toBeInTheDocument()
    expect(within(models).getByText("Configured references")).toBeInTheDocument()
    expect(within(models).getByText("fake/missing")).toBeInTheDocument()
    expect(within(models).getByText("Not offered")).toBeInTheDocument()
    expect(models.textContent).toMatch(/Configured models not offered/)
    expect(models.textContent).toMatch(/\/dev-rover setup/)
    expect(models.textContent).toMatch(/AI Models/)
    expect(models.textContent).toMatch(/manual/)

    const prerequisites = screen.getByRole("heading", { level: 3, name: /Prerequisites/ }).closest("section")!
    expect(within(prerequisites).queryByText("tracker.adapter")).not.toBeInTheDocument()
    expect(within(prerequisites).getByText("forge")).toBeInTheDocument()
    expect(within(prerequisites).getByText("Error")).toBeInTheDocument()
    expect(within(prerequisites).getByText(/lacks: get_diff/)).toBeInTheDocument()
    expect(within(prerequisites).getByText("Enable the required tools, then run doctor again.")).toBeInTheDocument()
    expect(within(prerequisites).getByText("Warning")).toBeInTheDocument()
    expect(within(prerequisites).getByText("Install the missing skills.")).toBeInTheDocument()

    const refresh = screen.getByRole("button", { name: "Refresh" })
    expect(refresh).toBeEnabled()
    expect(fetchImpl.mock.calls.some(([url]) => url === "/api/projects/p_single/discovery")).toBe(true)
  })

  it("calls POST refresh with in-flight disabled state and updates data and generatedAt", async () => {
    let refreshResolve!: (result: Response) => void
    const refreshPending = new Promise<Response>((done) => { refreshResolve = done })
    const fetchImpl = baseFetch((url) => {
      if (url.endsWith("/refresh")) return refreshPending
      return response(snapshot())
    })
    const user = await openConnect(fetchImpl)
    expect(await screen.findByText("Tracker server")).toBeInTheDocument()

    const refresh = screen.getByRole("button", { name: "Refresh" })
    await user.click(refresh)
    await waitFor(() => expect(screen.getByRole("button", { name: /Refreshing/ })).toBeDisabled())
    expect(screen.getByRole("button", { name: /Refreshing/ })).toHaveAttribute("aria-busy", "true")

    const updated = snapshot({
      generatedAt: "2026-12-24T10:05:00.000Z",
      sections: {
        ...snapshot().sections,
        mcp: {
          status: "ok",
          items: [{ name: "tracker-mcp", title: "Tracker server", status: "connected", tools: ["get_issue", "move_issue", "new_tool"], requiredBy: [{ port: "tracker", server: "tracker-mcp" }] }],
        },
      },
    })
    refreshResolve(response(updated))
    expect(await screen.findByText("new_tool")).toBeInTheDocument()
    expect(screen.getByText("2026-12-24T10:05:00.000Z")).toHaveAttribute("datetime", "2026-12-24T10:05:00.000Z")
    expect(screen.getByText(/Last refreshed:/)).toHaveTextContent("2026-12-24T10:05:00.000Z")
    expect(screen.getByRole("button", { name: "Refresh" })).toBeEnabled()
    const refreshCall = fetchImpl.mock.calls.find(([url]) => url === "/api/projects/p_single/discovery/refresh")
    expect(refreshCall?.[1]?.method).toBe("POST")
  })

  it("shows per-section unavailable and failed notices with guidance, and a request failure banner with retry", async () => {
    const unavailable = snapshot({
      sections: {
        mcp: { status: "unavailable", items: [], detail: "MCP servers discovery is not available in this host.", guidance: "Check the MCP servers in OpenCode (/mcps), then refresh discovery." },
        skills: { status: "failed", items: [], detail: "Installed skills discovery failed: host error.", guidance: "Check OpenCode's skills configuration, then refresh discovery." },
        models: snapshot().sections.models,
        prerequisites: snapshot().sections.prerequisites,
      },
    })
    const fetch1 = baseFetch(() => response(unavailable))
    await openConnect(fetch1)
    expect(await screen.findByText("MCP servers discovery is unavailable")).toBeInTheDocument()
    expect(screen.getByText("MCP servers discovery is not available in this host.")).toBeInTheDocument()
    expect(screen.getByText(/Check the MCP servers in OpenCode/)).toBeInTheDocument()
    expect(screen.getByText("Installed skills discovery failed")).toBeInTheDocument()
    expect(screen.getByText("Installed skills discovery failed: host error.")).toBeInTheDocument()
    expect(screen.getByText(/Check OpenCode's skills configuration/)).toBeInTheDocument()
    expect(screen.getByText("Fake Provider")).toBeInTheDocument()
  })

  it("shows a request-level error banner and recovers on retry", async () => {
    let attempts = 0
    const fetchImpl = baseFetch(() => {
      attempts++
      if (attempts === 1) {
        return response({ error: { code: "INTERNAL_ERROR", message: "Discovery is temporarily unavailable." } }, 500)
      }
      return response(snapshot())
    })
    const user = await openConnect(fetchImpl)
    const alert = await screen.findByRole("alert")
    expect(within(alert).getByText("Environment discovery could not be loaded")).toBeInTheDocument()
    expect(within(alert).getByText("Discovery is temporarily unavailable.")).toBeInTheDocument()
    await user.click(within(alert).getByRole("button", { name: "Retry" }))
    expect(await screen.findByText("Tracker server")).toBeInTheDocument()
    expect(screen.queryByRole("alert")).not.toBeInTheDocument()
  })

  it("shows a refresh failure banner with retry while keeping the last snapshot", async () => {
    let refreshAttempts = 0
    const fetchImpl = baseFetch((url) => {
      if (url.endsWith("/refresh")) {
        refreshAttempts++
        if (refreshAttempts === 1) return response({ error: { code: "INTERNAL_ERROR", message: "Refresh failed once." } }, 500)
        return response(snapshot({
          generatedAt: "2026-12-24T10:10:00.000Z",
          sections: {
            ...snapshot().sections,
            mcp: { status: "ok", items: [{ name: "tracker-mcp", title: "Tracker server refresh", status: "connected", tools: ["get_issue"], requiredBy: [{ port: "tracker", server: "tracker-mcp" }] }] },
          },
        }))
      }
      return response(snapshot())
    })
    const user = await openConnect(fetchImpl)
    expect(await screen.findByText("Tracker server")).toBeInTheDocument()
    await user.click(screen.getByRole("button", { name: "Refresh" }))
    const banner = await screen.findByRole("alert")
    expect(within(banner).getByText("Environment discovery could not be refreshed")).toBeInTheDocument()
    expect(within(banner).getByText("Refresh failed once.")).toBeInTheDocument()
    expect(screen.getByText("Tracker server")).toBeInTheDocument()
    await user.click(within(banner).getByRole("button", { name: "Retry" }))
    expect(await screen.findByText("Tracker server refresh")).toBeInTheDocument()
    expect(screen.queryByRole("alert")).not.toBeInTheDocument()
    expect(screen.getByText("2026-12-24T10:10:00.000Z")).toBeInTheDocument()
  })

  it("keeps a pending refresh scoped to its project when the active project changes", async () => {
    let resolveRefresh!: (result: Response) => void
    const pendingRefresh = new Promise<Response>((done) => { resolveRefresh = done })
    const fetchImpl = twoProjectFetch(() => pendingRefresh)
    const user = await openConnect(fetchImpl)
    expect(await screen.findByText("Alpha server")).toBeInTheDocument()
    await user.click(screen.getByRole("button", { name: "Refresh" }))
    await waitFor(() => expect(screen.getByRole("button", { name: /Refreshing/ })).toBeDisabled())

    await switchProject(user, /configured/, /other-project/)
    expect(await screen.findByText("Beta server")).toBeInTheDocument()
    expect(screen.queryByText("Alpha server")).not.toBeInTheDocument()
    const refreshButton = screen.getByRole("button", { name: "Refresh" })
    expect(refreshButton).toBeEnabled()
    expect(refreshButton).not.toHaveAttribute("aria-busy", "true")

    resolveRefresh(response(projectSnapshot("alpha-mcp", "Alpha server refreshed", "2026-12-24T10:05:00.000Z")))
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)) })
    expect(screen.getByText("Beta server")).toBeInTheDocument()
    expect(screen.queryByText("Alpha server refreshed")).not.toBeInTheDocument()
    expect(screen.queryByText("2026-12-24T10:05:00.000Z")).not.toBeInTheDocument()
    expect(screen.getByText("2026-12-24T10:00:00.000Z")).toHaveAttribute("datetime", "2026-12-24T10:00:00.000Z")
  })

  it("keeps a failed refresh scoped to its project when the active project changes while pending", async () => {
    let failRefresh!: (result: Response) => void
    const pendingRefresh = new Promise<Response>((done) => { failRefresh = done })
    const fetchImpl = twoProjectFetch(() => pendingRefresh)
    const user = await openConnect(fetchImpl)
    expect(await screen.findByText("Alpha server")).toBeInTheDocument()
    await user.click(screen.getByRole("button", { name: "Refresh" }))
    await waitFor(() => expect(screen.getByRole("button", { name: /Refreshing/ })).toBeDisabled())

    await switchProject(user, /configured/, /other-project/)
    expect(await screen.findByText("Beta server")).toBeInTheDocument()
    failRefresh(response({ error: { code: "INTERNAL_ERROR", message: "Alpha refresh failed." } }, 500))
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)) })
    expect(screen.queryByRole("alert")).not.toBeInTheDocument()
    expect(screen.queryByText(/Alpha refresh failed/)).not.toBeInTheDocument()
    expect(screen.getByText("Beta server")).toBeInTheDocument()
    expect(screen.getByRole("button", { name: "Refresh" })).toBeEnabled()
  })
})
