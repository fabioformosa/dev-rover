import { render, screen, waitFor, within } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { beforeEach, describe, expect, it, vi } from "vitest"
import type {
  ActiveProjectState,
  BrowseResponse,
  ProjectEntry,
  ProjectInspection,
  ProjectKind,
} from "../../src/ui/contracts/index.ts"
import { App } from "./App.tsx"
import type { FetchLike } from "./api.ts"

const DEMO_STATUS = {
  project: { name: "demo-project", directory: "C:\\work\\demo-project" },
  server: { version: "1.2.3" },
}

const NO_GIT = "No Git repository was found in this folder or its subfolders."
const CORRUPT_MESSAGE = "The projects registry is malformed. Fix or remove projects.json before continuing."

interface ErrorSpec {
  readonly status: number
  readonly code: string
  readonly message: string
}

function response(body: unknown, status = 200): Response {
  const payload = JSON.stringify(body)
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => JSON.parse(payload) as unknown,
  } as Response
}

function errorResponse(spec: ErrorSpec): Response {
  return response({ error: { code: spec.code, message: spec.message } }, spec.status)
}

function inspection(name: string, overrides: Partial<ProjectInspection> = {}): ProjectInspection {
  const kind = overrides.kind ?? "single"
  return {
    canonicalPath: `/home/u/dev/${name}`,
    name,
    kind,
    repositoryCount: overrides.repositoryCount ?? (kind === "hub" ? 2 : 1),
    maxDepth: overrides.maxDepth ?? (kind === "hub" ? 2 : 0),
    hasConfig: overrides.hasConfig ?? false,
    ...overrides,
  }
}

function entry(id: string, name: string, kind: ProjectKind = "single", overrides: Partial<ProjectEntry> = {}): ProjectEntry {
  return {
    id,
    name,
    path: `/home/u/dev/${name}`,
    kind,
    metadata: overrides.metadata ?? {
      repositoryCount: kind === "hub" ? 2 : 1,
      maxDepth: kind === "hub" ? 2 : 0,
      hasConfig: false,
    },
    ...overrides,
  }
}

interface Call {
  readonly method: string
  readonly url: string
  readonly body?: unknown
}

interface FakeServerOptions {
  readonly projects?: ProjectEntry[]
  readonly active?: ActiveProjectState
  readonly inspections?: Record<string, ProjectInspection>
  readonly browse?: Record<string, BrowseResponse>
  readonly suggestions?: Record<string, ProjectInspection[]>
  readonly addErrors?: Record<string, ErrorSpec>
  readonly inspectErrors?: Record<string, ErrorSpec>
  readonly removeErrors?: Record<string, ErrorSpec>
  readonly selectErrors?: Record<string, ErrorSpec>
  readonly staleIds?: readonly string[]
  readonly projectsError?: ErrorSpec
  readonly projectsErrorCount?: number
}

interface FakeState {
  readonly projects: ProjectEntry[]
  active: ActiveProjectState
  readonly calls: Call[]
}

interface FakeRuntime {
  readonly projectsError: ErrorSpec | null
  projectsErrorsRemaining: number
  nextId: number
}

interface FakeContext {
  readonly state: FakeState
  readonly options: FakeServerOptions
  readonly staleIds: ReadonlySet<string>
  readonly runtime: FakeRuntime
}

function targetKey(target: Record<string, unknown>): string {
  return typeof target.path === "string" ? `path:${target.path}` : `folder:${String(target.folderId)}`
}

function handleSession(pathname: string, method: string): Response | undefined {
  if (pathname === "/api/session" && method === "POST") return response({ authenticated: true })
  if (pathname === "/api/status" && method === "GET") return response(DEMO_STATUS)
  return undefined
}

