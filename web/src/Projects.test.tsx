import { render, screen, waitFor, within } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { beforeEach, describe, expect, it, vi } from "vitest"
import type {
  ActiveProjectState,
  PickFolderResponse,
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
const PICKER_UNAVAILABLE = "No native folder dialog is available on this computer."

interface ErrorSpec {
  readonly status: number
  readonly code: string
  readonly message: string
}

type PickResult = PickFolderResponse | ErrorSpec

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
  readonly pickResults?: PickResult[]
  readonly addErrors?: Record<string, ErrorSpec>
  readonly inspectErrors?: Record<string, ErrorSpec>
  readonly removeErrors?: Record<string, ErrorSpec>
  readonly selectErrors?: Record<string, ErrorSpec>
  readonly staleIds?: readonly string[]
  readonly projectsError?: ErrorSpec
  readonly projectsErrorCount?: number
  readonly addNetworkError?: boolean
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
  pickIndex: number
}

interface FakeContext {
  readonly state: FakeState
  readonly options: FakeServerOptions
  readonly staleIds: ReadonlySet<string>
  readonly runtime: FakeRuntime
}

function targetKey(target: Record<string, unknown>): string {
  return `path:${String(target.path)}`
}

function rejectFolderId(body: Record<string, unknown> | undefined): Response | undefined {
  if (body && "folderId" in body) {
    return errorResponse({ status: 400, code: "VALIDATION_ERROR", message: "Invalid request body." })
  }
  if (body && typeof body.path !== "string") {
    return errorResponse({ status: 400, code: "VALIDATION_ERROR", message: "Invalid request body." })
  }
  return undefined
}

function handleSession(pathname: string, method: string): Response | undefined {
  if (pathname === "/api/session" && method === "POST") return response({ authenticated: true })
  if (pathname === "/api/status" && method === "GET") return response(DEMO_STATUS)
  return undefined
}

