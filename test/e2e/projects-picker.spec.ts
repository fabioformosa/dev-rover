import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs"
import path from "node:path"
import { pathToFileURL } from "node:url"
import { expect, test, type Browser, type Page } from "@playwright/test"
import type { PickFolderResponse } from "../../src/ui/contracts/index.ts"
import type { FolderPickerPort, UiHost, UiRuntimeOptions } from "../../src/ui/server/index.ts"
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
  readonly runtime: BuiltRuntime
  readonly page: Page
  readonly canonicalHub: string
  readonly registryPath: string
  readonly consoleErrors: string[]
  dispose(): Promise<void>
}

function makeGitRepo(directory: string, withConfig = false): void {
  mkdirSync(path.join(directory, ".git"), { recursive: true })
  if (withConfig) {
    mkdirSync(path.join(directory, ".dev-rover"), { recursive: true })
    writeFileSync(path.join(directory, ".dev-rover", "config.jsonc"), "{}\n")
  }
}

async function startFixture(browser: Browser, buildResults: (pickedHub: string) => PickFolderResponse[]): Promise<Fixture> {
  if (!existsSync(serverEntry)) throw new Error(missingBuildMessage)
  const built = await import(pathToFileURL(serverEntry).href) as BuiltServerModule
  const root = tempDir("dev-rover-e2e-picker-")
  const xdg = path.join(root, "xdg")
  const home = path.join(root, "home")
  const projectDirectory = path.join(root, "current-project")
  mkdirSync(path.join(projectDirectory, ".git"), { recursive: true })
  mkdirSync(home, { recursive: true })
  const pickedHub = path.join(root, "picked-hub")
  mkdirSync(pickedHub, { recursive: true })
  makeGitRepo(path.join(pickedHub, "alpha"))
  makeGitRepo(path.join(pickedHub, "services", "beta"))
  mkdirSync(path.join(pickedHub, ".dev-rover"), { recursive: true })
  writeFileSync(path.join(pickedHub, ".dev-rover", "config.jsonc"), "{}\n")
  const canonicalHub = realpathSync(pickedHub)
  const registryPath = path.join(xdg, "dev-rover", "projects.json")
  const queue = buildResults(pickedHub)
  const folderPicker: FolderPickerPort = {
    async pick() {
      return queue.shift() ?? { status: "cancelled" }
    },
    async dispose() {},
  }
  const disposals = new Set<() => void | Promise<void>>()
  const host: UiHost = {
    project: { name: "e2e-picker", directory: projectDirectory },
    version: "e2e-1.0.0",
    assetRoot: uiAssetRoot,
    openBrowser() {},
    registerDisposal(cleanup) {
      disposals.add(cleanup)
      return () => disposals.delete(cleanup)
    },
  }
  const runtime = new built.UiRuntime(host, {
    env: { XDG_CONFIG_HOME: xdg },
    home,
    registryPath,
    folderPicker,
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
  await expect(page.getByRole("heading", { level: 1, name: "Projects" })).toBeVisible()
  return {
    runtime,
    page,
    canonicalHub,
    registryPath,
    consoleErrors,
    async dispose() {
      await context.close()
      await runtime.dispose()
    },
  }
}

test("native picker journey: inspect, confirm add, already-listed feedback and cancel with no writes", async ({ browser }) => {
  const fixture = await startFixture(browser, (pickedHub) => [
    { status: "selected", path: pickedHub },
    { status: "selected", path: pickedHub },
    { status: "cancelled" },
  ])
  try {
    const { page, canonicalHub, registryPath, consoleErrors } = fixture
    await expect(page.getByRole("heading", { level: 2, name: "Add your first project" })).toBeVisible()
    await page.getByRole("button", { name: "Choose a folder." }).click()
    const dialog = page.getByRole("dialog", { name: "Add a project" })
    await expect(dialog).toBeVisible()
    await expect(dialog.getByRole("list", { name: "Folders" })).toHaveCount(0)
    await expect(dialog.getByRole("heading", { name: "Git folders here" })).toHaveCount(0)

    await dialog.getByRole("button", { name: "Choose folder" }).click()
    await expect(dialog.getByText(canonicalHub, { exact: true })).toBeVisible()
    await expect(dialog.getByText("Hub · 2 repositories")).toBeVisible()
    await expect(dialog.getByText("Max depth")).toBeVisible()
    await expect(dialog.getByText("Present")).toBeVisible()
    expect(!existsSync(registryPath) || !readFileSync(registryPath, "utf8").includes("picked-hub")).toBe(true)

    await dialog.getByRole("button", { name: "Add project" }).click()
    await expect(page.getByRole("dialog", { name: "Add a project" })).toHaveCount(0)
    await expect(page.getByText("Project added.").first()).toBeVisible()
    await expect(page.locator(".prow").filter({ hasText: canonicalHub })).toHaveCount(1)
    await expect(page.locator(".prow").filter({ hasText: canonicalHub })).toBeVisible()
    const stored = JSON.parse(readFileSync(registryPath, "utf8")) as { activeProjectId: string; projects: Array<{ path: string }> }
    expect(stored.projects).toHaveLength(1)
    expect(stored.projects[0]!.path).toBe(canonicalHub)
    expect(stored.activeProjectId.length).toBeGreaterThan(0)

    await page.getByRole("button", { name: "+ Add project" }).click()
    const second = page.getByRole("dialog", { name: "Add a project" })
    await second.getByRole("button", { name: "Choose folder" }).click()
    await expect(second.getByText(canonicalHub, { exact: true })).toBeVisible()
    await second.getByRole("button", { name: "Add project" }).click()
    await expect(second).toHaveCount(0)
    await expect(page.getByText("Already in the list — switched to it.").first()).toBeVisible()
    const storedAgain = JSON.parse(readFileSync(registryPath, "utf8")) as { projects: Array<{ path: string }> }
    expect(storedAgain.projects).toHaveLength(1)

    await page.getByRole("button", { name: "+ Add project" }).click()
    const third = page.getByRole("dialog", { name: "Add a project" })
    await third.getByRole("button", { name: "Choose folder" }).click()
    await expect(third.getByRole("alert")).toHaveCount(0)
    await expect(third.getByRole("button", { name: "Add project" })).toHaveCount(0)
    await third.getByRole("button", { name: "Cancel" }).click()
    await expect(third).toHaveCount(0)
    expect(JSON.parse(readFileSync(registryPath, "utf8")).projects).toHaveLength(1)
    expect(consoleErrors).toEqual([])
  } finally {
    await fixture.dispose()
  }
})