function handleProjectsCollection(context: FakeContext, pathname: string, method: string, body: Record<string, unknown> | undefined): Response | undefined {
  if (pathname !== "/api/projects") return undefined
  if (method === "GET") {
    const { runtime, state } = context
    if (runtime.projectsError && runtime.projectsErrorsRemaining > 0) {
      runtime.projectsErrorsRemaining--
      return errorResponse(runtime.projectsError)
    }
    return response({ projects: state.projects, active: state.active })
  }
  if (method !== "POST") return undefined
  const key = targetKey(body ?? {})
  const configured = context.options.addErrors?.[key]
  if (configured) return errorResponse(configured)
  const found = context.options.inspections?.[key]
  if (!found) return errorResponse({ status: 400, code: "VALIDATION_ERROR", message: NO_GIT })
  const existing = context.state.projects.find((project) => project.path === found.canonicalPath)
  if (existing) {
    context.state.active = { state: "usable", project: existing }
    return response({ project: existing, created: false })
  }
  const project: ProjectEntry = {
    id: `p_${context.runtime.nextId++}`,
    name: found.name,
    path: found.canonicalPath,
    kind: found.kind,
    metadata: { repositoryCount: found.repositoryCount, maxDepth: found.maxDepth, hasConfig: found.hasConfig },
  }
  context.state.projects.push(project)
  context.state.active = { state: "usable", project }
  return response({ project, created: true }, 201)
}

function handleInspectProject(context: FakeContext, pathname: string, method: string, body: Record<string, unknown> | undefined): Response | undefined {
  if (pathname !== "/api/projects/inspect" || method !== "POST") return undefined
  const key = targetKey(body ?? {})
  const configured = context.options.inspectErrors?.[key]
  if (configured) return errorResponse(configured)
  const found = context.options.inspections?.[key]
  if (!found) return errorResponse({ status: 400, code: "VALIDATION_ERROR", message: NO_GIT })
  return response({ inspection: found })
}

function handleActiveProject(context: FakeContext, pathname: string, method: string, body: Record<string, unknown> | undefined): Response | undefined {
  if (pathname !== "/api/projects/active" || (method !== "PUT" && method !== "POST")) return undefined
  const id = String(body?.id ?? "")
  const configured = context.options.selectErrors?.[id]
  if (configured) return errorResponse(configured)
  const project = context.state.projects.find((item) => item.id === id)
  if (!project) return errorResponse({ status: 404, code: "NOT_FOUND", message: "Project not found." })
  if (context.staleIds.has(id)) {
    return errorResponse({ status: 400, code: "VALIDATION_ERROR", message: "The project folder no longer exists." })
  }
  context.state.active = { state: "usable", project }
  return response({ active: context.state.active })
}

function handleDeleteProject(context: FakeContext, pathname: string, method: string): Response | undefined {
  if (!pathname.startsWith("/api/projects/") || method !== "DELETE") return undefined
  const id = decodeURIComponent(pathname.slice("/api/projects/".length))
  const configured = context.options.removeErrors?.[id]
  if (configured) return errorResponse(configured)
  const index = context.state.projects.findIndex((item) => item.id === id)
  if (index === -1) return errorResponse({ status: 404, code: "NOT_FOUND", message: "Project not found." })
  context.state.projects.splice(index, 1)
  if (context.state.active.state !== "none" && context.state.active.project.id === id) {
    context.state.active = { state: "none" }
  }
  return response({ removedId: id, active: context.state.active })
}

function handleBrowse(context: FakeContext, url: URL, method: string): Response | undefined {
  if (url.pathname !== "/api/folders/browse" || method !== "GET") return undefined
  const key = url.searchParams.get("id") ?? "root"
  const data = context.options.browse?.[key]
  if (!data) return errorResponse({ status: 404, code: "NOT_FOUND", message: "Folder is not available." })
  return response(data)
}

function handleSuggestions(context: FakeContext, pathname: string, method: string, body: Record<string, unknown> | undefined): Response | undefined {
  if (pathname !== "/api/folders/suggestions" || method !== "POST") return undefined
  const path = String(body?.path ?? "")
  return response({ suggestions: context.options.suggestions?.[path] ?? [] })
}

