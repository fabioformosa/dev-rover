import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import path from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import { expect, test, type Browser, type Page } from "@playwright/test"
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

function writeFile(dir: string, relative: string, content: unknown): string {
  const file = path.join(dir, relative)
  mkdirSync(path.dirname(file), { recursive: true })
  writeFileSync(file, typeof content === "string" ? content : JSON.stringify(content, null, 2))
  return file
}

const WORK_ITEM = [
  "---",
  "id: DR-1",
  "title: Fix login",
  "status: ready",
  "---",
  "",
  "## Summary",
  "",
  "Fix the login flow.",
  "",
  "## Acceptance criteria",
  "",
  "- One",
  "- Two",
  "",
].join("\n")

async function startFixture(browser: Browser): Promise<{
  runtime: BuiltRuntime
  page: Page
  projectDir: string
  configFile: string
  environment: Environment
  consoleErrors: string[]
}> {
  const serverEntry = path.join(ROOT, "dist", "src", "ui", "server", "index.js")
  if (!existsSync(serverEntry)) throw new Error("run npm run build before test:e2e:web")
  const built = await import(pathToFileURL(serverEntry).href) as BuiltServerModule
  const root = tempDir("dev-rover-e2e-connect-")
  const xdg = path.join(root, "xdg")
  const home = path.join(root, "home")
  const projectDir = path.join(root, "project")
  mkdirSync(path.join(projectDir, ".git"), { recursive: true })
  const configFile = writeFile(projectDir, ".dev-rover/config.jsonc", {
    tracker: { adapter: "local-md", options: { dir: "tasks", prefix: "DR" } },
    run: { reviewers: [] },
  })
  writeFile(projectDir, "tasks/DR-1-fix-login.md", WORK_ITEM)
  const registryPath = path.join(xdg, "dev-rover", "projects.json")
  writeFile(xdg, "dev-rover/projects.json", {
    version: 1,
    activeProjectId: "p_project",
    projects: [{
      id: "p_project", name: "project", path: projectDir, kind: "single",
      metadata: { repositoryCount: 1, maxDepth: 0, hasConfig: true },
    }],
  })
  const environment: Environment = {
    mcpServers: [
      { name: "atlassian-jira", title: "Atlassian", status: "connected" },
      { name: "jenkins", title: "Jenkins", status: "connected" },
    ],
    mcpTools: {
      "atlassian-jira": ["getJiraIssue", "searchJiraIssuesUsingJql", "createJiraIssue", "editJiraIssue", "addOrEditJiraIssueComment", "listJiraIssueComments", "executeRead", "executeWrite", "transitionJiraIssue"],
      jenkins: ["get_build", "get_build_console_output", "get_item", "query_items", "get_item_config"],
    },
    skills: [{ id: "publish-library", name: "Publish library", description: "Publish a library." }],
    providers: [{ providerID: "fake", name: "Fake Provider", models: [{ id: "fast", name: "Fake fast" }] }],
  }
  const disposals = new Set<() => void | Promise<void>>()
  const host: UiHost = {
    project: { name: "project", directory: projectDir },
    version: "e2e-1.0.0",
    assetRoot: path.join(ROOT, "dist", "ui"),
    openBrowser() {},
    registerDisposal(cleanup) {
      disposals.add(cleanup)
      return () => disposals.delete(cleanup)
    },
    async listMcpServers() { return structuredClone(environment.mcpServers) },
    async listMcpTools() { return structuredClone(environment.mcpTools) },
    async listSkills() { return structuredClone(environment.skills) },
    async listProviders() { return structuredClone(environment.providers) },
  }
  let clock = Date.parse("2026-12-24T10:00:00.000Z")
  const runtime = new built.UiRuntime(host, {
    env: { XDG_CONFIG_HOME: xdg },
    home,
    registryPath,
    browseRoots: [{ label: "Home", kind: "home", path: home }],
    now: () => (clock += 1000),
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
  const rail = page.getByRole("navigation", { name: "Main navigation" })
  await rail.getByRole("button", { name: "Connect" }).click()
  await expect(page.getByRole("heading", { level: 2, name: "Integrations" })).toBeVisible()
  return { runtime, page, projectDir, configFile, environment, consoleErrors }
}

test("Connect journey: fields, validation, safe test, badges, refresh, save and conflict", async ({ browser }) => {
  const { runtime, page, configFile, environment, consoleErrors } = await startFixture(browser)
  try {
    const tracker = page.getByRole("article", { name: "Tracker" })
    await expect(tracker.getByRole("heading", { level: 2, name: "Tracker" })).toBeVisible()
    await expect(page.getByRole("heading", { level: 2, name: "Forge / git hosting" })).toBeVisible()
    await expect(page.getByRole("heading", { level: 2, name: "CI" })).toBeVisible()
    await expect(page.getByRole("heading", { level: 2, name: "Release" })).toBeVisible()
    await expect(tracker.getByText("Ready")).toBeVisible()

    const trackerSelect = tracker.getByRole("combobox", { name: "Tracker adapter" })
    const options = await trackerSelect.locator("option").allTextContents()
    for (const name of ["local-md", "jira", "github-issues", "mcp", "command", "script"]) {
      expect(options.some((option) => option.includes(`(${name})`))).toBe(true)
    }
    await tracker.getByRole("textbox", { name: "Work item ID", exact: true }).fill("DR-1")
    await tracker.getByRole("button", { name: "Test connection" }).click()
    await expect(tracker.getByText("Success")).toBeVisible()
    await expect(tracker.getByText(/Read DR-1 · Fix login/)).toBeVisible()
    await expect(tracker.getByText(/Acceptance criteria found: 2/)).toBeVisible()

    await trackerSelect.selectOption("jira")
    await expect(tracker.getByLabel("Jira site value")).toBeVisible()
    await expect(tracker.getByLabel("Markdown directory value")).toHaveCount(0)
    await expect(tracker.getByText("Needs setup")).toBeVisible()
    const siteGroup = tracker.getByRole("group", { name: "Jira site" })
    await expect(siteGroup.getByRole("alert")).toBeVisible()
    await expect(siteGroup).toContainText(/required|cloudId/i)
    await tracker.getByLabel("Jira site value").fill("acme.atlassian.net")
    await tracker.getByLabel("Jira project key value").fill("APP")
    await expect(tracker.getByText("Ready")).toBeVisible()
    await expect(siteGroup.getByRole("alert")).toHaveCount(0)
    await tracker.getByLabel("Atlassian MCP server value").fill("missing-server")
    await expect(tracker.getByText("MCP unavailable")).toBeVisible()
    await tracker.getByLabel("Atlassian MCP server value").fill("atlassian-jira")
    await expect(tracker.getByText("Ready")).toBeVisible()

    const ci = page.getByRole("article", { name: "CI" })
    await ci.getByRole("combobox", { name: "CI adapter" }).selectOption("jenkins")
    await expect(ci.getByLabel("Search jobs off the rule value")).toHaveCount(0)
    await ci.getByLabel("Jenkins jobs JSON value").fill('["Platform/{repo}"]')
    await expect(ci.getByLabel("Search jobs off the rule value")).toBeVisible()
    await expect(ci.getByText("Ready")).toBeVisible()
    const skill = page.getByRole("article", { name: "Release" })
    await skill.getByRole("combobox", { name: "Release adapter" }).selectOption("skill")
    await skill.getByLabel("Release skill value").fill("publish-library")
    await expect(skill.getByText("Ready")).toBeVisible()

    const time = page.locator(".discovery-refreshed time")
    const firstTime = await time.getAttribute("datetime")
    environment.mcpServers = environment.mcpServers.map((server) => server.name === "atlassian-jira" ? { ...server, status: "auth_required" } : server)
    await page.getByRole("button", { name: "Refresh" }).click()
    await expect(tracker.getByText("Auth needed")).toBeVisible()
    await expect(page.locator(".discovery-section").filter({ has: page.getByRole("heading", { name: /MCP servers/ }) })).toContainText("Sign-in required")
    await expect(time).not.toHaveAttribute("datetime", firstTime!)
    environment.mcpServers = environment.mcpServers.map((server) => server.name === "atlassian-jira" ? { ...server, status: "connected" } : server)
    await page.getByRole("button", { name: "Refresh" }).click()
    await expect(tracker.getByText("Ready")).toBeVisible()

    await page.getByRole("button", { name: "Review and save" }).click()
    const dialog = page.getByRole("dialog", { name: "Review and save configuration" })
    await expect(dialog).toBeVisible()
    await expect(dialog).toContainText(".dev-rover/config.jsonc")
    await expect(dialog).not.toContainText(".gitignore")
    await dialog.getByRole("checkbox", { name: /I reviewed the affected files/ }).check()
    await dialog.getByRole("button", { name: "Save changes" }).click()
    await expect(page.getByText("Configuration saved to .dev-rover/config.jsonc.")).toBeVisible()
    const savedText = readFileSync(configFile, "utf8")
    expect(savedText).toContain('"adapter": "jira"')
    expect(savedText).not.toContain('"dir": "tasks"')

    await tracker.getByLabel("Jira site value").fill("acme2.atlassian.net")
    await expect(page.getByRole("button", { name: "Review and save" })).toBeEnabled()
    writeFileSync(configFile, readFileSync(configFile, "utf8").replace("acme.atlassian.net", "external.atlassian.net"))
    await page.getByRole("button", { name: "Review and save" }).click()
    const conflictDialog = page.getByRole("dialog", { name: "Review and save configuration" })
    await expect(conflictDialog).toBeVisible()
    await conflictDialog.getByRole("checkbox", { name: /I reviewed the affected files/ }).check()
    await conflictDialog.getByRole("button", { name: "Save changes" }).click()
    await expect(conflictDialog.getByText("Configuration changed on disk", { exact: true })).toBeVisible()
    await conflictDialog.getByRole("button", { name: "Cancel" }).click()
    await expect(page.getByText(/pending edits?/)).toBeVisible()
    expect(consoleErrors.filter((message) => !message.includes("409 (Conflict)"))).toEqual([])
  } finally {
    await runtime.dispose()
  }
})
