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
  readonly page: Page
  readonly consoleErrors: string[]
  dispose(): Promise<void>
}

function writeFile(dir: string, relative: string, content: string): void {
  const file = path.join(dir, relative)
  mkdirSync(path.dirname(file), { recursive: true })
  writeFileSync(file, content)
}

async function openRepositories(browser: Browser): Promise<Fixture> {
  const serverEntry = path.join(ROOT, "dist", "src", "ui", "server", "index.js")
  if (!existsSync(serverEntry)) throw new Error("run npm run build before test:e2e:web")
  const built = await import(pathToFileURL(serverEntry).href) as BuiltServerModule
  const root = tempDir("dev-rover-e2e-repositories-")
  const xdg = path.join(root, "xdg")
  const home = path.join(root, "home")
  const projectDir = path.join(root, "hub")
  mkdirSync(path.join(projectDir, ".dev-rover"), { recursive: true })
  mkdirSync(path.join(projectDir, "repos"), { recursive: true })
  mkdirSync(path.join(projectDir, "notes"), { recursive: true })
  writeFile(projectDir, ".dev-rover/config.jsonc", [
    "// project header: keep this comment",
    "{",
    "  \"tracker\": { \"adapter\": \"local-md\" },",
    "  \"chat\": { \"language\": \"{env:DEV_ROVER_LANG}\" },",
    "  \"run\": { \"review_gate\": \"all\" },",
    "  \"repos\": { \"discovery\": { \"roots\": [\"repos\"] } }",
    "}",
    "",
  ].join("\n"))
  for (const [name, head, originHead] of [["web", "feature", "trunk"], ["api", "main", null]] as const) {
    const repo = path.join(projectDir, "repos", name)
    mkdirSync(path.join(repo, ".git", "refs", "remotes", "origin"), { recursive: true })
    writeFile(repo, ".git/HEAD", `ref: refs/heads/${head}\n`)
    if (originHead) writeFile(repo, ".git/refs/remotes/origin/HEAD", `ref: refs/remotes/origin/${originHead}\n`)
    writeFile(repo, ".git/config", `[remote "origin"]\n\turl = https://github.com/acme/${name}.git\n`)
  }
  writeFile(projectDir, "repos/web/package.json", JSON.stringify({ scripts: { test: "node --test", lint: "eslint ." } }, null, 2))
  writeFile(projectDir, "repos/web/.dev-rover/repo.jsonc", [
    "// web repository comment",
    "{",
    "  \"checks\": [",
    "    { \"id\": \"test\", \"run\": \"node --test\" },",
    "    { \"id\": \"secret\", \"run\": \"echo {env:DEV_ROVER_SECRET}\" }",
    "  ]",
    "}",
    "",
  ].join("\n"))
  writeFile(projectDir, "repos/api/pom.xml", "<project/>")
  writeFile(projectDir, "repos/api/.dev-rover/repo.jsonc", JSON.stringify({ checks: [{ id: "Bad Id", run: "x" }] }))
  writeFile(projectDir, "notes/readme.md", "not a repository\n")
  writeFile(xdg, "dev-rover/projects.json", JSON.stringify({
    version: 1,
    activeProjectId: "p_hub",
    projects: [{ id: "p_hub", name: "hub", path: projectDir, kind: "hub", metadata: { repositoryCount: 2, maxDepth: 2, hasConfig: true } }],
  }))
  const disposals = new Set<() => void | Promise<void>>()
  const host: UiHost = {
    project: { name: "hub", directory: projectDir },
    version: "e2e-1.0.0",
    assetRoot: path.join(ROOT, "dist", "ui"),
    openBrowser() {},
    registerDisposal(cleanup: () => void | Promise<void>) {
      disposals.add(cleanup)
      return () => disposals.delete(cleanup)
    },
    doctor: { models: () => ["test/model"], skills: () => [] },
  }
  const runtime = new built.UiRuntime(host, {
    env: { XDG_CONFIG_HOME: xdg, DEV_ROVER_LANG: "it", DEV_ROVER_SECRET: "super-secret-value" },
    home,
    registryPath: path.join(xdg, "dev-rover", "projects.json"),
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
  await rail.getByRole("button", { name: "Repos" }).click()
  await expect(page.getByRole("heading", { level: 1, name: "Repos" })).toBeVisible()
  return {
    root,
    projectDir,
    page,
    consoleErrors,
    async dispose() {
      await context.close()
      await runtime.dispose()
    },
  }
}

test("Repositories journey: discovery, checks, hook, hub override, conflict and reload", async ({ browser }) => {
  const fx = await openRepositories(browser)
  try {
    const page = fx.page
    await expect(page.getByRole("button", { name: "Select repository hub" })).toBeVisible()
    await expect(page.getByRole("button", { name: "Select repository web" })).toBeVisible()
    await expect(page.getByRole("button", { name: "Select repository api" })).toContainText("problem")

    await page.getByRole("button", { name: "Select repository web" }).click()
    await expect(page.getByRole("button", { name: "Select repository web" })).toHaveAttribute("aria-pressed", "true")
    await expect(page.getByText("Effective target branch:").first()).toContainText("trunk")
    await expect(page.getByText("Detected: trunk (origin-head)")).toBeVisible()
    await expect(page.getByText("https://github.com/acme/web.git").first()).toBeVisible()
    await expect(page.getByRole("list", { name: "Effective checks" })).toContainText("echo {env:DEV_ROVER_SECRET}")
    await expect(page.getByRole("list", { name: "Effective checks" })).not.toContainText("[redacted]")

    const aliases = page.getByRole("article", { name: "Repository aliases" })
    await aliases.getByLabel("Repository aliases JSON value").fill('{"portal": "web"}')
    await expect(page.getByText("1 pending edit")).toBeVisible()

    await page.getByRole("button", { name: "Add check" }).click()
    const form = page.getByRole("form", { name: "Add check" })
    await form.getByLabel("Check id").fill("custom")
    await form.getByLabel("Check command").fill("echo custom")
    await form.getByRole("button", { name: "Save check" }).click()
    await expect(page.getByRole("list", { name: "Effective checks" })).toContainText("custom")

    const mainBranch = page.getByRole("article", { name: "Main branch" })
    await mainBranch.getByLabel("Main branch value").fill("release")

    await page.getByRole("button", { name: "Edit hub override" }).click()
    await expect(page.getByRole("button", { name: "Edit hub override" })).toHaveAttribute("aria-pressed", "true")
    const hook = page.getByRole("article", { name: "Hook command" })
    await hook.getByLabel("Hook command value").fill("npm ci")
    await expect(page.getByText("Command-influencing changes")).toBeVisible()

    const review = page.getByRole("button", { name: "Review and save" })
    await expect(review).toBeEnabled()
    await review.click()
    const dialog = page.getByRole("dialog", { name: "Review and save configuration" })
    await expect(dialog).toBeVisible()
    await expect(dialog.getByText("Affected files (3)")).toBeVisible()
    await expect(dialog.getByText(".dev-rover/config.jsonc", { exact: true })).toBeVisible()
    await expect(dialog.getByText("repos/web/.dev-rover/repo.jsonc", { exact: true })).toBeVisible()
    await expect(dialog.getByText(".dev-rover/repos/web.jsonc", { exact: true })).toBeVisible()
    await expect(dialog.locator('pre[aria-label="Diff of .dev-rover/config.jsonc"]')).toContainText("portal")
    await expect(dialog.locator('pre[aria-label="Diff of .dev-rover/repos/web.jsonc"]')).toContainText("npm ci")
    await expect(dialog.locator('pre[aria-label="Diff of repos/web/.dev-rover/repo.jsonc"]')).toContainText("release")

    const projectConfig = path.join(fx.projectDir, ".dev-rover", "config.jsonc")
    writeFileSync(projectConfig, `${readFileSync(projectConfig, "utf8")}// external edit during review\n`)

    await dialog.getByRole("checkbox").check()
    await dialog.getByRole("button", { name: "Save changes" }).click()
    await expect(dialog.getByText("Configuration changed on disk", { exact: true })).toBeVisible()
    await expect(page.getByText("4 pending edits")).toBeVisible()
    expect(readFileSync(projectConfig, "utf8")).toContain("// external edit during review")

    await dialog.getByRole("button", { name: "Reload latest files" }).click()
    await expect(page.getByText(/Latest files loaded/)).toBeVisible()
    await expect(page.getByText("4 pending edits")).toBeVisible()
    await dialog.getByRole("checkbox").check()
    await dialog.getByRole("button", { name: "Save changes" }).click()
    await expect(page.getByText("0 pending edits")).toBeVisible()
    await expect(dialog).toBeHidden()

    const savedProject = readFileSync(projectConfig, "utf8")
    expect(savedProject).toContain("// project header: keep this comment")
    expect(savedProject).toContain("// external edit during review")
    expect(savedProject).toContain('"portal": "web"')
    expect(savedProject).toContain('"review_gate": "all"')
    expect(savedProject).toContain('"{env:DEV_ROVER_LANG}"')
    const savedRepo = readFileSync(path.join(fx.projectDir, "repos/web/.dev-rover/repo.jsonc"), "utf8")
    expect(savedRepo).toContain("// web repository comment")
    expect(savedRepo).toContain('"main_branch": "release"')
    expect(savedRepo).toContain('"id": "custom"')
    expect(savedRepo).toContain('"id": "test"')
    expect(savedRepo).toContain('"run": "echo {env:DEV_ROVER_SECRET}"')
    expect(savedRepo).not.toContain("[redacted]")
    const savedHub = readFileSync(path.join(fx.projectDir, ".dev-rover/repos/web.jsonc"), "utf8")
    expect(savedHub).toContain('"run": "npm ci"')

    await expect(page.getByText("Effective target branch:").first()).toContainText("release")
    await expect(page.getByText("repos/web/.dev-rover/repo.jsonc").first()).toBeVisible()
    await expect(page.getByRole("list", { name: "Effective checks" })).toContainText("custom")
    await expect(page.getByText("Effective hook:")).toContainText("npm ci")

    await page.getByRole("button", { name: "Select repository api" }).click()
    const problems = page.getByRole("region", { name: "Repository configuration problems" })
    await expect(problems).toBeVisible()
    const link = problems.getByRole("link", { name: "Go to checks.0.id" })
    await expect(link).toHaveAttribute("href", "#repo-setting-checks")
    await link.click()
    await expect(page.locator("#repo-setting-checks")).toBeFocused()

    await page.getByRole("button", { name: "Switch to dark theme" }).click()
    await expect(page.locator("html")).toHaveAttribute("data-theme", "dark")
    const unexpected = fx.consoleErrors.filter((message) => !message.includes("status of 409") && !message.includes("status of 422"))
    expect(unexpected).toEqual([])
  } finally {
    await fx.dispose()
  }
})
