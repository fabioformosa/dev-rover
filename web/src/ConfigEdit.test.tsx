import { act, cleanup, configure, render, screen, waitFor, within } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type {
  ConfigPreviewRequest,
  ConfigPreviewResponse,
  ConfigProperty,
  ConfigResponse,
  ConfigSaveRequest,
  ConfigSaveResponse,
  ConfigTab,
  ProjectEntry,
} from "../../src/ui/contracts/index.ts"
import { App } from "./App.tsx"
import { useConfigDraftStore } from "./draftStore.ts"

const STATUS = {
  project: { name: "demo-project", directory: "C:\\work\\demo-project" },
  server: { version: "1.2.3" },
}

const SINGLE_PROJECT: ProjectEntry = {
  id: "p_single",
  name: "configured",
  path: "/home/u/configured",
  kind: "single",
  metadata: { repositoryCount: 1, maxDepth: 0, hasConfig: true },
}

const HUB_PROJECT: ProjectEntry = {
  id: "p_hub",
  name: "hub",
  path: "/home/u/hub",
  kind: "hub",
  metadata: { repositoryCount: 2, maxDepth: 2, hasConfig: true },
}

const TABS: ConfigTab[] = [
  { id: "global", label: "Global", layers: ["user"], description: "Global description." },
  { id: "project", label: "Project", layers: ["project"], description: "Project description." },
  { id: "local", label: "Local", layers: ["local"], description: "Local description." },
  { id: "repo", label: "Repo", layers: ["detected", "hub", "repo"], description: "Repo description." },
]

const OLD_REVISION = "a".repeat(64)
const NEW_REVISION = "b".repeat(64)

function layers(presentProject = true, hubPresent = false, repoPresent = false): ConfigResponse["layers"] {
  return [
    { id: "user", label: "Global", source: "/home/u/.config/dev-rover/config.jsonc", kind: "config", present: true },
    { id: "project", label: "Project", source: ".dev-rover/config.jsonc", kind: "config", present: presentProject },
    { id: "local", label: "Local", source: ".dev-rover/config.local.jsonc", kind: "config", present: true },
    { id: "detected", label: "Detected checks", source: "detected: package.json", kind: "detected", present: true },
    { id: "hub", label: "Repository override", source: hubPresent ? ".dev-rover/repos/alpha.jsonc" : ".dev-rover/repos/<repository>.jsonc", kind: "repo", present: hubPresent },
    { id: "repo", label: "Repository", source: repoPresent ? "repos/alpha/.dev-rover/repo.jsonc" : ".dev-rover/repo.jsonc", kind: "repo", present: repoPresent },
  ]
}

