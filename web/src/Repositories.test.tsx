import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react"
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
  RepositoriesResponse,
  Repository,
  RepositoryCheck,
  RepositorySetting,
} from "../../src/ui/contracts/index.ts"
import { App } from "./App.tsx"
import { configurationRevision } from "./configuration-revision.ts"
import { useConfigDraftStore } from "./draftStore.ts"

const STATUS = { project: { name: "demo", directory: "C:\\work\\demo" }, server: { version: "1.2.3" } }
const R1 = "a".repeat(64)
const R2 = "b".repeat(64)
const RH = "c".repeat(64)
const RR = "d".repeat(64)
const SINGLE: ProjectEntry = { id: "p_single", name: "app", path: "/work/app", kind: "single", metadata: { repositoryCount: 1, maxDepth: 0, hasConfig: true } }
const HUB: ProjectEntry = { id: "p_hub", name: "hub", path: "/work/hub", kind: "hub", metadata: { repositoryCount: 2, maxDepth: 2, hasConfig: true } }
const TABS: ConfigTab[] = [
  { id: "global", label: "Global", layers: ["user"], description: "Global." },
  { id: "project", label: "Project", layers: ["project"], description: "Project." },
  { id: "local", label: "Local", layers: ["local"], description: "Local." },
  { id: "repo", label: "Repo", layers: ["detected", "hub", "repo"], description: "Repo." },
]

function prop(pathName: string, label: string, overrides: Partial<ConfigProperty> = {}): ConfigProperty {
  return {
    path: pathName, label, group: "repos", groupLabel: "Repositories",
    description: `${label} description`, consequences: `${label} consequences`,
    control: "text", type: "string", constraints: {},
    defaultValue: null, hasDefault: false, value: null, valuePresent: false,
    source: "default", explicitlyConfigured: false, explicitlySetToDefault: false,
    provenance: [], overridden: false, deprecated: false, examples: [],
    conditional: { visible: true }, workflow: { elements: [] },
    dynamic: false, redacted: false, commandInfluencing: false,
    ...overrides,
  } as ConfigProperty
}

type SourceLayer = { value: unknown; layer: "hub" | "repo"; source: string }

function discoveryProps(roots = ["."], aliases: Record<string, string> = {}): ConfigProperty[] {
  const aliasEntries = Object.keys(aliases).length > 0
  return [
    prop("repos.discovery.roots", "Discovery roots", {
      control: "list", type: "array<string>", value: roots, valuePresent: true, defaultValue: ["."], hasDefault: true,
      source: ".dev-rover/config.jsonc", explicitlyConfigured: true,
      provenance: [{ layer: "project", source: ".dev-rover/config.jsonc", value: roots, removed: false, isEffective: true }],
    }),
    prop("repos.discovery.depth", "Discovery depth", { control: "number", type: "integer", value: 8, valuePresent: true, defaultValue: 8, hasDefault: true }),
    prop("repos.discovery.skip", "Skipped directories", { control: "list", type: "array<string>", value: [], valuePresent: false, defaultValue: [], hasDefault: true }),
    prop("repos.discovery.exclude", "Excluded repository globs", { control: "list", type: "array<string>", value: [], valuePresent: false, defaultValue: [], hasDefault: true }),
    prop("repos.discovery.descend_into_repos", "Descend into repositories", { control: "boolean", type: "boolean", value: false, valuePresent: true, defaultValue: false, hasDefault: true }),
    prop("repos.discovery.aliases", "Repository aliases", {
      control: "map", type: "object", value: aliases, valuePresent: aliasEntries, defaultValue: null, hasDefault: false,
      ...(aliasEntries ? {
        source: ".dev-rover/config.jsonc", explicitlyConfigured: true,
        provenance: [{ layer: "project", source: ".dev-rover/config.jsonc", value: aliases, removed: false, isEffective: true }],
      } : {}),
    }),
  ]
}

function layerOverrides(value: unknown, layer: "hub" | "repo", source: string, extra: Partial<ConfigProperty> = {}): Partial<ConfigProperty> {
  return {
    value, valuePresent: true, source, explicitlyConfigured: true,
    provenance: [{ layer, source, value, removed: false, isEffective: true }],
    ...extra,
  }
}

function repoProps(options: {
  mainBranch?: SourceLayer
  mergeMode?: SourceLayer
  worktreeRun?: SourceLayer
  pushBranch?: SourceLayer
  checks?: { id: string; run: string }[]
} = {}): ConfigProperty[] {
  return [
    prop("vcs.main_branch", "Main branch", options.mainBranch ? layerOverrides(options.mainBranch.value, options.mainBranch.layer, options.mainBranch.source) : {}),
    prop("vcs.merge.mode", "Merge mode", {
      control: "select", type: "enum", allowedValues: ["local-merge", "local-push", "pull-request"],
      constraints: { allowedValues: ["local-merge", "local-push", "pull-request"] },
      value: "local-merge", valuePresent: true, defaultValue: "local-merge", hasDefault: true,
      ...(options.mergeMode ? layerOverrides(options.mergeMode.value, options.mergeMode.layer, options.mergeMode.source) : {}),
    }),
    prop("vcs.push_branch", "Publish task branch", {
      control: "boolean", type: "boolean", value: true, valuePresent: true, defaultValue: true, hasDefault: true,
      ...(options.pushBranch ? layerOverrides(options.pushBranch.value, options.pushBranch.layer, options.pushBranch.source) : {}),
    }),
    prop("directions_group", "Directions group"),
    prop("forge.adapter", "Forge adapter", { value: "none", valuePresent: true, defaultValue: "none", hasDefault: true }),
    prop("forge.options", "Forge options", { control: "map", type: "object", value: {}, valuePresent: true, defaultValue: {}, hasDefault: true }),
    prop("ci.options", "CI options", { control: "map", type: "object", value: {}, valuePresent: true, defaultValue: {}, hasDefault: true }),
    prop("release.adapter", "Release adapter", { value: "none", valuePresent: true, defaultValue: "none", hasDefault: true }),
    prop("release.options", "Release options", { control: "map", type: "object", value: {}, valuePresent: true, defaultValue: {}, hasDefault: true }),
    prop("release.params", "Release parameters", { control: "map", type: "object", value: {}, valuePresent: true, defaultValue: {}, hasDefault: true }),
    prop("worktree.run", "Hook command", {
      commandInfluencing: true, consequences: "Runs when a task worktree is prepared or cleaned up.", defaultValue: "",
      ...(options.worktreeRun ? layerOverrides(options.worktreeRun.value, options.worktreeRun.layer, options.worktreeRun.source) : {}),
    }),
    prop("worktree.watch", "Hook watch globs", { control: "list", type: "array<string>", commandInfluencing: true, defaultValue: [], hasDefault: true }),
    prop("worktree.timeout", "Hook timeout", { control: "duration", type: "string", commandInfluencing: true, defaultValue: "30m", hasDefault: true }),
    ...(options.checks ? [prop("checks", "Checks", { control: "list", type: "array<object>", value: options.checks, valuePresent: true, defaultValue: [], hasDefault: true })] : []),
  ]
}

function setting(pathName: string, value: unknown, source = "default", layer: RepositorySetting["layer"] = null, owningFile: string | null = null, provenance: RepositorySetting["provenance"] = []): RepositorySetting {
  return { path: pathName, value, valuePresent: value !== undefined, source, layer, owningFile, explicitlyConfigured: provenance.length > 0, provenance }
}

function settingFrom(pathName: string, value: unknown, layer: "hub" | "repo", source: string): RepositorySetting {
  return setting(pathName, value, source, layer, source, [{ layer, source, value, removed: false, isEffective: true }])
}

function baseSettings(overrides: Partial<Record<string, RepositorySetting>> = {}): RepositorySetting[] {
  return [
    setting("vcs.main_branch", null), setting("vcs.merge.mode", "local-merge"), setting("vcs.push_branch", true),
    setting("directions_group", null), setting("forge.adapter", "none"), setting("forge.options", {}),
    setting("ci.options", {}), setting("release.adapter", "none"), setting("release.options", {}), setting("release.params", {}),
  ].map((item) => overrides[item.path] ?? item)
}

function check(id: string, run: string, flags: Partial<RepositoryCheck> = {}): RepositoryCheck {
  return { id, run, detected: true, configured: false, source: "detected: package.json", layer: "detected", owningFile: null, overridden: false, ...flags }
}

