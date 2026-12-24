import { act, render, renderHook, screen, waitFor, within } from "@testing-library/react"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import userEvent from "@testing-library/user-event"
import { describe, expect, it, vi } from "vitest"
import type {
  ConfigPreviewRequest,
  ConfigPreviewResponse,
  ConfigProperty,
  ConfigResponse,
  ConfigSaveRequest,
  ConfigSaveResponse,
  ConfigTab,
  DiagnosticsReport,
  DiscoverySnapshot,
  ProjectEntry,
} from "../../src/ui/contracts/index.ts"
import { App } from "./App.tsx"
import { configurationRevision, recordConfigurationSaved } from "./configuration-revision.ts"
import { resolveDiagnosticTarget, targetLabel } from "./diagnostics-navigation.ts"
import { invalidateDiagnosticsAfterConfigSave, queryKeys, useRerunDiagnostics } from "./queries.ts"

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
          { name: "tracker-mcp", title: "Tracker server", status: "connected", tools: ["get_issue"], requiredBy: [{ port: "tracker", server: "tracker-mcp" }] },
          { name: "oauth-server", title: "OAuth server", status: "auth_required", tools: [], requiredBy: [{ port: "tracker", server: "oauth-server" }], error: "401 Unauthorized" },
        ],
      },
      skills: {
        status: "ok",
        items: [
          { id: "test-driven-development", name: "Test Driven Development", installed: true, required: true },
          { id: "fixture-release", name: "fixture-release", installed: false, required: true, requiredBy: ["release"] },
        ],
      },
      models: {
        status: "ok",
        items: [{ providerID: "fake", name: "Fake Provider", models: [{ id: "fast" }] }],
        configured: [
          { layer: "default", ref: "fake/fast", offered: true },
          { layer: "cruise", ref: "fake/missing", offered: false },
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

function report(overrides: Partial<DiagnosticsReport> = {}): DiagnosticsReport {
  const findings = overrides.findings ?? [
    {
      severity: "error" as const,
      area: "tracker",
      message: "tracker mcp - MCP server \"tracker-mcp\" lacks: list_comments",
      action: "**MCP server `tracker-mcp` is missing tools.** Enable them.",
      target: { screen: "connect" as const, section: "tracker", property: "tracker.adapter" },
    },
    {
      severity: "error" as const,
      area: "skills",
      message: "release skill fixture-release not found: the [release] legs would fail",
      action: "**Release skill `fixture-release` isn't installed.** Install it or choose another skill.",
    },
    {
      severity: "warning" as const,
      area: "repository",
      message: "repository app · main main · checks: none found in the build files (a run will ask for them)",
      action: "**repository has no local checks.** Set `checks` in `repo.jsonc`.",
      target: { screen: "repos" as const, section: "checks", property: "checks" },
    },
    {
      severity: "warning" as const,
      area: "models",
      message: "models not offered by OpenCode: cruise fake/missing",
      action: "**One or more configured models are unavailable.** Replace the mappings.",
      target: { screen: "settings" as const, section: "models", property: "drive_mode" },
    },
  ]
  return {
    generatedAt: "2026-12-24T10:00:00.000Z",
    findings,
    counts: {
      errors: findings.filter((finding) => finding.severity === "error").length,
      warnings: findings.filter((finding) => finding.severity === "warning").length,
    },
    discovery: snapshot(),
    ...overrides,
  }
}

const TABS: ConfigTab[] = [
  { id: "global", label: "Global", layers: ["user"], description: "Global description." },
  { id: "project", label: "Project", layers: ["project"], description: "Project description." },
  { id: "local", label: "Local", layers: ["local"], description: "Local description." },
  { id: "repo", label: "Repo", layers: ["detected", "hub", "repo"], description: "Repo description." },
]

function prop(pathName: string, label: string, overrides: Partial<ConfigProperty> = {}): ConfigProperty {
  return {
    path: pathName,
    label,
    group: "models",
    groupLabel: "Models and drive modes",
    description: `${label} description`,
    consequences: `${label} consequences`,
    control: "text",
    type: "string",
    constraints: {},
    defaultValue: "",
    hasDefault: false,
    value: "value",
    valuePresent: true,
    source: "default",
    explicitlyConfigured: false,
    explicitlySetToDefault: false,
    provenance: [],
    overridden: false,
    deprecated: false,
    examples: [],
    conditional: { visible: true },
    workflow: { elements: [] },
    dynamic: false,
    redacted: false,
    commandInfluencing: false,
    ...overrides,
  } as ConfigProperty
}

function configResponse(): ConfigResponse {
  return {
    status: "ok",
    context: {
      kind: "hub",
      repository: { name: "alpha", selected: true },
      repositories: [{ name: "alpha" }],
      repositoryPending: false,
    },
    tabs: TABS,
    layers: [
      { id: "user", label: "Global", source: "/home/u/.config/dev-rover/config.jsonc", kind: "config", present: false },
      { id: "project", label: "Project", source: ".dev-rover/config.jsonc", kind: "config", present: true },
      { id: "local", label: "Local", source: ".dev-rover/config.local.jsonc", kind: "config", present: false },
      { id: "detected", label: "Detected checks", source: "detected", kind: "detected", present: false },
      { id: "hub", label: "Repository override", source: ".dev-rover/repos/<repository>.jsonc", kind: "repo", present: false },
      { id: "repo", label: "Repository", source: ".dev-rover/repo.jsonc", kind: "repo", present: false },
    ],
    properties: [
      prop("drive_mode", "Drive mode", {
        control: "select",
        type: "enum",
        allowedValues: ["manual", "eco", "cruise", "expedition"],
        value: { default: "cruise", eco: "fake/fast", cruise: "fake/missing" },
        group: "models",
        groupLabel: "Models and drive modes",
      }),
      prop("checks", "Checks", {
        control: "json",
        type: "array",
        value: [],
        group: "checks",
        groupLabel: "Checks",
      }),
      prop("tracker.adapter", "Tracker adapter", {
        value: "local-md",
        group: "tracker",
        groupLabel: "Task tracker",
      }),
      prop("plan.templates", "Work item templates", {
        control: "map",
        type: "object",
        value: { "*": "builtin:work-item" },
        group: "plan-explore",
        groupLabel: "Plan and explore",
      }),
    ],
    warnings: [],
    revisions: { project: "a".repeat(64), hub: null, repo: null, gitignore: null },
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

interface FakeServerOptions {
  readonly getReport?: () => DiagnosticsReport | Promise<DiagnosticsReport>
  readonly refreshReport?: () => DiagnosticsReport | Promise<DiagnosticsReport>
  readonly config?: ConfigResponse
  readonly discovery?: DiscoverySnapshot
  readonly diagnosticsError?: { status: number; code: string; message: string }
}

interface Call {
  readonly url: string
  readonly method: string
}

function applyConfigEdits(base: ConfigResponse, edits: ConfigPreviewRequest["edits"]): ConfigProperty[] {
  return base.properties.map((property) => {
    const last = [...edits].reverse().find((edit) => edit.path === property.path && edit.layer === "project")
    if (!last) return property
    if (last.kind === "remove") {
      return {
        ...property,
        value: property.defaultValue,
        valuePresent: property.hasDefault,
        source: "default",
        explicitlyConfigured: false,
        provenance: property.provenance.filter((entry) => entry.layer !== "project"),
      }
    }
    return {
      ...property,
      value: last.value,
      valuePresent: true,
      source: ".dev-rover/config.jsonc",
      explicitlyConfigured: true,
      provenance: [{ layer: "project" as const, source: ".dev-rover/config.jsonc", value: last.value, removed: false, isEffective: true }],
    }
  })
}

interface ConfigServerState {
  config: ConfigResponse
}

const SAVED_PROJECT_REVISION = "b".repeat(64)

function handleConfigRequest(state: ConfigServerState, url: string, method: string, init?: RequestInit): Response {
  if (url === "/api/projects/p_single/config/preview" && method === "POST") {
    const request = JSON.parse(String(init?.body)) as ConfigPreviewRequest
    const touched = request.edits.filter((edit) => edit.layer === "project")
    const preview: ConfigPreviewResponse = {
      status: state.config.status,
      context: state.config.context,
      layers: state.config.layers,
      properties: applyConfigEdits(state.config, request.edits),
      warnings: state.config.warnings,
      valid: true,
      issues: [],
      revisions: state.config.revisions,
      affectedFiles: touched.length > 0 ? [{
        layer: "project",
        source: ".dev-rover/config.jsonc",
        operation: "update",
        editable: true,
        previousRevision: state.config.revisions.project,
        revision: SAVED_PROJECT_REVISION,
        diff: "--- .dev-rover/config.jsonc\n+++ .dev-rover/config.jsonc",
      }] : [],
      sensitiveChanges: [],
    }
    return response(preview)
  }
  if (url === "/api/projects/p_single/config/save" && method === "POST") {
    const request = JSON.parse(String(init?.body)) as ConfigSaveRequest
    const previousRevision = state.config.revisions.project
    const properties = applyConfigEdits(state.config, request.edits)
    const revisions = { ...state.config.revisions, project: SAVED_PROJECT_REVISION }
    state.config = { ...state.config, properties, revisions }
    const saved: ConfigSaveResponse = {
      status: "saved",
      files: [{
        layer: "project",
        source: ".dev-rover/config.jsonc",
        status: "replaced",
        editable: true,
        previousRevision,
        revision: SAVED_PROJECT_REVISION,
      }],
      revisions,
      doctor: { lines: [], findings: [] },
    }
    return response(saved)
  }
  return response(state.config)
}

function fakeServer(options: FakeServerOptions = {}) {
  const calls: Call[] = []
  let error = options.diagnosticsError
  const configState: ConfigServerState = { config: options.config ?? configResponse() }
  const fetchImpl = vi.fn(async (url: string, init?: RequestInit) => {
    const method = (init?.method ?? "GET").toUpperCase()
    calls.push({ url, method })
    if (url === "/api/session") return response({ authenticated: true })
    if (url === "/api/status") return response(STATUS)
    if (url === "/api/projects") return response({ projects: [PROJECT], active: { state: "usable", project: PROJECT } })
    if (url === "/api/folders/suggestions") return response({ suggestions: [] })
    if (url === "/api/projects/p_single/diagnostics" && method === "GET") {
      if (error) return response({ error }, error.status)
      return response(await (options.getReport ?? (() => report()))())
    }
    if (url === "/api/projects/p_single/diagnostics/refresh" && method === "POST") {
      return response(await (options.refreshReport ?? (() => report()))())
    }
    if (url.startsWith("/api/projects/p_single/config")) return handleConfigRequest(configState, url, method, init)
    if (url === "/api/projects/p_single/discovery" && method === "GET") return response(options.discovery ?? snapshot())
    return response({ error: { code: "NOT_FOUND", message: "Not found." } }, 404)
  })
  return {
    fetchImpl,
    calls,
    clearError() { error = undefined },
    setError(next: FakeServerOptions["diagnosticsError"]) { error = next },
  }
}

function deferred() {
  let release!: () => void
  const promise = new Promise<void>((resolve) => { release = resolve })
  return { promise, release }
}

async function openDoctor(user: ReturnType<typeof userEvent.setup>) {
  const nav = await screen.findByRole("navigation", { name: "Main navigation" })
  await user.click(within(nav).getByRole("button", { name: "Doctor" }))
}

function badge(): HTMLElement {
  const element = document.querySelector<HTMLElement>(".health-badge")
  if (!element) throw new Error("health badge not rendered")
  return element
}

describe("Doctor view and health badge", () => {
  it("shows a neutral/loading badge, then counts, separated errors/warnings, actions and separate discovery panels", async () => {
    const gate = deferred()
    const server = fakeServer({
      getReport: async () => {
        await gate.promise
        return report()
      },
    })
    const user = userEvent.setup()
    render(<App fetchImpl={server.fetchImpl} />)
    await screen.findByRole("heading", { level: 1, name: "Projects" })
    await waitFor(() => expect(badge()).toHaveAttribute("data-state", "loading"))
    expect(badge()).toHaveTextContent("Health: not checked")
    expect(badge()).toHaveAttribute("aria-busy", "true")

    await openDoctor(user)
    expect(screen.getByRole("heading", { level: 1, name: "Doctor" })).toBeInTheDocument()
    expect(screen.getByText("Running doctor checks and discovery.")).toBeInTheDocument()

    await act(async () => { gate.release() })
    await waitFor(() => expect(badge()).toHaveTextContent("Health: 2 errors, 2 warnings"))
    expect(badge()).toHaveAttribute("data-state", "error")

    const errors = screen.getByRole("region", { name: /Blocking errors/ })
    expect(within(errors).getAllByRole("listitem")).toHaveLength(2)
    expect(within(errors).getByText(/MCP server tracker-mcp is missing tools/)).toBeInTheDocument()
    expect(within(errors).getByText(/Release skill fixture-release isn't installed/)).toBeInTheDocument()
    expect(within(errors).queryByText(/repository has no local checks/)).not.toBeInTheDocument()
    expect(within(errors).queryByText(/One or more configured models are unavailable/)).not.toBeInTheDocument()
    const warnings = screen.getByRole("region", { name: /Warnings/ })
    expect(within(warnings).getAllByRole("listitem")).toHaveLength(2)
    expect(within(warnings).getByText(/repository has no local checks/)).toBeInTheDocument()
    expect(within(warnings).getByText(/One or more configured models are unavailable/)).toBeInTheDocument()
    expect(within(warnings).queryByText(/MCP server tracker-mcp is missing tools/)).not.toBeInTheDocument()
    expect(within(warnings).queryByText(/Release skill fixture-release isn't installed/)).not.toBeInTheDocument()
    expect(screen.getByText("2 errors")).toBeInTheDocument()
    expect(screen.getByText("2 warnings")).toBeInTheDocument()

    const integrations = screen.getByRole("region", { name: /Integration availability/ })
    expect(within(integrations).getByText("OAuth server")).toBeInTheDocument()
    expect(within(integrations).getByText("Sign-in required")).toBeInTheDocument()
    expect(within(integrations).getByText(/never changes doctor findings or badge counts/)).toBeInTheDocument()
    const prerequisites = screen.getByRole("region", { name: /Missing prerequisites/ })
    expect(within(prerequisites).getByText(/lacks: get_diff/)).toBeInTheDocument()
    expect(within(prerequisites).getByText("Install the missing skills.")).toBeInTheDocument()
    expect(badge()).toHaveTextContent("Health: 2 errors, 2 warnings")
  })

  it("shows the clean no-problems state and a healthy badge", async () => {
    const clean = report({ findings: [], discovery: snapshot({
      sections: {
        ...snapshot().sections,
        mcp: { status: "ok", items: [] },
        prerequisites: { status: "ok", items: [] },
      },
    }) })
    const server = fakeServer({ getReport: () => clean })
    const user = userEvent.setup()
    render(<App fetchImpl={server.fetchImpl} />)
    await waitFor(() => expect(badge()).toHaveTextContent("Health: 0 errors, 0 warnings"))
    expect(badge()).toHaveAttribute("data-state", "ok")
    await openDoctor(user)
    expect(await screen.findByRole("heading", { name: "No problems found by doctor." })).toBeInTheDocument()
    expect(screen.queryByRole("region", { name: /Blocking errors/ })).not.toBeInTheDocument()
    expect(screen.queryByRole("region", { name: /Warnings/ })).not.toBeInTheDocument()
    expect(screen.getByText("No missing prerequisites detected.")).toBeInTheDocument()
  })

  it("re-runs discovery before doctor, updating the shared badge, Doctor view and discovery cache", async () => {
    const refreshGate = deferred()
    const refreshed = report({
      generatedAt: "2026-12-24T10:05:00.000Z",
      findings: [{
        severity: "warning",
        area: "tracker",
        message: "tracker local-md in missing-tasks: the folder does not exist yet",
        action: "**The work item folder `missing-tasks` doesn't exist yet.** Run explore.",
        target: { screen: "connect", section: "tracker", property: "tracker.options" },
      }],
      discovery: snapshot({
        generatedAt: "2026-12-24T10:05:00.000Z",
        sections: {
          ...snapshot().sections,
          mcp: { status: "ok", items: [{ name: "fresh-mcp", title: "Fresh server", status: "connected", tools: ["fresh_tool"] }] },
        },
      }),
    })
    const server = fakeServer({
      getReport: () => report(),
      refreshReport: async () => {
        await refreshGate.promise
        return refreshed
      },
    })
    const user = userEvent.setup()
    render(<App fetchImpl={server.fetchImpl} />)
    await waitFor(() => expect(badge()).toHaveTextContent("Health: 2 errors, 2 warnings"))
    await openDoctor(user)
    await screen.findByRole("region", { name: /Blocking errors/ })
    await user.click(screen.getByRole("button", { name: "Re-run" }))
    const rerunButton = screen.getByRole("button", { name: "Re-running." })
    expect(rerunButton).toBeDisabled()
    expect(rerunButton).toHaveAttribute("aria-busy", "true")
    await act(async () => { refreshGate.release() })
    await waitFor(() => expect(badge()).toHaveTextContent("Health: 0 errors, 1 warning"))
    expect(await screen.findByText(/The work item folder missing-tasks doesn't exist yet/)).toBeInTheDocument()
    expect(server.calls.some((call) => call.method === "POST" && call.url === "/api/projects/p_single/diagnostics/refresh")).toBe(true)
    expect(server.calls.findIndex((call) => call.url === "/api/projects/p_single/diagnostics" && call.method === "GET"))
      .toBeLessThan(server.calls.findIndex((call) => call.url === "/api/projects/p_single/diagnostics/refresh" && call.method === "POST"))
  })

  it("updates the shared discovery cache with the snapshot refreshed before doctor", async () => {
    const refreshed = report({
      discovery: snapshot({
        generatedAt: "2026-12-24T10:05:00.000Z",
        sections: {
          ...snapshot().sections,
          mcp: { status: "ok", items: [{ name: "fresh-mcp", title: "Fresh server", status: "connected", tools: ["fresh_tool"] }] },
        },
      }),
    })
    const server = fakeServer({ refreshReport: () => refreshed })
    const client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } })
    client.setQueryData(queryKeys.discovery("p_single"), snapshot())
    const wrapper = ({ children }: { children: React.ReactNode }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>
    const { result } = renderHook(() => useRerunDiagnostics("p_single", 0, server.fetchImpl), { wrapper })
    await act(async () => {
      await result.current.mutateAsync("p_single")
    })
    expect(client.getQueryData(queryKeys.diagnostics("p_single", 0))).toEqual(refreshed)
    expect(client.getQueryData<DiscoverySnapshot>(queryKeys.discovery("p_single"))?.sections.mcp.items[0]?.name).toBe("fresh-mcp")
  })

  it("navigates a finding with a target, focuses the property, falls back to All settings and leaves no-target findings without a link", async () => {
    const findings = [
      {
        severity: "warning" as const,
        area: "models",
        message: "models not offered by OpenCode: cruise fake/missing",
        action: "**One or more configured models are unavailable.** Replace the mappings.",
        target: { screen: "settings" as const, section: "models", property: "drive_mode" },
      },
      {
        severity: "warning" as const,
        area: "repository",
        message: "repository app none found in the build files",
        action: "**repository has no local checks.** Set `checks` in `repo.jsonc`.",
        target: { screen: "repos" as const, section: "checks", property: "checks", repository: "alpha" },
      },
      {
        severity: "warning" as const,
        area: "skills",
        message: "missing skills: fixture-release",
        action: "**Recommended skills are missing.** Run `npx skills add addyosmani/agent-skills`.",
      },
    ]
    const customReport = report({ findings })
    const server = fakeServer({ getReport: () => customReport })
    const user = userEvent.setup()
    render(<App fetchImpl={server.fetchImpl} />)
    await waitFor(() => expect(badge()).toHaveTextContent("Health: 0 errors, 3 warnings"))
    await openDoctor(user)
    await screen.findByRole("region", { name: /Warnings/ })

    expect(screen.getByText(/Recommended skills are missing/)).toBeInTheDocument()
    expect(screen.queryByRole("button", { name: /missing skills: fixture-release/ })).not.toBeInTheDocument()

    const driveButton = screen.getByRole("button", { name: /Go to All settings: drive_mode/ })
    await user.click(driveButton)
    expect(await screen.findByRole("heading", { level: 1, name: "All settings" })).toBeInTheDocument()
    await waitFor(() => {
      const row = document.getElementById("setting-drive_mode")
      expect(row).toHaveClass("is-focused")
      expect(row?.querySelector(".setting-summary")).toHaveFocus()
      expect(row?.querySelector(".setting-summary")).toHaveAttribute("aria-expanded", "true")
    })
    expect(screen.queryByText(/arrives in a later slice; All settings focused/)).not.toBeInTheDocument()

    const nav = screen.getByRole("navigation", { name: "Main navigation" })
    await user.click(within(nav).getByRole("button", { name: "Doctor" }))
    await screen.findByRole("region", { name: /Warnings/ })
    const reposButton = screen.getByRole("button", { name: /Go to Repos \(opens All settings\): checks/ })
    await user.click(reposButton)
    expect(await screen.findByRole("heading", { level: 1, name: "All settings" })).toBeInTheDocument()
    expect(await screen.findByText(/Repos arrives in a later slice; All settings focused the matching setting instead/)).toBeInTheDocument()
    await waitFor(() => expect(screen.getByLabelText("Repository")).toHaveValue("alpha"))
    expect(screen.getByRole("tab", { name: "Repo" })).toHaveAttribute("aria-selected", "true")
    await waitFor(() => {
      const row = document.getElementById("setting-checks")
      expect(row).toHaveClass("is-focused")
      expect(row?.querySelector(".setting-summary")).toHaveFocus()
    })
  })

  it("refreshes the badge and Doctor view after a configuration save revision invalidation", async () => {
    let current = report({
      findings: [{
        severity: "error",
        area: "config",
        message: "config repos.catalog / repos.resolve are ignored: repository paths come from discovery",
        action: "**`repos.catalog` and `repos.resolve` are no longer used.** Remove them.",
        target: { screen: "settings", section: "repos", property: "repos.catalog" },
      }],
      discovery: snapshot(),
    })
    const server = fakeServer({ getReport: () => current })
    const user = userEvent.setup()
    render(<App fetchImpl={server.fetchImpl} />)
    await waitFor(() => expect(badge()).toHaveTextContent("Health: 1 error, 0 warnings"))
    await openDoctor(user)
    await screen.findByText(/repos.catalog and repos.resolve are no longer used/)

    current = report({
      generatedAt: "2026-12-24T10:10:00.000Z",
      findings: [{
        severity: "warning",
        area: "skills",
        message: "missing skills: fixture-release",
        action: "**Recommended skills are missing.** Run `npx skills add addyosmani/agent-skills`.",
      }],
    })
    await act(async () => { recordConfigurationSaved() })
    await waitFor(() => expect(badge()).toHaveTextContent("Health: 0 errors, 1 warning"))
    expect(await screen.findByText(/Recommended skills are missing/)).toBeInTheDocument()
    expect(screen.queryByText(/repos.catalog and repos.resolve are no longer used/)).not.toBeInTheDocument()
    expect(server.calls.filter((call) => call.url === "/api/projects/p_single/diagnostics" && call.method === "GET").length).toBeGreaterThanOrEqual(2)
  })

  it("refreshes diagnostics, the badge and the Doctor view after a confirmed configuration save in All settings", async () => {
    let current = report({
      findings: [{
        severity: "error",
        area: "config",
        message: "config .dev-rover/config.jsonc · tracker.adapter: unsupported adapter",
        action: "**Select a supported tracker adapter.** Save the change in All settings.",
        target: { screen: "connect", section: "tracker", property: "tracker.adapter" },
      }],
    })
    const server = fakeServer({ getReport: () => current, config: configResponse() })
    const user = userEvent.setup()
    render(<App fetchImpl={server.fetchImpl} />)
    await waitFor(() => expect(badge()).toHaveTextContent("Health: 1 error, 0 warnings"))
    await openDoctor(user)
    const errors = await screen.findByRole("region", { name: /Blocking errors/ })
    expect(within(errors).getByText(/Select a supported tracker adapter/)).toBeInTheDocument()

    const nav = screen.getByRole("navigation", { name: "Main navigation" })
    await user.click(within(nav).getByRole("button", { name: "All settings" }))
    const tracker = await screen.findByRole("article", { name: "Tracker adapter" })
    const input = within(tracker).getByLabelText("Tracker adapter value")
    await user.clear(input)
    await user.type(input, "jira")
    const review = screen.getByRole("button", { name: "Review and save" })
    await waitFor(() => expect(review).toBeEnabled())
    await user.click(review)
    const dialog = await screen.findByRole("dialog", { name: "Review and save configuration" })
    const diagnosticsGetsBefore = server.calls.filter((call) => call.url === "/api/projects/p_single/diagnostics" && call.method === "GET").length

    current = report({
      generatedAt: "2026-12-24T10:10:00.000Z",
      findings: [{
        severity: "warning",
        area: "skills",
        message: "missing skills: fixture-release",
        action: "**Recommended skills are missing.** Run `npx skills add addyosmani/agent-skills`.",
      }],
    })
    await user.click(within(dialog).getByRole("checkbox", { name: /I reviewed the affected files/ }))
    await user.click(within(dialog).getByRole("button", { name: "Save changes" }))
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument())
    expect(server.calls.some((call) => call.url === "/api/projects/p_single/config/save" && call.method === "POST")).toBe(true)

    await waitFor(() => expect(badge()).toHaveTextContent("Health: 0 errors, 1 warning"))
    expect(server.calls.filter((call) => call.url === "/api/projects/p_single/diagnostics" && call.method === "GET").length).toBeGreaterThan(diagnosticsGetsBefore)
    await openDoctor(user)
    expect(await screen.findByText(/Recommended skills are missing/)).toBeInTheDocument()
    expect(screen.queryByText(/Select a supported tracker adapter/)).not.toBeInTheDocument()
  })

  it("shows an actionable report and error badge for an unconfigured or broken project", async () => {
    const broken = report({
      findings: [{
        severity: "error",
        area: "config",
        message: "doctor dev-rover configuration problems: .dev-rover/config.jsonc: dev-rover is not configured for this project: run /dev-rover setup",
        action: "**Configuration is incomplete.** Run `/dev-rover setup` to create or complete it.",
      }],
      discovery: snapshot({
        sections: {
          ...snapshot().sections,
          prerequisites: {
            status: "failed",
            items: [],
            detail: "dev-rover configuration problems: .dev-rover/config.jsonc: dev-rover is not configured for this project",
            guidance: "Fix the configuration problems shown above or in All settings, then refresh discovery or run /dev-rover doctor.",
          },
        },
      }),
    })
    const server = fakeServer({ getReport: () => broken })
    const user = userEvent.setup()
    render(<App fetchImpl={server.fetchImpl} />)
    await waitFor(() => expect(badge()).toHaveTextContent("Health: 1 error, 0 warnings"))
    await openDoctor(user)
    const errors = await screen.findByRole("region", { name: /Blocking errors/ })
    expect(within(errors).getByText(/Configuration is incomplete/)).toBeInTheDocument()
    expect(within(errors).getByText(/dev-rover is not configured for this project/)).toBeInTheDocument()
    expect(within(errors).queryByRole("button")).not.toBeInTheDocument()
    expect(screen.getByText(/Prerequisites discovery failed/)).toBeInTheDocument()
  })

  it("renders a broken template configuration finding and focuses its fallback Work items property", async () => {
    const brokenTemplate = report({
      findings: [{
        severity: "error",
        area: "config",
        message: "config .dev-rover/config.jsonc · plan.templates.*: template builtin:missing not found",
        action: "**Fix `plan.templates.*` in `.dev-rover/config.jsonc`.** Choose a built-in template name or a Markdown file under `.dev-rover/`.",
        target: { screen: "work-items", section: "plan-explore", property: "plan.templates" },
      }],
    })
    const server = fakeServer({ getReport: () => brokenTemplate })
    const user = userEvent.setup()
    render(<App fetchImpl={server.fetchImpl} />)
    await waitFor(() => expect(badge()).toHaveTextContent("Health: 1 error, 0 warnings"))
    await openDoctor(user)
    const errors = await screen.findByRole("region", { name: /Blocking errors/ })
    expect(within(errors).getByText(/Fix plan\.templates\.\* in \.dev-rover\/config\.jsonc/)).toBeInTheDocument()
    await user.click(screen.getByRole("button", { name: /Go to Work items \(opens All settings\): plan\.templates/ }))
    expect(await screen.findByText(/Work items arrives in a later slice; All settings focused the matching setting instead/)).toBeInTheDocument()
    await waitFor(() => {
      const row = document.getElementById("setting-plan.templates")
      expect(row).toHaveClass("is-focused")
      expect(row?.querySelector(".setting-summary")).toHaveFocus()
    })
  })

  it("shows a Doctor error state with retry and keeps the badge neutral until a report arrives", async () => {
    const failingServer = fakeServer({ diagnosticsError: { status: 500, code: "INTERNAL_ERROR", message: "Internal server error." } })
    const user = userEvent.setup()
    render(<App fetchImpl={failingServer.fetchImpl} />)
    await screen.findByRole("heading", { level: 1, name: "Projects" })
    await waitFor(() => expect(badge()).toHaveAttribute("data-state", "neutral"))
    expect(badge()).toHaveTextContent("Health: not checked")
    await openDoctor(user)
    expect(await screen.findByRole("heading", { name: "Doctor could not be loaded" })).toBeInTheDocument()
    failingServer.clearError()
    await user.click(screen.getByRole("button", { name: "Retry" }))
    expect(await screen.findByRole("region", { name: /Blocking errors/ })).toBeInTheDocument()
    await waitFor(() => expect(badge()).toHaveTextContent("Health: 2 errors, 2 warnings"))
  })

  it("keys diagnostics by project and revision and invalidates both caches after save", () => {
    expect(queryKeys.diagnostics("p_single", 0)).not.toEqual(queryKeys.diagnostics("p_single", 1))
    expect(queryKeys.diagnostics("p_single", 0)).not.toEqual(queryKeys.diagnostics("p_other", 0))
    const client = { invalidateQueries: vi.fn().mockResolvedValue(undefined) } as unknown as QueryClient
    const before = configurationRevision()
    invalidateDiagnosticsAfterConfigSave(client, "p_single")
    expect(configurationRevision()).toBe(before + 1)
    expect(client.invalidateQueries).toHaveBeenCalledWith({ queryKey: queryKeys.diagnosticsPrefix("p_single") })
    expect(client.invalidateQueries).toHaveBeenCalledWith({ queryKey: queryKeys.discovery("p_single") })
  })
})

describe("diagnostic target routing", () => {
  it("routes settings directly and falls back other screens to All settings with the same focus", () => {
    expect(resolveDiagnosticTarget({ screen: "settings", property: "tracker.adapter" })).toEqual({
      sectionId: "settings",
      focus: { property: "tracker.adapter" },
    })
    for (const [screen, property] of [
      ["connect", "tracker.adapter"],
      ["repos", "checks"],
      ["workflow", "vcs.push_branch"],
      ["work-items", "plan.templates"],
    ] as const) {
      const route = resolveDiagnosticTarget({ screen, property, repository: "alpha" })
      expect(route).toEqual({
        sectionId: "settings",
        focus: { property, repository: "alpha", fallbackScreen: screen },
      })
    }
    expect(resolveDiagnosticTarget(undefined)).toBeUndefined()
    expect(resolveDiagnosticTarget({ screen: "settings" } as never)).toBeUndefined()
    expect(targetLabel({ screen: "settings", property: "tracker.adapter" })).toBe("Go to All settings: tracker.adapter")
    expect(targetLabel({ screen: "repos", property: "checks" })).toBe("Go to Repos (opens All settings): checks")
  })
})