function handlePickFolder(context: FakeContext, pathname: string, method: string): Response | undefined {
  if (pathname !== "/api/folders/pick" || method !== "POST") return undefined
  const result = context.options.pickResults?.[context.runtime.pickIndex++]
  if (!result) return errorResponse({ status: 503, code: "PICKER_UNAVAILABLE", message: PICKER_UNAVAILABLE })
  if (typeof result.status === "number") return errorResponse(result)
  return response(result)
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
  const rejected = rejectFolderId(body)
  if (rejected) return rejected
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
  const rejected = rejectFolderId(body)
  if (rejected) return rejected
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

function routeRequest(context: FakeContext, url: URL, method: string, body: Record<string, unknown> | undefined): Response {
  const pathname = url.pathname
  return handleSession(pathname, method)
    ?? handlePickFolder(context, pathname, method)
    ?? handleProjectsCollection(context, pathname, method, body)
    ?? handleInspectProject(context, pathname, method, body)
    ?? handleActiveProject(context, pathname, method, body)
    ?? handleDeleteProject(context, pathname, method)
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
      pickIndex: 0,
    },
  }
  const fetchImpl = vi.fn(async (url: string, init?: RequestInit) => {
    const method = (init?.method ?? "GET").toUpperCase()
    const parsedBody = init?.body ? JSON.parse(String(init.body)) as Record<string, unknown> : undefined
    state.calls.push({ method, url, ...(parsedBody === undefined ? {} : { body: parsedBody }) })
    if (options.addNetworkError && method === "POST" && url === "/api/projects") throw new TypeError("fetch failed")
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

function hasCall(server: ReturnType<typeof createFakeServer>, method: string, url: string, body?: unknown): boolean {
  return server.state.calls.some((call) =>
    call.method === method && call.url === url && (body === undefined || JSON.stringify(call.body) === JSON.stringify(body)))
}

function pickCalls(server: ReturnType<typeof createFakeServer>): number {
  return server.state.calls.filter((call) => call.method === "POST" && call.url === "/api/folders/pick").length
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
  it("shows the empty state with the typed-path fallback and the native Choose a folder action", async () => {
    const server = createFakeServer()
    const hidden = render(<App fetchImpl={server.fetchImpl} />)
    expect(await screen.findByRole("heading", { level: 2, name: "Add your first project" })).toBeInTheDocument()
    expect(screen.getByText(/Pick a local folder with a Git repository/)).toBeInTheDocument()
    expect(screen.getByRole("button", { name: "Choose a folder." })).toBeInTheDocument()
    expect(screen.getByRole("textbox", { name: "Folder path" })).toBeInTheDocument()
    expect(screen.getByText("Health: not checked")).toBeInTheDocument()
    expect(screen.queryByRole("heading", { name: "Git folders found nearby" })).not.toBeInTheDocument()
    hidden.unmount()
  })

  it("adds by typed path with feedback, filters client-side and removes only from the list", async () => {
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
    expect(screen.getAllByText("Project added.").length).toBeGreaterThan(0)

    const topbar = topbarElement()
    await waitFor(() => {
      expect(within(topbar).getByRole("button", { name: /alpha/ })).toBeInTheDocument()
    })
    await user.click(within(topbar).getByRole("button", { name: "+ Add project" }))
    const picker = await screen.findByRole("dialog", { name: "Add a project" })
    expect(within(picker).getByRole("button", { name: "Choose folder" })).toBeInTheDocument()
    expect(within(picker).queryByRole("list", { name: "Folders" })).not.toBeInTheDocument()
    expect(within(picker).queryByRole("heading", { name: "Git folders here" })).not.toBeInTheDocument()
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

describe("native folder picker dialog", () => {
  it("chooses a folder, shows its inspection, adds only on confirmation and closes with feedback", async () => {
    const hubInspection = inspection("hub", { kind: "hub", repositoryCount: 2, maxDepth: 3, hasConfig: false })
    const server = createFakeServer({
      pickResults: [{ status: "selected", path: "/home/u/dev/hub" }],
      inspections: { "path:/home/u/dev/hub": hubInspection },
    })
    const user = userEvent.setup()
    render(<App fetchImpl={server.fetchImpl} />)
    await screen.findByRole("heading", { level: 2, name: "Add your first project" })
    await user.click(screen.getByRole("button", { name: "Choose a folder." }))
    const dialog = await screen.findByRole("dialog", { name: "Add a project" })
    await user.click(within(dialog).getByRole("button", { name: "Choose folder" }))

    expect(await within(dialog).findByText("/home/u/dev/hub")).toBeInTheDocument()
    expect(within(dialog).getByText("Hub · 2 repositories")).toBeInTheDocument()
    expect(within(dialog).getByText("Repositories")).toBeInTheDocument()
    expect(within(dialog).getByText("2")).toBeInTheDocument()
    expect(within(dialog).getByText("Max depth")).toBeInTheDocument()
    expect(within(dialog).getByText("3")).toBeInTheDocument()
    expect(within(dialog).getByText("Configuration")).toBeInTheDocument()
    expect(within(dialog).getByText("Not found")).toBeInTheDocument()
    expect(dialog.querySelector(".cfgb")?.textContent).toContain("No .dev-rover/config.jsonc yet.")
    expect(hasCall(server, "POST", "/api/projects/inspect", { path: "/home/u/dev/hub" })).toBe(true)
    expect(hasCall(server, "POST", "/api/projects")).toBe(false)

    await user.click(within(dialog).getByRole("button", { name: "Add project" }))
    await waitFor(() => {
      expect(screen.queryByRole("dialog", { name: "Add a project" })).not.toBeInTheDocument()
    })
    expect(hasCall(server, "POST", "/api/projects", { path: "/home/u/dev/hub" })).toBe(true)
    expect(screen.getAllByText("Project added.").length).toBeGreaterThan(0)
    await waitFor(() => expect(listRow("/home/u/dev/hub")).not.toBeNull())
    expect(within(listRow("/home/u/dev/hub")!).getByText("Active")).toBeInTheDocument()
  })

  it("shows inspection details for a single repository with configuration present and reports an already-listed project", async () => {
    const existing = entry("p_alpha", "alpha", "single", {
      metadata: { repositoryCount: 1, maxDepth: 0, hasConfig: true },
    })
    const alpha = inspection("alpha", { canonicalPath: "/home/u/dev/alpha", hasConfig: true })
    const server = createFakeServer({
      projects: [existing],
      active: { state: "usable", project: existing },
      pickResults: [{ status: "selected", path: "/home/u/dev/alpha" }],
      inspections: { "path:/home/u/dev/alpha": alpha },
    })
    const user = userEvent.setup()
    render(<App fetchImpl={server.fetchImpl} />)
    await waitFor(() => expect(listRow("/home/u/dev/alpha")).not.toBeNull())
    await user.click(within(topbarElement()).getByRole("button", { name: "+ Add project" }))
    const dialog = await screen.findByRole("dialog", { name: "Add a project" })
    await user.click(within(dialog).getByRole("button", { name: "Choose folder" }))
    expect(await within(dialog).findByText("Single repository")).toBeInTheDocument()
    expect(within(dialog).getByText("Present")).toBeInTheDocument()
    expect(dialog.querySelector(".cfgb")?.textContent).toContain("Existing .dev-rover/config.jsonc was found.")
    await user.click(within(dialog).getByRole("button", { name: "Add project" }))
    await waitFor(() => {
      expect(screen.queryByRole("dialog", { name: "Add a project" })).not.toBeInTheDocument()
    })
    expect(screen.getAllByText("Already in the list — switched to it.").length).toBeGreaterThan(0)
    expect(server.state.projects).toHaveLength(1)
  })

  it("treats a cancelled native dialog as a no-op and Cancel changes nothing", async () => {
    const server = createFakeServer({
      pickResults: [{ status: "cancelled" }],
      inspections: { "path:/home/u/dev/alpha": inspection("alpha") },
    })
    const user = userEvent.setup()
    render(<App fetchImpl={server.fetchImpl} />)
    await screen.findByRole("heading", { level: 2, name: "Add your first project" })
    await user.click(screen.getByRole("button", { name: "Choose a folder." }))
    const dialog = await screen.findByRole("dialog", { name: "Add a project" })
    await user.click(within(dialog).getByRole("button", { name: "Choose folder" }))
    await waitFor(() => expect(hasCall(server, "POST", "/api/folders/pick")).toBe(true))
    expect(within(dialog).queryByRole("alert")).not.toBeInTheDocument()
    expect(within(dialog).queryByRole("button", { name: "Add project" })).not.toBeInTheDocument()
    expect(hasCall(server, "POST", "/api/projects/inspect")).toBe(false)
    expect(hasCall(server, "POST", "/api/projects")).toBe(false)
    await user.click(within(dialog).getByRole("button", { name: "Cancel" }))
    await waitFor(() => {
      expect(screen.queryByRole("dialog", { name: "Add a project" })).not.toBeInTheDocument()
    })
    expect(server.state.projects).toHaveLength(0)
    expect(hasCall(server, "POST", "/api/projects")).toBe(false)
  })

  it("shows an inline alert when no native dialog is available while the typed-path fallback adds a project", async () => {
    const beta = inspection("beta", { canonicalPath: "/home/u/dev/beta" })
    const server = createFakeServer({
      pickResults: [{ status: 503, code: "PICKER_UNAVAILABLE", message: PICKER_UNAVAILABLE }],
      inspections: { "path:~/dev/beta": beta },
    })
    const user = userEvent.setup()
    render(<App fetchImpl={server.fetchImpl} />)
    await screen.findByRole("heading", { level: 2, name: "Add your first project" })
    await user.click(screen.getByRole("button", { name: "Choose a folder." }))
    const dialog = await screen.findByRole("dialog", { name: "Add a project" })
    await user.click(within(dialog).getByRole("button", { name: "Choose folder" }))
    expect(await within(dialog).findByRole("alert")).toHaveTextContent(PICKER_UNAVAILABLE)
    expect(screen.getByRole("dialog", { name: "Add a project" })).toBeInTheDocument()
    expect(within(dialog).queryByRole("button", { name: "Add project" })).not.toBeInTheDocument()

    const pathInput = within(dialog).getByRole("textbox", { name: "Folder path" })
    await user.type(pathInput, "~/dev/beta")
    await user.click(within(dialog).getByRole("button", { name: "Add" }))
    await waitFor(() => {
      expect(screen.queryByRole("dialog", { name: "Add a project" })).not.toBeInTheDocument()
    })
    await waitFor(() => expect(listRow("/home/u/dev/beta")).not.toBeNull())
    expect(hasCall(server, "POST", "/api/projects", { path: "~/dev/beta" })).toBe(true)
    expect(screen.getAllByText("Project added.").length).toBeGreaterThan(0)
  })

  it("shows an inline busy alert on PICKER_BUSY without retrying, re-enables Choose folder and completes a manual retry", async () => {
    const alpha = inspection("alpha", { canonicalPath: "/home/u/dev/alpha" })
    const server = createFakeServer({
      pickResults: [
        { status: 409, code: "PICKER_BUSY", message: "A folder dialog is already open." },
        { status: "selected", path: "/home/u/dev/alpha" },
      ],
      inspections: { "path:/home/u/dev/alpha": alpha },
    })
    const user = userEvent.setup()
    render(<App fetchImpl={server.fetchImpl} />)
    await screen.findByRole("heading", { level: 2, name: "Add your first project" })
    await user.click(screen.getByRole("button", { name: "Choose a folder." }))
    const dialog = await screen.findByRole("dialog", { name: "Add a project" })
    await user.click(within(dialog).getByRole("button", { name: "Choose folder" }))
    const alert = await within(dialog).findByRole("alert")
    expect(alert).toHaveTextContent(/folder dialog is already open/i)
    expect(alert).toHaveTextContent(/finish or close it/i)
    expect(alert).toHaveTextContent(/try again/i)
    const choose = within(dialog).getByRole("button", { name: "Choose folder" })
    await waitFor(() => expect(choose).toBeEnabled())
    await new Promise((resolve) => setTimeout(resolve, 30))
    expect(pickCalls(server)).toBe(1)
    expect(hasCall(server, "POST", "/api/projects/inspect")).toBe(false)

    await user.click(choose)
    expect(await within(dialog).findByText("/home/u/dev/alpha")).toBeInTheDocument()
    expect(within(dialog).queryByRole("alert")).not.toBeInTheDocument()
    expect(pickCalls(server)).toBe(2)
    expect(hasCall(server, "POST", "/api/projects/inspect", { path: "/home/u/dev/alpha" })).toBe(true)
  })

  it("shows the same busy alert after closing and reopening the modal while a dialog is still pending, then opens on manual retry", async () => {
    const alpha = inspection("alpha", { canonicalPath: "/home/u/dev/alpha" })
    const busy = { status: 409, code: "PICKER_BUSY", message: "A folder dialog is already open." } as const
    const server = createFakeServer({
      pickResults: [busy, busy, { status: "selected", path: "/home/u/dev/alpha" }],
      inspections: { "path:/home/u/dev/alpha": alpha },
    })
    const user = userEvent.setup()
    render(<App fetchImpl={server.fetchImpl} />)
    await screen.findByRole("heading", { level: 2, name: "Add your first project" })
    await user.click(screen.getByRole("button", { name: "Choose a folder." }))
    const dialog = await screen.findByRole("dialog", { name: "Add a project" })
    await user.click(within(dialog).getByRole("button", { name: "Choose folder" }))
    expect(await within(dialog).findByRole("alert")).toHaveTextContent(/folder dialog is already open/i)
    await user.click(within(dialog).getByRole("button", { name: "Cancel" }))
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Add a project" })).not.toBeInTheDocument())

    await user.click(screen.getByRole("button", { name: "Choose a folder." }))
    const reopened = await screen.findByRole("dialog", { name: "Add a project" })
    await user.click(within(reopened).getByRole("button", { name: "Choose folder" }))
    const alert = await within(reopened).findByRole("alert")
    expect(alert).toHaveTextContent(/folder dialog is already open/i)
    expect(alert).toHaveTextContent(/finish or close it/i)
    expect(alert).toHaveTextContent(/try again/i)
    const retry = within(reopened).getByRole("button", { name: "Choose folder" })
    await waitFor(() => expect(retry).toBeEnabled())
    expect(pickCalls(server)).toBe(2)

    await user.click(retry)
    expect(await within(reopened).findByText("/home/u/dev/alpha")).toBeInTheDocument()
    expect(pickCalls(server)).toBe(3)
    expect(hasCall(server, "POST", "/api/projects/inspect", { path: "/home/u/dev/alpha" })).toBe(true)
  })

  it("keeps the dialog open with the alert when inspection fails and lets the user choose another folder", async () => {
    const alpha = inspection("alpha")
    const server = createFakeServer({
      pickResults: [
        { status: "selected", path: "/home/u/dev/plain" },
        { status: "selected", path: "/home/u/dev/alpha" },
      ],
      inspections: { "path:/home/u/dev/alpha": alpha },
      inspectErrors: { "path:/home/u/dev/plain": { status: 400, code: "VALIDATION_ERROR", message: NO_GIT } },
    })
    const user = userEvent.setup()
    render(<App fetchImpl={server.fetchImpl} />)
    await screen.findByRole("heading", { level: 2, name: "Add your first project" })
    await user.click(screen.getByRole("button", { name: "Choose a folder." }))
    const dialog = await screen.findByRole("dialog", { name: "Add a project" })
    await user.click(within(dialog).getByRole("button", { name: "Choose folder" }))
    expect(await within(dialog).findByRole("alert")).toHaveTextContent(NO_GIT)
    expect(within(dialog).queryByRole("button", { name: "Add project" })).not.toBeInTheDocument()
    expect(screen.getByRole("dialog", { name: "Add a project" })).toBeInTheDocument()

    await user.click(within(dialog).getByRole("button", { name: "Choose folder" }))
    expect(await within(dialog).findByText("/home/u/dev/alpha")).toBeInTheDocument()
    expect(within(dialog).queryByRole("alert")).not.toBeInTheDocument()
    await user.click(within(dialog).getByRole("button", { name: "Add project" }))
    await waitFor(() => {
      expect(screen.queryByRole("dialog", { name: "Add a project" })).not.toBeInTheDocument()
    })
    expect(hasCall(server, "POST", "/api/projects", { path: "/home/u/dev/alpha" })).toBe(true)
  })

  it("keeps the dialog open with the alert when adding the inspected folder fails", async () => {
    const alpha = inspection("alpha")
    const server = createFakeServer({
      pickResults: [{ status: "selected", path: "/home/u/dev/alpha" }],
      inspections: { "path:/home/u/dev/alpha": alpha },
      addErrors: { "path:/home/u/dev/alpha": { status: 400, code: "VALIDATION_ERROR", message: "Folder not found." } },
    })
    const user = userEvent.setup()
    render(<App fetchImpl={server.fetchImpl} />)
    await screen.findByRole("heading", { level: 2, name: "Add your first project" })
    await user.click(screen.getByRole("button", { name: "Choose a folder." }))
    const dialog = await screen.findByRole("dialog", { name: "Add a project" })
    await user.click(within(dialog).getByRole("button", { name: "Choose folder" }))
    await within(dialog).findByText("/home/u/dev/alpha")
    await user.click(within(dialog).getByRole("button", { name: "Add project" }))
    expect(await within(dialog).findByRole("alert")).toHaveTextContent("Folder not found.")
    expect(screen.getByRole("dialog", { name: "Add a project" })).toBeInTheDocument()
    expect(server.state.projects).toHaveLength(0)
    await user.click(within(dialog).getByRole("button", { name: "Cancel" }))
    await waitFor(() => {
      expect(screen.queryByRole("dialog", { name: "Add a project" })).not.toBeInTheDocument()
    })
  })

  it("replaces the shell with Local server unavailable when a later add request fails with NETWORK_ERROR", async () => {
    const alpha = inspection("alpha")
    const server = createFakeServer({
      pickResults: [{ status: "selected", path: "/home/u/dev/alpha" }],
      inspections: { "path:/home/u/dev/alpha": alpha },
      addNetworkError: true,
    })
    const user = userEvent.setup()
    render(<App fetchImpl={server.fetchImpl} />)
    await screen.findByRole("heading", { level: 2, name: "Add your first project" })
    await user.click(screen.getByRole("button", { name: "Choose a folder." }))
    const dialog = await screen.findByRole("dialog", { name: "Add a project" })
    await user.click(within(dialog).getByRole("button", { name: "Choose folder" }))
    await within(dialog).findByText("/home/u/dev/alpha")
    await user.click(within(dialog).getByRole("button", { name: "Add project" }))
    const alert = await screen.findByRole("alert")
    expect(within(alert).getByRole("heading", { name: "Local server unavailable" })).toBeInTheDocument()
    expect(alert).toHaveTextContent("stopped or the OpenCode plugin reloaded")
    expect(alert).toHaveTextContent("/dev-rover-ui")
    expect(screen.queryByRole("navigation", { name: "Main navigation" })).not.toBeInTheDocument()
    expect(screen.queryByRole("dialog", { name: "Add a project" })).not.toBeInTheDocument()
    expect(screen.queryByText("/home/u/dev/alpha")).not.toBeInTheDocument()
  })
})