function makeRepo(overrides: Partial<Repository> & { id: string }): Repository {
  const id = overrides.id
  const detectedChecks = overrides.detectedChecks ?? [check("test", "npm test"), check("lint", "npm run lint")]
  const base: Repository = {
    id, name: id, names: [id], origin: `https://github.com/acme/${id}.git`, path: ".", kind: "root", hasHubLayer: false, valid: true,
    targetBranch: { effective: "main", detected: "main", detectedFrom: "current-branch", source: "detected", layer: "detected", owningFile: null, explicitlyConfigured: false },
    checks: detectedChecks, detectedChecks, checksMode: "replace", checksCleared: false,
    worktree: {
      run: setting("worktree.run", null), watch: setting("worktree.watch", []), timeout: setting("worktree.timeout", null),
      effective: { run: null, watch: [], timeout: null }, owningFile: null, source: "default",
    },
    settings: baseSettings(), overrides: [],
    files: { project: ".dev-rover/config.jsonc", hub: null, repo: ".dev-rover/repo.jsonc" },
    problems: [],
  }
  return { ...base, ...overrides, worktree: overrides.worktree ?? base.worktree }
}

function repositoryResponse(options: {
  kind: "single" | "hub"
  repositories?: Repository[]
  roots?: string[]
  aliases?: Record<string, string>
  status?: RepositoriesResponse["status"]
  selectedRepository?: string | null
}): RepositoriesResponse {
  const kind = options.kind
  const repositories = options.repositories ?? [makeRepo({ id: kind === "single" ? "app" : "hub" })]
  return {
    status: options.status ?? "ok",
    project: { kind, name: kind === "single" ? "app" : "hub" },
    context: { kind, repository: null, repositories: repositories.map((repo) => ({ name: repo.name })), repositoryPending: false },
    discovery: {
      owningFile: ".dev-rover/config.jsonc",
      editable: (options.status ?? "ok") !== "unconfigured",
      values: { roots: options.roots ?? ["."], depth: 8, skip: [], exclude: [], descend_into_repos: false, aliases: options.aliases ?? {} },
      properties: discoveryProps(options.roots ?? ["."], options.aliases ?? {}),
    },
    repositories,
    selectedRepository: selectedRepositoryOf(options, kind, repositories),
    valid: true, issues: [],
    revisions: { project: R1, hub: kind === "hub" ? RH : null, repo: kind === "hub" ? RR : null, gitignore: null },
    warnings: [],
  }
}

function selectedRepositoryOf(
  options: { readonly selectedRepository?: string | null },
  kind: "single" | "hub",
  repositories: readonly Repository[],
): string | null {
  if (options.selectedRepository !== undefined) return options.selectedRepository
  if (kind === "single") return repositories[0]!.id
  return null
}

function configResponse(kind: "single" | "hub", options: Parameters<typeof repoProps>[0] = {}): ConfigResponse {
  const hub = kind === "hub"
  return {
    status: "ok",
    context: {
      kind,
      repository: hub ? { name: "alpha", selected: true } : { name: "app", selected: true },
      repositories: hub ? [{ name: "alpha" }, { name: "beta" }] : [{ name: "app" }],
      repositoryPending: false,
    },
    tabs: TABS,
    layers: [
      { id: "user", label: "Global", source: "/home/u/.config/dev-rover/config.jsonc", kind: "config", present: true },
      { id: "project", label: "Project", source: ".dev-rover/config.jsonc", kind: "config", present: true },
      { id: "local", label: "Local", source: ".dev-rover/config.local.jsonc", kind: "config", present: false },
      { id: "detected", label: "Detected checks", source: "detected: package.json", kind: "detected", present: true },
      { id: "hub", label: "Repository override", source: hub ? ".dev-rover/repos/alpha.jsonc" : ".dev-rover/repos/<repository>.jsonc", kind: "repo", present: hub },
      { id: "repo", label: "Repository", source: hub ? "repos/alpha/.dev-rover/repo.jsonc" : ".dev-rover/repo.jsonc", kind: "repo", present: false },
    ],
    properties: [...discoveryProps(["repos"]), ...repoProps(options)],
    warnings: [],
    revisions: { project: R1, hub: hub ? RH : null, repo: hub ? RR : null, gitignore: null },
  }
}

type ConfigFileLayer = "project" | "hub" | "repo"

function sourceOf(base: ConfigResponse, layer: ConfigFileLayer): string {
  return base.layers.find((entry) => entry.id === layer)?.source ?? ".dev-rover/config.jsonc"
}

function updateProperty(property: ConfigProperty, request: ConfigPreviewRequest, base: ConfigResponse): ConfigProperty {
  let current = property
  for (const edit of request.edits) {
    if (edit.path !== property.path) continue
    const layer = edit.layer
    const source = sourceOf(base, layer)
    if (edit.kind === "remove") {
      const remaining = current.provenance.filter((entry) => entry.layer !== layer)
      const effective = remaining.at(-1)
      current = {
        ...current,
        provenance: remaining.map((entry, index) => ({ ...entry, isEffective: index === remaining.length - 1 })),
        value: effective && !effective.removed ? effective.value : current.defaultValue,
        valuePresent: Boolean(effective && !effective.removed) || current.hasDefault,
        source: effective ? effective.source : "default",
        explicitlyConfigured: remaining.length > 0,
      }
      continue
    }
    const remaining = current.provenance.filter((entry) => entry.layer !== layer)
    current = {
      ...current,
      value: edit.value, valuePresent: true, source, explicitlyConfigured: true,
      provenance: [
        ...remaining.map((entry) => ({ ...entry, isEffective: false })),
        { layer, source, value: edit.value, removed: false, isEffective: true },
      ],
    }
  }
  return current
}

function previousRevisionOf(base: ConfigResponse, layer: "project" | "hub" | "repo"): string | null {
  if (layer === "project") return base.revisions.project
  if (layer === "hub") return base.revisions.hub
  return base.revisions.repo
}

function nextRevisionOf(layer: "project" | "hub" | "repo"): string {
  if (layer === "project") return R2
  if (layer === "hub") return RH
  return RR
}

function editLine(edit: ConfigPreviewRequest["edits"][number]): string {
  const marker = edit.kind === "remove" ? "-" : "+"
  const value = edit.kind === "set" ? edit.value : null
  return `${marker} "${edit.path}": ${JSON.stringify(value)}`
}

function applyPreview(base: ConfigResponse, request: ConfigPreviewRequest): ConfigPreviewResponse {
  const properties = base.properties.map((property) => updateProperty(property, request, base))
  const files = new Map<string, { layer: ConfigFileLayer; source: string; previousRevision: string | null; diff: string }>()
  for (const edit of request.edits) {
    const source = sourceOf(base, edit.layer)
    const existing = files.get(source)
    const line = editLine(edit)
    files.set(source, {
      layer: edit.layer, source,
      previousRevision: previousRevisionOf(base, edit.layer),
      diff: existing ? `${existing.diff}\n${line}` : `--- ${source}\n+++ ${source}\n${line}`,
    })
  }
  return {
    status: base.status, context: base.context, layers: base.layers, properties, warnings: base.warnings,
    valid: true, issues: [], revisions: base.revisions,
    affectedFiles: [...files.values()].map((file) => ({
      ...file, operation: "update" as const, editable: true,
      revision: nextRevisionOf(file.layer),
    })),
    sensitiveChanges: request.edits.filter((edit) => edit.path.startsWith("worktree.")).map((edit) => ({
      layer: edit.layer, path: edit.path, label: "Hook command", operation: edit.kind,
      warning: `Hook command (${edit.path}) influences commands dev-rover runs.`,
    })),
  }
}

function response(body: unknown, status = 200): Response {
  const payload = JSON.stringify(body)
  return { ok: status >= 200 && status < 300, status, json: async () => JSON.parse(payload) as unknown } as Response
}

interface FakeServer {
  state: {
    repositories: RepositoriesResponse
    configs: Record<string, ConfigResponse>
    preview: (request: ConfigPreviewRequest, base: ConfigResponse) => ConfigPreviewResponse
    save: (request: ConfigSaveRequest, base: ConfigResponse) => { status: number; body: unknown }
    configGets: string[]
    previewRequests: ConfigPreviewRequest[]
    repoPreviewRequests: ConfigPreviewRequest[]
    saveRequests: Array<{ request: ConfigSaveRequest; repo: string; selector: string }>
    selectors: string[]
  }
  fetchImpl: ReturnType<typeof vi.fn>
}

function stringItems(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined
  return value.filter((item): item is string => typeof item === "string")
}

function applyDiscoveryEdit(values: RepositoriesResponse["discovery"]["values"], edit: ConfigPreviewRequest["edits"][number]): void {
  if (edit.kind !== "set") return
  if (edit.path === "repos.discovery.depth" && typeof edit.value === "number") {
    values.depth = edit.value
    return
  }
  if (edit.path === "repos.discovery.descend_into_repos" && typeof edit.value === "boolean") {
    values.descend_into_repos = edit.value
    return
  }
  if (edit.path === "repos.discovery.aliases" && typeof edit.value === "object" && edit.value !== null && !Array.isArray(edit.value)) {
    values.aliases = Object.fromEntries(Object.entries(edit.value as Record<string, unknown>).filter((entry): entry is [string, string] => typeof entry[1] === "string"))
    return
  }
  const items = stringItems(edit.value)
  if (!items) return
  if (edit.path === "repos.discovery.roots") values.roots = items
  else if (edit.path === "repos.discovery.skip") values.skip = items
  else if (edit.path === "repos.discovery.exclude") values.exclude = items
}