function routeRequest(context: FakeContext, url: URL, method: string, body: Record<string, unknown> | undefined): Response {
  const pathname = url.pathname
  return handleSession(pathname, method)
    ?? handleProjectsCollection(context, pathname, method, body)
    ?? handleInspectProject(context, pathname, method, body)
    ?? handleActiveProject(context, pathname, method, body)
    ?? handleDeleteProject(context, pathname, method)
    ?? handleBrowse(context, url, method)
    ?? handleSuggestions(context, pathname, method, body)
    ?? errorResponse({ status: 404, code: "NOT_FOUND", message: "Not found." })
}

function createFakeServer(options: FakeServerOptions = {}) {
  const state: FakeState = {
    projects: options.projects ? options.projects.map((project) => ({ ...project })) : [],
    active: options.active ?? { state: "none" },
    calls: [],
  }
  const context: FakeContext = {
    state,
    options,
    staleIds: new Set(options.staleIds ?? []),
    runtime: {
      projectsError: options.projectsError ?? null,
      projectsErrorsRemaining: options.projectsErrorCount ?? (options.projectsError ? Number.POSITIVE_INFINITY : 0),
      nextId: state.projects.length + 1,
    },
  }
  const fetchImpl = vi.fn(async (url: string, init?: RequestInit) => {
    const method = (init?.method ?? "GET").toUpperCase()
    const parsedBody = init?.body ? JSON.parse(String(init.body)) as Record<string, unknown> : undefined
    state.calls.push({ method, url, ...(parsedBody === undefined ? {} : { body: parsedBody }) })
    return routeRequest(context, new URL(url, "http://127.0.0.1"), method, parsedBody)
  }) as ReturnType<typeof vi.fn> & FetchLike
  return { state, fetchImpl }
}

function listRow(pathText: string): HTMLElement | null {
  for (const element of screen.queryAllByText(pathText)) {
    const row = element.closest(".prow")
    if (row instanceof HTMLElement) return row
  }
  return null
}

function topbarElement(): HTMLElement {
  const header = document.querySelector<HTMLElement>(".topbar")
  if (!header) throw new Error("topbar not rendered")
  return header
}

beforeEach(() => {
  window.matchMedia = vi.fn().mockImplementation(() => ({
    matches: false,
    media: "(prefers-color-scheme: dark)",
    addEventListener: () => {},
    removeEventListener: () => {},
  })) as unknown as typeof window.matchMedia
})

