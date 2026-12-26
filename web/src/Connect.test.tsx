import { cleanup, configure, fireEvent, render, screen, waitFor, within } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type {
  ConfigPreviewRequest,
  ConfigPreviewResponse,
  ConfigProperty,
  ConfigPropertyEdit,
  ConfigResponse,
  ConfigSaveRequest,
  ConfigSaveResponse,
  ConnectionTestRequest,
  ConnectionTestResult,
  DiscoverySnapshot,
  IntegrationAdapter,
  IntegrationCatalog,
  IntegrationField,
  ProjectEntry,
} from "../../src/ui/contracts/index.ts"
import { App } from "./App.tsx"
import { computeIntegrationBadge } from "./components/connect/model.ts"
import { useConfigDraftStore } from "./draftStore.ts"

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

const OLD_REVISION = "a".repeat(64)
const NEW_REVISION = "b".repeat(64)
const SECRET = "super-secret-value"

function field(key: string, label: string, overrides: Partial<IntegrationField> = {}): IntegrationField {
  const required = overrides.required ?? false
  return {
    path: `options.${key}`,
    key,
    label,
    help: `${label} help`,
    control: "text",
    type: "string",
    constraints: required ? { required: true } : {},
    required,
    hasDefault: false,
    credential: false,
    sensitive: false,
    ...overrides,
  }
}

function adapter(name: string, label: string, extra: Partial<IntegrationAdapter> = {}): IntegrationAdapter {
  return {
    name,
    label,
    description: `${label} adapter`,
    kind: "built-in",
    base: name,
    source: "built-in",
    sourceLabel: "built-in",
    fields: [],
    test: { kind: "none", supportsWorkItemId: false, summary: "Validates adapter resolution and options only." },
    ...extra,
  }
}

function catalogFixture(): IntegrationCatalog {
  return {
    problems: [],
    ports: [
      {
        port: "tracker", label: "Tracker", description: "Where dev-rover reads and updates work items.",
        adapters: [
          adapter("local-md", "Local Markdown", {
            fields: [
              field("dir", "Markdown directory", { defaultValue: "tasks", hasDefault: true }),
              field("prefix", "Work item ID prefix", { defaultValue: "DR", hasDefault: true }),
              field("token", "Access token", { credential: true, sensitive: true, help: `Access token help (token=${SECRET}).`, defaultValue: SECRET, hasDefault: true }),
            ],
            test: { kind: "tracker-fetch", supportsWorkItemId: true, summary: "Reads one existing Markdown work item by ID without changing it." },
          }),
          adapter("jira", "Jira Cloud", {
            kind: "preset", base: "mcp", source: "bundled", sourceLabel: "bundled",
            fields: [
              field("server", "Atlassian MCP server", { defaultValue: "atlassian-jira", hasDefault: true }),
              field("cloudId", "Jira site", { required: true, examples: ["acme.atlassian.net"] }),
              field("project", "Jira project key", { required: true }),
              field("capture", "Capture fields", { control: "json", type: "object" }),
            ],
            mcp: { serverField: "server", requiredTools: ["getJiraIssue", "searchJiraIssuesUsingJql"], serverDefault: "atlassian-jira" },
            test: { kind: "tracker-fetch", supportsWorkItemId: true, summary: "Checks the Atlassian MCP server and tools, then reads one issue by ID." },
          }),
          adapter("youtrack", "Youtrack", {
            kind: "preset", base: "mcp", source: "custom", sourceLabel: ".dev-rover/adapters/youtrack/preset.jsonc",
            fields: [
              field("server", "MCP server", { defaultValue: "youtrack", hasDefault: true }),
              field("project", "Project", { required: true }),
            ],
            mcp: { serverField: "server", requiredTools: ["get_issue"], serverDefault: "youtrack" },
            test: { kind: "mcp", supportsWorkItemId: false, summary: "Checks the MCP server and required tools through discovery." },
          }),
        ],
      },
      {
        port: "forge", label: "Forge / git hosting", description: "Where dev-rover opens and tracks pull requests.",
        adapters: [
          adapter("none", "None (disabled)"),
          adapter("github", "GitHub", {
            kind: "preset", base: "script", source: "bundled", sourceLabel: "bundled",
            fields: [field("merge_method", "Merge method", { control: "select", type: "enum", constraints: { allowedValues: ["merge", "squash", "rebase"] }, defaultValue: "merge", hasDefault: true })],
            test: { kind: "github-forge", supportsWorkItemId: false, summary: "Validates the GitHub origin and runs gh auth status." },
          }),
        ],
      },
      {
        port: "ci", label: "CI", description: "The remote build service dev-rover waits for after a push.",
        adapters: [
          adapter("none", "None (disabled)"),
          adapter("jenkins", "Jenkins", {
            kind: "preset", base: "mcp", source: "bundled", sourceLabel: "bundled",
            fields: [
              field("server", "Jenkins MCP server", { defaultValue: "jenkins", hasDefault: true }),
              field("pipelines", "Jenkins jobs", { control: "json", type: "json", required: true }),
              field("search_if_no_match", "Search jobs off the rule", {
                control: "boolean", type: "boolean", defaultValue: false, hasDefault: true,
                conditional: { key: "pipelines", operator: "present", reason: "Shown when Jenkins job rules are configured." },
              }),
            ],
            mcp: { serverField: "server", requiredTools: ["get_build"], serverDefault: "jenkins" },
            test: { kind: "mcp", supportsWorkItemId: false, summary: "Checks the Jenkins MCP server and required tools." },
          }),
        ],
      },
      {
        port: "release", label: "Release", description: "How release-marked legs publish artifacts for later legs.",
        adapters: [
          adapter("none", "None (disabled)"),
          adapter("skill", "OpenCode skill", {
            fields: [field("skill", "Release skill", { required: true })],
            test: { kind: "release-skill", supportsWorkItemId: false, summary: "Checks that the configured release skill is installed." },
          }),
          adapter("command", "Command", {
            fields: [field("publish", "Publish command", { required: true, sensitive: true })],
          }),
        ],
      },
    ],
  }
}

function snapshot(overrides: Partial<DiscoverySnapshot> = {}): DiscoverySnapshot {
  return {
    generatedAt: "2026-12-24T10:00:00.000Z",
    sections: {
      mcp: {
        status: "ok",
        items: [
          { name: "atlassian-jira", status: "connected", tools: ["getJiraIssue", "searchJiraIssuesUsingJql"] },
          { name: "jenkins", status: "connected", tools: ["get_build"] },
          { name: "auth-server", status: "auth_required", tools: [] },
        ],
      },
      skills: { status: "ok", items: [{ id: "publish-library", name: "Publish library", installed: true }, { id: "missing-skill", name: "missing-skill", installed: false }] },
      models: { status: "ok", items: [] },
      prerequisites: { status: "ok", items: [] },
    },
    ...overrides,
  }
}

