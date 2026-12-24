import { readFileSync, readdirSync } from "node:fs"
import path from "node:path"
import { cleanup, render, screen, waitFor, within } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { describe, expect, it, vi } from "vitest"
import { defaults } from "../../src/config/defaults.ts"
import type {
  ConfigProperty,
  ConfigResponse,
  ConfigTab,
  ProjectEntry,
} from "../../src/ui/contracts/index.ts"
import { App } from "./App.tsx"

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

const LAYERS: ConfigResponse["layers"] = [
  { id: "user", label: "Global", source: "/home/u/.config/dev-rover/config.jsonc", kind: "config", present: true },
  { id: "project", label: "Project", source: ".dev-rover/config.jsonc", kind: "config", present: true },
  { id: "local", label: "Local", source: ".dev-rover/config.local.jsonc", kind: "config", present: false },
  { id: "detected", label: "Detected checks", source: "detected: package.json", kind: "detected", present: true },
  { id: "hub", label: "Repository override", source: ".dev-rover/repos/<repository>.jsonc", kind: "repo", present: false },
  { id: "repo", label: "Repository", source: ".dev-rover/repo.jsonc", kind: "repo", present: false },
]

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
    constraints: { allowedValues: [] },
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
    layers: LAYERS,
    properties: [
      prop("run.max_dev_turns", "Max development turns", {
        control: "number",
        type: "integer",
        defaultValue: 3,
        value: 5,
        constraints: { min: 1, max: 20 },
        source: ".dev-rover/config.jsonc",
        explicitlyConfigured: true,
        provenance: [{ layer: "project", source: ".dev-rover/config.jsonc", value: 5, removed: false, isEffective: true }],
        overrideExplanation: "Effective value 5 comes from .dev-rover/config.jsonc, which sets it explicitly.",
      }),
      prop("run.review_gate", "Automated review gate", {
        control: "select",
        type: "enum",
        allowedValues: ["must-fix", "all", "none"],
        constraints: { allowedValues: ["must-fix", "all", "none"] },
        defaultValue: "must-fix",
        value: "must-fix",
        source: ".dev-rover/config.jsonc",
        explicitlyConfigured: true,
        explicitlySetToDefault: true,
        provenance: [{ layer: "project", source: ".dev-rover/config.jsonc", value: "must-fix", removed: false, isEffective: true }],
        consequences: "Controls whether a run fixes findings or stops before merging.",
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
        source: "default",
      }),
    ],
    warnings: [],
    revisions: { project: "a".repeat(64), hub: null, repo: null, gitignore: null },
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

function baseFetch(project: ProjectEntry, configHandler: (url: string) => Response) {
  return vi.fn(async (url: string) => {
    if (url === "/api/session") return response({ authenticated: true })
    if (url === "/api/status") return response(STATUS)
    if (url === "/api/projects") return response({ projects: [project], active: { state: "usable", project } })
    if (url === "/api/folders/suggestions") return response({ suggestions: [] })
    if (url.startsWith(`/api/projects/${project.id}/config`)) return configHandler(url)
    return response({ error: { code: "NOT_FOUND", message: "Not found." } }, 404)
  })
}

async function openSettings(fetchImpl: ReturnType<typeof baseFetch>) {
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

function scalarDefaults(value: unknown, prefix = ""): Array<[string, string | number | boolean]> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") {
      return [[prefix, value]]
    }
    return []
  }
  return Object.entries(value).flatMap(([key, child]) => scalarDefaults(child, prefix ? `${prefix}.${key}` : key))
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
}

function defaultLiteralPattern(value: string | number | boolean): string {
  if (typeof value === "string") return `["']${escapeRegExp(value)}["']`
  const literal = escapeRegExp(String(value))
  return `(?<![\\w.])${literal}(?![\\w.])`
}