describe("Projects home", () => {
  it("shows the empty state, hides empty suggestions and adds a suggested nearby Git folder", async () => {
    const suggestion = inspection("alpha", { hasConfig: true })
    const hiddenServer = createFakeServer()
    const hidden = render(<App fetchImpl={hiddenServer.fetchImpl} />)
    expect(await screen.findByRole("heading", { level: 2, name: "Add your first project" })).toBeInTheDocument()
    expect(screen.getByText(/Pick a local folder with a Git repository/)).toBeInTheDocument()
    expect(screen.getByRole("button", { name: "Choose a folder." })).toBeInTheDocument()
    expect(screen.getByRole("textbox", { name: "Folder path" })).toBeInTheDocument()
    expect(screen.getByText("Health: not checked")).toBeInTheDocument()
    expect(screen.queryByRole("heading", { name: "Git folders found nearby" })).not.toBeInTheDocument()
    hidden.unmount()

    const server = createFakeServer({
      suggestions: { "~/dev/missing": [suggestion] },
      inspections: { "path:/home/u/dev/alpha": suggestion },
      addErrors: { "path:~/dev/missing": { status: 400, code: "VALIDATION_ERROR", message: "Folder not found." } },
    })
    const user = userEvent.setup()
    render(<App fetchImpl={server.fetchImpl} />)
    await screen.findByRole("heading", { level: 2, name: "Add your first project" })
    await user.type(screen.getByRole("textbox", { name: "Folder path" }), "~/dev/missing")
    await user.click(screen.getByRole("button", { name: "Add" }))
    expect(await screen.findByRole("heading", { name: "Git folders found nearby" })).toBeInTheDocument()
    const suggestionButton = screen.getByRole("button", { name: /alpha/ })
    await user.click(suggestionButton)
    expect(await screen.findByText("Single repository · max depth 0")).toBeInTheDocument()
    expect(server.state.calls.some((call) => call.method === "POST" && call.url === "/api/projects" && JSON.stringify(call.body) === JSON.stringify({ path: "/home/u/dev/alpha" }))).toBe(true)
  })

  it("adds by typed path with inspection feedback, filters client-side and removes only from the list", async () => {
    const alpha = inspection("alpha", { hasConfig: true })
    const hub = inspection("hub", { kind: "hub", repositoryCount: 2, maxDepth: 3, hasConfig: false })
    const server = createFakeServer({
      inspections: {
        "path:~/dev/alpha": alpha,
        "path:~/dev/hub": hub,
      },
      addErrors: {
        "path:~/dev/plain": { status: 400, code: "VALIDATION_ERROR", message: NO_GIT },
      },
    })
    const user = userEvent.setup()
    render(<App fetchImpl={server.fetchImpl} />)
    await screen.findByRole("heading", { level: 2, name: "Add your first project" })
    const input = screen.getByRole("textbox", { name: "Folder path" })

    await user.type(input, "~/dev/plain")
    await user.click(screen.getByRole("button", { name: "Add" }))
    expect(await screen.findByRole("alert")).toHaveTextContent(NO_GIT)
    expect(screen.getByRole("heading", { level: 2, name: "Add your first project" })).toBeInTheDocument()

    await user.clear(input)
    await user.type(input, "~/dev/alpha")
    await user.click(screen.getByRole("button", { name: "Add" }))
    expect(await screen.findByText("Single repository · max depth 0")).toBeInTheDocument()
    const alphaRow = listRow("/home/u/dev/alpha")
    expect(alphaRow).not.toBeNull()
    expect(within(alphaRow!).getByText("dev-rover config")).toBeInTheDocument()
    expect(within(alphaRow!).getByText("/home/u/dev/alpha")).toBeInTheDocument()
    expect(screen.getByText("Project added.")).toBeInTheDocument()

    const topbar = topbarElement()
    await waitFor(() => {
      expect(within(topbar).getByRole("button", { name: /alpha/ })).toBeInTheDocument()
    })
    await user.click(within(topbar).getByRole("button", { name: "+ Add project" }))
    const picker = await screen.findByRole("dialog", { name: "Add a project" })
    const addForm = await within(picker).findByRole("textbox", { name: "Folder path" })
    await user.type(addForm, "~/dev/hub")
    await user.click(within(picker).getByRole("button", { name: "Add" }))
    await waitFor(() => {
      expect(screen.queryByRole("dialog", { name: "Add a project" })).not.toBeInTheDocument()
    })
    expect(await screen.findByText("Hub · 2 repositories · max depth 3")).toBeInTheDocument()
    await waitFor(() => expect(listRow("/home/u/dev/hub")).not.toBeNull())
    const hubRow = listRow("/home/u/dev/hub")!
    const alphaRowAfterAdd = listRow("/home/u/dev/alpha")!
    expect(within(hubRow).getByText("No configuration yet")).toBeInTheDocument()
    expect(within(hubRow).getByText("Active")).toBeInTheDocument()
    expect(within(alphaRowAfterAdd).queryByText("Active")).not.toBeInTheDocument()

    const filter = screen.getByRole("textbox", { name: "Filter projects" })
    expect(filter).toHaveAttribute("placeholder", "Filter 2 projects.")
    await user.type(filter, "hub")
    expect(listRow("/home/u/dev/alpha")).toBeNull()
    expect(listRow("/home/u/dev/hub")).not.toBeNull()
    await user.clear(filter)
    await user.type(filter, "nothing")
    expect(screen.getByText("No projects match “nothing”.")).toBeInTheDocument()
    await user.clear(filter)

    await user.click(screen.getByRole("button", { name: "Remove alpha from list" }))
    const dialog = screen.getByRole("dialog", { name: "Remove project from list?" })
    expect(within(dialog).getByText(/Files on disk are not deleted or changed/)).toBeInTheDocument()
    await user.click(within(dialog).getByRole("button", { name: "Cancel" }))
    expect(listRow("/home/u/dev/alpha")).not.toBeNull()
    expect(server.state.calls.some((call) => call.method === "DELETE")).toBe(false)

    await user.click(screen.getByRole("button", { name: "Remove alpha from list" }))
    await user.click(within(screen.getByRole("dialog", { name: "Remove project from list?" })).getByRole("button", { name: "Remove project" }))
    await waitFor(() => {
      expect(listRow("/home/u/dev/alpha")).toBeNull()
    })
    expect(listRow("/home/u/dev/hub")).not.toBeNull()
    expect(server.state.calls.some((call) => call.method === "DELETE" && call.url === "/api/projects/p_1")).toBe(true)
    expect(server.state.active.state).toBe("usable")

    await user.click(screen.getByRole("button", { name: "Remove hub from list" }))
    await user.click(within(screen.getByRole("dialog", { name: "Remove project from list?" })).getByRole("button", { name: "Remove project" }))
    expect(await screen.findByRole("heading", { level: 2, name: "Add your first project" })).toBeInTheDocument()
    expect(server.state.active.state).toBe("none")
  })

  it("switches the active project by id when a project row is clicked", async () => {
    const alpha = entry("p_alpha", "alpha")
    const hub = entry("p_hub", "hub", "hub")
    const server = createFakeServer({
      projects: [alpha, hub],
      active: { state: "usable", project: alpha },
    })
    const user = userEvent.setup()
    render(<App fetchImpl={server.fetchImpl} />)
    await waitFor(() => expect(listRow("/home/u/dev/hub")).not.toBeNull())
    expect(within(listRow("/home/u/dev/alpha")!).getByText("Active")).toBeInTheDocument()
    expect(within(listRow("/home/u/dev/hub")!).queryByText("Active")).not.toBeInTheDocument()

    const hubRow = listRow("/home/u/dev/hub")!
    const openButton = hubRow.querySelector<HTMLButtonElement>("button.prow-open")
    expect(openButton).not.toBeNull()
    await user.click(openButton!)

    await waitFor(() => {
      expect(within(listRow("/home/u/dev/hub")!).getByText("Active")).toBeInTheDocument()
    })
    expect(within(listRow("/home/u/dev/alpha")!).queryByText("Active")).not.toBeInTheDocument()
    expect(server.state.calls.some((call) => call.method === "PUT" && call.url === "/api/projects/active" && JSON.stringify(call.body) === JSON.stringify({ id: "p_hub" }))).toBe(true)
    await waitFor(() => {
      expect(within(topbarElement()).getByRole("button", { name: /hub/ })).toBeInTheDocument()
    })
  })

  it("keeps the entry and shows the server error when removal fails", async () => {
    const project = entry("p_1", "alpha")
    const server = createFakeServer({
      projects: [project],
      active: { state: "usable", project },
      removeErrors: { p_1: { status: 500, code: "INTERNAL_ERROR", message: "The project could not be removed." } },
    })
    const user = userEvent.setup()
    render(<App fetchImpl={server.fetchImpl} />)
    await waitFor(() => expect(listRow("/home/u/dev/alpha")).not.toBeNull())
    await user.click(screen.getByRole("button", { name: "Remove alpha from list" }))
    const dialog = screen.getByRole("dialog", { name: "Remove project from list?" })
    await user.click(within(dialog).getByRole("button", { name: "Remove project" }))
    expect(await within(dialog).findByRole("alert")).toHaveTextContent("The project could not be removed.")
    expect(listRow("/home/u/dev/alpha")).not.toBeNull()
  })

  it("shows a structured corrupt-registry error and retries", async () => {
    const server = createFakeServer({
      projectsError: { status: 500, code: "REGISTRY_CORRUPT", message: CORRUPT_MESSAGE },
      projectsErrorCount: 1,
    })
    const user = userEvent.setup()
    render(<App fetchImpl={server.fetchImpl} />)
    expect(await screen.findByRole("heading", { level: 2, name: "Projects could not be loaded" })).toBeInTheDocument()
    expect(screen.getByText(CORRUPT_MESSAGE)).toBeInTheDocument()
    expect(screen.getByText("demo-project")).toBeInTheDocument()
    await user.click(screen.getByRole("button", { name: "Retry" }))
    expect(await screen.findByRole("heading", { level: 2, name: "Add your first project" })).toBeInTheDocument()
  })
})

