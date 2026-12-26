import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import path from "node:path"
import { pathToFileURL } from "node:url"
import { expect, test, type Browser, type Page } from "@playwright/test"
import type { UiHost, UiRuntimeOptions } from "../../src/ui/server/index.ts"
import { tempDir } from "../support/temp.ts"
import { missingBuildMessage, serverEntry, uiAssetRoot } from "./support.ts"

interface BuiltRuntime {
  open(): Promise<{ url: string; port: number }>
  dispose(): Promise<void>
}

interface BuiltServerModule {
  UiRuntime: new (host: UiHost, options?: UiRuntimeOptions) => BuiltRuntime
}

interface Fixture {
  readonly projectDir: string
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

const VALID_TEMPLATE = [
  "Whole item guidance.",
  "",
  "## Summary",
  "Summary guidance.",
  "",
  "## Acceptance criteria",
  "<!-- dev-rover: acceptance-criteria -->",
  "Acceptance guidance.",
  "",
  "## Route",
  "<!-- dev-rover: optional, route -->",
  "Route guidance.",
  "",
].join("\n")

const CONFIG = `// work items project
{
  "tracker": { "adapter": "local-md" },
  "plan": { "templates": { "*": "builtin:work-item" } },
  "run": { "review_gate": "all" }
}
`

async function openFixture(browser: Browser, setup: (projectDir: string, root: string) => void): Promise<Fixture> {
  if (!existsSync(serverEntry)) throw new Error(missingBuildMessage)
  const built = await import(pathToFileURL(serverEntry).href) as BuiltServerModule
  const root = tempDir("dev-rover-e2e-work-items-")
  const xdg = path.join(root, "xdg")
  const home = path.join(root, "home")
  const projectDir = path.join(root, "project")
  mkdirSync(path.join(projectDir, ".git"), { recursive: true })
  setup(projectDir, root)
  writeFile(xdg, "dev-rover/projects.json", JSON.stringify({
    version: 1,
    activeProjectId: "p_project",
    projects: [{
      id: "p_project",
      name: "project",
      path: projectDir,
      kind: "single",
      metadata: { repositoryCount: 1, maxDepth: 0, hasConfig: true },
    }],
  }))
  const disposals = new Set<() => void | Promise<void>>()
  const host: UiHost = {
    project: { name: "project", directory: projectDir },
    version: "e2e-1.0.0",
    assetRoot: uiAssetRoot,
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
    registryPath: path.join(xdg, "dev-rover/projects.json"),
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
  await rail.getByRole("button", { name: "Work items" }).click()
  await expect(page.getByRole("heading", { level: 1, name: "Work items" })).toBeVisible()
  await expect(page.getByRole("tab", { name: "Lifecycle" })).toBeVisible()
  return {
    projectDir,
    runtime,
    page,
    consoleErrors,
    async dispose() {
      await context.close()
      await runtime.dispose()
    },
  }
}

test("work items journey: lifecycle validation, template preview, assignment, override, review, external-edit conflict and confirmed save", async ({ browser }) => {
  const fixture = await openFixture(browser, (projectDir) => {
    writeFile(projectDir, ".dev-rover/config.jsonc", CONFIG)
    writeFile(projectDir, ".dev-rover/templates/existing.md", VALID_TEMPLATE)
    writeFile(projectDir, ".dev-rover/other-notes.md", VALID_TEMPLATE)
  })
  const { page, projectDir } = fixture
  try {
    // Lifecycle: six mappings, free-text suggestions, note, derived steps and validation.
    for (const label of ["Draft", "Ready", "In progress", "In review", "Done", "Blocked"]) {
      await expect(page.getByRole("article", { name: `${label} state mapping` })).toBeVisible()
    }
    await expect(page.getByLabel("Draft tracker state")).toHaveAttribute("list", "tracker-state-suggestions")
    await expect(page.getByText(/cannot enumerate the tracker's available statuses/i)).toBeVisible()
    await expect(page.getByRole("article", { name: "explored derived step" })).toBeVisible()
    await expect(page.getByRole("article", { name: "planned derived step" })).toBeVisible()
    await page.getByLabel("Plan target state").selectOption("blocked")
    await expect(page.getByText(/Validation failed: save is blocked/)).toBeVisible()
    await expect(page.getByText(/not one of tracker\.entry_states/).first()).toBeVisible()
    await expect(page.getByRole("button", { name: "Review and save" })).toBeDisabled()
    await page.getByLabel("Plan target state").selectOption("ready")
    await expect(page.getByText(/Validation failed: save is blocked/)).toBeHidden()
    await page.getByLabel("Draft tracker state").fill("Backlog")
    await expect(page.getByText(/Configured tracker\.states suggestions: Backlog/)).toBeVisible()
    expect(readFileSync(path.join(projectDir, ".dev-rover/config.jsonc"), "utf8")).toBe(CONFIG)

    // Templates: built-ins read-only, project files including outside templates/.
    await page.getByRole("tab", { name: "Templates" }).click()
    await expect(page.getByRole("heading", { name: "Shipped built-in templates" })).toBeVisible()
    await expect(page.getByRole("button", { name: /^Override builtin:/ })).toHaveCount(8)
    const sidebar = page.getByRole("complementary", { name: "Template inventory" })
    await expect(sidebar.getByText(".dev-rover/templates/existing.md")).toBeVisible()
    await expect(sidebar.getByText(".dev-rover/other-notes.md")).toBeVisible()

    // Unsafe and colliding names are rejected; story is created in the draft only.
    await page.getByLabel("New template name").fill("../escape")
    await page.getByRole("button", { name: "Create template" }).click()
    await expect(page.getByText(/safe lowercase slug/)).toBeVisible()
    await page.getByLabel("New template name").fill("existing")
    await page.getByRole("button", { name: "Create template" }).click()
    await expect(page.getByText(/already exists at \.dev-rover\/templates\/existing\.md/)).toBeVisible()
    await page.getByLabel("New template name").fill("story")
    await page.getByRole("button", { name: "Create template" }).click()
    await expect(page.getByText(/Draft targets \.dev-rover\/templates\/story\.md/)).toBeVisible()
    expect(existsSync(path.join(projectDir, ".dev-rover/templates/story.md"))).toBe(false)

    // Live preview blocks invalid Markdown and acceptance-criteria mistakes.
    const editor = page.getByLabel("Template Markdown for templates/story.md")
    await editor.fill("no heading here")
    await expect(page.getByText(/templates\/story\.md: has no sections/).first()).toBeVisible()
    await expect(page.getByRole("button", { name: "Review and save" })).toBeDisabled()
    await editor.fill("Preamble.\n\n## Summary\nOnly summary.\n")
    await expect(page.getByText(/acceptance-criteria/).first()).toBeVisible()
    await expect(page.getByRole("button", { name: "Review and save" })).toBeDisabled()
    await editor.fill(VALID_TEMPLATE)
    await expect(page.getByText("Whole item guidance.")).toBeVisible()
    await expect(page.getByRole("heading", { level: 4, name: "Acceptance criteria" })).toBeVisible()
    await expect(page.getByText("acceptance-criteria", { exact: true })).toBeVisible()

    // Assign story, then override builtin:work-item and verify the draft diff re-points keys.
    await page.getByLabel("New work item type").fill("story")
    await page.getByLabel("Template for new type").selectOption("templates/story.md")
    await page.getByRole("button", { name: "Add type assignment" }).click()
    await expect(page.getByLabel("Plan template for story")).toHaveValue("templates/story.md")
    await page.getByRole("button", { name: "Override builtin:work-item", exact: true }).click()
    await expect(page.getByLabel("Plan template for *")).toHaveValue("templates/work-item.md")
    await expect(page.getByRole("button", { name: "Review and save" })).toBeEnabled()

    await page.getByRole("button", { name: "Review and save" }).click()
    const dialog = page.getByRole("dialog", { name: "Review and save configuration" })
    await expect(dialog).toBeVisible()
    await expect(dialog.getByLabel("Diff of .dev-rover/config.jsonc")).toContainText(/templates\/story\.md/)
    await expect(dialog.getByLabel("Diff of .dev-rover/config.jsonc")).toContainText(/templates\/work-item\.md/)
    await expect(dialog.getByLabel("Changes to .dev-rover/templates/story.md")).toContainText(/new: [0-9a-f]{64}/)
    await expect(dialog.getByLabel("Changes to .dev-rover/templates/work-item.md")).toContainText("create")

    // External edit while review is open yields 409 naming story.md; draft preserved; reload and confirm.
    const storyPath = path.join(projectDir, ".dev-rover/templates/story.md")
    writeFileSync(storyPath, `${VALID_TEMPLATE}\nExternal edit.\n`)
    await dialog.getByRole("checkbox", { name: /I reviewed the affected files/ }).check()
    await dialog.getByRole("button", { name: "Save changes" }).click()
    await expect(dialog.getByText("Configuration changed on disk")).toBeVisible()
    await expect(dialog.getByText(".dev-rover/templates/story.md").first()).toBeVisible()
    expect(readFileSync(storyPath, "utf8")).toContain("External edit.")
    expect(readFileSync(path.join(projectDir, ".dev-rover/config.jsonc"), "utf8")).toBe(CONFIG)

    await dialog.getByRole("button", { name: "Reload latest files" }).click()
    await expect(dialog.getByRole("checkbox", { name: /I reviewed the affected files/ })).toBeEnabled()
    await expect(dialog.getByRole("checkbox", { name: /I reviewed the affected files/ })).not.toBeChecked()
    await dialog.getByRole("checkbox", { name: /I reviewed the affected files/ }).check()
    await dialog.getByRole("button", { name: "Save changes" }).click()
    await expect(dialog).toBeHidden()
    await expect(page.getByText("Doctor findings after the last save")).toBeVisible()

    const savedConfig = readFileSync(path.join(projectDir, ".dev-rover/config.jsonc"), "utf8")
    expect(savedConfig).toContain("// work items project")
    expect(savedConfig).toContain('"story": "templates/story.md"')
    expect(savedConfig).toContain('"*": "templates/work-item.md"')
    expect(readFileSync(storyPath, "utf8")).toBe(VALID_TEMPLATE)
    expect(readFileSync(path.join(projectDir, ".dev-rover/templates/work-item.md"), "utf8")).toContain("<!-- dev-rover: acceptance-criteria -->")
    expect(readFileSync(path.join(projectDir, ".dev-rover/templates/existing.md"), "utf8")).toBe(VALID_TEMPLATE)
    expect(fixture.consoleErrors.filter((message) => !/status of (400|409)/.test(message))).toEqual([])
  } finally {
    await fixture.dispose()
  }
})
