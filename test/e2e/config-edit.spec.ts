import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import path from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import { expect, test, type Browser, type Page } from "@playwright/test"
import type { UiHost, UiRuntimeOptions } from "../../src/ui/server/index.ts"
import { tempDir } from "../support/temp.ts"

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..")

interface BuiltRuntime {
  open(): Promise<{ url: string; port: number }>
  dispose(): Promise<void>
}

interface BuiltServerModule {
  UiRuntime: new (host: UiHost, options?: UiRuntimeOptions) => BuiltRuntime
}

interface Fixture {
  readonly root: string
  readonly projectDir: string
  readonly xdg: string
  readonly home: string
  readonly runtime: BuiltRuntime
  readonly page: Page
  readonly consoleErrors: string[]
  dispose(): Promise<void>
}

function writeFile(dir: string, relative: string, content: string): void {
  const file = path.join(dir, relative)
  mkdirSync(path.dirname(file), { recursive: true })
  writeFileSync(file, content)
}

async function openFixture(
  browser: Browser,
  setup: (projectDir: string, root: string) => void,
  projectKind: "single" | "hub" = "single",
  options: { config: boolean } = { config: true },
): Promise<Fixture> {
  const serverEntry = path.join(ROOT, "dist", "src", "ui", "server", "index.js")
  if (!existsSync(serverEntry)) throw new Error("run npm run build before test:e2e:web")
  const built = await import(pathToFileURL(serverEntry).href) as BuiltServerModule
  const root = tempDir("dev-rover-e2e-config-edit-")
  const xdg = path.join(root, "xdg")
  const home = path.join(root, "home")
  const projectDir = path.join(root, "project")
  mkdirSync(projectDir, { recursive: true })
  if (projectKind === "single") mkdirSync(path.join(projectDir, ".git"), { recursive: true })
  setup(projectDir, root)
  const registryPath = path.join(xdg, "dev-rover", "projects.json")
  writeFile(xdg, "dev-rover/projects.json", JSON.stringify({
    version: 1,
    activeProjectId: "p_project",
    projects: [{
      id: "p_project",
      name: "project",
      path: projectDir,
      kind: projectKind,
      metadata: { repositoryCount: 1, maxDepth: 0, hasConfig: options.config },
    }],
  }))
  const disposals = new Set<() => void | Promise<void>>()
  const host: UiHost = {
    project: { name: "project", directory: projectDir },
    version: "e2e-1.0.0",
    assetRoot: path.join(ROOT, "dist", "ui"),
    openBrowser() {},
    registerDisposal(cleanup: () => void | Promise<void>) {
      disposals.add(cleanup)
      return () => disposals.delete(cleanup)
    },
    doctor: {
      models: () => ["test/model"],
      skills: () => [],
    },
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
  const rail = page.getByRole("navigation", { name: "Main navigation" })
  await rail.getByRole("button", { name: "All settings" }).click()
  await expect(page.getByRole("heading", { level: 1, name: "All settings" })).toBeVisible()
  return {
    root,
    projectDir,
    xdg,
    home,
    runtime,
    page,
    consoleErrors,
    async dispose() {
      await context.close()
      await runtime.dispose()
    },
  }
}

const JUDGE_CONFIG = [
  "// project header comment",
  "{",
  "    \"tracker\": { \"adapter\": \"local-md\", \"options\": { \"dir\": \"tasks\" } },",
  "    \"run\": {",
  "        \"max_dev_turns\": 3,",
  "        \"review_gate\": \"all\"",
  "    },",
  "    \"chat\": { \"language\": \"en\" }",
  "}",
  "",
].join("\r\n")

const JUDGE_REPO = `${JSON.stringify({ $schema: "https://raw.githubusercontent.com/fabioformosa/dev-rover/main/schema/repo.schema.json", vcs: { main_branch: "main" }, checks: [] }, null, 2)}\n`

test("edit/review/save journey preserves JSONC, updates project and repository files, reloads and shows doctor findings", async ({ browser }) => {
  const fixture = await openFixture(browser, (projectDir) => {
    writeFile(projectDir, ".dev-rover/config.jsonc", JUDGE_CONFIG)
    writeFile(projectDir, ".dev-rover/repo.jsonc", JUDGE_REPO)
  })
  const { page } = fixture
  try {
    const turns = page.getByRole("article", { name: "Max development turns" })
    await expect(turns).toContainText("3")
    await page.getByLabel("Max development turns value").fill("7")
    await expect(page.getByText("1 pending edit")).toBeVisible()
    await expect(turns).toContainText("7")
    expect(readFileSync(path.join(fixture.projectDir, ".dev-rover/config.jsonc"), "utf8")).toBe(JUDGE_CONFIG)

    await page.getByRole("tab", { name: "Repo" }).click()
    const mainBranch = page.getByRole("article", { name: "Main branch", exact: true })
    await page.getByLabel("Main branch value").fill("trunk")
    await page.getByLabel("Hook command value").fill("npm test")
    await expect(page.getByText("3 pending edits")).toBeVisible()
    await expect(mainBranch).toContainText("trunk")

    await page.getByRole("button", { name: "Review and save" }).click()
    const dialog = page.getByRole("dialog", { name: "Review and save configuration" })
    await expect(dialog).toBeVisible()
    await expect(dialog.getByText(".dev-rover/config.jsonc", { exact: true }).first()).toBeVisible()
    await expect(dialog.getByText(".dev-rover/repo.jsonc", { exact: true }).first()).toBeVisible()
    await expect(dialog.getByLabel("Diff of .dev-rover/config.jsonc")).toContainText(/-\s+"max_dev_turns": 3/)
    await expect(dialog.getByLabel("Diff of .dev-rover/config.jsonc")).toContainText(/\+\s+"max_dev_turns": 7/)
    await expect(dialog.getByText(/Command-influencing warnings/)).toBeVisible()
    await expect(dialog.getByText(/influences commands dev-rover runs/)).toBeVisible()
    const save = dialog.getByRole("button", { name: "Save changes" })
    await expect(save).toBeDisabled()
    await dialog.getByRole("checkbox", { name: /I reviewed the affected files/ }).check()
    await expect(save).toBeEnabled()
    await save.click()
    await expect(dialog).toHaveCount(0)
    await expect(page.getByText("Doctor findings after the last save")).toBeVisible()
    await expect(page.getByText("0 pending edits")).toBeVisible()

    const savedConfig = readFileSync(path.join(fixture.projectDir, ".dev-rover/config.jsonc"), "utf8")
    expect(savedConfig).toContain("// project header comment")
    expect(savedConfig).toContain("\r\n")
    expect(savedConfig).toMatch(/^\s{4}"run": \{$/m)
    expect(savedConfig).toMatch(/^\s{8}"max_dev_turns": 7,$/m)
    expect(savedConfig).toContain("\"language\": \"en\"")
    expect(savedConfig).not.toContain("turn_idle_timeout")
    const savedRepo = readFileSync(path.join(fixture.projectDir, ".dev-rover/repo.jsonc"), "utf8")
    expect(savedRepo).toContain("\"main_branch\": \"trunk\"")
    expect(savedRepo).toContain("\"run\": \"npm test\"")
    await expect(page.getByRole("article", { name: "Max development turns" })).toContainText("7")
    expect(fixture.consoleErrors).toEqual([])
  } finally {
    await fixture.dispose()
  }
})

test("external modification conflict journey requires reload and explicit re-confirmation before saving", async ({ browser }) => {
  const original = JSON.stringify({
    tracker: { adapter: "local-md", options: { dir: "tasks" } },
    run: { max_dev_turns: 5, review_gate: "all" },
  }, null, 2)
  const fixture = await openFixture(browser, (projectDir) => {
    writeFile(projectDir, ".dev-rover/config.jsonc", original)
  })
  const { page } = fixture
  const storePath = path.join(fixture.projectDir, ".dev-rover/config.jsonc")
  try {
    await page.getByLabel("Max development turns value").fill("7")
    await expect(page.getByText("1 pending edit")).toBeVisible()
    await page.getByRole("button", { name: "Review and save" }).click()
    const dialog = page.getByRole("dialog", { name: "Review and save configuration" })
    await dialog.getByRole("checkbox", { name: /I reviewed the affected files/ }).check()
    const external = original.replace("\"max_dev_turns\": 5", "\"max_dev_turns\": 6").replace("{\n", "// external edit\n{\n")
    writeFileSync(storePath, external)
    await dialog.getByRole("button", { name: "Save changes" }).click()
    await expect(dialog.getByText("Configuration changed on disk", { exact: true })).toBeVisible()
    await expect(dialog.getByText(".dev-rover/config.jsonc", { exact: true }).first()).toBeVisible()
    await expect(page.getByText("1 pending edit")).toBeVisible()
    await expect(page.getByLabel("Max development turns value")).toHaveValue("7")
    expect(readFileSync(storePath, "utf8")).toBe(external)
    await expect(dialog.getByRole("button", { name: "Save changes" })).toBeDisabled()

    await dialog.getByRole("button", { name: "Reload latest files" }).click()
    await expect(dialog.getByLabel("Diff of .dev-rover/config.jsonc")).toContainText(/-\s+"max_dev_turns": 6/)
    const confirm = dialog.getByRole("checkbox", { name: /I reviewed the affected files/ })
    await expect(confirm).not.toBeChecked()
    await expect(dialog.getByRole("button", { name: "Save changes" })).toBeDisabled()
    await confirm.check()
    await dialog.getByRole("button", { name: "Save changes" }).click()
    await expect(dialog).toHaveCount(0)
    await expect(page.getByText("Doctor findings after the last save")).toBeVisible()
    const saved = readFileSync(storePath, "utf8")
    expect(saved).toContain("// external edit")
    expect(saved).toMatch(/"max_dev_turns":\s*7/)
    const unexpected = fixture.consoleErrors.filter((message) => !message.includes("status of 409"))
    expect(unexpected).toEqual([])
  } finally {
    await fixture.dispose()
  }
})

test("initial configuration journey creates the scaffold and updates .gitignore only when needed", async ({ browser }) => {
  const fixture = await openFixture(browser, (projectDir) => {
    writeFile(projectDir, ".gitignore", "node_modules\n")
  }, "single", { config: false })
  const { page } = fixture
  try {
    await expect(page.getByText("Project not configured")).toBeVisible()
    await expect(page.getByRole("article", { name: "Automated review gate" })).toContainText("must-fix")
    await page.getByRole("button", { name: "Create initial configuration" }).click()
    await expect(page.getByText("Initial configuration draft")).toBeVisible()
    await expect(page.getByText("2 affected files")).toBeVisible()
    await page.getByRole("button", { name: "Review and save" }).click()
    const dialog = page.getByRole("dialog", { name: "Review and save configuration" })
    await expect(dialog.getByText(".dev-rover/config.jsonc", { exact: true }).first()).toBeVisible()
    await expect(dialog.getByText(".gitignore", { exact: true }).first()).toBeVisible()
    await dialog.getByRole("checkbox", { name: /I reviewed the affected files/ }).check()
    await dialog.getByRole("button", { name: "Save changes" }).click()
    await expect(dialog).toHaveCount(0)
    await expect(page.getByText("Doctor findings after the last save")).toBeVisible()
    const configPath = path.join(fixture.projectDir, ".dev-rover/config.jsonc")
    expect(existsSync(configPath)).toBe(true)
    const config = readFileSync(configPath, "utf8")
    expect(config).toContain("// dev-rover configuration of the project, committed")
    expect(config).toContain("\"adapter\": \"local-md\"")
    expect(readFileSync(path.join(fixture.projectDir, ".gitignore"), "utf8")).toBe("node_modules\n.dev-rover/config.local.jsonc\n")
    expect(existsSync(path.join(fixture.projectDir, ".dev-rover/config.local.jsonc"))).toBe(false)
    expect(existsSync(path.join(fixture.xdg, "dev-rover/config.jsonc"))).toBe(false)
    await expect(page.getByText("Project not configured")).toHaveCount(0)
    expect(fixture.consoleErrors).toEqual([])
  } finally {
    await fixture.dispose()
  }
})