describe("top-bar project switcher", () => {
  it("switches the active project by id, filters the menu, survives a reload and exposes the dirty hook", async () => {
    const alpha = entry("p_alpha", "alpha")
    const hub = entry("p_hub", "hub", "hub")
    const server = createFakeServer({
      projects: [alpha, hub],
      active: { state: "usable", project: alpha },
    })
    const user = userEvent.setup()
    const first = render(<App fetchImpl={server.fetchImpl} dirty />)
    await screen.findByRole("heading", { level: 1, name: "Projects" })
    const topbar = topbarElement()
    expect(await within(topbar).findByRole("button", { name: /alpha/ })).toBeInTheDocument()
    expect(screen.getByText("Unsaved changes")).toBeInTheDocument()
    expect(screen.getByText("Health: not checked")).toBeInTheDocument()

    await user.click(within(topbar).getByRole("button", { name: /alpha/ }))
    const menu = screen.getByRole("menu", { name: "Project switcher" })
    const findInput = within(menu).getByRole("textbox", { name: "Find project" })
    expect(findInput).toHaveFocus()
    await user.type(findInput, "hub")
    expect(within(menu).queryByRole("menuitemradio", { name: /alpha/ })).not.toBeInTheDocument()
    const hubItem = within(menu).getByRole("menuitemradio", { name: /hub/ })
    expect(hubItem).toHaveAttribute("aria-checked", "false")
    await user.click(hubItem)
    await waitFor(() => {
      expect(within(topbar).getByRole("button", { name: /hub/ })).toBeInTheDocument()
    })
    expect(server.state.calls.some((call) => call.method === "PUT" && call.url === "/api/projects/active" && JSON.stringify(call.body) === JSON.stringify({ id: "p_hub" }))).toBe(true)

    await user.click(within(topbar).getByRole("button", { name: /hub/ }))
    expect(screen.getByRole("menuitemradio", { name: /hub/ })).toHaveAttribute("aria-checked", "true")
    await user.keyboard("{Escape}")
    expect(screen.queryByRole("menu", { name: "Project switcher" })).not.toBeInTheDocument()
    expect(within(topbar).getByRole("button", { name: /hub/ })).toHaveFocus()

    first.unmount()
    render(<App fetchImpl={server.fetchImpl} />)
    await screen.findByRole("heading", { level: 1, name: "Projects" })
    expect(await within(topbarElement()).findByRole("button", { name: /hub/ })).toBeInTheDocument()
    expect(screen.queryByText("Unsaved changes")).not.toBeInTheDocument()
    await waitFor(() => expect(listRow("/home/u/dev/hub")).not.toBeNull())
  })

  it("reports a stale active project explicitly without auto-switching and lets the user switch to another", async () => {
    const alpha = entry("p_alpha", "alpha")
    const hub = entry("p_hub", "hub", "hub")
    const server = createFakeServer({
      projects: [alpha, hub],
      active: { state: "stale", project: hub, reason: "missing" },
      staleIds: ["p_hub"],
    })
    const user = userEvent.setup()
    render(<App fetchImpl={server.fetchImpl} />)
    const alert = await screen.findByRole("alert")
    expect(alert).toHaveTextContent("Active project is stale")
    expect(alert).toHaveTextContent("The active project folder no longer exists.")
    expect(alert).toHaveTextContent("No other project was selected automatically.")
    expect(alert).toHaveTextContent("Restore the folder, remove it from Projects, or choose another project.")
    expect(server.state.active.state).toBe("stale")
    await waitFor(() => expect(listRow("/home/u/dev/alpha")).not.toBeNull())
    const alphaRow = listRow("/home/u/dev/alpha")!
    expect(within(alphaRow).queryByText("Active")).not.toBeInTheDocument()
    const topbar = topbarElement()
    expect(within(topbar).getByText("Stale")).toBeInTheDocument()

    await user.click(within(topbar).getByRole("button", { name: /hub/ }))
    await user.click(screen.getByRole("menuitemradio", { name: /alpha/ }))
    await waitFor(() => {
      expect(within(topbar).getByRole("button", { name: /alpha/ })).toBeInTheDocument()
    })
    await waitFor(() => {
      expect(screen.queryByText("Active project is stale")).not.toBeInTheDocument()
    })
    expect(server.state.active.state).toBe("usable")
  })
})

