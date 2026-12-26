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
  readonly page: Page
  readonly consoleErrors: string[]
  dispose(): Promise<void>
}

function writeFile(dir: string, relative: string, content: string): void {
  const file = path.join(dir, relative)
  mkdirSync(path.dirname(file), { recursive: true })
  writeFileSync(file, content)
}

async function openWorkflow(browser: Browser, setup: (projectDir: string) => void, config: boolean): Promise<Fixture> {
  if (!existsSync(serverEntry)) throw new Error(missingBuildMessage)
  const built = await import(pathToFileURL(serverEntry).href) as BuiltServerModule
  const root = tempDir("dev-rover-e2e-workflow-")
  const xdg = path.join(root, "xdg")
  const home = path.join(root, "home")
  const projectDir = path.join(root, "project")
  mkdirSync(projectDir, { recursive: true })
  mkdirSync(path.join(projectDir, ".git"), { recursive: true })
  setup(projectDir)
  const registryPath = path.join(xdg, "dev-rover", "projects.json")
  writeFile(xdg, "dev-rover/projects.json", JSON.stringify({
    version: 1,
    activeProjectId: "p_project",
    projects: [{
      id: "p_project",
      name: "project",
      path: projectDir,
      kind: "single",
      metadata: { repositoryCount: 1, maxDepth: 0, hasConfig: config },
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
  await page.getByRole("navigation", { name: "Main navigation" }).getByRole("button", { name: "Workflow" }).click()
  await expect(page.getByRole("heading", { level: 1, name: "Workflow" })).toBeVisible()
  return {
    projectDir,
    page,
    consoleErrors,
    async dispose() {
      await context.close()
      await runtime.dispose()
    },
  }
}

const CONFIG = `${JSON.stringify({ tracker: { adapter: "local-md" } }, null, 2)}\n`

/**
 * Holds the first workflow preview responses so a creation banner assertion cannot race the
 * debounced preview request. Returning the release function resumes previews normally.
 */
function holdWorkflowPreview(page: Page): () => void {
  let release: () => void = () => {}
  const gate = new Promise<void>((resolve) => {
    release = resolve
  })
  void page.route("**/workflow/preview", async (route) => {
    await gate
    await route.continue()
  })
  return release
}

test("workflow view edits the real draft live, updates from All settings, moves the checkpoint by keyboard and has no console errors", async ({ browser }) => {
  const fixture = await openWorkflow(browser, (projectDir) => {
    writeFile(projectDir, ".dev-rover/config.jsonc", CONFIG)
  }, true)
  const { page } = fixture
  try {
    const tabs = page.getByRole("tablist", { name: "Workflows" })
    await expect(tabs.getByRole("tab")).toHaveCount(5)
    for (const label of ["Run", "PR review", "Plan", "Capture", "Explore"]) {
      await expect(tabs.getByRole("tab", { name: new RegExp(label) })).toBeVisible()
    }
    await expect(page.getByRole("heading", { name: "Human checkpoint" })).toBeVisible()
    await expect(page.getByRole("button", { name: /^Develop\. Budget 3 turns/ })).toBeVisible()

    await page.getByRole("button", { name: /^Develop\. Budget 3 turns/ }).click()
    const turns = page.getByLabel("Max development turns value")
    await turns.fill("7")
    await expect(page.getByRole("button", { name: /^Develop\. Budget 7 turns/ })).toBeVisible()
    await expect(page.getByText("1 pending edit")).toBeVisible()
    expect(readFileSync(path.join(fixture.projectDir, ".dev-rover/config.jsonc"), "utf8")).toBe(CONFIG)

    await page.getByRole("button", { name: "Undo" }).click()
    await expect(page.getByRole("button", { name: /^Develop\. Budget 3 turns/ })).toBeVisible()
    await page.getByRole("button", { name: "Redo" }).click()
    await expect(page.getByRole("button", { name: /^Develop\. Budget 7 turns/ })).toBeVisible()

    const nav = page.getByRole("navigation", { name: "Main navigation" })
    await nav.getByRole("button", { name: "All settings" }).click()
    await expect(page.getByRole("article", { name: "Max development turns" })).toBeVisible()
    await page.getByLabel("Max development turns value").fill("9")
    await nav.getByRole("button", { name: "Workflow" }).click()
    await expect(page.getByRole("button", { name: /^Develop\. Budget 9 turns/ })).toBeVisible()

    const review = page.getByRole("button", { name: "Review and save" })
    await expect(review).toBeEnabled()
    await review.click()
    const dialog = page.getByRole("dialog", { name: "Review and save configuration" })
    await expect(dialog.getByLabel("Diff of .dev-rover/config.jsonc")).toContainText(/max_dev_turns/)
    await expect(dialog.getByLabel("Diff of .dev-rover/config.jsonc")).not.toContainText(/invented/)
    await dialog.getByRole("button", { name: "Cancel" }).click()
    expect(readFileSync(path.join(fixture.projectDir, ".dev-rover/config.jsonc"), "utf8")).toBe(CONFIG)

    const checkpoint = page.getByRole("region", { name: "Human checkpoint" })
    await checkpoint.getByRole("button", { name: "Remove human checkpoint" }).click()
    await expect(checkpoint.getByText(/multi-leg routes still stop at before-merge/)).toBeVisible()
    const beforeMergeSlot = page.locator('[data-slot="before-merge"]')
    await beforeMergeSlot.getByRole("button", { name: "Move checkpoint to Before merge" }).click()
    await expect(checkpoint.getByText("run.human_review_point: before-merge")).toBeVisible()

    await tabs.getByRole("tab", { name: /Run/ }).focus()
    await page.keyboard.press("ArrowRight")
    await expect(tabs.getByRole("tab", { name: /PR review/ })).toBeFocused()
    await expect(tabs.getByRole("tab", { name: /PR review/ })).toHaveAttribute("aria-selected", "true")
    await page.keyboard.press("Home")
    await expect(tabs.getByRole("tab", { name: /Run/ })).toHaveAttribute("aria-selected", "true")

    await expect(page.getByRole("group", { name: "Where values come from" }).getByRole("button", { name: /Explicit/ })).toBeVisible()
    await expect(page.getByRole("heading", { name: "Unavailable controls in this slice" })).toBeVisible()
    expect(fixture.consoleErrors).toEqual([])
  } finally {
    await fixture.dispose()
  }
})

test("unconfigured project previews and saves the pull-request creation shape with its real key edits", async ({ browser }) => {
  const fixture = await openWorkflow(browser, () => {}, false)
  const { page } = fixture
  const previewBodies: Array<Record<string, unknown>> = []
  page.on("request", (request) => {
    if (request.method() === "POST" && request.url().includes("/workflow/preview")) {
      previewBodies.push(request.postDataJSON() as Record<string, unknown>)
    }
  })
  try {
    const shapes = page.getByRole("list", { name: "Creation shapes" })
    const releasePreview = holdWorkflowPreview(page)
    await shapes.getByRole("button", { name: "Choose Pull request" }).click()
    try {
      await expect(page.getByText("Creation draft: Pull request")).toBeVisible()
    } finally {
      releasePreview()
    }
    await expect.poll(() => previewBodies.some((body) => body.creationShape === "pull-request")).toBe(true)
    const shapePreview = previewBodies.find((body) => body.creationShape === "pull-request")!
    expect(shapePreview.createInitial).toBe(true)
    expect(shapePreview.edits).toEqual(expect.arrayContaining([
      { kind: "set", layer: "project", path: "vcs.merge.mode", value: "pull-request" },
      { kind: "set", layer: "project", path: "vcs.push_branch", value: true },
      { kind: "set", layer: "project", path: "forge.adapter", value: "github" },
    ]))

    const review = page.getByRole("button", { name: "Review and save" })
    await expect(review).toBeEnabled()
    await review.click()
    const dialog = page.getByRole("dialog", { name: "Review and save configuration" })
    await dialog.getByRole("checkbox", { name: /I reviewed the affected files/ }).check()
    await dialog.getByRole("button", { name: "Save changes" }).click()
    await expect(page.getByText(/Configuration saved/).first()).toBeVisible()
    const configFile = path.join(fixture.projectDir, ".dev-rover/config.jsonc")
    const saved = JSON.parse(readFileSync(configFile, "utf8")) as Record<string, unknown>
    expect(Object.keys(saved).sort((left, right) => left.localeCompare(right))).toEqual(["$schema", "forge", "tracker", "vcs"])
    expect((saved.forge as { adapter: string }).adapter).toBe("github")
    expect((saved.vcs as { merge: { mode: string }; push_branch: boolean }).merge.mode).toBe("pull-request")
    expect((saved.vcs as { push_branch: boolean }).push_branch).toBe(true)
    expect((saved.tracker as { adapter: string }).adapter).toBe("local-md")
    expect("run" in saved).toBe(false)
    expect(fixture.consoleErrors).toEqual([])
  } finally {
    await fixture.dispose()
  }
})

test("completing a blank creation draft from All settings keeps only $schema and tracker.adapter", async ({ browser }) => {
  const fixture = await openWorkflow(browser, () => {}, false)
  const { page } = fixture
  try {
    const shapes = page.getByRole("list", { name: "Creation shapes" })
    const releasePreview = holdWorkflowPreview(page)
    await shapes.getByRole("button", { name: "Choose Blank workflow" }).click()
    try {
      await expect(page.getByText("Creation draft: Blank workflow")).toBeVisible()
    } finally {
      releasePreview()
    }

    const nav = page.getByRole("navigation", { name: "Main navigation" })
    await nav.getByRole("button", { name: "All settings" }).click()
    await expect(page.getByRole("alert").filter({ hasText: "Validation failed: save is blocked" })).toContainText("tracker.adapter")
    const review = page.getByRole("button", { name: "Review and save" })
    await expect(review).toBeDisabled()

    await page.getByLabel("Tracker adapter value").fill("local-md")
    await expect(review).toBeEnabled()
    await review.click()
    const dialog = page.getByRole("dialog", { name: "Review and save configuration" })
    await dialog.getByRole("checkbox", { name: /I reviewed the affected files/ }).check()
    await dialog.getByRole("button", { name: "Save changes" }).click()
    await expect(page.getByRole("heading", { name: "Doctor findings after the last save" })).toBeVisible()
    await expect(page.getByRole("button", { name: "Review and save" })).toBeDisabled()

    const configFile = path.join(fixture.projectDir, ".dev-rover/config.jsonc")
    const saved = JSON.parse(readFileSync(configFile, "utf8")) as Record<string, unknown>
    expect(Object.keys(saved).sort((left, right) => left.localeCompare(right))).toEqual(["$schema", "tracker"])
    expect(Object.keys(saved.tracker as object)).toEqual(["adapter"])
    expect((saved.tracker as { adapter: string }).adapter).toBe("local-md")
    expect("run" in saved).toBe(false)
    expect(fixture.consoleErrors).toEqual([])
  } finally {
    await fixture.dispose()
  }
})

test("unconfigured project creates a blank workflow: blocked until tracker.adapter is set, saved through preview/save and reloaded with inherited defaults", async ({ browser }) => {
  const fixture = await openWorkflow(browser, () => {}, false)
  const { page } = fixture
  try {
    await expect(page.getByRole("heading", { name: "Create a workflow" })).toBeVisible()
    const shapes = page.getByRole("list", { name: "Creation shapes" })
    await expect(shapes.getByRole("button")).toHaveCount(5)
    await expect(shapes).toContainText("Set tracker.adapter before this configuration can validate and be saved.")
    const releasePreview = holdWorkflowPreview(page)
    await shapes.getByRole("button", { name: "Choose Blank workflow" }).click()
    try {
      await expect(page.getByText("Creation draft: Blank workflow")).toBeVisible()
    } finally {
      releasePreview()
    }
    await expect(page.getByRole("alert").filter({ hasText: "Validation failed: save is blocked" })).toContainText("tracker.adapter")
    const review = page.getByRole("button", { name: "Review and save" })
    await expect(review).toBeDisabled()

    await page.getByLabel("Tracker adapter").fill("local-md")
    await expect(review).toBeEnabled()
    await review.click()
    const dialog = page.getByRole("dialog", { name: "Review and save configuration" })
    await dialog.getByRole("checkbox", { name: /I reviewed the affected files/ }).check()
    await dialog.getByRole("button", { name: "Save changes" }).click()
    await expect(page.getByText(/Configuration saved/).first()).toBeVisible()
    const configFile = path.join(fixture.projectDir, ".dev-rover/config.jsonc")
    const saved = JSON.parse(readFileSync(configFile, "utf8")) as Record<string, unknown>
    expect(Object.keys(saved).sort((left, right) => left.localeCompare(right))).toEqual(["$schema", "tracker"])
    expect(Object.keys(saved.tracker as object)).toEqual(["adapter"])
    expect("run" in saved).toBe(false)

    await page.reload()
    await expect(page.getByText("Server ve2e-1.0.0", { exact: true })).toBeVisible()
    await page.getByRole("navigation", { name: "Main navigation" }).getByRole("button", { name: "Workflow" }).click()
    await expect(page.getByRole("button", { name: /^Develop\. Budget 3 turns/ })).toBeVisible()
    expect(fixture.consoleErrors).toEqual([])
  } finally {
    await fixture.dispose()
  }
})