function nameVariants(pathName: string): string[] {
  const leaf = pathName.split(".").at(-1) ?? pathName
  const words = (text: string) => text.split(/[^A-Za-z0-9]+/).filter(Boolean)
  const pascal = (text: string) => words(text).map((word) => word.charAt(0).toUpperCase() + word.slice(1)).join("")
  const camel = (text: string) => {
    const joined = pascal(text)
    return joined.charAt(0).toLowerCase() + joined.slice(1)
  }
  const snake = (text: string) => words(text).join("_").toUpperCase()
  return [...new Set([
    snake(pathName),
    snake(leaf),
    camel(pathName),
    camel(leaf),
    pascal(pathName),
    pascal(leaf),
    `DEFAULT_${snake(leaf)}`,
    `default${pascal(leaf)}`,
    `FALLBACK_${snake(leaf)}`,
  ])]
}

function embeddedDefaultPatterns(): RegExp[] {
  const patterns: RegExp[] = [/must-fix.*local-merge/]
  for (const [pathName, value] of scalarDefaults(defaults())) {
    const leaf = pathName.split(".").at(-1) ?? pathName
    const literal = defaultLiteralPattern(value)
    patterns.push(new RegExp(`["']?(?:[\\w-]+\\.)*${escapeRegExp(leaf)}["']?\\s*[:=]\\s*${literal}`))
    for (const name of nameVariants(pathName)) {
      patterns.push(new RegExp(`\\b${escapeRegExp(name)}\\b\\s*=\\s*${literal}`))
    }
  }
  return patterns
}

