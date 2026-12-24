import { existsSync, mkdirSync, writeFileSync } from "node:fs"
import path from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import { expect, test, type Browser } from "@playwright/test"
import type { HostMcpServer, HostProvider, HostSkill, UiHost, UiRuntimeOptions } from "../../src/ui/server/index.ts"
import { tempDir } from "../support/temp.ts"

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
  const root = tempDir("dev-rover-e2e-discovery-")
  const xdg = path.join(root, "xdg")
  const home = path.join(root, "home")
  const app = path.join(root, "app")
  mkdirSync(path.join(app, ".git"), { recursive: true })
  writeFileSync(path.join(app, ".git", "config"), "[remote \"origin\"]\n\turl = git@bitbucket.org:acme/app.git\n")
  writeFile(app, ".dev-rover/config.jsonc", {
    tracker: { adapter: "local-md", options: { dir: "tasks" } },
    run: { reviewers: [] },
    release: { adapter: "skill", options: { skill: "fixture-release" } },
    drive_mode: { default: "cruise", eco: "fake/fast", cruise: "fake/alternate" },
    router: { model: "fake/fast" },
  })
  mkdirSync(path.join(app, "tasks"), { recursive: true })
  const registryPath = path.join(xdg, "dev-rover", "projects.json")
  writeFile(xdg, "dev-rover/projects.json", {
    version: 1,
    activeProjectId: "p_app",
    projects: [{ id: "p_app", name: "app", path: app, kind: "single", metadata: { repositoryCount: 1, maxDepth: 0, hasConfig: true } }],
  })
  const environment: Environment = {
    mcpServers: [
      { name: "tracker-mcp", title: "Tracker server", status: "connected" },
      { name: "oauth-server", title: "OAuth server", status: "auth_required", error: "401 Unauthorized" },
    ],
    mcpTools: {
      "tracker-mcp": ["get_issue", "move_issue"],
      "oauth-server": [],
    },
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

test("Connect discovery journey: panel states, guidance and explicit refresh without restart", async ({ browser }) => {
  const { runtime, page, environment, consoleErrors } = await startFixture(browser)
  try {
    const rail = page.getByRole("navigation", { name: "Main navigation" })
    await rail.getByRole("button", { name: "Connect" }).click()
    await expect(page.getByRole("heading", { level: 2, name: "Discovered in OpenCode" })).toBeVisible()
    await expect(page.getByRole("note")).toContainText("Read-only discovery")

    const mcp = page.locator(".discovery-section").filter({ has: page.getByRole("heading", { name: /MCP servers/ }) })
    await expect(mcp).toContainText("Tracker server")
    await expect(mcp).toContainText("Connected")
    await expect(mcp).toContainText("get_issue")
    await expect(mcp).toContainText("OAuth server")
    await expect(mcp).toContainText("Sign-in required")
    await expect(mcp).toContainText("Sign in to this MCP server in OpenCode")

    const skills = page.locator(".discovery-section").filter({ has: page.getByRole("heading", { name: /Agent skills/ }) })
    await expect(skills).toContainText("Test Driven Development")
    await expect(skills).toContainText("Missing")
    await expect(skills).toContainText("npx skills add addyosmani/agent-skills")

    const models = page.locator(".discovery-section").filter({ has: page.getByRole("heading", { name: /Models/ }) })
    await expect(models).toContainText("Fake Provider")
    await expect(models).toContainText("Fake alternate")
    await expect(models).toContainText("configured references", { ignoreCase: true })
    await expect(models).toContainText("Offered")

    const prerequisites = page.locator(".discovery-section").filter({ has: page.getByRole("heading", { name: /Prerequisites/ }) })
    await expect(prerequisites).toContainText("fixture-release")
    await expect(prerequisites).toContainText("Install it in OpenCode")

    const time = page.locator(".discovery-refreshed time")
    const firstTime = await time.getAttribute("datetime")
    expect(firstTime).toBeTruthy()

    environment.mcpServers = [...environment.mcpServers, { name: "new-server", title: "Newly connected server", status: "connected" }]
    environment.mcpTools["new-server"] = ["fresh_tool"]
    environment.skills = [...environment.skills, { id: "fixture-release", name: "fixture-release" }]
    environment.providers = [{ providerID: "fake", name: "Fake Provider", models: [{ id: "fast", name: "Fake fast" }] }]

    await page.getByRole("button", { name: "Refresh" }).click()
    await expect(mcp).toContainText("Newly connected server")
    await expect(mcp).toContainText("fresh_tool")
    await expect(skills).toContainText("Installed")
    await expect(models).toContainText("Not offered")
    await expect(prerequisites).not.toContainText("fixture-release")
    await expect(time).not.toHaveAttribute("datetime", firstTime!)
    await expect(page.getByRole("button", { name: "Refresh" })).toBeEnabled()
    expect(consoleErrors).toEqual([])
  } finally {
    await runtime.dispose()
  }
})
