import { existsSync, mkdirSync, writeFileSync } from "node:fs"
import path from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import { expect, test, type Browser } from "@playwright/test"
import type { HostMcpServer, HostProvider, HostSkill, UiHost, UiRuntimeOptions } from "../../src/ui/server/index.ts"
import { gitFixture } from "../support/git.ts"

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..")

interface BuiltRuntime {
  open(): Promise<{ url: string; port: number }>
  dispose(): Promise<void>
}

interface BuiltServerModule {
  UiRuntime: new (host: UiHost, options?: UiRuntimeOptions) => BuiltRuntime
}

interface Environment {
  mcpServers: HostMcpServer[]
  mcpTools: Record<string, string[]>
  skills: HostSkill[]
  providers: HostProvider[]
}

function writeFile(dir: string, relative: string, content: unknown): void {
  const file = path.join(dir, relative)
  mkdirSync(path.dirname(file), { recursive: true })
  writeFileSync(file, typeof content === "string" ? content : JSON.stringify(content))
}

async function startFixture(browser: Browser): Promise<{ runtime: BuiltRuntime; page: import("@playwright/test").Page; environment: Environment; consoleErrors: string[] }> {
  const serverEntry = path.join(ROOT, "dist", "src", "ui", "server", "index.js")
  if (!existsSync(serverEntry)) throw new Error("run npm run build before test:e2e:web")
  const built = await import(pathToFileURL(serverEntry).href) as BuiltServerModule
  const fx = gitFixture("app")
  const root = fx.root
  const xdg = path.join(root, "xdg")
  const home = path.join(root, "home")
  const app = fx.project
  writeFile(app, ".dev-rover/config.jsonc", {
    tracker: { adapter: "local-md", options: { dir: "missing-tasks" } },
    run: { reviewers: [] },
    release: { adapter: "skill", options: { skill: "fixture-release" } },
    drive_mode: { default: "cruise", eco: "fake/fast", cruise: "fake/alternate" },
    router: { model: "fake/fast" },
    repos: { catalog: {} },
  })
  writeFile(app, ".dev-rover/repo.jsonc", { vcs: { main_branch: "main" }, checks: [] })
  writeFile(app, ".opencode/opencode.json", { permissions: { gates: { action: "dev-rover.merge" } } })
  const empty = path.join(root, "empty")
  mkdirSync(path.join(empty, ".git"), { recursive: true })
  const registryPath = path.join(xdg, "dev-rover", "projects.json")
  writeFile(xdg, "dev-rover/projects.json", {
    version: 1,
    activeProjectId: "p_app",
    projects: [
      { id: "p_app", name: "app", path: app, kind: "single", metadata: { repositoryCount: 1, maxDepth: 0, hasConfig: true } },
      { id: "p_empty", name: "empty", path: empty, kind: "single", metadata: { repositoryCount: 1, maxDepth: 0, hasConfig: false } },
    ],
  })
  const environment: Environment = {
    mcpServers: [
      { name: "tracker-mcp", title: "Tracker server", status: "connected" },
      { name: "oauth-server", title: "OAuth server", status: "auth_required", error: "401 Unauthorized" },
    ],
    mcpTools: { "tracker-mcp": ["get_issue"], "oauth-server": [] },
    skills: [{ id: "test-driven-development", name: "Test Driven Development", description: "Red, green, refactor." }],
    providers: [{ providerID: "fake", name: "Fake Provider", models: [{ id: "fast", name: "Fake fast" }, { id: "alternate", name: "Fake alternate" }] }],
  }
  const disposals = new Set<() => void | Promise<void>>()
  const host: UiHost = {
    project: { name: "app", directory: app },
    version: "e2e-1.0.0",
    assetRoot: path.join(ROOT, "dist", "ui"),
    openBrowser() {},
    registerDisposal(cleanup: () => void | Promise<void>) {
      disposals.add(cleanup)
      return () => disposals.delete(cleanup)
    },
    async listMcpServers() { return structuredClone(environment.mcpServers) },
    async listMcpTools() { return structuredClone(environment.mcpTools) },
    async listSkills() { return structuredClone(environment.skills) },
    async listProviders() { return structuredClone(environment.providers) },
  }
  const runtime = new built.UiRuntime(host, {
    env: { XDG_CONFIG_HOME: xdg },
    home,
    registryPath,
    browseRoots: [{ label: "Home", kind: "home", path: home }],
  })
  const opened = await runtime.open()
  const context = await browser.newContext({ colorScheme: "light" })
  const page = await context.newPage()
  const consoleErrors: string[] = []
  page.on("console", (message) => {
    if (message.type() === "error") consoleErrors.push(message.text())
  })
  page.on("pageerror", (error) => consoleErrors.push(error.message))
  await page.goto(opened.url)
  await expect(page.getByText("Server ve2e-1.0.0", { exact: true })).toBeVisible()
  return { runtime, page, environment, consoleErrors }
}