function defaultRepoPreview(request: ConfigPreviewRequest, base: RepositoriesResponse, selector = ""): RepositoriesResponse {
  const next: RepositoriesResponse = { ...base, discovery: { ...base.discovery, values: { ...base.discovery.values } } }
  for (const edit of request.edits) {
    if (edit.layer === "project") applyDiscoveryEdit(next.discovery.values, edit)
  }
  if (base.project.kind === "hub" && selector) {
    next.selectedRepository = next.repositories.some((repository) => repository.id === selector) ? selector : null
  }
  return next
}

function dropRepository(next: RepositoriesResponse, id: string): RepositoriesResponse {
  next.repositories = next.repositories.filter((repository) => repository.id !== id)
  if (next.selectedRepository && !next.repositories.some((repository) => repository.id === next.selectedRepository)) {
    next.selectedRepository = null
  }
  return next
}

function makeServer(options: {
  project: ProjectEntry
  repositories: RepositoriesResponse
  configs: Record<string, ConfigResponse>
  defaultConfig?: string
  repositoriesPreview?: (request: ConfigPreviewRequest, base: RepositoriesResponse, selector: string) => RepositoriesResponse
}): FakeServer {
  const { project } = options
  const defaultConfig = options.defaultConfig ?? ""
  const state: FakeServer["state"] = {
    repositories: options.repositories,
    configs: options.configs,
    preview: (request, base) => applyPreview(base, request),
    save: (_request, base) => ({
      status: 200,
      body: {
        status: "saved",
        files: [{ layer: "project", source: ".dev-rover/config.jsonc", status: "replaced", editable: true, previousRevision: base.revisions.project, revision: R2 }],
        revisions: { ...base.revisions, project: R2 },
        doctor: { lines: ["ok"], findings: [] },
      } satisfies ConfigSaveResponse,
    }),
    configGets: [], previewRequests: [], repoPreviewRequests: [], saveRequests: [], selectors: [],
  }
  const fetchImpl = vi.fn(async (url: string, init?: RequestInit) => {
    if (url === "/api/session") return response({ authenticated: true })
    if (url === "/api/status") return response(STATUS)
    if (url === "/api/projects") return response({ projects: [project], active: { state: "usable", project } })
    if (url === "/api/folders/suggestions") return response({ suggestions: [] })
    const parsed = new URL(url, "http://127.0.0.1")
    const base = `/api/projects/${project.id}`
    const selector = parsed.searchParams.get("repo") ?? ""
    const repo = selector || defaultConfig
    if (parsed.pathname === `${base}/repositories/preview`) {
      const request = JSON.parse(String(init?.body)) as ConfigPreviewRequest
      state.selectors.push(selector)
      state.repoPreviewRequests.push(request)
      return response((options.repositoriesPreview ?? defaultRepoPreview)(request, state.repositories, selector))
    }
    if (parsed.pathname === `${base}/repositories`) {
      state.selectors.push(selector)
      return response(state.repositories)
    }
    if (parsed.pathname === `${base}/config/preview`) {
      const request = JSON.parse(String(init?.body)) as ConfigPreviewRequest
      state.selectors.push(selector)
      state.previewRequests.push(request)
      return response(state.preview(request, state.configs[repo] ?? state.configs[defaultConfig]!))
    }
    if (parsed.pathname === `${base}/config/save`) {
      const request = JSON.parse(String(init?.body)) as ConfigSaveRequest
      state.selectors.push(selector)
      state.saveRequests.push({ request, repo, selector })
      const result = state.save(request, state.configs[repo] ?? state.configs[defaultConfig]!)
      return response(result.body, result.status)
    }
    if (parsed.pathname === `${base}/config`) {
      state.selectors.push(selector)
      state.configGets.push(repo)
      return response(state.configs[repo] ?? state.configs[defaultConfig]!)
    }
    return response({ error: { code: "NOT_FOUND", message: "Not found." } }, 404)
  })
  return { state, fetchImpl }
}

async function openRepos(fetchImpl: FakeServer["fetchImpl"]) {
  const user = userEvent.setup()
  render(<App fetchImpl={fetchImpl} />)
  const nav = await screen.findByRole("navigation", { name: "Main navigation" })
  await user.click(within(nav).getByRole("button", { name: "Repos" }))
  return user
}

function edits(): ConfigPreviewRequest["edits"] {
  return useConfigDraftStore.getState().edits
}

beforeEach(() => {
  useConfigDraftStore.getState().reset()
})

afterEach(() => {
  cleanup()
  useConfigDraftStore.getState().reset()
})

