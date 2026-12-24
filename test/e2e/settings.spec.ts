import { existsSync, mkdirSync, writeFileSync } from "node:fs"
import path from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import { expect, test, type Browser } from "@playwright/test"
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

interface RunningFixture {
  readonly runtime: BuiltRuntime
  readonly url: string
}

function writeFile(dir: string, relative: string, content: unknown): void {
  const file = path.join(dir, relative)
  mkdirSync(path.dirname(file), { recursive: true })
  writeFileSync(file, typeof content === "string" ? content : JSON.stringify(content))
}

async function startFixture(browser: Browser): Promise<{ fixture: RunningFixture; consoleErrors: string[]; page: import("@playwright/test").Page }> {
  const serverEntry = path.join(ROOT, "dist", "src", "ui", "server", "index.js")
  if (!existsSync(serverEntry)) throw new Error("run npm run build before test:e2e:web")
  const built = await import(pathToFileURL(serverEntry).href) as BuiltServerModule
  const root = tempDir("dev-rover-e2e-settings-")
  const xdg = path.join(root, "xdg")
  const home = path.join(root, "home")
  const hub = path.join(root, "hub")
  const plain = path.join(root, "plain")
  for (const repo of ["alpha", "beta"]) mkdirSync(path.join(hub, "repos", repo, ".git"), { recursive: true })
  mkdirSync(path.join(plain, ".git"), { recursive: true })
  writeFile(hub, ".dev-rover/config.jsonc", {
    tracker: { adapter: "local-md", options: { dir: "tasks" } },
    run: { max_dev_turns: 3, review_gate: "all" },
  })
  writeFile(hub, ".dev-rover/config.local.jsonc", { run: { max_dev_turns: 5 } })
  writeFile(hub, ".dev-rover/repos/alpha.jsonc", { vcs: { push_branch: false } })
  writeFile(path.join(hub, "repos", "alpha"), ".dev-rover/repo.jsonc", {
    vcs: { main_branch: "trunk" },
    checks: [{ id: "unit", run: "npm test" }],
  })
  const registryPath = path.join(xdg, "dev-rover", "projects.json")
  writeFile(xdg, "dev-rover/projects.json", {
    version: 1,
    activeProjectId: "p_hub",
    projects: [
      { id: "p_hub", name: "hub", path: hub, kind: "hub", metadata: { repositoryCount: 2, maxDepth: 2, hasConfig: true } },
      { id: "p_plain", name: "plain", path: plain, kind: "single", metadata: { repositoryCount: 1, maxDepth: 0, hasConfig: false } },
    ],
  })
  const disposals = new Set<() => void | Promise<void>>()
  const host: UiHost = {
    project: { name: "hub", directory: hub },
    version: "e2e-1.0.0",
    assetRoot: path.join(ROOT, "dist", "ui"),
    openBrowser() {},
    registerDisposal(cleanup: () => void | Promise<void>) {
      disposals.add(cleanup)
      return () => disposals.delete(cleanup)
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
  return { fixture: { runtime, url: opened.url }, consoleErrors, page }
}

test("All settings journey: layer tabs, hub repository selection and an unconfigured project", async ({ browser }) => {
  const { fixture, consoleErrors, page } = await startFixture(browser)
  try {
    const rail = page.getByRole("navigation", { name: "Main navigation" })
    await rail.getByRole("button", { name: "All settings" }).click()
    await expect(page.getByRole("heading", { level: 1, name: "All settings" })).toBeVisible()
    await expect(page.getByRole("note").first()).toContainText("Editing the project configuration")
    for (const label of ["Global", "Project", "Local", "Repo"]) {
      await expect(page.getByRole("tab", { name: label })).toBeVisible()
    }
    await expect(page.getByRole("tab", { name: "Project" })).toHaveAttribute("aria-selected", "true")

    const turns = page.getByRole("article", { name: "Max development turns" })
    await expect(turns).toBeVisible()
    await expect(turns).toContainText("5")
    await expect(turns).toContainText(".dev-rover/config.local.jsonc")
    await expect(turns).toContainText("Overridden by .dev-rover/config.local.jsonc")
    await page.getByRole("button", { name: /Max development turns/ }).click()
    await expect(turns).toContainText("Provenance")
    await expect(turns).toContainText("Higher-priority layers override lower ones")
    await expect(turns).toContainText("Explicitly configured")

    await page.getByRole("tab", { name: "Global" }).click()
    await expect(turns).toBeVisible()
    await expect(turns).not.toContainText("Set in this layer")
    await page.getByRole("tab", { name: "Local" }).click()
    await expect(turns).toContainText("Set in this layer")
    await expect(page.getByRole("article", { name: "Automated review gate" })).toBeVisible()
    await expect(page.getByRole("note")).toContainText("Read-only view")
    await expect(page.getByRole("button", { name: "Review and save" })).toBeDisabled()
    await expect(page.getByLabel("Max development turns value")).toHaveCount(0)

    await page.getByRole("tab", { name: "Repo" }).click()
    await expect(page.getByText("Repository required")).toBeVisible()
    const repositorySelect = page.getByLabel("Repository", { exact: true })
    await expect(repositorySelect).toHaveValue("")
    await repositorySelect.selectOption("alpha")
    await expect(page.getByText("Selected repository: alpha")).toBeVisible()
    await expect(page.getByRole("tab", { name: "Repo" })).toHaveAttribute("aria-selected", "true")
    await expect(page.getByRole("article", { name: "Main branch", exact: true })).toContainText("trunk")
    await expect(page.getByRole("article", { name: "Checks", exact: true })).toBeVisible()

    await rail.getByRole("button", { name: "Projects" }).click()
    const plainRow = page.locator(".prow-open").filter({ hasText: "plain" })
    await plainRow.click()
    await expect(plainRow).toHaveAttribute("aria-current", "true")
    await rail.getByRole("button", { name: "All settings" }).click()
    await expect(page.getByText("Project not configured")).toBeVisible()
    await expect(page.getByText(/no \.dev-rover\/config\.jsonc yet/)).toBeVisible()
    const gate = page.getByRole("article", { name: "Automated review gate" })
    await expect(gate).toContainText("must-fix")
    await expect(gate).toContainText("default")
    expect(consoleErrors).toEqual([])
  } finally {
    await fixture.runtime.dispose()
  }
})