function prop(pathName: string, label: string, overrides: Partial<ConfigProperty> = {}): ConfigProperty {
  return {
    path: pathName,
    label,
    group: "run",
    groupLabel: "Run and review",
    description: `${label} description`,
    consequences: `${label} consequences`,
    control: "text",
    type: "string",
    constraints: {},
    defaultValue: "default-value",
    hasDefault: true,
    value: "default-value",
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

function properties(): ConfigProperty[] {
  return [
    prop("run.max_dev_turns", "Max development turns", {
      control: "number",
      type: "integer",
      constraints: { min: 1, max: 20 },
      defaultValue: 3,
      value: 5,
      source: ".dev-rover/config.jsonc",
      explicitlyConfigured: true,
      provenance: [{ layer: "project", source: ".dev-rover/config.jsonc", value: 5, removed: false, isEffective: true }],
    }),
    prop("run.review_gate", "Automated review gate", {
      control: "select",
      type: "enum",
      allowedValues: ["must-fix", "all", "none"],
      constraints: { allowedValues: ["must-fix", "all", "none"] },
      defaultValue: "must-fix",
      value: "none",
      valuePresent: true,
      source: ".dev-rover/config.local.jsonc",
      explicitlyConfigured: true,
      overridden: true,
      provenance: [
        { layer: "project", source: ".dev-rover/config.jsonc", value: "all", removed: false, isEffective: false },
        { layer: "local", source: ".dev-rover/config.local.jsonc", value: "none", removed: false, isEffective: true },
      ],
      overrideExplanation: "Higher-priority layers override lower ones: .dev-rover/config.jsonc sets \"all\"; .dev-rover/config.local.jsonc overrides .dev-rover/config.jsonc with \"none\".",
    }),
    prop("run.turn_idle_timeout", "Stalled turn timeout", {
      control: "duration",
      type: "string",
      defaultValue: "15m",
      value: "15m",
      constraints: { pattern: "^[0-9]+(s|m|h)$" },
    }),
    prop("run.reviewers", "Independent reviewers", {
      control: "multi-select",
      type: "array<enum>",
      allowedValues: ["code", "security", "test"],
      constraints: { allowedValues: ["code", "security", "test"], uniqueItems: true },
      defaultValue: ["code", "security", "test"],
      value: ["code", "security", "test"],
    }),
    prop("escalation.enabled", "Escalation enabled", {
      control: "boolean",
      type: "boolean",
      defaultValue: true,
      value: true,
    }),
    prop("worktree.run", "Hook command", {
      control: "text",
      type: "string",
      defaultValue: "",
      hasDefault: false,
      value: "",
      valuePresent: false,
      commandInfluencing: true,
      consequences: "Runs when a task worktree is prepared or cleaned up.",
    }),
  ]
}

function configResponse(overrides: Partial<ConfigResponse> = {}): ConfigResponse {
  return {
    status: "ok",
    context: {
      kind: "single",
      repository: { name: "configured", selected: true },
      repositories: [{ name: "configured" }],
      repositoryPending: false,
    },
    tabs: TABS,
    layers: layers(),
    properties: properties(),
    warnings: [],
    revisions: { project: OLD_REVISION, hub: null, repo: null, gitignore: null },
    ...overrides,
  }
}

function applyPreview(base: ConfigResponse, request: ConfigPreviewRequest): ConfigPreviewResponse {
  const touched = request.edits.filter((edit) => edit.layer === "project" || edit.layer === "hub" || edit.layer === "repo")
  const affectedPaths = new Map<string, unknown>()
  for (const edit of touched) {
    if (edit.kind === "set") affectedPaths.set(edit.path, edit.value)
    else affectedPaths.delete(edit.path)
  }
  const previewProperties = base.properties.map((property) => {
    const last = [...request.edits].reverse().find((edit) => edit.path === property.path && edit.layer === "project")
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
  let affectedFiles: ConfigPreviewResponse["affectedFiles"] = []
  if (request.createInitial) {
    affectedFiles = [
      {
        layer: "project" as const,
        source: ".dev-rover/config.jsonc",
        operation: "create" as const,
        editable: true,
        previousRevision: null,
        revision: NEW_REVISION,
        diff: "--- .dev-rover/config.jsonc (missing)\n+++ .dev-rover/config.jsonc\n+{\n+  \"$schema\": \"config.schema.json\"\n+}",
      },
      {
        layer: "gitignore" as const,
        source: ".gitignore",
        operation: "update" as const,
        editable: false,
        previousRevision: "c".repeat(64),
        revision: "d".repeat(64),
        diff: "--- .gitignore\n+++ .gitignore\n node_modules\n+.dev-rover/config.local.jsonc",
      },
    ]
  } else if (touched.length > 0) {
    affectedFiles = [{
      layer: (touched.at(-1)?.layer ?? "project") as "project" | "hub" | "repo",
      source: ".dev-rover/config.jsonc",
      operation: "update" as const,
      editable: true,
      previousRevision: base.revisions.project,
      revision: NEW_REVISION,
      diff: `--- .dev-rover/config.jsonc\n+++ .dev-rover/config.jsonc\n${[...affectedPaths].map(([path, value]) => {
        const old = base.properties.find((property) => property.path === path)?.value
        const leaf = path.split(".").at(-1)
        return [
          ...(old !== undefined && old !== null ? [`-    "${leaf}": ${JSON.stringify(old)}`] : []),
          `+    "${leaf}": ${JSON.stringify(value)}`,
        ].join("\n")
      }).join("\n")}`,
    }]
  }
  const sensitiveChanges = touched
    .filter((edit) => edit.path === "worktree.run")
    .map((edit) => ({
      layer: edit.layer,
      path: edit.path,
      label: "Hook command",
      operation: edit.kind,
      warning: "Hook command (worktree.run) influences commands dev-rover runs: Runs when a task worktree is prepared or cleaned up.",
    }))
  return {
    status: request.createInitial ? "ok" : base.status,
    context: base.context,
    layers: base.layers,
    properties: previewProperties,
    warnings: base.warnings,
    valid: true,
    issues: [],
    revisions: base.revisions,
    affectedFiles,
    sensitiveChanges,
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

interface FakeServer {
  state: {
    config: ConfigResponse
    preview: (request: ConfigPreviewRequest, base: ConfigResponse) => ConfigPreviewResponse | Promise<ConfigPreviewResponse>
    save: (request: ConfigSaveRequest, base: ConfigResponse) => { status: number; body: unknown } | Promise<{ status: number; body: unknown }>
    configGets: number
    previewRequests: ConfigPreviewRequest[]
    saveRequests: ConfigSaveRequest[]
  }
  fetchImpl: ReturnType<typeof vi.fn>
}

function makeServer(initial: ConfigResponse, project: ProjectEntry = SINGLE_PROJECT): FakeServer {
  const state: FakeServer["state"] = {
    config: initial,
    preview: (request, base) => applyPreview(base, request),
    save: (_request, base) => {
      const saved: ConfigSaveResponse = {
        status: "saved",
        files: [{ layer: "project", source: ".dev-rover/config.jsonc", status: "replaced", editable: true, previousRevision: base.revisions.project, revision: NEW_REVISION }],
        revisions: { ...base.revisions, project: NEW_REVISION },
        doctor: { lines: ["✓ config"], findings: [] },
      }
      return { status: 200, body: saved }
    },
    configGets: 0,
    previewRequests: [],
    saveRequests: [],
  }
  const fetchImpl = vi.fn(async (url: string, init?: RequestInit) => {
    if (url === "/api/session") return response({ authenticated: true })
    if (url === "/api/status") return response(STATUS)
    if (url === "/api/projects") return response({ projects: [project], active: { state: "usable", project } })
    if (url === "/api/folders/suggestions") return response({ suggestions: [] })
    if (url.startsWith(`/api/projects/${project.id}/config/preview`)) {
      const request = JSON.parse(String(init?.body)) as ConfigPreviewRequest
      state.previewRequests.push(request)
      return response(await state.preview(request, state.config))
    }
    if (url.startsWith(`/api/projects/${project.id}/config/save`)) {
      const request = JSON.parse(String(init?.body)) as ConfigSaveRequest
      state.saveRequests.push(request)
      const result = await state.save(request, state.config)
      return response(result.body, result.status)
    }
    if (url.startsWith(`/api/projects/${project.id}/config`)) {
      state.configGets++
      return response(state.config)
    }
    return response({ error: { code: "NOT_FOUND", message: "Not found." } }, 404)
  })
  return { state, fetchImpl }
}

async function openSettings(fetchImpl: FakeServer["fetchImpl"]) {
  const user = userEvent.setup()
  render(<App fetchImpl={fetchImpl} />)
  const nav = await screen.findByRole("navigation", { name: "Main navigation" })
  await user.click(within(nav).getByRole("button", { name: "All settings" }))
  return user
}

function settingCell(row: HTMLElement, label: "Effective" | "Default" | "Source" | "Constraints"): HTMLElement {
  const cell = within(row).getByText(label, { selector: "small" }).closest<HTMLElement>(".setting-cell")
  if (!cell) throw new Error(`missing ${label} cell`)
  return cell
}

beforeEach(() => {
  configure({ asyncUtilTimeout: 30_000 })
  useConfigDraftStore.getState().reset()
})

afterEach(() => {
  cleanup()
  useConfigDraftStore.getState().reset()
})

describe("configuration draft store", () => {
  it("keeps ordered edits, coalesces consecutive edits to the same property, and supports undo, redo, discard and selection", () => {
    const store = useConfigDraftStore.getState()
    store.resetForProject("p_single")
    store.appendEdit({ kind: "set", layer: "project", path: "run.max_dev_turns", value: 6 })
    store.appendEdit({ kind: "set", layer: "project", path: "run.max_dev_turns", value: 7 })
    store.appendEdit({ kind: "set", layer: "project", path: "run.review_gate", value: "all" })
    expect(useConfigDraftStore.getState().edits).toEqual([
      { kind: "set", layer: "project", path: "run.max_dev_turns", value: 7 },
      { kind: "set", layer: "project", path: "run.review_gate", value: "all" },
    ])
    useConfigDraftStore.getState().undo()
    expect(useConfigDraftStore.getState().edits).toHaveLength(1)
    useConfigDraftStore.getState().redo()
    expect(useConfigDraftStore.getState().edits).toHaveLength(2)
    useConfigDraftStore.getState().undo()
    useConfigDraftStore.getState().undo()
    expect(useConfigDraftStore.getState().edits).toEqual([])
    expect(useConfigDraftStore.getState().redoStack).toHaveLength(2)
    useConfigDraftStore.getState().discard()
    expect(useConfigDraftStore.getState().redoStack).toEqual([])
    useConfigDraftStore.getState().startInitial()
    expect(useConfigDraftStore.getState().createInitial).toBe(true)
    useConfigDraftStore.getState().setSelectedRepo("alpha")
    expect(useConfigDraftStore.getState().createInitial).toBe(false)
    expect(useConfigDraftStore.getState().selectedRepo).toBe("alpha")
    expect(useConfigDraftStore.getState().activeTabId).toBe("repo")
  })
})

describe("configuration editing UI", () => {
  it("updates the draft and effective-from-draft preview on edit and reset, explains overrides and keeps user/local read-only", async () => {
    const server = makeServer(configResponse())
    const user = await openSettings(server.fetchImpl)
    const row = await screen.findByRole("article", { name: "Max development turns" })
    const input = within(row).getByLabelText("Max development turns value")
    await user.clear(input)
    await user.type(input, "7")
    await waitFor(() => expect(server.state.previewRequests.length).toBeGreaterThan(0))
    await waitFor(() => {
      expect(server.state.previewRequests.at(-1)?.edits).toContainEqual({ kind: "set", layer: "project", path: "run.max_dev_turns", value: 7 })
    })
    await waitFor(() => expect(within(settingCell(screen.getByRole("article", { name: "Max development turns" }), "Effective")).getByText("7")).toBeInTheDocument())
    expect(screen.getByText("1 pending edit")).toBeInTheDocument()
    expect(screen.getByText("Unsaved changes")).toBeInTheDocument()

    const gateRow = screen.getByRole("article", { name: "Automated review gate" })
    expect(within(gateRow).getByText(/higher-priority layer/)).toBeInTheDocument()
    expect(within(gateRow).getByText(/config\.local\.jsonc \(local\)/)).toBeInTheDocument()

    await user.click(within(screen.getByRole("article", { name: "Max development turns" })).getByRole("button", { name: /reset/i }))
    await waitFor(() => {
      expect(server.state.previewRequests.at(-1)?.edits).toContainEqual({ kind: "remove", layer: "project", path: "run.max_dev_turns" })
    })
    await waitFor(() => {
      const refreshed = screen.getByRole("article", { name: "Max development turns" })
      expect(within(settingCell(refreshed, "Effective")).getByText("3")).toBeInTheDocument()
      expect(within(refreshed).getByText("Inherited default")).toBeInTheDocument()
    })

    await user.click(screen.getByRole("tab", { name: "Global" }))
    expect(screen.getByText(/Read-only view/)).toBeInTheDocument()
    const globalRow = screen.getByRole("article", { name: "Max development turns" })
    expect(within(globalRow).queryByLabelText("Max development turns value")).not.toBeInTheDocument()
    expect(within(globalRow).queryByRole("button", { name: /reset/i })).not.toBeInTheDocument()
    await user.click(screen.getByRole("tab", { name: "Local" }))
    expect(screen.getByText(/Read-only view/)).toBeInTheDocument()
    expect(screen.getByRole("article", { name: "Max development turns" })).toBeInTheDocument()
  })

  it("undoes, redoes and discards draft edits while restoring controls and preview state", async () => {
    const server = makeServer(configResponse())
    const user = await openSettings(server.fetchImpl)
    const turns = await screen.findByRole("article", { name: "Max development turns" })
    const input = within(turns).getByLabelText("Max development turns value")
    await user.clear(input)
    await user.type(input, "7")
    const gate = screen.getByRole("article", { name: "Automated review gate" })
    await user.selectOptions(within(gate).getByLabelText("Automated review gate value"), "must-fix")
    await waitFor(() => expect(server.state.previewRequests.at(-1)?.edits).toHaveLength(2))
    expect(screen.getByText("2 pending edits")).toBeInTheDocument()

    await user.click(screen.getByRole("button", { name: "Undo" }))
    await waitFor(() => expect(server.state.previewRequests.at(-1)?.edits).toHaveLength(1))
    expect(screen.getByText("1 pending edit")).toBeInTheDocument()
    expect(within(screen.getByRole("article", { name: "Automated review gate" })).getByLabelText("Automated review gate value")).toHaveValue("all")

    await user.click(screen.getByRole("button", { name: "Redo" }))
    await waitFor(() => expect(server.state.previewRequests.at(-1)?.edits).toHaveLength(2))
    expect(screen.getByText("2 pending edits")).toBeInTheDocument()
    expect(within(screen.getByRole("article", { name: "Automated review gate" })).getByLabelText("Automated review gate value")).toHaveValue("must-fix")

    await user.click(screen.getByRole("button", { name: "Discard" }))
    expect(screen.getByText("0 pending edits")).toBeInTheDocument()
    expect(screen.getByRole("button", { name: "Review and save" })).toBeDisabled()
    expect(within(screen.getByRole("article", { name: "Max development turns" })).getByLabelText("Max development turns value")).toHaveValue(5)
    expect(within(screen.getByRole("article", { name: "Automated review gate" })).getByLabelText("Automated review gate value")).toHaveValue("all")
    expect(screen.queryByText("Unsaved changes")).not.toBeInTheDocument()
  })

  it("shows validation issues from the real preview shape and blocks review/save until valid", async () => {
    const server = makeServer(configResponse())
    server.state.preview = (request, base) => ({
      ...applyPreview(base, request),
      valid: false,
      issues: [{ source: ".dev-rover/config.jsonc", path: "run.review_gate", message: "must be one of: \"must-fix\", \"all\", \"none\"" }],
    })
    const user = await openSettings(server.fetchImpl)
    const row = await screen.findByRole("article", { name: "Automated review gate" })
    await user.selectOptions(within(row).getByLabelText("Automated review gate value"), "all")
    expect(await screen.findByText("Validation failed: save is blocked")).toBeInTheDocument()
    expect(screen.getByText(/must be one of/)).toBeInTheDocument()
    const review = screen.getByRole("button", { name: "Review and save" })
    expect(review).toBeDisabled()
    await user.click(review)
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument()
  })

  it("ignores out-of-order preview responses so the displayed preview matches the latest draft", async () => {
    const server = makeServer(configResponse())
    const pending: Array<{ request: ConfigPreviewRequest; resolve: (value: ConfigPreviewResponse) => void }> = []
    server.state.preview = (request, base) => new Promise<ConfigPreviewResponse>((resolve) => {
      pending.push({ request, resolve: (value) => resolve(value) })
    })
    const user = await openSettings(server.fetchImpl)
    const row = await screen.findByRole("article", { name: "Max development turns" })
    const input = within(row).getByLabelText("Max development turns value")
    await user.clear(input)
    await user.type(input, "6")
    await waitFor(() => expect(pending).toHaveLength(1))
    await user.clear(input)
    await user.type(input, "7")
    await waitFor(() => expect(pending).toHaveLength(2))
    const second = pending[1]!
    const first = pending[0]!
    expect(second.request.edits.at(-1)).toEqual({ kind: "set", layer: "project", path: "run.max_dev_turns", value: 7 })
    expect(first.request.edits.at(-1)).toEqual({ kind: "set", layer: "project", path: "run.max_dev_turns", value: 6 })
    second.resolve(applyPreview(server.state.config, second.request))
    await waitFor(() => {
      expect(within(settingCell(screen.getByRole("article", { name: "Max development turns" }), "Effective")).getByText("7")).toBeInTheDocument()
    })
    first.resolve(applyPreview(server.state.config, first.request))
    await new Promise((resolve) => setTimeout(resolve, 30))
    expect(within(settingCell(screen.getByRole("article", { name: "Max development turns" }), "Effective")).getByText("7")).toBeInTheDocument()
    expect(screen.queryByText("6")).not.toBeInTheDocument()
  })

  it("requires explicit review confirmation, sends the review request with expected revisions and shows post-save reload and doctor findings", async () => {
    const server = makeServer(configResponse())
    const savedProperties = properties().map((property) => {
      if (property.path === "run.max_dev_turns") {
        return {
          ...property,
          value: 7,
          provenance: [{ layer: "project" as const, source: ".dev-rover/config.jsonc", value: 7, removed: false, isEffective: true }],
        }
      }
      if (property.path === "worktree.run") {
        return {
          ...property,
          value: "npm test",
          valuePresent: true,
          source: ".dev-rover/config.jsonc",
          explicitlyConfigured: true,
          provenance: [{ layer: "project" as const, source: ".dev-rover/config.jsonc", value: "npm test", removed: false, isEffective: true }],
        }
      }
      return property
    })
    const savedConfig = configResponse({
      revisions: { project: NEW_REVISION, hub: null, repo: null, gitignore: null },
      properties: savedProperties,
    })
    server.state.save = (_request, base) => ({
      status: 200,
      body: {
        status: "saved",
        files: [{ layer: "project", source: ".dev-rover/config.jsonc", status: "replaced", editable: true, previousRevision: base.revisions.project, revision: NEW_REVISION }],
        revisions: { ...base.revisions, project: NEW_REVISION },
        doctor: {
          lines: ["⚠ tracker local-md in tasks: the folder does not exist yet"],
          findings: [{ severity: "warning", area: "tracker", action: "**The work item folder `tasks` doesn't exist yet.** Create it." }],
        },
      } satisfies ConfigSaveResponse,
    })
    const user = await openSettings(server.fetchImpl)
    const turns = await screen.findByRole("article", { name: "Max development turns" })
    const turnsInput = within(turns).getByLabelText("Max development turns value")
    await user.clear(turnsInput)
    await user.type(turnsInput, "7")
    const hook = screen.getByRole("article", { name: "Hook command" })
    await user.type(within(hook).getByLabelText("Hook command value"), "npm test")
    await waitFor(() => expect(server.state.previewRequests.at(-1)?.edits).toHaveLength(2))
    const review = screen.getByRole("button", { name: "Review and save" })
    await waitFor(() => expect(review).toBeEnabled())
    await user.click(review)
    const dialog = await screen.findByRole("dialog", { name: "Review and save configuration" })
    expect(within(dialog).getByText(".dev-rover/config.jsonc")).toBeInTheDocument()
    expect(within(dialog).getByLabelText("Diff of .dev-rover/config.jsonc")).toBeInTheDocument()
    expect(within(dialog).getByText(/Command-influencing warnings/)).toBeInTheDocument()
    expect(within(dialog).getByText(/influences commands dev-rover runs/)).toBeInTheDocument()
    const saveButton = within(dialog).getByRole("button", { name: "Save changes" })
    expect(saveButton).toBeDisabled()
    const confirm = within(dialog).getByRole("checkbox", { name: /I reviewed the affected files/ })
    await user.click(confirm)
    expect(saveButton).toBeEnabled()
    const configGetsBefore = server.state.configGets
    server.state.config = savedConfig
    await user.click(saveButton)
    await waitFor(() => expect(server.state.saveRequests).toHaveLength(1))
    const request = server.state.saveRequests[0]!
    expect(request.edits).toEqual(server.state.previewRequests.at(-1)?.edits)
    expect(request.expectedRevisions).toEqual({ project: OLD_REVISION, hub: null, repo: null, gitignore: null })
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument())
    await waitFor(() => expect(server.state.configGets).toBeGreaterThan(configGetsBefore))
    expect(screen.getByText("0 pending edits")).toBeInTheDocument()
    expect(await screen.findByText("Doctor findings after the last save")).toBeInTheDocument()
    expect(screen.getByText(/doesn't exist yet/)).toBeInTheDocument()
    await waitFor(() => {
      const refreshed = screen.getByRole("article", { name: "Max development turns" })
      expect(within(settingCell(refreshed, "Effective")).getByText("7")).toBeInTheDocument()
    })
  })

  it("keeps review and save disabled when the draft restores the stored value and the preview has no affected files", async () => {
    const server = makeServer(configResponse())
    server.state.preview = (request, base) => ({
      ...applyPreview(base, request),
      valid: true,
      issues: [],
      affectedFiles: [],
    })
    const user = await openSettings(server.fetchImpl)
    const input = within(await screen.findByRole("article", { name: "Max development turns" })).getByLabelText("Max development turns value")
    await user.clear(input)
    await user.type(input, "7")
    await waitFor(() => expect(server.state.previewRequests.length).toBeGreaterThan(0))
    await user.clear(input)
    await user.type(input, "5")
    await waitFor(() => {
      expect(server.state.previewRequests.at(-1)?.edits).toContainEqual({ kind: "set", layer: "project", path: "run.max_dev_turns", value: 5 })
    })
    await waitFor(() => expect(screen.getByText("0 affected files")).toBeInTheDocument())
    const review = screen.getByRole("button", { name: "Review and save" })
    expect(review).toBeDisabled()
    await user.click(review)
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument()
    expect(server.state.saveRequests).toHaveLength(0)

    act(() => { useConfigDraftStore.getState().openReview() })
    const dialog = await screen.findByRole("dialog", { name: "Review and save configuration" })
    expect(within(dialog).getByRole("button", { name: "Save changes" })).toBeDisabled()
    expect(within(dialog).getByRole("checkbox", { name: /I reviewed the affected files/ })).toBeDisabled()
    expect(server.state.saveRequests).toHaveLength(0)
  })

  it("clears the draft and redo history after a successful save", async () => {
    const server = makeServer(configResponse())
    const user = await openSettings(server.fetchImpl)
    const turns = await screen.findByRole("article", { name: "Max development turns" })
    await user.clear(within(turns).getByLabelText("Max development turns value"))
    await user.type(within(turns).getByLabelText("Max development turns value"), "7")
    const gate = screen.getByRole("article", { name: "Automated review gate" })
    await user.selectOptions(within(gate).getByLabelText("Automated review gate value"), "all")
    await waitFor(() => expect(screen.getByText("2 pending edits")).toBeInTheDocument())

    await user.click(screen.getByRole("button", { name: "Undo" }))
    await waitFor(() => expect(screen.getByText("1 pending edit")).toBeInTheDocument())
    expect(useConfigDraftStore.getState().redoStack).toHaveLength(1)
    const review = screen.getByRole("button", { name: "Review and save" })
    await waitFor(() => expect(review).toBeEnabled())
    await user.click(review)
    const dialog = await screen.findByRole("dialog", { name: "Review and save configuration" })
    await user.click(within(dialog).getByRole("checkbox", { name: /I reviewed the affected files/ }))
    await user.click(within(dialog).getByRole("button", { name: "Save changes" }))
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument())
    await waitFor(() => expect(screen.getByText("0 pending edits")).toBeInTheDocument())
    expect(server.state.saveRequests).toHaveLength(1)
    expect(useConfigDraftStore.getState().redoStack).toEqual([])
    expect(screen.getByRole("button", { name: "Undo" })).toBeDisabled()
    expect(screen.getByRole("button", { name: "Redo" })).toBeDisabled()
  })

  it("keeps the draft on a 409 conflict, names changed files, reloads latest files and requires confirmation again", async () => {
    const server = makeServer(configResponse())
    const externalConfig = configResponse({
      revisions: { project: NEW_REVISION, hub: null, repo: null, gitignore: null },
      properties: properties().map((property) => property.path === "run.max_dev_turns"
        ? {
          ...property,
          value: 6,
          provenance: [{ layer: "project" as const, source: ".dev-rover/config.jsonc", value: 6, removed: false, isEffective: true }],
        }
        : property),
    })
    let saveAttempts = 0
    server.state.save = (_request, base) => {
      saveAttempts++
      if (saveAttempts === 1) {
        return {
          status: 409,
          body: {
            error: {
              code: "CONFIG_CONFLICT",
              message: "Configuration changed on disk for .dev-rover/config.jsonc. Reload the latest files, review the updated changes and confirm saving again.",
              details: [{ path: ".dev-rover/config.jsonc", message: ".dev-rover/config.jsonc changed on disk." }],
            },
          },
        }
      }
      return {
        status: 200,
        body: {
          status: "saved",
          files: [{ layer: "project", source: ".dev-rover/config.jsonc", status: "replaced", editable: true, previousRevision: base.revisions.project, revision: "e".repeat(64) }],
          revisions: { ...base.revisions, project: "e".repeat(64) },
          doctor: { lines: [], findings: [] },
        } satisfies ConfigSaveResponse,
      }
    }
    const user = await openSettings(server.fetchImpl)
    const input = within(await screen.findByRole("article", { name: "Max development turns" })).getByLabelText("Max development turns value")
    await user.clear(input)
    await user.type(input, "7")
    await waitFor(() => expect(screen.getByRole("button", { name: "Review and save" })).toBeEnabled())
    await user.click(screen.getByRole("button", { name: "Review and save" }))
    let dialog = await screen.findByRole("dialog", { name: "Review and save configuration" })
    await user.click(within(dialog).getByRole("checkbox", { name: /I reviewed the affected files/ }))
    await user.click(within(dialog).getByRole("button", { name: "Save changes" }))
    await waitFor(() => expect(saveAttempts).toBe(1))
    expect(await within(dialog).findByText("Configuration changed on disk")).toBeInTheDocument()
    expect(within(dialog).getAllByText(".dev-rover/config.jsonc").length).toBeGreaterThan(0)
    expect(screen.getByText("1 pending edit")).toBeInTheDocument()
    expect(within(screen.getByRole("article", { name: "Max development turns" })).getByLabelText("Max development turns value")).toHaveValue(7)
    expect(within(dialog).getByRole("button", { name: "Save changes" })).toBeDisabled()

    server.state.config = externalConfig
    const getsBeforeReload = server.state.configGets
    await user.click(within(dialog).getByRole("button", { name: "Reload latest files" }))
    await waitFor(() => expect(server.state.configGets).toBeGreaterThan(getsBeforeReload))
    await waitFor(() => expect(server.state.previewRequests.length).toBeGreaterThanOrEqual(2))
    expect(server.state.previewRequests.at(-1)?.edits).toContainEqual({ kind: "set", layer: "project", path: "run.max_dev_turns", value: 7 })
    dialog = await screen.findByRole("dialog", { name: "Review and save configuration" })
    await waitFor(() => expect(within(dialog).getByLabelText("Diff of .dev-rover/config.jsonc")).toHaveTextContent(/-\s+"max_dev_turns": 6/))
    const confirm = within(dialog).getByRole("checkbox", { name: /I reviewed the affected files/ })
    expect(confirm).not.toBeChecked()
    expect(within(dialog).getByRole("button", { name: "Save changes" })).toBeDisabled()
    await user.click(confirm)
    await user.click(within(dialog).getByRole("button", { name: "Save changes" }))
    await waitFor(() => expect(server.state.saveRequests).toHaveLength(2))
    expect(server.state.saveRequests[1]?.expectedRevisions).toEqual({ project: NEW_REVISION, hub: null, repo: null, gitignore: null })
    expect(server.state.saveRequests[1]?.expectedRevisions).not.toEqual(server.state.saveRequests[0]?.expectedRevisions)
  })

  it("shows per-file partial failure outcomes, keeps the draft without retrying, and replays remaining edits after reload", async () => {
    const server = makeServer(configResponse())
    let saveAttempts = 0
    server.state.save = (_request, base) => {
      saveAttempts++
      if (saveAttempts === 1) {
        return {
          status: 200,
          body: {
            status: "partial",
            files: [
              { layer: "project", source: ".dev-rover/config.jsonc", status: "replaced", editable: true, previousRevision: base.revisions.project, revision: NEW_REVISION },
              { layer: "repo", source: ".dev-rover/repo.jsonc", status: "untouched", editable: true, previousRevision: "2".repeat(64), revision: "3".repeat(64), error: "simulated failure" },
            ],
            revisions: { project: NEW_REVISION, hub: null, repo: "3".repeat(64), gitignore: null },
            guidance: "Some files were written and others were not. Reload the latest files, review the remaining changes and save again after confirming.",
          } satisfies ConfigSaveResponse,
        }
      }
      return {
        status: 200,
        body: {
          status: "saved",
          files: [{ layer: "repo", source: ".dev-rover/repo.jsonc", status: "replaced", editable: true, previousRevision: null, revision: "f".repeat(64) }],
          revisions: { project: NEW_REVISION, hub: null, repo: "f".repeat(64), gitignore: null },
          doctor: { lines: [], findings: [] },
        } satisfies ConfigSaveResponse,
      }
    }
    const user = await openSettings(server.fetchImpl)
    const input = within(await screen.findByRole("article", { name: "Max development turns" })).getByLabelText("Max development turns value")
    await user.clear(input)
    await user.type(input, "7")
    await waitFor(() => expect(screen.getByRole("button", { name: "Review and save" })).toBeEnabled())
    await user.click(screen.getByRole("button", { name: "Review and save" }))
    const dialog = await screen.findByRole("dialog", { name: "Review and save configuration" })
    await user.click(within(dialog).getByRole("checkbox", { name: /I reviewed the affected files/ }))
    await user.click(within(dialog).getByRole("button", { name: "Save changes" }))
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument())
    expect(screen.getByText("Partial save: some files were not written")).toBeInTheDocument()
    const partial = screen.getByText("Partial save: some files were not written").closest<HTMLElement>(".settings-partial")!
    expect(within(partial).getByText(/\.dev-rover\/config\.jsonc/)).toBeInTheDocument()
    expect(within(partial).getByText("replaced")).toBeInTheDocument()
    expect(within(partial).getByText(/\.dev-rover\/repo\.jsonc/)).toBeInTheDocument()
    expect(within(partial).getByText("untouched")).toBeInTheDocument()
    expect(partial.textContent).toContain(`revision ${"3".repeat(64)}`)
    expect(within(partial).getByText(/simulated failure/)).toBeInTheDocument()
    expect(within(partial).getByText(/Reload the latest files/)).toBeInTheDocument()
    expect(screen.getByText("1 pending edit")).toBeInTheDocument()
    expect(server.state.saveRequests).toHaveLength(1)

    const previewsBeforeReload = server.state.previewRequests.length
    server.state.config = configResponse({
      revisions: { project: NEW_REVISION, hub: null, repo: null, gitignore: null },
      properties: properties().map((property) => property.path === "run.max_dev_turns"
        ? { ...property, value: 7, provenance: [{ layer: "project" as const, source: ".dev-rover/config.jsonc", value: 7, removed: false, isEffective: true }] }
        : property),
    })
    server.state.preview = (request, base) => {
      const preview = applyPreview(base, request)
      return {
        ...preview,
        affectedFiles: [{ layer: "repo", source: ".dev-rover/repo.jsonc", operation: "update", editable: true, previousRevision: null, revision: "f".repeat(64), diff: "--- .dev-rover/repo.jsonc\n+++ .dev-rover/repo.jsonc\n+    \"main_branch\": \"trunk\"" }],
      }
    }
    await user.click(within(partial).getByRole("button", { name: "Reload and review" }))
    await waitFor(() => expect(server.state.previewRequests.length).toBeGreaterThan(previewsBeforeReload))
    await waitFor(() => expect(screen.queryByText("Partial save: some files were not written")).not.toBeInTheDocument())
    expect(screen.getByText("1 pending edit")).toBeInTheDocument()
    expect(screen.getByText(/Latest files loaded/)).toBeInTheDocument()
    await user.click(screen.getByRole("button", { name: "Review and save" }))
    const secondDialog = await screen.findByRole("dialog", { name: "Review and save configuration" })
    expect(within(secondDialog).getByText(".dev-rover/repo.jsonc")).toBeInTheDocument()
    expect(within(secondDialog).getByLabelText("Diff of .dev-rover/repo.jsonc")).toHaveTextContent("main_branch")
    expect(within(secondDialog).getByRole("checkbox", { name: /I reviewed the affected files/ })).not.toBeChecked()
  })

  it("offers explicit initial configuration creation with config.jsonc and .gitignore preview and save", async () => {
    const unconfigured = configResponse({
      status: "unconfigured",
      layers: layers(false),
      properties: properties().map((property) => property.path === "run.max_dev_turns"
        ? {
          ...property,
          value: 3,
          valuePresent: true,
          source: "default",
          explicitlyConfigured: false,
          provenance: [],
        }
        : property),
      warnings: [],
      guidance: "This project has no .dev-rover/config.jsonc yet. The inventory below shows the built-in defaults; create the initial configuration here or run /dev-rover setup to create the project configuration.",
      revisions: { project: null, hub: null, repo: null, gitignore: "c".repeat(64) },
    })
    const server = makeServer(unconfigured)
    const configured = configResponse({ revisions: { project: NEW_REVISION, hub: null, repo: null, gitignore: "d".repeat(64) } })
    server.state.config = unconfigured
    server.state.save = () => {
      server.state.config = configured
      return {
        status: 200,
        body: {
          status: "saved",
          files: [
            { layer: "project", source: ".dev-rover/config.jsonc", status: "replaced", editable: true, previousRevision: null, revision: NEW_REVISION },
            { layer: "gitignore", source: ".gitignore", status: "replaced", editable: false, previousRevision: "c".repeat(64), revision: "d".repeat(64) },
          ],
          revisions: { project: NEW_REVISION, hub: null, repo: null, gitignore: "d".repeat(64) },
          doctor: { lines: ["✓ config"], findings: [] },
        } satisfies ConfigSaveResponse,
      }
    }
    const user = await openSettings(server.fetchImpl)
    expect(await screen.findByText("Project not configured")).toBeInTheDocument()
    const create = screen.getByRole("button", { name: "Create initial configuration" })
    await user.click(create)
    await waitFor(() => expect(server.state.previewRequests).toHaveLength(1))
    expect(server.state.previewRequests[0]).toEqual({ edits: [], createInitial: true })
    expect(await screen.findByText("Initial configuration draft")).toBeInTheDocument()
    await waitFor(() => expect(screen.getByRole("button", { name: "Review and save" })).toBeEnabled())
    await user.click(screen.getByRole("button", { name: "Review and save" }))
    const dialog = await screen.findByRole("dialog", { name: "Review and save configuration" })
    expect(within(dialog).getByText(".dev-rover/config.jsonc")).toBeInTheDocument()
    expect(within(dialog).getByText(".gitignore")).toBeInTheDocument()
    expect(within(dialog).getByText("read-only side effect")).toBeInTheDocument()
    await user.click(within(dialog).getByRole("checkbox", { name: /I reviewed the affected files/ }))
    await user.click(within(dialog).getByRole("button", { name: "Save changes" }))
    await waitFor(() => expect(server.state.saveRequests).toHaveLength(1))
    expect(server.state.saveRequests[0]).toMatchObject({
      edits: [],
      createInitial: true,
      expectedRevisions: { project: null, hub: null, repo: null, gitignore: "c".repeat(64) },
    })
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument())
    expect(screen.queryByText("Project not configured")).not.toBeInTheDocument()
    expect(await screen.findByText("Doctor findings after the last save")).toBeInTheDocument()
    expect(screen.getByText("No problems found by doctor.")).toBeInTheDocument()
  })

  it("edits selected hub override or repository files by explicit target selection and keeps a pending hub read-only", async () => {
    const hubConfig = configResponse({
      status: "repository-pending",
      context: {
        kind: "hub",
        repository: null,
        repositories: [{ name: "alpha" }, { name: "beta" }],
        repositoryPending: true,
        repositoryPrompt: "Select a repository to inspect its configuration and repository-scoped layers. dev-rover never guesses a repository in a hub.",
      },
      layers: layers(),
      revisions: { project: OLD_REVISION, hub: null, repo: null, gitignore: "c".repeat(64) },
    })
    const selected = configResponse({
      context: {
        kind: "hub",
        repository: { name: "alpha", selected: true },
        repositories: [{ name: "alpha" }, { name: "beta" }],
        repositoryPending: false,
      },
      layers: layers(true, true, true),
      revisions: { project: OLD_REVISION, hub: "1".repeat(64), repo: "2".repeat(64), gitignore: "c".repeat(64) },
    })
    const server = makeServer(hubConfig, HUB_PROJECT)
    server.state.config = hubConfig
    const user = await openSettings(server.fetchImpl)
    await user.click(screen.getByRole("tab", { name: "Repo" }))
    expect(screen.getAllByText("Repository required").length).toBeGreaterThan(0)
    expect(screen.queryByLabelText("Edit target")).not.toBeInTheDocument()
    server.state.config = selected
    await user.selectOptions(screen.getByLabelText("Repository"), "alpha")
    await waitFor(() => expect(screen.getByText("Selected repository: alpha")).toBeInTheDocument())
    await user.click(screen.getByRole("tab", { name: "Repo" }))
    const target = screen.getByLabelText("Edit target")
    expect(target).toHaveValue("repo")
    const reviewersRow = screen.getByRole("article", { name: "Independent reviewers" })
    await user.click(within(reviewersRow).getByRole("checkbox", { name: "security" }))
    await waitFor(() => expect(server.state.previewRequests.at(-1)?.edits).toContainEqual({
      kind: "set",
      layer: "repo",
      path: "run.reviewers",
      value: ["code", "test"],
    }))
    await user.selectOptions(target, "hub")
    await user.click(within(screen.getByRole("article", { name: "Independent reviewers" })).getByRole("checkbox", { name: "code" }))
    await waitFor(() => expect(server.state.previewRequests.at(-1)?.edits.at(-1)).toEqual({
      kind: "set",
      layer: "hub",
      path: "run.reviewers",
      value: ["security", "test"],
    }))
  })
})