describe("Repositories view", () => {
  it("renders single-repository discovery, target branch, checks with provenance and owning files", async () => {
    const repo = makeRepo({
      id: "app",
      checksMode: "merge",
      checks: [
        check("test", "npm test"),
        check("lint", "vitest --run", { configured: true, source: ".dev-rover/repo.jsonc", layer: "repo", owningFile: ".dev-rover/repo.jsonc", overridden: true }),
      ],
      overrides: [{ layer: "repo", path: "checks", value: [{ id: "lint", run: "vitest --run" }], source: ".dev-rover/repo.jsonc", owningFile: ".dev-rover/repo.jsonc", effective: true }],
    })
    const server = makeServer({ project: SINGLE, repositories: repositoryResponse({ kind: "single", repositories: [repo] }), configs: { "": configResponse("single", { checks: [] }) } })
    await openRepos(server.fetchImpl)

    expect(await screen.findByRole("button", { name: "Select repository app" })).toHaveAttribute("aria-pressed", "true")
    expect(screen.getByText("Single repository")).toBeInTheDocument()
    expect(screen.getAllByText("https://github.com/acme/app.git").length).toBeGreaterThan(0)
    expect(screen.getByText(/Effective target branch:/)).toHaveTextContent("main")
    expect(screen.getByText(/detected locally without network git calls/)).toBeInTheDocument()
    expect(screen.getByText(/The root repository has no hub override layer/)).toBeInTheDocument()
    expect(screen.queryByRole("button", { name: "Edit hub override" })).not.toBeInTheDocument()
    const rows = within(screen.getByRole("list", { name: "Effective checks" })).getAllByRole("listitem")
    expect(rows).toHaveLength(2)
    expect(within(rows[0]!).getByText("test")).toBeInTheDocument()
    expect(within(rows[0]!).getByText("Detected")).toBeInTheDocument()
    expect(within(rows[0]!).getByText("detected: package.json")).toBeInTheDocument()
    expect(within(rows[1]!).getByText("lint")).toBeInTheDocument()
    expect(within(rows[1]!).getByText("Configured")).toBeInTheDocument()
    expect(within(rows[1]!).getByText("Overrides detected")).toBeInTheDocument()
    expect(within(rows[1]!).getAllByText(".dev-rover/repo.jsonc").length).toBeGreaterThan(0)
    expect(screen.getByText(/One command serves both prepare and cleanup hook events/)).toBeInTheDocument()
  })

  it("renders hub repositories with root/child kinds, hub/repo precedence and problem links or read-only layers", async () => {
    const hubSource = ".dev-rover/repos/alpha.jsonc"
    const alpha = makeRepo({
      id: "alpha", kind: "child", path: "repos/alpha", hasHubLayer: true,
      targetBranch: { effective: "hub-branch", detected: "main", detectedFrom: "origin-head", source: hubSource, layer: "hub", owningFile: hubSource, explicitlyConfigured: true },
      worktree: {
        run: settingFrom("worktree.run", "npm ci", "hub", hubSource), watch: setting("worktree.watch", []), timeout: setting("worktree.timeout", null),
        effective: { run: "npm ci", watch: [], timeout: null }, owningFile: hubSource, source: hubSource,
      },
      settings: baseSettings({
        "vcs.main_branch": settingFrom("vcs.main_branch", "hub-branch", "hub", hubSource),
        "vcs.push_branch": settingFrom("vcs.push_branch", false, "hub", hubSource),
      }),
      overrides: [{ layer: "hub", path: "vcs.push_branch", value: false, source: hubSource, owningFile: hubSource, effective: true }],
      files: { project: ".dev-rover/config.jsonc", hub: hubSource, repo: "repos/alpha/.dev-rover/repo.jsonc" },
    })
    const beta = makeRepo({
      id: "beta", kind: "child", path: "repos/beta", hasHubLayer: true, valid: false,
      problems: [
        { source: "repos/beta/.dev-rover/repo.jsonc", path: "checks", settingKey: "checks", message: 'unknown key "bogus"', layer: "repo", owningFile: "repos/beta/.dev-rover/repo.jsonc", editable: true, readOnly: false },
        { source: ".dev-rover/config.local.jsonc", path: "run.review_gate", settingKey: "run.review_gate", message: "invalid local override", layer: "local", owningFile: ".dev-rover/config.local.jsonc", editable: false, readOnly: true },
      ],
      files: { project: ".dev-rover/config.jsonc", hub: ".dev-rover/repos/beta.jsonc", repo: "repos/beta/.dev-rover/repo.jsonc" },
    })
    const root = makeRepo({ id: "hub", origin: null, files: { project: ".dev-rover/config.jsonc", hub: null, repo: ".dev-rover/repo.jsonc" } })
    const config = configResponse("hub", { mainBranch: { value: "hub-branch", layer: "hub", source: hubSource }, pushBranch: { value: false, layer: "hub", source: hubSource } })
    const server = makeServer({
      project: HUB,
      repositories: repositoryResponse({ kind: "hub", repositories: [root, alpha, beta], roots: ["repos"], selectedRepository: "alpha" }),
      configs: { alpha: config, beta: configResponse("hub"), "": config },
      defaultConfig: "alpha",
    })
    const user = await openRepos(server.fetchImpl)

    expect(await screen.findByRole("button", { name: "Select repository hub" })).toBeInTheDocument()
    expect(screen.getByRole("button", { name: "Select repository alpha" })).toHaveAttribute("aria-pressed", "true")
    expect(screen.getByRole("button", { name: "Select repository beta" })).toHaveTextContent("problem")
    expect(screen.getByText("Hub project")).toBeInTheDocument()
    expect(screen.getByText(/Effective target branch:/)).toHaveTextContent("hub-branch")
    const pushRow = await screen.findByRole("article", { name: "Publish task branch" })
    expect(within(pushRow).getByText(/Effective value:/)).toHaveTextContent("false")
    expect(screen.getByRole("button", { name: "Edit repository file" })).toHaveAttribute("aria-pressed", "true")
    expect(screen.getByRole("button", { name: "Edit hub override" })).toHaveAttribute("aria-pressed", "false")

    await user.click(screen.getByRole("button", { name: "Select repository beta" }))
    const problems = await screen.findByRole("region", { name: "Repository configuration problems" })
    expect(within(problems).getByRole("link", { name: "Go to checks" })).toHaveAttribute("href", "#repo-setting-checks")
    expect(within(problems).getByText(/Read-only local layer/)).toBeInTheDocument()
    expect(within(problems).getByText(/unknown key "bogus"/)).toBeInTheDocument()
  })

  it("edits discovery roots and aliases, refreshes the candidate list and saves the project file", async () => {
    const root = makeRepo({ id: "hub", origin: null })
    const alpha = makeRepo({ id: "alpha", kind: "child", path: "repos/alpha", hasHubLayer: true, files: { project: ".dev-rover/config.jsonc", hub: ".dev-rover/repos/alpha.jsonc", repo: "repos/alpha/.dev-rover/repo.jsonc" } })
    const base = repositoryResponse({ kind: "hub", repositories: [root, alpha], roots: ["repos"], selectedRepository: "alpha" })
    const config = configResponse("hub")
    const server = makeServer({
      project: HUB, repositories: base, configs: { alpha: config, "": config }, defaultConfig: "alpha",
      repositoriesPreview: (request, current, selector) => {
        const next = defaultRepoPreview(request, current, selector)
        if (next.discovery.values.roots.includes("services") && !next.repositories.some((repo) => repo.id === "beta")) {
          next.repositories = [...next.repositories, makeRepo({ id: "beta", kind: "child", path: "services/beta", hasHubLayer: true, files: { project: ".dev-rover/config.jsonc", hub: ".dev-rover/repos/beta.jsonc", repo: "services/beta/.dev-rover/repo.jsonc" } })]
        }
        return next
      },
    })
    const user = await openRepos(server.fetchImpl)

    const rootsInput = within(await screen.findByRole("article", { name: "Discovery roots" })).getByLabelText("Discovery roots JSON value")
    fireEvent.change(rootsInput, { target: { value: '["repos", "services"]' } })
    await waitFor(() => expect(edits()).toContainEqual({ kind: "set", layer: "project", path: "repos.discovery.roots", value: ["repos", "services"] }))
    await waitFor(() => expect(screen.getByRole("button", { name: "Select repository beta" })).toBeInTheDocument())
    const aliasesInput = within(await screen.findByRole("article", { name: "Repository aliases" })).getByLabelText("Repository aliases JSON value")
    fireEvent.change(aliasesInput, { target: { value: '{"portal": "alpha"}' } })
    await waitFor(() => expect(edits()).toContainEqual({ kind: "set", layer: "project", path: "repos.discovery.aliases", value: { portal: "alpha" } }))
    await waitFor(() => expect(screen.getByText("2 pending edits")).toBeInTheDocument())

    const review = await screen.findByRole("button", { name: "Review and save" })
    await waitFor(() => expect(review).toBeEnabled())
    await user.click(review)
    const dialog = await screen.findByRole("dialog", { name: "Review and save configuration" })
    expect(within(dialog).getByText("Affected files (1)")).toBeInTheDocument()
    expect(within(dialog).getByText(".dev-rover/config.jsonc")).toBeInTheDocument()
    await user.click(within(dialog).getByRole("checkbox"))
    await user.click(within(dialog).getByRole("button", { name: "Save changes" }))
    await waitFor(() => expect(server.state.saveRequests).toHaveLength(1))
    expect(server.state.saveRequests[0]!.request.edits.every((edit) => edit.layer === "project")).toBe(true)
    expect(server.state.saveRequests[0]!.request.expectedRevisions.project).toBe(R1)
    await waitFor(() => expect(edits()).toHaveLength(0))
  })

  it("edits discovery depth, skip, exclude and descend_into_repos and refreshes the candidate list", async () => {
    const root = makeRepo({ id: "hub", origin: null })
    const alpha = makeRepo({ id: "alpha", kind: "child", path: "repos/alpha", hasHubLayer: true, files: { project: ".dev-rover/config.jsonc", hub: ".dev-rover/repos/alpha.jsonc", repo: "repos/alpha/.dev-rover/repo.jsonc" } })
    const beta = makeRepo({ id: "beta", kind: "child", path: "repos/beta", hasHubLayer: true, files: { project: ".dev-rover/config.jsonc", hub: ".dev-rover/repos/beta.jsonc", repo: "repos/beta/.dev-rover/repo.jsonc" } })
    const base = repositoryResponse({ kind: "hub", repositories: [root, alpha, beta], roots: ["repos"], selectedRepository: "alpha" })
    const config = configResponse("hub")
    const server = makeServer({
      project: HUB, repositories: base, configs: { alpha: config, "": config }, defaultConfig: "alpha",
      repositoriesPreview: (request, current, selector) => {
        const next = defaultRepoPreview(request, current, selector)
        const values = next.discovery.values
        if (values.exclude.includes("repos/beta") || values.skip.includes("beta") || values.depth < 2) {

          next.repositories = next.repositories.filter((repo) => repo.id !== "beta")
        }
        return next
      },
    })
    await openRepos(server.fetchImpl)

    const depthField = await screen.findByRole("article", { name: "Discovery depth" })
    fireEvent.change(within(depthField).getByLabelText("Discovery depth value"), { target: { value: "3" } })
    await waitFor(() => expect(edits()).toContainEqual({ kind: "set", layer: "project", path: "repos.discovery.depth", value: 3 }))

    const skipField = screen.getByRole("article", { name: "Skipped directories" })
    fireEvent.change(within(skipField).getByLabelText("Skipped directories JSON value"), { target: { value: '["node_modules", "generated"]' } })
    await waitFor(() => expect(edits()).toContainEqual({ kind: "set", layer: "project", path: "repos.discovery.skip", value: ["node_modules", "generated"] }))

    const descendField = screen.getByRole("article", { name: "Descend into repositories" })
    fireEvent.click(within(descendField).getByLabelText("Descend into repositories value"))
    await waitFor(() => expect(edits()).toContainEqual({ kind: "set", layer: "project", path: "repos.discovery.descend_into_repos", value: true }))

    const excludeField = screen.getByRole("article", { name: "Excluded repository globs" })
    fireEvent.change(within(excludeField).getByLabelText("Excluded repository globs JSON value"), { target: { value: '["repos/beta"]' } })
    await waitFor(() => expect(edits()).toContainEqual({ kind: "set", layer: "project", path: "repos.discovery.exclude", value: ["repos/beta"] }))
    await waitFor(() => expect(screen.queryByRole("button", { name: "Select repository beta" })).not.toBeInTheDocument())
    expect(screen.getByText("repos/beta", { selector: "code" })).toBeInTheDocument()
  })

  it("allows review and save when a discovery edit removes the selected child repository", async () => {
    const root = makeRepo({ id: "hub", origin: null })
    const alpha = makeRepo({ id: "alpha", kind: "child", path: "repos/alpha", hasHubLayer: true, files: { project: ".dev-rover/config.jsonc", hub: ".dev-rover/repos/alpha.jsonc", repo: "repos/alpha/.dev-rover/repo.jsonc" } })
    const base = repositoryResponse({ kind: "hub", repositories: [root, alpha], roots: ["repos"], selectedRepository: "alpha" })
    const config = configResponse("hub")
    const server = makeServer({
      project: HUB, repositories: base, configs: { alpha: config, "": config }, defaultConfig: "alpha",
      repositoriesPreview: (request, current, selector) => {
        const next = defaultRepoPreview(request, current, selector)
        if (next.discovery.values.exclude.includes("repos/alpha")) return dropRepository(next, "alpha")
        return next
      },
    })
    const user = await openRepos(server.fetchImpl)
    expect(await screen.findByRole("button", { name: "Select repository alpha" })).toHaveAttribute("aria-pressed", "true")

    const excludeField = within(await screen.findByRole("article", { name: "Excluded repository globs" })).getByLabelText("Excluded repository globs JSON value")
    fireEvent.change(excludeField, { target: { value: '["repos/alpha"]' } })
    await waitFor(() => expect(screen.queryByRole("button", { name: "Select repository alpha" })).not.toBeInTheDocument())
    expect(await screen.findByText("Select a repository to inspect its settings.")).toBeInTheDocument()
    expect(screen.getByRole("button", { name: "Select repository hub" })).toHaveAttribute("aria-pressed", "false")

    const review = await screen.findByRole("button", { name: "Review and save" })
    await waitFor(() => expect(review).toBeEnabled())
    await user.click(review)
    const dialog = await screen.findByRole("dialog", { name: "Review and save configuration" })
    await user.click(within(dialog).getByRole("checkbox"))
    await user.click(within(dialog).getByRole("button", { name: "Save changes" }))
    await waitFor(() => expect(server.state.saveRequests).toHaveLength(1))
    expect(server.state.saveRequests[0]!.request.edits).toEqual([{ kind: "set", layer: "project", path: "repos.discovery.exclude", value: ["repos/alpha"] }])
    expect(server.state.saveRequests[0]!.selector).not.toBe("alpha")
    await waitFor(() => expect(edits()).toHaveLength(0))
  })

  it("blocks repository edits and targets the displayed repository after a discovery edit removes the selected child", async () => {
    const root = makeRepo({ id: "hub", origin: null })
    const alpha = makeRepo({
      id: "alpha", kind: "child", path: "repos/alpha", hasHubLayer: true,
      files: { project: ".dev-rover/config.jsonc", hub: ".dev-rover/repos/alpha.jsonc", repo: "repos/alpha/.dev-rover/repo.jsonc" },
    })
    const base = repositoryResponse({ kind: "hub", repositories: [root, alpha], roots: ["repos"], selectedRepository: "alpha" })
    const config = configResponse("hub")
    const server = makeServer({
      project: HUB,
      repositories: base,
      configs: { "": config, alpha: config, hub: config },
      defaultConfig: "",
      repositoriesPreview: (request, current, selector) => {
        const next = defaultRepoPreview(request, current, selector)
        if (next.discovery.values.exclude.includes("repos/alpha")) return dropRepository(next, "alpha")
        return next
      },
    })
    const user = await openRepos(server.fetchImpl)
    expect(await screen.findByRole("button", { name: "Select repository alpha" })).toHaveAttribute("aria-pressed", "true")

    const excludeField = within(await screen.findByRole("article", { name: "Excluded repository globs" })).getByLabelText("Excluded repository globs JSON value")
    fireEvent.change(excludeField, { target: { value: '["repos/alpha"]' } })
    await waitFor(() => expect(screen.queryByRole("button", { name: "Select repository alpha" })).not.toBeInTheDocument())
    expect(await screen.findByText("Select a repository to inspect its settings.")).toBeInTheDocument()
    expect(screen.queryByRole("article", { name: "Main branch" })).not.toBeInTheDocument()
    expect(screen.queryByRole("button", { name: "Add check" })).not.toBeInTheDocument()

    server.state.selectors.length = 0
    const depthField = screen.getByRole("article", { name: "Discovery depth" })
    fireEvent.change(within(depthField).getByLabelText("Discovery depth value"), { target: { value: "4" } })
    await waitFor(() => expect(edits()).toContainEqual({ kind: "set", layer: "project", path: "repos.discovery.depth", value: 4 }))
    await waitFor(() => expect(server.state.selectors.length).toBeGreaterThan(0))
    expect(server.state.selectors).not.toContain("alpha")
    expect(server.state.selectors.every((selector) => selector === "")).toBe(true)

    await user.click(screen.getByRole("button", { name: "Select repository hub" }))
    expect(await screen.findByRole("button", { name: "Select repository hub" })).toHaveAttribute("aria-pressed", "true")
    const mainField = await screen.findByRole("article", { name: "Main branch" })
    server.state.selectors.length = 0
    fireEvent.change(within(mainField).getByLabelText("Main branch value"), { target: { value: "trunk" } })
    await waitFor(() => expect(edits()).toContainEqual({ kind: "set", layer: "repo", path: "vcs.main_branch", value: "trunk" }))
    const review = await screen.findByRole("button", { name: "Review and save" })
    await waitFor(() => expect(review).toBeEnabled())
    expect(server.state.selectors.length).toBeGreaterThan(0)
    expect(server.state.selectors.every((selector) => selector === "hub")).toBe(true)
    await user.click(review)
    const dialog = await screen.findByRole("dialog", { name: "Review and save configuration" })
    await user.click(within(dialog).getByRole("checkbox"))
    await user.click(within(dialog).getByRole("button", { name: "Save changes" }))
    await waitFor(() => expect(server.state.saveRequests).toHaveLength(1))
    expect(server.state.saveRequests[0]!.selector).toBe("hub")
    expect(server.state.saveRequests[0]!.request.edits).toContainEqual({ kind: "set", layer: "repo", path: "vcs.main_branch", value: "trunk" })
    expect(server.state.selectors).not.toContain("alpha")
    expect(server.state.selectors).toContain("hub")
  })

  it("keeps the hub selector stable when a candidate leaves selectedRepository empty while the repository is still listed", async () => {
    const root = makeRepo({ id: "hub", origin: null })
    const alpha = makeRepo({
      id: "alpha", kind: "child", path: "repos/alpha", hasHubLayer: true,
      files: { project: ".dev-rover/config.jsonc", hub: ".dev-rover/repos/alpha.jsonc", repo: "repos/alpha/.dev-rover/repo.jsonc" },
    })
    const base = repositoryResponse({ kind: "hub", repositories: [root, alpha], roots: ["repos"], selectedRepository: "alpha" })
    const config = configResponse("hub")
    const server = makeServer({
      project: HUB,
      repositories: base,
      configs: { "": config, alpha: config, hub: config },
      defaultConfig: "alpha",
      repositoriesPreview: (request, current, selector) => ({ ...defaultRepoPreview(request, current, selector), selectedRepository: null }),
    })
    const user = await openRepos(server.fetchImpl)
    await user.click(await screen.findByRole("button", { name: "Select repository hub" }))
    expect(await screen.findByRole("button", { name: "Select repository hub" })).toHaveAttribute("aria-pressed", "true")
    const mainField = await screen.findByRole("article", { name: "Main branch" })
    server.state.selectors.length = 0
    fireEvent.change(within(mainField).getByLabelText("Main branch value"), { target: { value: "trunk" } })
    await waitFor(() => expect(edits()).toContainEqual({ kind: "set", layer: "repo", path: "vcs.main_branch", value: "trunk" }))
    const review = await screen.findByRole("button", { name: "Review and save" })
    await waitFor(() => expect(review).toBeEnabled())
    await new Promise((resolve) => setTimeout(resolve, 250))
    expect(screen.getByRole("button", { name: "Select repository hub" })).toHaveAttribute("aria-pressed", "true")
    expect(review).toBeEnabled()
    expect(server.state.selectors.length).toBeGreaterThan(0)
    expect(server.state.selectors.every((selector) => selector === "hub")).toBe(true)
  })

  it("adds, edits, resets and disables checks with explicit overrides only in merge mode", async () => {
    const repo = makeRepo({ id: "app", checksMode: "merge" })
    const server = makeServer({ project: SINGLE, repositories: repositoryResponse({ kind: "single", repositories: [repo] }), configs: { "": configResponse("single", { checks: [] }) } })
    const user = await openRepos(server.fetchImpl)

    await user.click(await screen.findByRole("button", { name: "Add check" }))
    const form = screen.getByRole("form", { name: "Add check" })
    fireEvent.change(within(form).getByLabelText("Check id"), { target: { value: "custom" } })
    fireEvent.change(within(form).getByLabelText("Check command"), { target: { value: "echo custom" } })
    await user.click(within(form).getByRole("button", { name: "Save check" }))
    expect(edits()).toContainEqual({ kind: "set", layer: "repo", path: "checks", value: [{ id: "custom", run: "echo custom" }] })
    const rows = within(screen.getByRole("list", { name: "Effective checks" })).getAllByRole("listitem")
    expect(rows.map((row) => row.querySelector(".repo-check-main b")?.textContent)).toEqual(["test", "lint", "custom"])

    await user.click(screen.getByRole("button", { name: "Edit check test" }))
    const editForm = screen.getByRole("form", { name: "Edit check test" })
    fireEvent.change(within(editForm).getByLabelText("Check command"), { target: { value: "vitest --run" } })
    await user.click(within(editForm).getByRole("button", { name: "Save check" }))
    expect(edits()).toContainEqual({ kind: "set", layer: "repo", path: "checks", value: [{ id: "custom", run: "echo custom" }, { id: "test", run: "vitest --run" }] })
    const updated = within(screen.getByRole("list", { name: "Effective checks" })).getAllByRole("listitem")
    expect(within(updated[0]!).getByText("Overrides detected")).toBeInTheDocument()
    expect(within(updated[0]!).getAllByText(".dev-rover/repo.jsonc").length).toBeGreaterThan(0)

    await user.click(screen.getByRole("button", { name: "Reset check test" }))
    expect(edits()).toContainEqual({ kind: "set", layer: "repo", path: "checks", value: [{ id: "custom", run: "echo custom" }] })
    await user.click(screen.getByRole("button", { name: "Remove check custom" }))
    expect(edits()).toContainEqual({ kind: "remove", layer: "repo", path: "checks" })
    expect(within(screen.getByRole("list", { name: "Effective checks" })).getAllByRole("listitem")).toHaveLength(2)

    await user.click(screen.getByRole("button", { name: "Disable all checks" }))
    expect(edits()).toContainEqual({ kind: "set", layer: "repo", path: "checks", value: [] })
    expect(await screen.findByText("All checks are disabled")).toBeInTheDocument()
    expect(screen.queryByRole("list", { name: "Effective checks" })).not.toBeInTheDocument()
    await user.click(screen.getByRole("button", { name: "Remove explicit empty checks key" }))
    expect(edits().at(-1)).toEqual({ kind: "remove", layer: "repo", path: "checks" })
    expect(within(screen.getByRole("list", { name: "Effective checks" })).getAllByRole("listitem")).toHaveLength(2)
  })

  it("edits the complete effective check list in replace mode and writes checks: [] when the last check is removed", async () => {
    const inherited = check("test", "npm test")
    const repo = makeRepo({
      id: "app",
      checksMode: "replace",
      detectedChecks: [inherited],
      checks: [inherited],
    })
    const server = makeServer({ project: SINGLE, repositories: repositoryResponse({ kind: "single", repositories: [repo] }), configs: { "": configResponse("single", { checks: [] }) } })
    const user = await openRepos(server.fetchImpl)

    const rows = within(await screen.findByRole("list", { name: "Effective checks" })).getAllByRole("listitem")
    expect(rows).toHaveLength(1)
    expect(within(rows[0]!).getByText("test")).toBeInTheDocument()

    await user.click(screen.getByRole("button", { name: "Edit check test" }))
    const editForm = screen.getByRole("form", { name: "Edit check test" })
    fireEvent.change(within(editForm).getByLabelText("Check command"), { target: { value: "vitest --run" } })
    await user.click(within(editForm).getByRole("button", { name: "Save check" }))
    expect(edits().at(-1)).toEqual({ kind: "set", layer: "repo", path: "checks", value: [{ id: "test", run: "vitest --run" }] })

    await user.click(screen.getByRole("button", { name: "Add check" }))
    const form = screen.getByRole("form", { name: "Add check" })
    fireEvent.change(within(form).getByLabelText("Check id"), { target: { value: "custom" } })
    fireEvent.change(within(form).getByLabelText("Check command"), { target: { value: "echo custom" } })
    await user.click(within(form).getByRole("button", { name: "Save check" }))
    expect(edits().at(-1)).toEqual({
      kind: "set", layer: "repo", path: "checks",
      value: [{ id: "test", run: "vitest --run" }, { id: "custom", run: "echo custom" }],
    })

    await user.click(screen.getByRole("button", { name: "Remove check custom" }))
    expect(edits().at(-1)).toEqual({ kind: "set", layer: "repo", path: "checks", value: [{ id: "test", run: "vitest --run" }] })

    await user.click(screen.getByRole("button", { name: "Remove check test" }))
    expect(edits().at(-1)).toEqual({ kind: "set", layer: "repo", path: "checks", value: [] })
    expect(await screen.findByText("All checks are disabled")).toBeInTheDocument()
    expect(screen.queryByRole("list", { name: "Effective checks" })).not.toBeInTheDocument()

    await user.click(screen.getByRole("button", { name: "Remove explicit empty checks key" }))
    expect(edits().at(-1)).toEqual({ kind: "remove", layer: "repo", path: "checks" })
    const restored = within(await screen.findByRole("list", { name: "Effective checks" })).getAllByRole("listitem")
    expect(restored).toHaveLength(1)
    expect(within(restored[0]!).getByText("test")).toBeInTheDocument()
  })

  it("writes every inherited check when editing the first repository check in replace mode", async () => {
    const repo = makeRepo({ id: "app", checksMode: "replace" })
    const server = makeServer({ project: SINGLE, repositories: repositoryResponse({ kind: "single", repositories: [repo] }), configs: { "": configResponse("single", { checks: [] }) } })
    const user = await openRepos(server.fetchImpl)

    const rows = within(await screen.findByRole("list", { name: "Effective checks" })).getAllByRole("listitem")
    expect(rows).toHaveLength(2)

    await user.click(screen.getByRole("button", { name: "Edit check test" }))
    const editForm = screen.getByRole("form", { name: "Edit check test" })
    fireEvent.change(within(editForm).getByLabelText("Check command"), { target: { value: "vitest --run" } })
    await user.click(within(editForm).getByRole("button", { name: "Save check" }))
    expect(edits().at(-1)).toEqual({
      kind: "set", layer: "repo", path: "checks",
      value: [{ id: "test", run: "vitest --run" }, { id: "lint", run: "npm run lint" }],
    })
  })

  it("writes every inherited check when adding the first repository check in replace mode", async () => {
    const repo = makeRepo({ id: "app", checksMode: "replace" })
    const server = makeServer({ project: SINGLE, repositories: repositoryResponse({ kind: "single", repositories: [repo] }), configs: { "": configResponse("single", { checks: [] }) } })
    const user = await openRepos(server.fetchImpl)

    const rows = within(await screen.findByRole("list", { name: "Effective checks" })).getAllByRole("listitem")
    expect(rows).toHaveLength(2)

    await user.click(screen.getByRole("button", { name: "Add check" }))
    const form = screen.getByRole("form", { name: "Add check" })
    fireEvent.change(within(form).getByLabelText("Check id"), { target: { value: "custom" } })
    fireEvent.change(within(form).getByLabelText("Check command"), { target: { value: "echo custom" } })
    await user.click(within(form).getByRole("button", { name: "Save check" }))
    expect(edits().at(-1)).toEqual({
      kind: "set", layer: "repo", path: "checks",
      value: [
        { id: "test", run: "npm test" },
        { id: "lint", run: "npm run lint" },
        { id: "custom", run: "echo custom" },
      ],
    })
  })

  it("removes inherited checks before any edit in replace mode and writes checks: [] when the last is removed", async () => {
    const repo = makeRepo({ id: "app", checksMode: "replace" })
    const server = makeServer({ project: SINGLE, repositories: repositoryResponse({ kind: "single", repositories: [repo] }), configs: { "": configResponse("single", { checks: [] }) } })
    const user = await openRepos(server.fetchImpl)

    const rows = within(await screen.findByRole("list", { name: "Effective checks" })).getAllByRole("listitem")
    expect(rows).toHaveLength(2)

    await user.click(screen.getByRole("button", { name: "Remove check lint" }))
    expect(edits().at(-1)).toEqual({
      kind: "set", layer: "repo", path: "checks",
      value: [{ id: "test", run: "npm test" }],
    })

    await user.click(screen.getByRole("button", { name: "Remove check test" }))
    expect(edits().at(-1)).toEqual({ kind: "set", layer: "repo", path: "checks", value: [] })
    expect(await screen.findByText("All checks are disabled")).toBeInTheDocument()
    expect(screen.queryByRole("list", { name: "Effective checks" })).not.toBeInTheDocument()
  })

  it("keeps raw check substitution placeholders when adding, editing and resetting checks", async () => {
    const rawRun = "echo {env:DEV_ROVER_SECRET}"
    const repo = makeRepo({
      id: "app",
      checksMode: "merge",
      checks: [
        check("test", "npm test"),
        check("secret", rawRun, {
          detected: false, configured: true, source: ".dev-rover/repo.jsonc", layer: "repo",
          owningFile: ".dev-rover/repo.jsonc", overridden: false,
        }),
      ],
      detectedChecks: [check("test", "npm test")],
      overrides: [{
        layer: "repo", path: "checks", value: [{ id: "secret", run: rawRun }],
        source: ".dev-rover/repo.jsonc", owningFile: ".dev-rover/repo.jsonc", effective: true,
      }],
    })
    const server = makeServer({
      project: SINGLE,
      repositories: repositoryResponse({ kind: "single", repositories: [repo] }),
      configs: { "": configResponse("single", { checks: [] }) },
    })
    const user = await openRepos(server.fetchImpl)

    const list = await screen.findByRole("list", { name: "Effective checks" })
    expect(list).toHaveTextContent(rawRun)
    await user.click(screen.getByRole("button", { name: "Edit check secret" }))
    const editForm = screen.getByRole("form", { name: "Edit check secret" })
    expect(within(editForm).getByLabelText("Check command")).toHaveValue(rawRun)
    await user.click(within(editForm).getByRole("button", { name: "Cancel" }))

    await user.click(screen.getByRole("button", { name: "Add check" }))
    const form = screen.getByRole("form", { name: "Add check" })
    fireEvent.change(within(form).getByLabelText("Check id"), { target: { value: "custom" } })
    fireEvent.change(within(form).getByLabelText("Check command"), { target: { value: "echo custom" } })
    await user.click(within(form).getByRole("button", { name: "Save check" }))
    expect(edits().at(-1)).toEqual({
      kind: "set", layer: "repo", path: "checks",
      value: [{ id: "secret", run: rawRun }, { id: "custom", run: "echo custom" }],
    })
    expect(JSON.stringify(edits())).not.toContain("[redacted]")

    await user.click(screen.getByRole("button", { name: "Remove check custom" }))
    expect(edits().at(-1)).toEqual({ kind: "set", layer: "repo", path: "checks", value: [{ id: "secret", run: rawRun }] })
    await user.click(screen.getByRole("button", { name: "Remove check secret" }))
    expect(edits().at(-1)).toEqual({ kind: "remove", layer: "repo", path: "checks" })
    expect(JSON.stringify(edits())).not.toContain("[redacted]")
  })

  it("keeps raw hub-layer check placeholders and explicit per-id overrides when editing in hub override mode", async () => {
    const hubSource = ".dev-rover/repos/alpha.jsonc"
    const rawRun = "echo {env:DEV_ROVER_SECRET}"
    const root = makeRepo({ id: "hub", origin: null })
    const alpha = makeRepo({
      id: "alpha", kind: "child", path: "repos/alpha", hasHubLayer: true,
      checks: [
        check("test", "npm test"),
        check("secret", rawRun, { detected: false, configured: true, source: hubSource, layer: "hub", owningFile: hubSource, overridden: false }),
      ],
      detectedChecks: [check("test", "npm test")],
      overrides: [{
        layer: "hub", path: "checks", value: [{ id: "secret", run: rawRun }],
        source: hubSource, owningFile: hubSource, effective: true,
      }],
      files: { project: ".dev-rover/config.jsonc", hub: hubSource, repo: "repos/alpha/.dev-rover/repo.jsonc" },
    })
    const config = configResponse("hub", { checks: [] })
    const server = makeServer({
      project: HUB,
      repositories: repositoryResponse({ kind: "hub", repositories: [root, alpha], roots: ["repos"], selectedRepository: "alpha" }),
      configs: { alpha: config, "": config }, defaultConfig: "alpha",
    })
    const user = await openRepos(server.fetchImpl)

    await user.click(await screen.findByRole("button", { name: "Edit hub override" }))
    const list = await screen.findByRole("list", { name: "Effective checks" })
    expect(list).toHaveTextContent(rawRun)
    await user.click(screen.getByRole("button", { name: "Edit check secret" }))
    const editForm = screen.getByRole("form", { name: "Edit check secret" })
    expect(within(editForm).getByLabelText("Check command")).toHaveValue(rawRun)
    await user.click(within(editForm).getByRole("button", { name: "Cancel" }))

    await user.click(screen.getByRole("button", { name: "Add check" }))
    const form = screen.getByRole("form", { name: "Add check" })
    fireEvent.change(within(form).getByLabelText("Check id"), { target: { value: "custom" } })
    fireEvent.change(within(form).getByLabelText("Check command"), { target: { value: "echo custom" } })
    await user.click(within(form).getByRole("button", { name: "Save check" }))
    expect(edits().at(-1)).toEqual({
      kind: "set", layer: "hub", path: "checks",
      value: [{ id: "secret", run: rawRun }, { id: "custom", run: "echo custom" }],
    })
    expect(JSON.stringify(edits())).not.toContain("[redacted]")
  })

  it("edits repository settings by default, switches to explicit hub override mode and resets with lower-layer source", async () => {
    const hubSource = ".dev-rover/repos/alpha.jsonc"
    const alpha = makeRepo({
      id: "alpha", kind: "child", path: "repos/alpha", hasHubLayer: true,
      targetBranch: { effective: "hub-branch", detected: "main", detectedFrom: "origin-head", source: hubSource, layer: "hub", owningFile: hubSource, explicitlyConfigured: true },
      settings: baseSettings({ "vcs.main_branch": settingFrom("vcs.main_branch", "hub-branch", "hub", hubSource) }),
      files: { project: ".dev-rover/config.jsonc", hub: hubSource, repo: "repos/alpha/.dev-rover/repo.jsonc" },
    })
    const root = makeRepo({ id: "hub", origin: null })
    const config = configResponse("hub", { mainBranch: { value: "hub-branch", layer: "hub", source: hubSource } })
    const server = makeServer({
      project: HUB,
      repositories: repositoryResponse({ kind: "hub", repositories: [root, alpha], roots: ["repos"], selectedRepository: "alpha" }),
      configs: { alpha: config, "": config }, defaultConfig: "alpha",
    })
    const user = await openRepos(server.fetchImpl)

    const mainInput = within(await screen.findByRole("article", { name: "Main branch" })).getByLabelText("Main branch value")
    fireEvent.change(mainInput, { target: { value: "trunk" } })
    await waitFor(() => expect(edits()).toContainEqual({ kind: "set", layer: "repo", path: "vcs.main_branch", value: "trunk" }))

    await user.click(screen.getByRole("button", { name: "Edit hub override" }))
    expect(screen.getByRole("button", { name: "Edit hub override" })).toHaveAttribute("aria-pressed", "true")
    expect(screen.getByText(/Hub override mode: repository-scoped changes write \.dev-rover\/repos\/alpha\.jsonc/)).toBeInTheDocument()
    const hubInput = within(screen.getByRole("article", { name: "Main branch" })).getByLabelText("Main branch value")
    expect(hubInput).toHaveValue("hub-branch")
    fireEvent.change(hubInput, { target: { value: "hub-only" } })
    await waitFor(() => expect(edits()).toContainEqual({ kind: "set", layer: "hub", path: "vcs.main_branch", value: "hub-only" }))

    const hookInput = within(screen.getByRole("article", { name: "Hook command" })).getByLabelText("Hook command value")
    fireEvent.change(hookInput, { target: { value: "npm ci" } })
    await waitFor(() => expect(edits()).toContainEqual({ kind: "set", layer: "hub", path: "worktree.run", value: "npm ci" }))
    expect(await screen.findByText("Command-influencing changes")).toBeInTheDocument()
    const hookField = screen.getByRole("article", { name: "Hook command" })
    await user.click(within(hookField).getByRole("button", { name: /Reset to inherited/ }))
    await waitFor(() => expect(edits()).toContainEqual({ kind: "remove", layer: "hub", path: "worktree" }))

    await user.click(screen.getByRole("button", { name: "Edit repository file" }))
    const branchField = screen.getByRole("article", { name: "Main branch" })
    fireEvent.change(within(branchField).getByLabelText("Main branch value"), { target: { value: "release" } })
    await waitFor(() => expect(edits()).toContainEqual({ kind: "set", layer: "repo", path: "vcs.main_branch", value: "release" }))
    await user.click(within(branchField).getByRole("button", { name: /Reset to inherited/ }))
    await waitFor(() => expect(edits().some((edit) => edit.kind === "remove" && edit.layer === "repo" && edit.path === "vcs.main_branch")).toBe(true))
    expect(within(branchField).getByText(/Remaining lower-layer source:/)).toHaveTextContent(hubSource)
  })

  it("shows merge-mode tightening validation linked to the setting and blocks review", async () => {
    const betaSource = ".dev-rover/repos/beta.jsonc"
    const beta = makeRepo({
      id: "beta", kind: "child", path: "repos/beta", hasHubLayer: true,
      settings: baseSettings({ "vcs.merge.mode": settingFrom("vcs.merge.mode", "pull-request", "hub", betaSource) }),
      files: { project: ".dev-rover/config.jsonc", hub: betaSource, repo: "repos/beta/.dev-rover/repo.jsonc" },
    })
    const root = makeRepo({ id: "hub", origin: null })
    const betaConfig = configResponse("hub", { mergeMode: { value: "pull-request", layer: "hub", source: betaSource } })
    const server = makeServer({
      project: HUB,
      repositories: repositoryResponse({ kind: "hub", repositories: [root, beta], roots: ["repos"], selectedRepository: "beta" }),
      configs: { beta: betaConfig, "": betaConfig }, defaultConfig: "beta",
    })
    server.state.preview = (request, base) => {
      const result = applyPreview(base, request)
      if (request.edits.some((edit) => edit.path === "vcs.merge.mode" && edit.kind === "set" && edit.value === "local-merge")) {
        return { ...result, valid: false, issues: [{ source: "repos/beta/.dev-rover/repo.jsonc", path: "vcs.merge.mode", message: 'a repository can only tighten merge rules: "local-merge" would loosen "pull-request"' }] }
      }
      return result
    }
    const user = await openRepos(server.fetchImpl)
    const mergeField = await screen.findByRole("article", { name: "Merge mode" })
    await user.selectOptions(within(mergeField).getByLabelText("Merge mode value"), "local-merge")
    expect(await screen.findByText("Validation failed: save is blocked")).toBeInTheDocument()
    expect(within(mergeField).getByText(/can only tighten merge rules/)).toBeInTheDocument()
    expect(screen.getByRole("button", { name: "Review and save" })).toBeDisabled()
  })

  it("previews every affected file, preserves the draft on 409, reloads and clears after save", async () => {
    const alpha = makeRepo({ id: "alpha", kind: "child", path: "repos/alpha", hasHubLayer: true, files: { project: ".dev-rover/config.jsonc", hub: ".dev-rover/repos/alpha.jsonc", repo: "repos/alpha/.dev-rover/repo.jsonc" } })
    const root = makeRepo({ id: "hub", origin: null })
    const config = configResponse("hub", { checks: [] })
    const server = makeServer({
      project: HUB,
      repositories: repositoryResponse({ kind: "hub", repositories: [root, alpha], roots: ["repos"], selectedRepository: "alpha" }),
      configs: { alpha: config, "": config }, defaultConfig: "alpha",
    })
    let conflicts = 1
    server.state.save = (_request, base) => {
      if (conflicts > 0) {
        conflicts--
        return { status: 409, body: { error: { code: "CONFIG_CONFLICT", message: "Configuration changed on disk for .dev-rover/config.jsonc, repos/alpha/.dev-rover/repo.jsonc.", details: [{ path: ".dev-rover/config.jsonc", message: "changed on disk" }] } } }
      }
      return {
        status: 200,
        body: {
          status: "saved",
          files: [
            { layer: "project", source: ".dev-rover/config.jsonc", status: "replaced", editable: true, previousRevision: base.revisions.project, revision: R2 },
            { layer: "repo", source: "repos/alpha/.dev-rover/repo.jsonc", status: "replaced", editable: true, previousRevision: base.revisions.repo, revision: RR },
          ],
          revisions: { ...base.revisions, project: R2, repo: RR },
          doctor: { lines: ["ok"], findings: [{ severity: "warning", area: "repository", action: "Reloaded after save." }] },
        } satisfies ConfigSaveResponse,
      }
    }
    const user = await openRepos(server.fetchImpl)

    const aliasesInput = within(await screen.findByRole("article", { name: "Repository aliases" })).getByLabelText("Repository aliases JSON value")
    fireEvent.change(aliasesInput, { target: { value: '{"portal": "alpha"}' } })
    await user.click(screen.getByRole("button", { name: "Add check" }))
    const form = screen.getByRole("form", { name: "Add check" })
    fireEvent.change(within(form).getByLabelText("Check id"), { target: { value: "custom" } })
    fireEvent.change(within(form).getByLabelText("Check command"), { target: { value: "echo custom" } })
    await user.click(within(form).getByRole("button", { name: "Save check" }))
    await waitFor(() => expect(edits()).toHaveLength(2))

    const review = await screen.findByRole("button", { name: "Review and save" })
    await waitFor(() => expect(review).toBeEnabled())
    await user.click(review)
    const dialog = await screen.findByRole("dialog", { name: "Review and save configuration" })
    expect(within(dialog).getByText("Affected files (2)")).toBeInTheDocument()
    const diffs = dialog.querySelectorAll(".config-diff")
    expect(diffs).toHaveLength(2)
    expect(diffs[0]?.textContent).toContain("+++ .dev-rover/config.jsonc")
    expect(diffs[1]?.textContent).toContain("+++ repos/alpha/.dev-rover/repo.jsonc")
    await user.click(within(dialog).getByRole("checkbox"))
    await user.click(within(dialog).getByRole("button", { name: "Save changes" }))
    await waitFor(() => expect(within(dialog).getByText("Configuration changed on disk")).toBeInTheDocument())
    expect(edits()).toHaveLength(2)
    await user.click(within(dialog).getByRole("button", { name: "Reload latest files" }))
    await waitFor(() => expect(screen.getByText(/Latest files loaded/)).toBeInTheDocument())
    expect(edits()).toHaveLength(2)
    await user.click(within(dialog).getByRole("checkbox"))
    await user.click(within(dialog).getByRole("button", { name: "Save changes" }))
    await waitFor(() => expect(edits()).toHaveLength(0))
    expect(server.state.saveRequests).toHaveLength(2)
    expect(await screen.findByText(/Reloaded after save\./)).toBeInTheDocument()
  })

  it("invalidates diagnostics and advances the configuration revision after a successful save", async () => {
    const repo = makeRepo({ id: "app" })
    const server = makeServer({
      project: SINGLE,
      repositories: repositoryResponse({ kind: "single", repositories: [repo] }),
      configs: { "": configResponse("single", { checks: [] }) },
    })
    const user = await openRepos(server.fetchImpl)
    const mainField = await screen.findByRole("article", { name: "Main branch" })
    const diagnosticsCalls = () => server.fetchImpl.mock.calls.filter(([url]) => String(url) === `/api/projects/${SINGLE.id}/diagnostics`).length
    await waitFor(() => expect(diagnosticsCalls()).toBeGreaterThan(0))
    const diagnosticsBefore = diagnosticsCalls()
    const revisionBefore = configurationRevision()

    fireEvent.change(within(mainField).getByLabelText("Main branch value"), { target: { value: "trunk" } })
    await waitFor(() => expect(edits()).toContainEqual({ kind: "set", layer: "repo", path: "vcs.main_branch", value: "trunk" }))
    const review = await screen.findByRole("button", { name: "Review and save" })
    await waitFor(() => expect(review).toBeEnabled())
    await user.click(review)
    const dialog = await screen.findByRole("dialog", { name: "Review and save configuration" })
    await user.click(within(dialog).getByRole("checkbox"))
    await user.click(within(dialog).getByRole("button", { name: "Save changes" }))

    await waitFor(() => expect(edits()).toHaveLength(0))
    expect(configurationRevision()).toBe(revisionBefore + 1)
    await waitFor(() => expect(diagnosticsCalls()).toBeGreaterThan(diagnosticsBefore))
  })

  it("shows unconfigured guidance and read-only discovery state without edit controls", async () => {
    const server = makeServer({
      project: SINGLE,
      repositories: repositoryResponse({ kind: "single", status: "unconfigured" }),
      configs: { "": configResponse("single") },
    })
    await openRepos(server.fetchImpl)
    expect(await screen.findByText("Project not configured")).toBeInTheDocument()
    expect(screen.getByText(/Discovery editing requires a configured project .dev-rover\/config.jsonc/)).toBeInTheDocument()
    expect(screen.queryByRole("button", { name: "Add check" })).not.toBeInTheDocument()
  })
})