function prop(pathName: string, label: string, overrides: Partial<ConfigProperty> = {}): ConfigProperty {
  return {
    path: pathName,
    label,
    group: "tracker",
    groupLabel: "Task tracker",
    description: `${label} description`,
    consequences: `${label} consequences`,
    control: "text",
    type: "string",
    constraints: {},
    defaultValue: null,
    hasDefault: false,
    value: null,
    valuePresent: false,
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

function projectValue(layer: "project", value: unknown) {
  return [{ layer, source: ".dev-rover/config.jsonc", value, removed: false, isEffective: true }]
}

function configFixture(): ConfigResponse {
  return {
    status: "ok",
    context: { kind: "single", repository: { name: "configured", selected: true }, repositories: [{ name: "configured" }], repositoryPending: false },
    tabs: [],
    layers: [],
    warnings: [],
    revisions: { project: OLD_REVISION, hub: null, repo: null, gitignore: null },
    properties: [
      prop("tracker.adapter", "Tracker adapter", {
        value: "local-md", valuePresent: true, source: ".dev-rover/config.jsonc", explicitlyConfigured: true,
        provenance: projectValue("project", "local-md"),
      }),
      prop("tracker.options", "Tracker options", {
        control: "map", type: "object", value: { dir: "tasks", token: SECRET }, valuePresent: true, redacted: true,
        source: ".dev-rover/config.jsonc", explicitlyConfigured: true, dynamic: true, collection: { kind: "map", dynamic: true },
        provenance: projectValue("project", { dir: "tasks", token: SECRET }),
      }),
      prop("tracker.options.dir", "Markdown directory", {
        value: "tasks", valuePresent: true, defaultValue: "tasks", hasDefault: true,
        source: ".dev-rover/config.jsonc", explicitlyConfigured: true, dynamic: true,
        provenance: projectValue("project", "tasks"),
      }),
      prop("tracker.options.token", "Access token", {
        value: SECRET, valuePresent: true, redacted: true,
        source: ".dev-rover/config.jsonc", explicitlyConfigured: true, dynamic: true,
        provenance: projectValue("project", SECRET),
      }),
      prop("forge.adapter", "Forge adapter", { value: "none", valuePresent: true, defaultValue: "none", hasDefault: true, source: "default" }),
      prop("forge.options", "Forge options", { control: "map", type: "object", value: {}, valuePresent: true, source: "default" }),
      prop("ci.adapter", "CI adapter", { value: "none", valuePresent: true, defaultValue: "none", hasDefault: true, source: "default" }),
      prop("ci.options", "CI options", { control: "map", type: "object", value: {}, valuePresent: true, source: "default" }),
      prop("release.adapter", "Release adapter", { value: "none", valuePresent: true, defaultValue: "none", hasDefault: true, source: "default" }),
      prop("release.options", "Release options", { control: "map", type: "object", value: {}, valuePresent: true, source: "default" }),
    ],
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T
}

function redactOptions(options: Record<string, unknown>): Record<string, unknown> {
  if ("token" in options) return { ...options, token: "[redacted]" }
  return options
}

function isIndexSegment(segment: string): boolean {
  return /^(0|[1-9]\d*)$/.test(segment)
}

function setNested(target: unknown, segments: string[], value: unknown): unknown {
  if (segments.length === 0) return clone(value)
  const [head, ...rest] = segments
  if (Array.isArray(target)) {
    if (!isIndexSegment(head!)) return target
    const copy = [...target]
    const index = Number(head)
    if (rest.length === 0) copy[index] = clone(value)
    else copy[index] = setNested(copy[index], rest, value)
    return copy
  }
  const base: Record<string, unknown> = isRecord(target) ? { ...target } : {}
  if (rest.length === 0) base[head!] = clone(value)
  else base[head!] = setNested(base[head!], rest, value)
  return base
}

function deleteNested(target: unknown, segments: string[]): unknown {
  if (segments.length === 0) return target
  const [head, ...rest] = segments
  if (Array.isArray(target)) {
    if (!isIndexSegment(head!)) return target
    const copy = [...target]
    const index = Number(head)
    if (rest.length === 0) copy.splice(index, 1)
    else copy[index] = deleteNested(copy[index], rest)
    return copy
  }
  if (!isRecord(target)) return target
  const copy = { ...target }
  if (rest.length === 0) delete copy[head!]
  else if (Object.hasOwn(copy, head!)) copy[head!] = deleteNested(copy[head!], rest)
  return copy
}

type PortName = "tracker" | "forge" | "ci" | "release"
const PORT_NAMES: readonly PortName[] = ["tracker", "forge", "ci", "release"]

function portEditOf(pathName: string): { port: PortName; rest: string } | undefined {
  const match = /^(tracker|forge|ci|release)\.(.+)$/.exec(pathName)
  if (!match) return undefined
  return { port: match[1] as PortName, rest: match[2]! }
}

function initialOptions(props: Map<string, ConfigProperty>): Record<PortName, Record<string, unknown>> {
  const options = {} as Record<PortName, Record<string, unknown>>
  for (const port of PORT_NAMES) {
    const value = props.get(`${port}.options`)?.value
    options[port] = isRecord(value) ? clone(value) : {}
  }
  return options
}

function applyAdapterEdit(props: Map<string, ConfigProperty>, port: PortName, edit: ConfigPropertyEdit): void {
  const path = `${port}.adapter`
  const current = props.get(path)!
  if (edit.kind === "set") {
    props.set(path, { ...current, value: edit.value, valuePresent: true, source: ".dev-rover/config.jsonc", explicitlyConfigured: true, provenance: projectValue("project", edit.value) })
  } else {
    props.set(path, { ...current, value: current.defaultValue, source: "default", explicitlyConfigured: false, provenance: [] })
  }
}

function updateOptionsProperty(props: Map<string, ConfigProperty>, port: PortName, options: Record<PortName, Record<string, unknown>>): void {
  const value = redactOptions(options[port]!)
  const explicit = Object.keys(value).length > 0
  props.set(`${port}.options`, {
    ...props.get(`${port}.options`)!,
    value,
    valuePresent: true,
    source: explicit ? ".dev-rover/config.jsonc" : "default",
    explicitlyConfigured: explicit,
    provenance: explicit ? projectValue("project", value) : [],
  })
}

function applyOptionsContainerEdit(props: Map<string, ConfigProperty>, options: Record<PortName, Record<string, unknown>>, port: PortName, edit: ConfigPropertyEdit): void {
  if (edit.kind === "set" && isRecord(edit.value)) options[port] = clone(edit.value)
  else options[port] = {}
  updateOptionsProperty(props, port, options)
  for (const key of Object.keys(options[port]!)) props.delete(`${port}.options.${key}`)
}

function applyNestedOptionEdit(props: Map<string, ConfigProperty>, options: Record<PortName, Record<string, unknown>>, port: PortName, edit: ConfigPropertyEdit, rest: string): void {
  const relative = rest.slice("options.".length).split(".")
  options[port] = (edit.kind === "set" ? setNested(options[port]!, relative, edit.value) : deleteNested(options[port]!, relative)) as Record<string, unknown>
  updateOptionsProperty(props, port, options)
  const key = relative[0]!
  if (relative.length === 1) {
    if (edit.kind === "set") {
      props.set(edit.path, prop(edit.path, key, {
        value: edit.value, valuePresent: true, source: ".dev-rover/config.jsonc", explicitlyConfigured: true,
        dynamic: true, provenance: projectValue("project", edit.value),
      }))
    } else {
      props.delete(edit.path)
    }
    return
  }
  const fieldPath = `${port}.options.${key}`
  const current = props.get(fieldPath)
  if (current) {
    const value = clone(options[port]![key])
    props.set(fieldPath, {
      ...current, value, valuePresent: true, source: ".dev-rover/config.jsonc", explicitlyConfigured: true,
      dynamic: true, provenance: projectValue("project", value),
    })
  }
}

function applyProjectEdit(props: Map<string, ConfigProperty>, options: Record<PortName, Record<string, unknown>>, edit: ConfigPropertyEdit): void {
  if (edit.layer !== "project") return
  const target = portEditOf(edit.path)
  if (!target) return
  if (target.rest === "adapter") applyAdapterEdit(props, target.port, edit)
  else if (target.rest === "options") applyOptionsContainerEdit(props, options, target.port, edit)
  else if (target.rest.startsWith("options.")) applyNestedOptionEdit(props, options, target.port, edit, target.rest)
}

function missingRequired(props: Map<string, ConfigProperty>, path: string, message: string): ConfigPreviewResponse["issues"][number] | undefined {
  return props.get(path)?.value ? undefined : { source: ".dev-rover/config.jsonc", path, message }
}

function candidateIssues(props: Map<string, ConfigProperty>): ConfigPreviewResponse["issues"] {
  const issues: Array<ConfigPreviewResponse["issues"][number] | undefined> = []
  const trackerAdapter = props.get("tracker.adapter")?.value
  if (trackerAdapter === "jira") {
    issues.push(missingRequired(props, "tracker.options.cloudId", "Jira site is required."))
    issues.push(missingRequired(props, "tracker.options.project", "Jira project key is required."))
  }
  if (trackerAdapter === "youtrack") issues.push(missingRequired(props, "tracker.options.project", "Project is required."))
  if (props.get("ci.adapter")?.value === "jenkins") issues.push(missingRequired(props, "ci.options.pipelines", "Jenkins jobs is required."))
  if (props.get("release.adapter")?.value === "skill") issues.push(missingRequired(props, "release.options.skill", "Release skill is required."))
  return issues.filter((issue): issue is NonNullable<typeof issue> => issue !== undefined)
}

function previewAffectedFiles(request: ConfigPreviewRequest): ConfigPreviewResponse["affectedFiles"] {
  if (request.edits.length === 0) return []
  const diffLines = ["--- .dev-rover/config.jsonc", "+++ .dev-rover/config.jsonc", ...request.edits.map((edit) => `+${edit.path}`)]
  return [{
    layer: "project",
    source: ".dev-rover/config.jsonc",
    operation: "update",
    editable: true,
    previousRevision: OLD_REVISION,
    revision: NEW_REVISION,
    diff: diffLines.join("\n"),
  }]
}

function previewResponse(base: ConfigResponse, request: ConfigPreviewRequest): ConfigPreviewResponse {
  const props = new Map(base.properties.map((property) => [property.path, clone(property)]))
  const options = initialOptions(props)
  for (const edit of request.edits) applyProjectEdit(props, options, edit)
  const issues = candidateIssues(props)
  return {
    status: "ok",
    context: base.context,
    layers: base.layers,
    properties: [...props.values()],
    warnings: [],
    valid: issues.length === 0,
    issues,
    revisions: base.revisions,
    affectedFiles: previewAffectedFiles(request),
    sensitiveChanges: request.edits
      .filter((edit) => edit.path.endsWith(".options.publish") || edit.path.endsWith(".options.skill"))
      .map((edit) => ({ layer: "project", path: edit.path, label: "Command", operation: edit.kind, warning: `${edit.path} influences commands dev-rover runs.` })),
  }
}

function response(body: unknown, status = 200): Response {
  const payload = JSON.stringify(body)
  return { ok: status >= 200 && status < 300, status, json: async () => JSON.parse(payload) as unknown } as Response
}

interface FakeConnectServer {
  state: {
    catalog: IntegrationCatalog
    config: ConfigResponse
    discovery: DiscoverySnapshot
    preview: (request: ConfigPreviewRequest, base: ConfigResponse) => ConfigPreviewResponse
    save: (request: ConfigSaveRequest, base: ConfigResponse) => { status: number; body: unknown }
    connectionTest: (request: ConnectionTestRequest) => ConnectionTestResult
    previewRequests: ConfigPreviewRequest[]
    saveRequests: ConfigSaveRequest[]
    testRequests: ConnectionTestRequest[]
    discoveryGets: number
    refreshCalls: number
  }
  fetchImpl: ReturnType<typeof vi.fn>
}

function makeServer(overrides: { catalog?: IntegrationCatalog; config?: ConfigResponse; discovery?: DiscoverySnapshot } = {}): FakeConnectServer {
  const state: FakeConnectServer["state"] = {
    catalog: overrides.catalog ?? catalogFixture(),
    config: overrides.config ?? configFixture(),
    discovery: overrides.discovery ?? snapshot(),
    preview: (request, base) => previewResponse(base, request),
    save: (_request, base) => ({
      status: 200,
      body: {
        status: "saved",
        files: [{ layer: "project", source: ".dev-rover/config.jsonc", status: "replaced", editable: true, previousRevision: base.revisions.project, revision: NEW_REVISION }],
        revisions: { ...base.revisions, project: NEW_REVISION },
        doctor: { lines: ["V config"], findings: [] },
      } satisfies ConfigSaveResponse,
    }),
    connectionTest: (request) => request.port === "tracker" && request.trackerWorkItemId
      ? {
        port: "tracker", adapter: "local-md", status: "success",
        message: `Read ${request.trackerWorkItemId} · Fix login.`,
        details: ["Status: ready", "Acceptance criteria found: 2. No work item was changed."],
      }
      : { port: request.port, adapter: "unknown", status: "unsupported-live-test", message: "Configuration is valid; no live test was run.", guidance: "Enter an existing work-item ID and run the test again." },
    previewRequests: [],
    saveRequests: [],
    testRequests: [],
    discoveryGets: 0,
    refreshCalls: 0,
  }
  const fetchImpl = vi.fn(async (url: string, init?: RequestInit) => {
    const method = (init?.method ?? "GET").toUpperCase()
    if (method === "POST") return postRoute(url, init, state)
    return getRoute(url, state)
  })
  return { state, fetchImpl }
}

function getRoute(url: string, state: FakeConnectServer["state"]): Response {
  if (url === "/api/session") return response({ authenticated: true })
  if (url === "/api/status") return response(STATUS)
  if (url === "/api/projects") return response({ projects: [PROJECT], active: { state: "usable", project: PROJECT } })
  if (url === "/api/folders/suggestions") return response({ suggestions: [] })
  if (url === "/api/projects/p_single/integrations/catalog") return response(state.catalog)
  if (url === "/api/projects/p_single/config") return response(state.config)
  if (url === "/api/projects/p_single/discovery") {
    state.discoveryGets++
    return response(state.discovery)
  }
  return notFound()
}

function postRoute(url: string, init: RequestInit | undefined, state: FakeConnectServer["state"]): Response {
  if (url === "/api/projects/p_single/config/preview") {
    const request = JSON.parse(String(init?.body)) as ConfigPreviewRequest
    state.previewRequests.push(request)
    return response(state.preview(request, state.config))
  }
  if (url === "/api/projects/p_single/config/save") {
    const request = JSON.parse(String(init?.body)) as ConfigSaveRequest
    state.saveRequests.push(request)
    const result = state.save(request, state.config)
    return response(result.body, result.status)
  }
  if (url === "/api/projects/p_single/integrations/test") {
    const request = JSON.parse(String(init?.body)) as ConnectionTestRequest
    state.testRequests.push(request)
    return response(state.connectionTest(request))
  }
  if (url === "/api/projects/p_single/discovery/refresh") {
    state.refreshCalls++
    return response(state.discovery)
  }
  return notFound()
}

function notFound(): Response {
  return response({ error: { code: "NOT_FOUND", message: "Not found." } }, 404)
}

async function openConnect(fetchImpl: FakeConnectServer["fetchImpl"]) {
  const user = userEvent.setup()
  render(<App fetchImpl={fetchImpl} />)
  const nav = await screen.findByRole("navigation", { name: "Main navigation" })
  await user.click(within(nav).getByRole("button", { name: "Connect" }))
  await screen.findByRole("heading", { level: 2, name: "Integrations" })
  return user
}

function card(name: string): HTMLElement {
  return screen.getByRole("article", { name }) as HTMLElement
}

beforeEach(() => {
  configure({ asyncUtilTimeout: 15_000 })
  useConfigDraftStore.getState().reset()
})

afterEach(() => {
  cleanup()
  useConfigDraftStore.getState().reset()
})

describe("Connect integration view", () => {
  it("renders all ports and catalog adapters, switches fields and conditionals immediately and shows inline validation", async () => {
    const server = makeServer()
    const user = await openConnect(server.fetchImpl)
    for (const name of ["Tracker", "Forge / git hosting", "CI", "Release", "Discovered in OpenCode"]) {
      expect(screen.getByRole("heading", { level: 2, name })).toBeInTheDocument()
    }
    const tracker = card("Tracker")
    const trackerSelect = within(tracker).getByRole("combobox", { name: "Tracker adapter" })
    expect(within(trackerSelect).getByRole("option", { name: /Local Markdown \(local-md\)/ })).toBeInTheDocument()
    expect(within(trackerSelect).getByRole("option", { name: /Jira Cloud \(jira\)/ })).toBeInTheDocument()
    expect(within(trackerSelect).getByRole("option", { name: /Youtrack \(youtrack\)/ })).toBeInTheDocument()
    expect(within(tracker).getByLabelText("Markdown directory value")).toHaveValue("tasks")

    await user.selectOptions(trackerSelect, "jira")
    expect(within(tracker).queryByLabelText("Markdown directory value")).not.toBeInTheDocument()
    expect(within(tracker).getByLabelText("Jira site value")).toBeInTheDocument()
    expect(within(tracker).getByLabelText("Jira project key value")).toBeInTheDocument()
    await waitFor(() => expect(tracker.textContent).toContain("Jira site is required."))
    await waitFor(() => expect(server.state.previewRequests.at(-1)?.edits).toEqual([
      { kind: "remove", layer: "project", path: "tracker.options" },
      { kind: "set", layer: "project", path: "tracker.adapter", value: "jira" },
    ]))
    expect(await within(tracker).findByText("Needs setup")).toBeInTheDocument()

    await user.type(within(tracker).getByLabelText("Jira site value"), "acme.atlassian.net")
    await user.type(within(tracker).getByLabelText("Jira project key value"), "APP")
    await waitFor(() => {
      const last = server.state.previewRequests.at(-1)!
      expect(last.edits).toEqual(expect.arrayContaining([
        { kind: "set", layer: "project", path: "tracker.options.cloudId", value: "acme.atlassian.net" },
        { kind: "set", layer: "project", path: "tracker.options.project", value: "APP" },
      ]))
    })
    await waitFor(() => expect(tracker.textContent).not.toContain("Jira site is required."))
    await waitFor(() => expect(within(tracker).getByText("Ready")).toBeInTheDocument())

    const ci = card("CI")
    const ciSelect = within(ci).getByRole("combobox", { name: "CI adapter" })
    await user.selectOptions(ciSelect, "jenkins")
    expect(within(ci).getByLabelText("Jenkins jobs JSON value")).toBeInTheDocument()
    expect(within(ci).queryByLabelText("Search jobs off the rule value")).not.toBeInTheDocument()
    fireEvent.change(within(ci).getByLabelText("Jenkins jobs JSON value"), { target: { value: '["Platform/{repo}"]' } })
    expect(within(ci).getByLabelText("Search jobs off the rule value")).toBeInTheDocument()
  })

  it("supports adapter switch undo, reset-to-inherited, raw JSON with redacted preservation, invalid JSON and save conflict", async () => {
    const server = makeServer()
    const user = await openConnect(server.fetchImpl)
    const tracker = card("Tracker")
    const trackerSelect = within(tracker).getByRole("combobox", { name: "Tracker adapter" })
    await user.selectOptions(trackerSelect, "jira")
    await user.click(within(tracker).getByLabelText("Jira site value"))
    expect(within(tracker).getByLabelText("Jira site value")).toBeInTheDocument()
    await user.click(screen.getByRole("button", { name: "Undo" }))
    expect(within(tracker).getByLabelText("Markdown directory value")).toHaveValue("tasks")
    expect(useConfigDraftStore.getState().edits).toEqual([])

    const dirRow = within(tracker).getByRole("group", { name: "Markdown directory" })
    await user.click(within(dirRow).getByRole("button", { name: "Reset to inherited" }))
    await waitFor(() => expect(useConfigDraftStore.getState().edits).toEqual([
      { kind: "remove", layer: "project", path: "tracker.options.dir" },
    ]))
    await waitFor(() => expect(within(tracker).getByLabelText("Markdown directory value")).toHaveValue("tasks"))
    await user.click(screen.getByRole("button", { name: "Undo" }))

    const raw = within(tracker).getByLabelText("tracker raw JSON options")
    expect(within(tracker).getByLabelText("Access token value")).toHaveValue("")
    expect((raw as HTMLTextAreaElement).value).toContain("[redacted]")
    expect((raw as HTMLTextAreaElement).value).not.toContain(SECRET)
    expect(document.body.textContent).not.toContain(SECRET)
    fireEvent.change(raw, { target: { value: '{ broken' } })
    expect(within(tracker).getByText(/Enter valid JSON/)).toBeInTheDocument()
    const requestsBefore = server.state.previewRequests.length
    await user.click(within(tracker).getByRole("button", { name: "Apply raw JSON" }))
    expect(within(tracker).getByText(/Enter valid JSON/)).toBeInTheDocument()
    expect(server.state.previewRequests).toHaveLength(requestsBefore)

    fireEvent.change(raw, { target: { value: '{"dir":"docs","token":"[redacted]"}' } })
    await user.click(within(tracker).getByRole("button", { name: "Apply raw JSON" }))
    await waitFor(() => {
      const last = server.state.previewRequests.at(-1)!
      expect(last.edits).toEqual([{ kind: "set", layer: "project", path: "tracker.options.dir", value: "docs" }])
      expect(last.edits.some((edit) => edit.path === "tracker.options.token")).toBe(false)
    })
    await waitFor(() => expect(within(tracker).getByLabelText("Markdown directory value")).toHaveValue("docs"))

    await user.click(screen.getByRole("button", { name: "Review and save" }))
    const dialog = await screen.findByRole("dialog", { name: "Review and save configuration" })
    expect(within(dialog).getAllByText(/\.dev-rover\/config\.jsonc/).length).toBeGreaterThan(0)
    await user.click(within(dialog).getByRole("checkbox", { name: /I reviewed the affected files/ }))
    await user.click(within(dialog).getByRole("button", { name: "Save changes" }))
    await waitFor(() => expect(server.state.saveRequests).toHaveLength(1))
    expect(server.state.saveRequests[0]!.edits).toEqual([{ kind: "set", layer: "project", path: "tracker.options.dir", value: "docs" }])
    expect(await screen.findByText(/Configuration saved to \.dev-rover\/config\.jsonc/)).toBeInTheDocument()

    server.state.save = () => ({
      status: 409,
      body: { error: { code: "CONFIG_CONFLICT", message: "Configuration changed on disk for .dev-rover/config.jsonc.", details: [{ path: ".dev-rover/config.jsonc", message: "changed" }] } },
    })
    await user.type(within(tracker).getByLabelText("Work item ID prefix value"), "X")
    await waitFor(() => expect(screen.getByRole("button", { name: "Review and save" })).toBeEnabled())
    await user.click(screen.getByRole("button", { name: "Review and save" }))
    const conflictDialog = await screen.findByRole("dialog", { name: "Review and save configuration" })
    await user.click(within(conflictDialog).getByRole("checkbox", { name: /I reviewed the affected files/ }))
    await user.click(within(conflictDialog).getByRole("button", { name: "Save changes" }))
    await waitFor(() => expect(within(conflictDialog).getAllByText(/Configuration changed on disk/).length).toBeGreaterThan(0))
    expect(useConfigDraftStore.getState().edits.length).toBeGreaterThan(0)
  })

  it("runs safe connection tests with the unsaved draft and shows success or guidance", async () => {
    const server = makeServer()
    const user = await openConnect(server.fetchImpl)
    const tracker = card("Tracker")
    const idInput = within(tracker).getByLabelText("Work item ID")
    await user.type(idInput, "DR-1")
    await user.click(within(tracker).getByRole("button", { name: "Test connection" }))
    await waitFor(() => expect(server.state.testRequests).toHaveLength(1))
    expect(server.state.testRequests[0]).toEqual({
      port: "tracker",
      draft: { edits: [] },
      trackerWorkItemId: "DR-1",
    })
    expect(await within(tracker).findByText("Success")).toBeInTheDocument()
    expect(within(tracker).getByText(/Read DR-1 · Fix login/)).toBeInTheDocument()
    expect(within(tracker).getByText(/Acceptance criteria found: 2/)).toBeInTheDocument()

    server.state.connectionTest = () => ({
      port: "tracker", adapter: "local-md", status: "invalid-config",
      message: "Could not read work item \"DR-404\": not found.",
      guidance: "Check that the work-item ID exists and try again.",
    })
    await user.clear(idInput)
    await user.type(idInput, "DR-404")
    await user.click(within(tracker).getByRole("button", { name: "Test connection" }))
    expect(await within(tracker).findByText("Invalid configuration")).toBeInTheDocument()
    expect(within(tracker).getByText(/Check that the work-item ID exists/)).toBeInTheDocument()

    await user.selectOptions(within(tracker).getByRole("combobox", { name: "Tracker adapter" }), "youtrack")
    expect(within(tracker).queryByLabelText("Work item ID")).not.toBeInTheDocument()
    server.state.connectionTest = () => ({
      port: "tracker", adapter: "youtrack", status: "unsupported-live-test",
      message: "Configuration for \"youtrack\" is valid. No safe live test is available for this adapter.",
      guidance: "Save the configuration when ready.",
    })
    await user.click(within(tracker).getByRole("button", { name: "Test connection" }))
    await waitFor(() => expect(server.state.testRequests.at(-1)?.draft.edits).toEqual([
      { kind: "remove", layer: "project", path: "tracker.options" },
      { kind: "set", layer: "project", path: "tracker.adapter", value: "youtrack" },
    ]))
    expect(await within(tracker).findByText("No safe live test")).toBeInTheDocument()
  })

  it("derives badges from discovery and draft changes locally, and refresh updates badges, pane and time", async () => {
    const server = makeServer()
    const user = await openConnect(server.fetchImpl)
    const tracker = card("Tracker")
    const ci = card("CI")
    const release = card("Release")
    expect(await within(tracker).findByText("Ready")).toBeInTheDocument()
    expect(within(card("Forge / git hosting")).getByText("Not configured")).toBeInTheDocument()
    expect(within(ci).getByText("Not configured")).toBeInTheDocument()
    expect(within(release).getByText("Not configured")).toBeInTheDocument()
    const getsBefore = server.state.discoveryGets

    await user.selectOptions(within(tracker).getByRole("combobox", { name: "Tracker adapter" }), "jira")
    expect(within(tracker).getByText("Needs setup")).toBeInTheDocument()
    fireEvent.change(within(tracker).getByLabelText("Jira site value"), { target: { value: "acme.atlassian.net" } })
    fireEvent.change(within(tracker).getByLabelText("Jira project key value"), { target: { value: "APP" } })
    expect(within(tracker).getByText("Ready")).toBeInTheDocument()
    expect(server.state.discoveryGets).toBe(getsBefore)

    const serverInput = within(tracker).getByLabelText("Atlassian MCP server value")
    fireEvent.change(serverInput, { target: { value: "absent-server" } })
    expect(within(tracker).getByText("MCP unavailable")).toBeInTheDocument()
    expect(server.state.discoveryGets).toBe(getsBefore)
    fireEvent.change(serverInput, { target: { value: "auth-server" } })
    expect(within(tracker).getByText("Auth needed")).toBeInTheDocument()
    fireEvent.change(serverInput, { target: { value: "atlassian-jira" } })
    expect(within(tracker).getByText("Ready")).toBeInTheDocument()

    await user.selectOptions(within(ci).getByRole("combobox", { name: "CI adapter" }), "jenkins")
    expect(within(ci).getByText("Needs setup")).toBeInTheDocument()
    fireEvent.change(within(ci).getByLabelText("Jenkins jobs JSON value"), { target: { value: '["Platform/{repo}"]' } })
    expect(within(ci).getByText("Ready")).toBeInTheDocument()

    await user.selectOptions(within(release).getByRole("combobox", { name: "Release adapter" }), "skill")
    expect(within(release).getByText("Needs setup")).toBeInTheDocument()
    fireEvent.change(within(release).getByLabelText("Release skill value"), { target: { value: "missing-skill" } })
    expect(release.textContent).toContain("Missing skill")
    fireEvent.change(within(release).getByLabelText("Release skill value"), { target: { value: "publish-library" } })
    expect(within(release).getByText("Ready")).toBeInTheDocument()

    const timeBefore = screen.getByText(/Last refreshed:/).querySelector("time")!.getAttribute("datetime")
    server.state.discovery = snapshot({
      generatedAt: "2026-12-24T11:00:00.000Z",
      sections: {
        ...snapshot().sections,
        mcp: { status: "ok", items: [{ name: "atlassian-jira", status: "connected", tools: [] }, { name: "jenkins", status: "connected", tools: ["get_build"] }] },
      },
    })
    await user.click(screen.getByRole("button", { name: "Refresh" }))
    await waitFor(() => expect(server.state.refreshCalls).toBe(1))
    await waitFor(() => expect(screen.getByText(/Last refreshed:/).querySelector("time")).toHaveAttribute("datetime", "2026-12-24T11:00:00.000Z"))
    expect(screen.getByText("2026-12-24T11:00:00.000Z")).toBeInTheDocument()
    expect(timeBefore).toBe("2026-12-24T10:00:00.000Z")
    expect(within(tracker).getByText("Missing tools")).toBeInTheDocument()

    server.state.discovery = snapshot({
      generatedAt: "2026-12-24T12:00:00.000Z",
      sections: {
        ...snapshot().sections,
        mcp: { status: "unavailable", items: [], detail: "MCP servers discovery is not available in this host." },
      },
    })
    await user.click(screen.getByRole("button", { name: "Refresh" }))
    await waitFor(() => expect(within(tracker).getByText("Unknown/unsupported")).toBeInTheDocument())
  })

  it("shows read-only preset location problems linked to All settings", async () => {
    const catalog = catalogFixture()
    catalog.problems = [{ location: "./missing-presets", message: "Adapter preset location \"./missing-presets\" does not exist." }]
    const server = makeServer({ catalog })
    const user = await openConnect(server.fetchImpl)
    expect(screen.getByText(/Preset locations need attention \(read-only\)/)).toBeInTheDocument()
    expect(screen.getAllByText(/missing-presets/).length).toBeGreaterThan(0)
    await user.click(screen.getByRole("button", { name: "Open All settings" }))
    expect(await screen.findByRole("heading", { level: 1, name: "All settings" })).toBeInTheDocument()
  })

  it("preserves nested redacted credential leaves when editing a JSON or map field", async () => {
    const catalog = catalogFixture()
    const local = catalog.ports.find((entry) => entry.port === "tracker")!.adapters.find((entry) => entry.name === "local-md")!
    local.fields.push(field("headers", "Headers", { control: "map", type: "object" }))
    const config = configFixture()
    const headers = { Authorization: "[redacted]", Accept: "application/json" }
    config.properties.find((entry) => entry.path === "tracker.options")!.value = { dir: "tasks", token: "[redacted]", headers }
    config.properties.push(prop("tracker.options.headers", "Headers", {
      control: "map", type: "object", value: headers, valuePresent: true,
      source: ".dev-rover/config.jsonc", explicitlyConfigured: true, dynamic: true,
      provenance: projectValue("project", headers),
    }))
    const server = makeServer({ catalog, config })
    await openConnect(server.fetchImpl)
    const tracker = card("Tracker")
    const input = within(tracker).getByLabelText("Headers JSON value")
    expect(input).toHaveValue(JSON.stringify(headers, null, 2))
    fireEvent.change(input, { target: { value: JSON.stringify({ Authorization: "[redacted]", Accept: "application/vnd.acme+json" }, null, 2) } })
    const expected = [{ kind: "set", layer: "project", path: "tracker.options.headers.Accept", value: "application/vnd.acme+json" }]
    await waitFor(() => expect(useConfigDraftStore.getState().edits).toEqual(expected))
    await waitFor(() => {
      const last = server.state.previewRequests.at(-1)
      expect(last?.edits).toEqual(expected)
      expect(JSON.stringify(last?.edits)).not.toContain("[redacted]")
    })
  })

  it("keeps nested JSON field edits before the preview returns and cancels a reverted nested key", async () => {
    const catalog = catalogFixture()
    const local = catalog.ports.find((entry) => entry.port === "tracker")!.adapters.find((entry) => entry.name === "local-md")!
    local.fields.push(field("headers", "Headers", { control: "map", type: "object" }))
    const config = configFixture()
    const headers = { Authorization: "[redacted]", Accept: "application/json" }
    config.properties.find((entry) => entry.path === "tracker.options")!.value = { dir: "tasks", token: "[redacted]", headers }
    config.properties.push(prop("tracker.options.headers", "Headers", {
      control: "map", type: "object", value: headers, valuePresent: true,
      source: ".dev-rover/config.jsonc", explicitlyConfigured: true, dynamic: true,
      provenance: projectValue("project", headers),
    }))
    const server = makeServer({ catalog, config })
    await openConnect(server.fetchImpl)
    const tracker = card("Tracker")
    const input = within(tracker).getByLabelText("Headers JSON value")
    const edited = { Authorization: "[redacted]", Accept: "application/vnd.acme+json" }
    fireEvent.change(input, { target: { value: JSON.stringify(edited, null, 2) } })
    expect(input).toHaveValue(JSON.stringify(edited, null, 2))
    expect(useConfigDraftStore.getState().edits).toEqual([
      { kind: "set", layer: "project", path: "tracker.options.headers.Accept", value: "application/vnd.acme+json" },
    ])
    expect(within(tracker).getByRole("group", { name: "Headers" })).toHaveTextContent("application/vnd.acme+json")
    fireEvent.change(input, { target: { value: JSON.stringify(headers, null, 2) } })
    expect(input).toHaveValue(JSON.stringify(headers, null, 2))
    expect(useConfigDraftStore.getState().edits).toEqual([])
  })

  it("preserves redacted leaves inside array-valued fields when editing a sibling and applies numeric option paths", async () => {
    const catalog = catalogFixture()
    const local = catalog.ports.find((entry) => entry.port === "tracker")!.adapters.find((entry) => entry.name === "local-md")!
    local.fields.push(field("targets", "Targets", { control: "list", type: "array" }))
    local.fields.push(field("settings", "Settings", { control: "map", type: "object" }))
    const config = configFixture()
    const targets = [{ token: "[redacted]", name: "alpha" }, { name: "beta" }]
    const settings = { endpoints: [{ token: "[redacted]", url: "https://one.example" }] }
    config.properties.find((entry) => entry.path === "tracker.options")!.value = { dir: "tasks", token: "[redacted]", targets, settings }
    config.properties.push(prop("tracker.options.targets", "Targets", {
      control: "list", type: "array", value: targets, valuePresent: true,
      source: ".dev-rover/config.jsonc", explicitlyConfigured: true, dynamic: true,
      provenance: projectValue("project", targets),
    }))
    config.properties.push(prop("tracker.options.settings", "Settings", {
      control: "map", type: "object", value: settings, valuePresent: true,
      source: ".dev-rover/config.jsonc", explicitlyConfigured: true, dynamic: true,
      provenance: projectValue("project", settings),
    }))
    const server = makeServer({ catalog, config })
    await openConnect(server.fetchImpl)
    const tracker = card("Tracker")
    const targetsInput = within(tracker).getByLabelText("Targets JSON value")
    const editedTargets = [{ token: "[redacted]", name: "gamma" }, { name: "beta" }]
    fireEvent.change(targetsInput, { target: { value: JSON.stringify(editedTargets, null, 2) } })
    expect(targetsInput).toHaveValue(JSON.stringify(editedTargets, null, 2))
    expect(useConfigDraftStore.getState().edits).toEqual([
      { kind: "set", layer: "project", path: "tracker.options.targets.0.name", value: "gamma" },
    ])
    const settingsInput = within(tracker).getByLabelText("Settings JSON value")
    const editedSettings = { endpoints: [{ token: "[redacted]", url: "https://two.example" }] }
    fireEvent.change(settingsInput, { target: { value: JSON.stringify(editedSettings, null, 2) } })
    expect(settingsInput).toHaveValue(JSON.stringify(editedSettings, null, 2))
    const edits = useConfigDraftStore.getState().edits
    expect(edits).toEqual([
      { kind: "set", layer: "project", path: "tracker.options.targets.0.name", value: "gamma" },
      { kind: "set", layer: "project", path: "tracker.options.settings.endpoints.0.url", value: "https://two.example" },
    ])
    expect(JSON.stringify(edits)).not.toContain("[redacted]")
    await waitFor(() => {
      const last = server.state.previewRequests.at(-1)
      expect(last?.edits).toEqual(edits)
      expect(JSON.stringify(last?.edits)).not.toContain("[redacted]")
    })
    await waitFor(() => expect(within(tracker).getByLabelText("Targets JSON value")).toHaveValue(JSON.stringify(editedTargets, null, 2)))
    expect(within(tracker).getByLabelText("Settings JSON value")).toHaveValue(JSON.stringify(editedSettings, null, 2))
  })

  it("preserves redacted leaves inside arrays when applying raw JSON options", async () => {
    const catalog = catalogFixture()
    const local = catalog.ports.find((entry) => entry.port === "tracker")!.adapters.find((entry) => entry.name === "local-md")!
    local.fields.push(field("targets", "Targets", { control: "list", type: "array" }))
    const config = configFixture()
    const targets = [{ token: "[redacted]", name: "alpha" }]
    config.properties.find((entry) => entry.path === "tracker.options")!.value = { dir: "tasks", token: "[redacted]", targets }
    config.properties.push(prop("tracker.options.targets", "Targets", {
      control: "list", type: "array", value: targets, valuePresent: true,
      source: ".dev-rover/config.jsonc", explicitlyConfigured: true, dynamic: true,
      provenance: projectValue("project", targets),
    }))
    const server = makeServer({ catalog, config })
    const user = await openConnect(server.fetchImpl)
    const tracker = card("Tracker")
    const raw = within(tracker).getByLabelText("tracker raw JSON options") as HTMLTextAreaElement
    const parsed = JSON.parse(raw.value) as Record<string, unknown>
    ;(parsed.targets as Array<Record<string, unknown>>)[0]!.name = "delta"
    fireEvent.change(raw, { target: { value: JSON.stringify(parsed, null, 2) } })
    await user.click(within(tracker).getByRole("button", { name: "Apply raw JSON" }))
    const expected = [{ kind: "set", layer: "project", path: "tracker.options.targets.0.name", value: "delta" }]
    await waitFor(() => expect(useConfigDraftStore.getState().edits).toEqual(expected))
    expect(JSON.stringify(useConfigDraftStore.getState().edits)).not.toContain("[redacted]")
    await waitFor(() => {
      const last = server.state.previewRequests.at(-1)
      expect(last?.edits).toEqual(expected)
      expect(JSON.stringify(last?.edits)).not.toContain("[redacted]")
    })
  })

  it("refuses deleting, inserting or reordering redacted-bearing array entries in a JSON field", async () => {
    const catalog = catalogFixture()
    const local = catalog.ports.find((entry) => entry.port === "tracker")!.adapters.find((entry) => entry.name === "local-md")!
    local.fields.push(field("targets", "Targets", { control: "list", type: "array" }))
    const config = configFixture()
    const targets = [{ token: "[redacted]", name: "alpha" }, { token: "[redacted]", name: "beta" }]
    config.properties.find((entry) => entry.path === "tracker.options")!.value = { dir: "tasks", token: "[redacted]", targets }
    config.properties.push(prop("tracker.options.targets", "Targets", {
      control: "list", type: "array", value: targets, valuePresent: true,
      source: ".dev-rover/config.jsonc", explicitlyConfigured: true, dynamic: true,
      provenance: projectValue("project", targets),
    }))
    const server = makeServer({ catalog, config })
    await openConnect(server.fetchImpl)
    const tracker = card("Tracker")
    const input = within(tracker).getByLabelText("Targets JSON value")
    const attempts = [
      [{ name: "beta", token: "[redacted]" }],
      [{ name: "inserted", token: "[redacted]" }, { name: "alpha", token: "[redacted]" }, { name: "beta", token: "[redacted]" }],
      [{ name: "beta", token: "[redacted]" }, { name: "alpha", token: "[redacted]" }],
    ]
    const group = within(tracker).getByRole("group", { name: "Targets" })
    for (const attempt of attempts) {
      fireEvent.change(input, { target: { value: JSON.stringify(attempt, null, 2) } })
      expect(within(group).getByRole("alert")).toHaveTextContent(/redacted credentials/i)
      expect(useConfigDraftStore.getState().edits).toEqual([])
      expect(JSON.stringify(useConfigDraftStore.getState().edits)).not.toContain("[redacted]")
    }
    expect(server.state.previewRequests).toHaveLength(0)
  })

  it("refuses deleting, inserting or reordering redacted-bearing array entries in the raw JSON editor", async () => {
    const catalog = catalogFixture()
    const local = catalog.ports.find((entry) => entry.port === "tracker")!.adapters.find((entry) => entry.name === "local-md")!
    local.fields.push(field("targets", "Targets", { control: "list", type: "array" }))
    const config = configFixture()
    const targets = [{ token: "[redacted]", name: "alpha" }, { token: "[redacted]", name: "beta" }]
    config.properties.find((entry) => entry.path === "tracker.options")!.value = { dir: "tasks", token: "[redacted]", targets }
    config.properties.push(prop("tracker.options.targets", "Targets", {
      control: "list", type: "array", value: targets, valuePresent: true,
      source: ".dev-rover/config.jsonc", explicitlyConfigured: true, dynamic: true,
      provenance: projectValue("project", targets),
    }))
    const server = makeServer({ catalog, config })
    const user = await openConnect(server.fetchImpl)
    const tracker = card("Tracker")
    const raw = within(tracker).getByLabelText("tracker raw JSON options") as HTMLTextAreaElement
    const base = JSON.parse(raw.value) as Record<string, unknown>
    const attempts = [
      [{ name: "beta", token: "[redacted]" }],
      [{ name: "inserted", token: "[redacted]" }, { name: "alpha", token: "[redacted]" }, { name: "beta", token: "[redacted]" }],
      [{ name: "beta", token: "[redacted]" }, { name: "alpha", token: "[redacted]" }],
    ]
    for (const attempt of attempts) {
      fireEvent.change(raw, { target: { value: JSON.stringify({ ...base, targets: attempt }, null, 2) } })
      await user.click(within(tracker).getByRole("button", { name: "Apply raw JSON" }))
      expect(within(tracker).getByRole("alert")).toHaveTextContent(/redacted credentials/i)
      expect(useConfigDraftStore.getState().edits).toEqual([])
    }
    expect(server.state.previewRequests).toHaveLength(0)
  })

  it("emits a whole-field set when editing an element of a preset-default array or object option", async () => {
    const catalog = catalogFixture()
    const local = catalog.ports.find((entry) => entry.port === "tracker")!.adapters.find((entry) => entry.name === "local-md")!
    local.fields.push(field("tags", "Tags", { control: "list", type: "array", defaultValue: ["alpha", "beta"], hasDefault: true }))
    local.fields.push(field("capture", "Capture", {
      control: "json", type: "object",
      defaultValue: { fields: [{ key: "assignee", prompt: "Assignee" }] },
      hasDefault: true,
    }))
    const server = makeServer({ catalog })
    await openConnect(server.fetchImpl)
    const tracker = card("Tracker")
    const tagsInput = within(tracker).getByLabelText("Tags JSON value")
    expect(tagsInput).toHaveValue(JSON.stringify(["alpha", "beta"], null, 2))
    fireEvent.change(tagsInput, { target: { value: JSON.stringify(["alpha", "gamma"], null, 2) } })
    await waitFor(() => expect(useConfigDraftStore.getState().edits).toEqual([
      { kind: "set", layer: "project", path: "tracker.options.tags", value: ["alpha", "gamma"] },
    ]))
    const captureInput = within(tracker).getByLabelText("Capture JSON value")
    fireEvent.change(captureInput, { target: { value: JSON.stringify({ fields: [{ key: "assignee", prompt: "Owner" }] }, null, 2) } })
    await waitFor(() => expect(useConfigDraftStore.getState().edits).toEqual([
      { kind: "set", layer: "project", path: "tracker.options.tags", value: ["alpha", "gamma"] },
      { kind: "set", layer: "project", path: "tracker.options.capture", value: { fields: [{ key: "assignee", prompt: "Owner" }] } },
    ]))
    await waitFor(() => expect(server.state.previewRequests.at(-1)?.edits).toEqual(useConfigDraftStore.getState().edits))
    await waitFor(() => expect(within(tracker).getByLabelText("Tags JSON value")).toHaveValue(JSON.stringify(["alpha", "gamma"], null, 2)))
    expect(within(tracker).getByLabelText("Capture JSON value")).toHaveValue(JSON.stringify({ fields: [{ key: "assignee", prompt: "Owner" }] }, null, 2))
  })

  it("keeps adapter-switch undo atomic after reverting a field of the new adapter to its default base", async () => {
    const server = makeServer()
    const user = await openConnect(server.fetchImpl)
    const tracker = card("Tracker")
    await user.selectOptions(within(tracker).getByRole("combobox", { name: "Tracker adapter" }), "jira")
    await waitFor(() => expect(useConfigDraftStore.getState().edits).toEqual([
      { kind: "remove", layer: "project", path: "tracker.options" },
      { kind: "set", layer: "project", path: "tracker.adapter", value: "jira" },
    ]))
    const serverInput = within(tracker).getByLabelText("Atlassian MCP server value")
    expect(serverInput).toHaveValue("atlassian-jira")
    fireEvent.change(serverInput, { target: { value: "other-server" } })
    await waitFor(() => expect(useConfigDraftStore.getState().edits).toHaveLength(3))
    fireEvent.change(serverInput, { target: { value: "atlassian-jira" } })
    await waitFor(() => expect(useConfigDraftStore.getState().edits).toEqual([
      { kind: "remove", layer: "project", path: "tracker.options" },
      { kind: "set", layer: "project", path: "tracker.adapter", value: "jira" },
    ]))
    expect(useConfigDraftStore.getState().historyGroups).toEqual([2])
    await user.click(screen.getByRole("button", { name: "Undo" }))
    await waitFor(() => expect(useConfigDraftStore.getState().edits).toEqual([]))
    expect(useConfigDraftStore.getState().historyGroups).toEqual([])
    await waitFor(() => expect(within(tracker).getByRole("combobox", { name: "Tracker adapter" })).toHaveValue("local-md"))
    expect(within(tracker).getByLabelText("Markdown directory value")).toHaveValue("tasks")
    const raw = within(tracker).getByLabelText("tracker raw JSON options") as HTMLTextAreaElement
    expect(raw.value).toContain("[redacted]")
  })

  it("keeps the JSON field textarea in sync after a no-op reformat and undo/redo", async () => {
    const catalog = catalogFixture()
    const local = catalog.ports.find((entry) => entry.port === "tracker")!.adapters.find((entry) => entry.name === "local-md")!
    local.fields.push(field("headers", "Headers", { control: "map", type: "object" }))
    const config = configFixture()
    const headers = { Authorization: "[redacted]", Accept: "application/json" }
    config.properties.find((entry) => entry.path === "tracker.options")!.value = { dir: "tasks", token: "[redacted]", headers }
    config.properties.push(prop("tracker.options.headers", "Headers", {
      control: "map", type: "object", value: headers, valuePresent: true,
      source: ".dev-rover/config.jsonc", explicitlyConfigured: true, dynamic: true,
      provenance: projectValue("project", headers),
    }))
    const server = makeServer({ catalog, config })
    const user = await openConnect(server.fetchImpl)
    const tracker = card("Tracker")
    const input = within(tracker).getByLabelText("Headers JSON value")
    const edited = { Authorization: "[redacted]", Accept: "application/vnd.acme+json" }
    fireEvent.change(input, { target: { value: JSON.stringify(edited, null, 2) } })
    await waitFor(() => expect(useConfigDraftStore.getState().edits).toEqual([
      { kind: "set", layer: "project", path: "tracker.options.headers.Accept", value: "application/vnd.acme+json" },
    ]))
    await waitFor(() => expect(input).toHaveValue(JSON.stringify(edited, null, 2)))
    fireEvent.change(input, { target: { value: JSON.stringify(edited, null, 4) } })
    expect(useConfigDraftStore.getState().edits).toHaveLength(1)
    await user.click(screen.getByRole("button", { name: "Undo" }))
    await waitFor(() => expect(input).toHaveValue(JSON.stringify(headers, null, 2)))
    await user.click(screen.getByRole("button", { name: "Redo" }))
    await waitFor(() => expect(input).toHaveValue(JSON.stringify(edited, null, 2)))
  })

  it("blocks adapter switching when a non-project layer owns the port options", async () => {
    const config = configFixture()
    const userSource = "/home/u/.config/dev-rover/config.jsonc"
    const options = config.properties.find((entry) => entry.path === "tracker.options")!
    options.source = userSource
    options.provenance = [{ layer: "user", source: userSource, value: { dir: "tasks", token: "[redacted]" }, removed: false, isEffective: true }]
    const dir = config.properties.find((entry) => entry.path === "tracker.options.dir")!
    dir.source = userSource
    dir.provenance = [{ layer: "user", source: userSource, value: "tasks", removed: false, isEffective: true }]
    const server = makeServer({ config })
    const user = await openConnect(server.fetchImpl)
    const tracker = card("Tracker")
    const select = within(tracker).getByRole("combobox", { name: "Tracker adapter" })
    expect(select).toBeDisabled()
    expect(tracker.textContent).toContain(userSource)
    expect(useConfigDraftStore.getState().edits).toEqual([])
    await user.click(within(tracker).getByRole("button", { name: "Open All settings" }))
    expect(await screen.findByRole("heading", { level: 1, name: "All settings" })).toBeInTheDocument()
    expect(useConfigDraftStore.getState().edits).toEqual([])
  })

  it("offers reset to inherited only for project-layer explicit options", async () => {
    const config = configFixture()
    const userSource = "/home/u/.config/dev-rover/config.jsonc"
    const dir = config.properties.find((entry) => entry.path === "tracker.options.dir")!
    dir.source = userSource
    dir.provenance = [{ layer: "user", source: userSource, value: "tasks", removed: false, isEffective: true }]
    const server = makeServer({ config })
    await openConnect(server.fetchImpl)
    const tracker = card("Tracker")
    const dirRow = within(tracker).getByRole("group", { name: "Markdown directory" })
    expect(within(dirRow).getByRole("button", { name: "Reset to inherited" })).toBeDisabled()
  })

  it("keeps sentinel secrets out of catalog, config, raw editor and connection-test errors while showing [redacted]", async () => {
    const server = makeServer()
    server.state.connectionTest = () => ({
      port: "tracker", adapter: "local-md", status: "invalid-config",
      message: `Could not read work item "token=${SECRET}": unauthorized.`,
      guidance: `Authorization: Bearer ${SECRET}`,
      details: [`renew token=${SECRET}`],
    })
    const user = await openConnect(server.fetchImpl)
    const tracker = card("Tracker")
    expect(tracker.textContent).toContain("[redacted]")
    expect(document.body.textContent).not.toContain(SECRET)
    const raw = within(tracker).getByLabelText("tracker raw JSON options") as HTMLTextAreaElement
    expect(raw.value).toContain("[redacted]")
    expect(raw.value).not.toContain(SECRET)
    await user.click(within(tracker).getByRole("button", { name: "Test connection" }))
    expect(await within(tracker).findByText("Invalid configuration")).toBeInTheDocument()
    expect(tracker.textContent).toContain("[redacted]")
    expect(document.body.textContent).not.toContain(SECRET)
  })

  it("renders adapter resolution failures and option validator errors inline from server validation", async () => {
    const server = makeServer()
    const basePreview = server.state.preview
    server.state.preview = (request, base) => {
      const preview = basePreview(request, base)
      const issues = [...preview.issues]
      if (request.edits.some((edit) => edit.kind === "set" && edit.path === "tracker.adapter" && edit.value === "jira")) {
        issues.unshift({ source: ".dev-rover/config.jsonc", path: "tracker.adapter", message: 'Adapter "jira" could not be resolved.' })
      }
      if (request.edits.some((edit) => edit.kind === "set" && edit.path === "tracker.options.dir" && edit.value === "bad")) {
        issues.unshift({ source: ".dev-rover/config.jsonc", path: "tracker.options.dir", message: "options.dir value is not allowed." })
      }
      return { ...preview, valid: issues.length === 0, issues }
    }
    const user = await openConnect(server.fetchImpl)
    const tracker = card("Tracker")
    fireEvent.change(within(tracker).getByLabelText("Markdown directory value"), { target: { value: "bad" } })
    const dirRow = within(tracker).getByRole("group", { name: "Markdown directory" })
    await waitFor(() => expect(dirRow.textContent).toContain("options.dir value is not allowed."))
    expect(within(dirRow).getByRole("alert")).toHaveTextContent("options.dir value is not allowed.")
    await user.selectOptions(within(tracker).getByRole("combobox", { name: "Tracker adapter" }), "jira")
    await waitFor(() => expect(tracker.textContent).toContain('Adapter "jira" could not be resolved.'))
  })

  it("computes all seven badge states from metadata and discovery", () => {
    const catalog = catalogFixture()
    const tracker = catalog.ports.find((entry) => entry.port === "tracker")!
    const jira = tracker.adapters.find((entry) => entry.name === "jira")!
    const jenkins = catalog.ports.find((entry) => entry.port === "ci")!.adapters.find((entry) => entry.name === "jenkins")!
    const skill = catalog.ports.find((entry) => entry.port === "release")!.adapters.find((entry) => entry.name === "skill")!
    expect(computeIntegrationBadge({ adapter: undefined, adapterName: undefined, values: {}, discovery: snapshot() }).label).toBe("Not configured")
    expect(computeIntegrationBadge({ adapter: jira, adapterName: "jira", values: {}, discovery: snapshot() }).label).toBe("Needs setup")
    expect(computeIntegrationBadge({ adapter: jira, adapterName: "jira", values: { cloudId: "acme.atlassian.net", project: "APP", server: "absent" }, discovery: snapshot() }).label).toBe("MCP unavailable")
    expect(computeIntegrationBadge({ adapter: jira, adapterName: "jira", values: { cloudId: "acme.atlassian.net", project: "APP", server: "auth-server" }, discovery: snapshot() }).label).toBe("Auth needed")
    expect(computeIntegrationBadge({
      adapter: jenkins, adapterName: "jenkins", values: { pipelines: ["a"] },
      discovery: snapshot({ sections: { ...snapshot().sections, mcp: { status: "ok", items: [{ name: "jenkins", status: "connected", tools: [] }] } } }),
    }).label).toBe("Missing tools")
    expect(computeIntegrationBadge({ adapter: jira, adapterName: "jira", values: { cloudId: "acme.atlassian.net", project: "APP", server: "atlassian-jira" }, discovery: snapshot() }).label).toBe("Ready")
    expect(computeIntegrationBadge({ adapter: skill, adapterName: "skill", values: { skill: "missing-skill" }, discovery: snapshot() }).label).toBe("Needs setup")
    expect(computeIntegrationBadge({ adapter: skill, adapterName: "skill", values: { skill: "publish-library" }, discovery: snapshot() }).label).toBe("Ready")
    expect(computeIntegrationBadge({ adapter: jira, adapterName: "jira", values: { cloudId: "acme.atlassian.net", project: "APP", server: "atlassian-jira" }, discovery: undefined }).label).toBe("Unknown/unsupported")
    expect(computeIntegrationBadge({
      adapter: catalog.ports.find((entry) => entry.port === "tracker")!.adapters.find((entry) => entry.name === "local-md"),
      adapterName: "local-md", values: {}, discovery: undefined,
    }).label).toBe("Unknown/unsupported")
    expect(computeIntegrationBadge({ adapter: undefined, adapterName: "custom", values: {}, discovery: snapshot() }).label).toBe("Unknown/unsupported")
  })

  it("includes shared draft template files in Connect preview, undo/redo and save", async () => {
    const server = makeServer()
    const templateFile = {
      path: "templates/story.md",
      content: "Guidance.\n\n## Summary\nBody.\n",
      create: true,
    }
    useConfigDraftStore.getState().resetForProject(PROJECT.id)
    useConfigDraftStore.getState().appendTemplateFile(templateFile)
    const user = await openConnect(server.fetchImpl)
    await waitFor(() => {
      expect(server.state.previewRequests.at(-1)?.templateFiles).toEqual([templateFile])
    })
    const undo = screen.getByRole("button", { name: "Undo" })
    const redo = screen.getByRole("button", { name: "Redo" })
    expect(undo).toBeEnabled()
    await user.click(undo)
    expect(useConfigDraftStore.getState().templateFiles).toEqual([])
    expect(redo).toBeEnabled()
    await user.click(redo)
    expect(useConfigDraftStore.getState().templateFiles).toEqual([templateFile])
    await waitFor(() => {
      expect(server.state.previewRequests.at(-1)?.templateFiles).toEqual([templateFile])
    })

    const tracker = card("Tracker")
    fireEvent.change(within(tracker).getByLabelText("Markdown directory value"), { target: { value: "docs" } })
    await waitFor(() => {
      const last = server.state.previewRequests.at(-1)
      expect(last?.templateFiles).toEqual([templateFile])
      expect(last?.edits).toContainEqual({ kind: "set", layer: "project", path: "tracker.options.dir", value: "docs" })
    })
    await waitFor(() => expect(screen.getByRole("button", { name: "Review and save" })).toBeEnabled())
    await user.click(screen.getByRole("button", { name: "Review and save" }))
    const dialog = await screen.findByRole("dialog", { name: "Review and save configuration" })
    await user.click(within(dialog).getByRole("checkbox", { name: /I reviewed the affected files/ }))
    await user.click(within(dialog).getByRole("button", { name: "Save changes" }))
    await waitFor(() => expect(server.state.saveRequests).toHaveLength(1))
    expect(server.state.saveRequests[0]?.templateFiles).toEqual([templateFile])
    expect(useConfigDraftStore.getState().templateFiles).toEqual([])
  })
})