const ROOT_BROWSE: BrowseResponse = {
  roots: [{ id: "d_home", label: "Home", kind: "home" }],
  current: { id: "d_home", name: "~", marker: "hub" },
  crumbs: [{ id: "d_home", name: "~" }],
  entries: [
    { id: "d_repo", name: "alpha", marker: "git", navigable: true },
    { id: "d_hub", name: "hub", marker: "hub", navigable: true },
    { id: "d_plain", name: "plain", marker: null, navigable: true },
    { id: null, name: "escape", marker: null, navigable: false, reason: "Link points outside the browse root." },
  ],
  suggestions: [
    { id: "d_repo", name: "alpha", marker: "git", navigable: true },
    { id: "d_hub", name: "hub", marker: "hub", navigable: true },
  ],
}

const HUB_BROWSE: BrowseResponse = {
  roots: [{ id: "d_home", label: "Home", kind: "home" }],
  current: { id: "d_hub", name: "hub", marker: "hub" },
  crumbs: [{ id: "d_home", name: "~" }, { id: "d_hub", name: "hub" }],
  entries: [{ id: "d_child", name: "service-a", marker: "git", navigable: true }],
  suggestions: [],
}

describe("folder picker", () => {
  it("browses directories with markers, inspects by folder id, adds and navigates without file contents", async () => {
    const repoInspection = inspection("alpha", { canonicalPath: "/home/u/dev/alpha", hasConfig: true })
    const hubInspection = inspection("hub", { canonicalPath: "/home/u/dev/hub", kind: "hub", repositoryCount: 2, maxDepth: 2 })
    const server = createFakeServer({
      browse: { root: ROOT_BROWSE, d_home: ROOT_BROWSE, d_hub: HUB_BROWSE },
      inspections: { "folder:d_repo": repoInspection, "folder:d_hub": hubInspection },
      inspectErrors: { "folder:d_plain": { status: 400, code: "VALIDATION_ERROR", message: NO_GIT } },
    })
    const user = userEvent.setup()
    render(<App fetchImpl={server.fetchImpl} />)
    await screen.findByRole("heading", { level: 2, name: "Add your first project" })
    await user.click(screen.getByRole("button", { name: "Choose a folder." }))
    const dialog = await screen.findByRole("dialog", { name: "Add a project" })
    await within(dialog).findByRole("list", { name: "Folders" })
    const alphaButton = within(dialog).getByRole("button", { name: "alpha" })
    expect(within(alphaButton).getByText("Git")).toBeInTheDocument()
    expect(within(within(dialog).getByRole("button", { name: "hub" })).getByText("Hub")).toBeInTheDocument()
    const escaping = within(dialog).getByRole("button", { name: /escape/ })
    expect(escaping).toBeDisabled()
    expect(escaping).toHaveTextContent("Link points outside the browse root.")
    expect(within(dialog).getByRole("heading", { name: "Git folders here" })).toBeInTheDocument()

    await user.click(alphaButton)
    expect(await within(dialog).findByText("/home/u/dev/alpha")).toBeInTheDocument()
    expect(within(dialog).getByText("Single repository")).toBeInTheDocument()
    expect(within(dialog).getByText("Present")).toBeInTheDocument()
    expect(within(dialog).getByText(/contents are not read here/)).toBeInTheDocument()
    expect(server.state.calls.some((call) => call.method === "POST" && call.url === "/api/projects/inspect" && JSON.stringify(call.body) === JSON.stringify({ folderId: "d_repo" }))).toBe(true)

    await user.click(within(dialog).getByRole("button", { name: "Add project" }))
    await waitFor(() => {
      expect(screen.queryByRole("dialog", { name: "Add a project" })).not.toBeInTheDocument()
    })
    expect(server.state.calls.some((call) => call.method === "POST" && call.url === "/api/projects" && JSON.stringify(call.body) === JSON.stringify({ folderId: "d_repo" }))).toBe(true)
    expect(await screen.findByText("Single repository · max depth 0")).toBeInTheDocument()

    await user.click(screen.getByRole("button", { name: "+ Add project" }))
    const picker = await screen.findByRole("dialog", { name: "Add a project" })
    await within(picker).findByRole("list", { name: "Folders" })
    const hubButton = within(picker).getByRole("button", { name: "hub" })
    await user.click(hubButton)
    expect(await within(picker).findByText("Hub · 2 repositories")).toBeInTheDocument()
    await user.click(within(picker).getByRole("button", { name: "Open folder" }))
    await waitFor(() => {
      expect(within(picker).getByText("hub", { selector: ".last" })).toBeInTheDocument()
    })
    expect(server.state.calls.some((call) => call.method === "GET" && call.url === "/api/folders/browse?id=d_hub")).toBe(true)
    expect(await within(picker).findByRole("button", { name: "service-a" })).toBeInTheDocument()
    expect(within(picker).queryByRole("heading", { name: "Git folders here" })).not.toBeInTheDocument()

    await user.click(within(picker).getByRole("button", { name: "Home" }))
    await waitFor(() => {
      expect(within(picker).getByRole("button", { name: "plain" })).toBeInTheDocument()
    })
    await user.click(within(picker).getByRole("button", { name: "plain" }))
    expect(await within(picker).findByRole("alert")).toHaveTextContent(NO_GIT)
    expect(within(picker).queryByRole("button", { name: "Add project" })).not.toBeInTheDocument()
    await user.keyboard("{Escape}")
    expect(screen.queryByRole("dialog", { name: "Add a project" })).not.toBeInTheDocument()
  })

  it("shows add failures inside the picker and adds a typed path from the modal", async () => {
    const repoInspection = inspection("alpha", { canonicalPath: "/home/u/dev/alpha" })
    const betaInspection = inspection("beta", { canonicalPath: "/home/u/dev/beta" })
    const server = createFakeServer({
      browse: { root: ROOT_BROWSE, d_home: ROOT_BROWSE },
      inspections: { "folder:d_repo": repoInspection, "path:~/dev/beta": betaInspection },
      addErrors: { "folder:d_repo": { status: 400, code: "VALIDATION_ERROR", message: "Folder not found." } },
    })
    const user = userEvent.setup()
    render(<App fetchImpl={server.fetchImpl} />)
    await screen.findByRole("heading", { level: 2, name: "Add your first project" })
    await user.click(screen.getByRole("button", { name: "Choose a folder." }))
    const dialog = await screen.findByRole("dialog", { name: "Add a project" })
    await within(dialog).findByRole("list", { name: "Folders" })
    await user.click(within(dialog).getByRole("button", { name: "alpha" }))
    await within(dialog).findByText("/home/u/dev/alpha")
    await user.click(within(dialog).getByRole("button", { name: "Add project" }))
    expect(await within(dialog).findByRole("alert")).toHaveTextContent("Folder not found.")
    expect(screen.getByRole("dialog", { name: "Add a project" })).toBeInTheDocument()

    const pathInput = within(dialog).getByRole("textbox", { name: "Folder path" })
    await user.type(pathInput, "~/dev/beta")
    await user.click(within(dialog).getByRole("button", { name: "Add" }))
    await waitFor(() => {
      expect(screen.queryByRole("dialog", { name: "Add a project" })).not.toBeInTheDocument()
    })
    await waitFor(() => expect(listRow("/home/u/dev/beta")).not.toBeNull())
    expect(server.state.calls.some((call) => call.method === "POST" && call.url === "/api/projects" && JSON.stringify(call.body) === JSON.stringify({ path: "~/dev/beta" }))).toBe(true)
  })
})