describe("All settings view", () => {
  it("renders tabs, inventory and provenance values from API data only and changes when mocked defaults change", async () => {
    const fetchImpl = baseFetch(SINGLE_PROJECT, () => response(configResponse()))
    const user = await openSettings(fetchImpl)
    expect(await screen.findByRole("heading", { name: "Run and review" })).toBeInTheDocument()
    const tabs = screen.getByRole("tablist", { name: "Configuration layers" })
    expect(within(tabs).getAllByRole("tab").map((tab) => tab.textContent)).toEqual(["Global", "Project", "Local", "Repo"])
    expect(within(tabs).getByRole("tab", { name: "Project" })).toHaveAttribute("aria-selected", "true")
    expect(screen.getByRole("tabpanel")).toBeInTheDocument()

    const row = screen.getByRole("article", { name: "Max development turns" })
    const effectiveCell = settingCell(row, "Effective")
    const defaultCell = settingCell(row, "Default")
    expect(within(effectiveCell).getByText("5")).toBeInTheDocument()
    expect(within(defaultCell).getByText("3")).toBeInTheDocument()
    expect(within(defaultCell).queryByText("7")).not.toBeInTheDocument()
    expect(within(row).getByText(".dev-rover/config.jsonc")).toBeInTheDocument()
    expect(within(row).getByText(/type: integer · min: 1 · max: 20/)).toBeInTheDocument()
    expect(within(row).getByText("Set in this layer")).toBeInTheDocument()
    expect(row.className).toContain("is-explicit")

    const expanded = await screen.findByRole("button", { name: /Max development turns/ })
    await user.click(expanded)
    expect(screen.getByText(/Max development turns consequences/)).toBeInTheDocument()
    expect(screen.getByText(/Effective value 5 comes from \.dev-rover\/config\.jsonc/)).toBeInTheDocument()
    expect(screen.getByRole("article", { name: "Max development turns" })).toHaveTextContent("Provenance")

    cleanup()
    const changed = configResponse({
      properties: [
        prop("run.max_dev_turns", "Max development turns", {
          defaultValue: 7,
          value: 7,
          type: "integer",
          constraints: { min: 2, max: 30, allowedValues: [7, 8] },
          allowedValues: [7, 8],
        }),
      ],
    })
    const secondFetch = baseFetch(SINGLE_PROJECT, () => response(changed))
    await openSettings(secondFetch)
    const changedRow = await screen.findByRole("article", { name: "Max development turns" })
    expect(within(settingCell(changedRow, "Effective")).getByText("7")).toBeInTheDocument()
    const changedDefaultCell = settingCell(changedRow, "Default")
    expect(within(changedDefaultCell).getByText("7")).toBeInTheDocument()
    expect(within(changedDefaultCell).queryByText("3")).not.toBeInTheDocument()
    expect(changedDefaultCell).not.toHaveTextContent("3")
    expect(within(changedRow).getByText(/type: integer · allowed: 7, 8 · min: 2 · max: 30/)).toBeInTheDocument()
  })

  it("shows every tab as a lens over the full inventory, highlights explicit values and distinguishes explicit default from inherited default", async () => {
    const fetchImpl = baseFetch(SINGLE_PROJECT, () => response(configResponse()))
    const user = await openSettings(fetchImpl)
    const row = await screen.findByRole("article", { name: "Max development turns" })
    const explicitDefaultRow = screen.getByRole("article", { name: "Automated review gate" })
    const inheritedRow = screen.getByRole("article", { name: "Stalled turn timeout" })

    expect(within(explicitDefaultRow).getByText("Explicitly set to default")).toBeInTheDocument()
    expect(within(explicitDefaultRow).getByText("Explicitly configured")).toBeInTheDocument()
    expect(within(inheritedRow).getByText("Inherited default")).toBeInTheDocument()
    expect(within(inheritedRow).queryByText("Explicitly configured")).not.toBeInTheDocument()
    expect(within(row).getByText("Set in this layer")).toBeInTheDocument()

    const tabs = screen.getByRole("tablist", { name: "Configuration layers" })
    await user.click(within(tabs).getByRole("tab", { name: "Global" }))
    expect(within(tabs).getByRole("tab", { name: "Global" })).toHaveAttribute("aria-selected", "true")
    expect(screen.getByRole("article", { name: "Max development turns" })).toBeInTheDocument()
    expect(screen.getByRole("article", { name: "Stalled turn timeout" })).toBeInTheDocument()
    expect(within(screen.getByRole("article", { name: "Max development turns" })).queryByText("Set in this layer")).not.toBeInTheDocument()
    expect(screen.getByText(/Global: \/home\/u\/\.config\/dev-rover\/config\.jsonc/)).toBeInTheDocument()

    await user.click(within(tabs).getByRole("tab", { name: "Repo" }))
    expect(screen.getByText("Detected checks: detected: package.json")).toBeInTheDocument()
    expect(screen.getByText("Repository: .dev-rover/repo.jsonc (absent)")).toBeInTheDocument()
    expect(screen.getByRole("article", { name: "Independent reviewers" })).toBeInTheDocument()
  })

  it("shows override indicators and supports search and expandable provenance and consequences", async () => {
    const overridden = prop("run.review_gate", "Automated review gate", {
      value: "none",
      source: ".dev-rover/config.local.jsonc",
      explicitlyConfigured: true,
      overridden: true,
      overrideExplanation: "Higher-priority layers override lower ones: .dev-rover/config.local.jsonc overrides .dev-rover/config.jsonc with \"none\".",
      provenance: [
        { layer: "project", source: ".dev-rover/config.jsonc", value: "all", removed: false, isEffective: false },
        { layer: "local", source: ".dev-rover/config.local.jsonc", value: "none", removed: false, isEffective: true },
      ],
      workflow: { elements: ["Review", "Merge"] },
      examples: ["must-fix"],
    })
    const fetchImpl = baseFetch(SINGLE_PROJECT, () => response(configResponse({ properties: [overridden] })))
    const user = await openSettings(fetchImpl)
    const row = await screen.findByRole("article", { name: "Automated review gate" })
    expect(within(row).getByText(/Overridden by \.dev-rover\/config\.local\.jsonc/)).toBeInTheDocument()
    expect(row.className).toContain("is-overridden")

    await user.click(within(row).getByRole("button", { name: /Automated review gate/ }))
    expect(within(row).getByText(/Review → Merge/)).toBeInTheDocument()
    expect(within(row).getByText(/Higher-priority layers override lower ones/)).toBeInTheDocument()
    expect(within(row).getAllByText(/\.dev-rover\/config\.jsonc/).length).toBeGreaterThan(1)
    expect(within(row).getByText(".dev-rover/config.local.jsonc", { selector: ".prov-source" })).toBeInTheDocument()
    expect(within(row).getByText("effective")).toBeInTheDocument()

    const search = screen.getByLabelText("Search settings")
    await user.type(search, "review_gate")
    expect(screen.getByRole("article", { name: "Automated review gate" })).toBeInTheDocument()
    expect(screen.queryByRole("article", { name: "Stalled turn timeout" })).not.toBeInTheDocument()
    await user.clear(search)
    await user.type(search, "no-such-setting")
    expect(screen.getByText(/No settings match/)).toBeInTheDocument()
  })

  it("renders an explicit null removal as the effective outcome instead of an override by default", async () => {
    const removed = prop("run.review_gate", "Automated review gate", {
      control: "select",
      type: "string | null",
      defaultValue: "must-fix",
      value: null,
      valuePresent: false,
      source: ".dev-rover/config.local.jsonc",
      explicitlyConfigured: true,
      overridden: true,
      overrideExplanation: "Higher-priority layers override lower ones: .dev-rover/config.jsonc sets \"all\"; .dev-rover/config.local.jsonc overrides .dev-rover/config.jsonc and removes the inherited value (null). The value stays unset: .dev-rover/config.local.jsonc removed it.",
      provenance: [
        { layer: "project", source: ".dev-rover/config.jsonc", value: "all", removed: false, isEffective: false },
        { layer: "local", source: ".dev-rover/config.local.jsonc", value: null, removed: true, isEffective: true },
      ],
    })
    const fetchImpl = baseFetch(SINGLE_PROJECT, () => response(configResponse({ properties: [removed] })))
    const user = await openSettings(fetchImpl)
    const row = await screen.findByRole("article", { name: "Automated review gate" })
    expect(within(row).getByText("Overridden by .dev-rover/config.local.jsonc")).toBeInTheDocument()
    expect(within(row).queryByText(/Overridden by default/)).not.toBeInTheDocument()
    expect(row.className).toContain("is-overridden")
    expect(within(row).getByText("(unset)")).toBeInTheDocument()
    expect(within(row).getByText("Removed (null)")).toBeInTheDocument()

    await user.click(within(row).getByRole("button", { name: /Automated review gate/ }))
    expect(within(row).getByText("removes the inherited value (null)")).toBeInTheDocument()
    const provenanceItems = within(row).getAllByRole("listitem")
    const localEntry = provenanceItems.find((item) => item.textContent?.includes("removes the inherited value"))!
    expect(localEntry).toHaveTextContent("effective")
    expect(localEntry).not.toHaveTextContent("overridden")
    const projectEntry = provenanceItems.find((item) => item.textContent?.trim().endsWith("overridden"))!
    expect(projectEntry).toHaveTextContent("all")

    const tabs = screen.getByRole("tablist", { name: "Configuration layers" })
    await user.click(within(tabs).getByRole("tab", { name: "Local" }))
    const localRow = screen.getByRole("article", { name: "Automated review gate" })
    expect(localRow.className).not.toContain("is-overridden")
    expect(within(localRow).getByText("Set in this layer")).toBeInTheDocument()
    expect(within(localRow).getByText("Removed (null)")).toBeInTheDocument()
    expect(within(localRow).queryByText(/Overridden by default/)).not.toBeInTheDocument()
  })

  it("shows conditional fields only from API visibility, redaction and deprecation indicators", async () => {
    const properties = [
      prop("tracker.adapter", "Tracker adapter", { value: "local-md", explicitlyConfigured: true }),
      prop("tracker.options.token", "Tracker token", { value: "[redacted]", redacted: true, explicitlyConfigured: true }),
      prop("repos.catalog", "Repository catalog (deprecated)", { deprecated: true, deprecationNote: "Ignored; remove it.", control: "map", type: "object" }),
      prop("ci.options.pipelines", "Workflows to wait for", {
        value: null,
        valuePresent: false,
        hasDefault: true,
        defaultValue: "triggered",
        conditional: { visible: false, reason: "Shown when a CI adapter other than none is configured." },
      }),
    ]
    const fetchImpl = baseFetch(SINGLE_PROJECT, () => response(configResponse({ properties })))
    const rendered = await openSettings(fetchImpl)
    expect(await screen.findByRole("article", { name: "Tracker adapter" })).toBeInTheDocument()
    expect(screen.queryByRole("article", { name: "Workflows to wait for" })).not.toBeInTheDocument()
    const tokenRow = screen.getByRole("article", { name: "Tracker token" })
    expect(within(tokenRow).getByText("Redacted")).toBeInTheDocument()
    expect(within(tokenRow).getByText("[redacted]")).toBeInTheDocument()
    const deprecated = screen.getByRole("article", { name: "Repository catalog (deprecated)" })
    expect(within(deprecated).getByText("Deprecated")).toBeInTheDocument()
    await rendered.click(within(deprecated).getByRole("button", { name: /Repository catalog/ }))
    expect(within(deprecated).getByText(/Ignored; remove it\./)).toBeInTheDocument()
    await rendered.click(within(deprecated).getByRole("button", { name: /Repository catalog/ }))
    expect(within(deprecated).queryByText(/Ignored; remove it\./)).not.toBeInTheDocument()

    cleanup()
    const visible = configResponse({
      properties: properties.map((property) => property.path === "ci.options.pipelines" ? { ...property, conditional: { visible: true } } : property),
    })
    const second = baseFetch(SINGLE_PROJECT, () => response(visible))
    await openSettings(second)
    expect(await screen.findByRole("article", { name: "Workflows to wait for" })).toBeInTheDocument()
  })

  it("asks for a hub repository, never guesses and reloads repo-scoped layers after selection", async () => {
    const configUrls: string[] = []
    const fetchImpl = baseFetch(HUB_PROJECT, (url) => {
      configUrls.push(url)
      if (url.includes("repo=alpha")) {
        return response(configResponse({
          context: {
            kind: "hub",
            repository: { name: "alpha", selected: true },
            repositories: [{ name: "alpha" }, { name: "beta" }],
            repositoryPending: false,
          },
          layers: LAYERS.map((layer) => layer.id === "repo" ? { ...layer, present: true, source: "repos/alpha/.dev-rover/repo.jsonc" } : layer),
          properties: [
            prop("vcs.main_branch", "Main branch", {
              value: "trunk",
              source: "repos/alpha/.dev-rover/repo.jsonc",
              explicitlyConfigured: true,
              provenance: [{ layer: "repo", source: "repos/alpha/.dev-rover/repo.jsonc", value: "trunk", removed: false, isEffective: true }],
            }),
          ],
        }))
      }
      return response(configResponse({
        status: "repository-pending",
        context: {
          kind: "hub",
          repository: null,
          repositories: [{ name: "alpha" }, { name: "beta" }],
          repositoryPending: true,
          repositoryPrompt: "Select a repository to inspect its configuration and repository-scoped layers. dev-rover never guesses a repository in a hub.",
        },
      }))
    })
    const user = await openSettings(fetchImpl)
    expect(await screen.findByRole("article", { name: "Max development turns" })).toBeInTheDocument()
    expect(configUrls).toEqual(["/api/projects/p_hub/config"])
    expect(screen.queryByText(/Selected repository:/)).not.toBeInTheDocument()

    const tabs = screen.getByRole("tablist", { name: "Configuration layers" })
    await user.click(within(tabs).getByRole("tab", { name: "Repo" }))
    expect(screen.getByText("Repository required")).toBeInTheDocument()
    expect(screen.getByText(/dev-rover never guesses a repository in a hub/)).toBeInTheDocument()

    const select = screen.getByLabelText("Repository") as HTMLSelectElement
    expect(select.value).toBe("")
    await user.selectOptions(select, "alpha")
    await waitFor(() => expect(configUrls).toContain("/api/projects/p_hub/config?repo=alpha"))
    expect(await screen.findByText("Selected repository: alpha")).toBeInTheDocument()
    expect(screen.getByRole("article", { name: "Main branch" })).toHaveTextContent("trunk")
    expect(screen.queryByText("Repository required")).not.toBeInTheDocument()
  })

  it("handles unconfigured guidance, 422 errors with redacted details and loading states without edit controls", async () => {
    const unconfigured = configResponse({
      status: "unconfigured",
      guidance: "This project has no .dev-rover/config.jsonc yet. The inventory below shows the built-in defaults; run /dev-rover setup to create the project configuration.",
      properties: [prop("run.review_gate", "Automated review gate", { defaultValue: "must-fix", value: "must-fix", source: "default" })],
    })
    const fetch1 = baseFetch(SINGLE_PROJECT, () => response(unconfigured))
    const user = await openSettings(fetch1)
    expect(await screen.findByText("Project not configured")).toBeInTheDocument()
    expect(screen.getByText(/no \.dev-rover\/config\.jsonc yet/)).toBeInTheDocument()
    expect(screen.getByRole("article", { name: "Automated review gate" })).toBeInTheDocument()
    const main = screen.getByRole("main")
    expect(within(main).queryByRole("button", { name: /save/i })).not.toBeInTheDocument()
    expect(within(main).queryByRole("button", { name: /reset/i })).not.toBeInTheDocument()
    expect(within(main).queryByRole("button", { name: /edit/i })).not.toBeInTheDocument()
    expect(within(main).getByText(/Read-only view/)).toBeInTheDocument()
    await user.click(screen.getByRole("tab", { name: "Local" }))
    expect(screen.getByRole("article", { name: "Automated review gate" })).toBeInTheDocument()

    cleanup()
    let attempts = 0
    const fetch2 = baseFetch(SINGLE_PROJECT, () => {
      attempts++
      if (attempts === 1) {
        return response({
          error: {
            code: "CONFIG_INVALID",
            message: "The configuration is invalid. Fix the reported settings and reload.",
            details: [{ path: "run.review_gate", message: ".dev-rover/config.jsonc: must be one of: \"must-fix\", \"all\", \"none\"" }],
          },
        }, 422)
      }
      return response(configResponse())
    })
    const user2 = await openSettings(fetch2)
    expect(await screen.findByRole("heading", { name: "Configuration could not be loaded" })).toBeInTheDocument()
    const alert = screen.getByRole("alert")
    expect(within(alert).getByText(/must be one of/)).toBeInTheDocument()
    expect(within(alert).getByText("run.review_gate")).toBeInTheDocument()
    expect(alert.textContent).not.toContain("stack")
    await user2.click(within(alert).getByRole("button", { name: "Retry" }))
    expect(await screen.findByRole("article", { name: "Max development turns" })).toBeInTheDocument()
  })

  it("supports keyboard navigation across tabs", async () => {
    const fetchImpl = baseFetch(SINGLE_PROJECT, () => response(configResponse()))
    const user = await openSettings(fetchImpl)
    const projectTab = await screen.findByRole("tab", { name: "Project" })
    projectTab.focus()
    await user.keyboard("{ArrowRight}")
    expect(screen.getByRole("tab", { name: "Local" })).toHaveAttribute("aria-selected", "true")
    expect(screen.getByRole("tab", { name: "Local" })).toHaveFocus()
    await user.keyboard("{End}")
    expect(screen.getByRole("tab", { name: "Repo" })).toHaveAttribute("aria-selected", "true")
    await user.keyboard("{Home}")
    expect(screen.getByRole("tab", { name: "Global" })).toHaveAttribute("aria-selected", "true")
    await user.keyboard("{ArrowLeft}")
    expect(screen.getByRole("tab", { name: "Repo" })).toHaveAttribute("aria-selected", "true")
  })

  it("contains no independent default table or schema rules in frontend sources", () => {
    const root = path.resolve(import.meta.dirname)
    const files: string[] = []
    const walk = (dir: string) => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name)
        if (entry.isDirectory()) walk(full)
        else if (/\.(ts|tsx)$/.test(entry.name) && !entry.name.endsWith(".test.ts") && !entry.name.endsWith(".test.tsx")) files.push(full)
      }
    }
    walk(root)
    const embeddedDefaults = embeddedDefaultPatterns()
    for (const file of files) {
      const text = readFileSync(file, "utf8")
      const relative = path.relative(root, file)
      expect(text, `${relative} must not import server defaults or schemas`).not.toMatch(/config\/defaults|config\.schema\.json|repo\.schema\.json/)
      for (const pattern of embeddedDefaults) {
        expect(text, `${relative} must not embed a default value table (matched ${pattern})`).not.toMatch(pattern)
      }
    }
    const settingRow = readFileSync(path.join(root, "components", "SettingRow.tsx"), "utf8")
    expect(settingRow).toContain("property.defaultValue")
    expect(settingRow, "SettingRow.tsx must render defaults from API data, not a literal ternary fallback").not.toMatch(
      /(?:hasDefault|defaultValue)\s*\?\s*(?:\d|["']|true\b|false\b)/,
    )
  })
})