test("Diagnostics journey: badge, Doctor view, discovery panels, target navigation, Re-run and unconfigured projects", async ({ browser }) => {
  const { runtime, page, environment, consoleErrors } = await startFixture(browser)
  try {
    const rail = page.getByRole("navigation", { name: "Main navigation" })
    const badge = page.locator(".health-badge")
    await expect(badge).toContainText(/Health: 2 errors, \d+ warnings?/)

    await rail.getByRole("button", { name: "Doctor" }).click()
    await expect(page.getByRole("heading", { level: 1, name: "Doctor" })).toBeVisible()
    await expect(page.getByRole("heading", { level: 2, name: "Project health" })).toBeVisible()

    const errors = page.getByRole("region", { name: /Blocking errors/ })
    await expect(errors).toContainText("Release skill fixture-release")
    await expect(errors).toContainText("isn't installed")
    await expect(errors.getByRole("button")).toHaveCount(0)

    const warnings = page.getByRole("region", { name: /Warnings/ })
    await expect(warnings).toContainText("The work item folder missing-tasks")
    await expect(warnings).toContainText("repos.catalog and repos.resolve")

    const integrations = page.getByRole("region", { name: /Integration availability/ })
    await expect(integrations).toContainText("Tracker server")
    await expect(integrations).toContainText("Connected")
    await expect(integrations).toContainText("OAuth server")
    await expect(integrations).toContainText("Sign-in required")
    const prerequisites = page.getByRole("region", { name: /Missing prerequisites/ })
    await expect(prerequisites).toBeVisible()
    await expect(badge).toContainText(/Health: 2 errors, \d+ warnings?/)

    // A target on a not-yet-built Connect screen falls back to All settings focused on its property.
    await page.getByRole("button", { name: /Go to Connect \(opens All settings\): tracker\.options/ }).click()
    await expect(page.getByRole("heading", { level: 1, name: "All settings" })).toBeVisible()
    await expect(page.getByText(/Connect arrives in a later slice; All settings focused the matching setting instead/)).toBeVisible()
    const trackerRow = page.locator('article[id="setting-tracker.options"]')
    await expect(trackerRow).toHaveClass(/is-focused/)
    await expect(trackerRow.locator(".setting-summary")).toBeFocused()
    await expect(trackerRow.locator(".setting-summary")).toHaveAttribute("aria-expanded", "true")

    // A target on All settings itself focuses the property directly.
    await rail.getByRole("button", { name: "Doctor" }).click()
    await page.getByRole("button", { name: /Go to All settings: repos\.catalog/ }).click()
    await expect(page.getByRole("heading", { level: 1, name: "All settings" })).toBeVisible()
    const deprecatedRow = page.locator('article[id="setting-repos.catalog"]')
    await expect(deprecatedRow).toHaveClass(/is-focused/)
    await expect(deprecatedRow.locator(".setting-summary")).toBeFocused()

    // Re-run refreshes discovery before doctor and updates findings, counts and the header badge.
    await rail.getByRole("button", { name: "Doctor" }).click()
    await expect(page.getByRole("region", { name: /Blocking errors/ })).toBeVisible()
    environment.skills.push({ id: "fixture-release", name: "fixture-release" })
    await page.getByRole("button", { name: "Re-run" }).click()
    await expect(badge).toContainText(/Health: 0 errors, \d+ warnings?/)
    await expect(page.getByText(/Release skill fixture-release isn't installed/)).toHaveCount(0)
    await expect(page.getByRole("region", { name: /Blocking errors/ })).toHaveCount(0)

    // Unconfigured project: no 5xx, actionable report and error count in the badge.
    await rail.getByRole("button", { name: "Projects" }).click()
    const emptyRow = page.locator(".prow-open").filter({ hasText: "empty" })
    await emptyRow.click()
    await expect(emptyRow).toHaveAttribute("aria-current", "true")
    await rail.getByRole("button", { name: "Doctor" }).click()
    const unconfiguredErrors = page.getByRole("region", { name: /Blocking errors/ })
    await expect(unconfiguredErrors).toContainText("Configuration is incomplete")
    await expect(unconfiguredErrors).toContainText("dev-rover is not configured for this project")
    await expect(badge).toContainText("Health: 1 error, 0 warnings")
    await expect(page.getByText(/Prerequisites discovery failed/)).toBeVisible()
    expect(consoleErrors).toEqual([])
  } finally {
    await runtime.dispose()
  }
})

