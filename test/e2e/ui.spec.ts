import { existsSync } from "node:fs"
import { pathToFileURL } from "node:url"
import { expect, test, type Page } from "@playwright/test"
import type { UiHost } from "../../src/ui/server/index.ts"
import { tempDir } from "../support/temp.ts"
import { missingBuildMessage, serverEntry, uiAssetRoot } from "./support.ts"

interface BuiltRuntime {
  open(): Promise<{ url: string; port: number }>
  dispose(): Promise<void>
}

interface BuiltServerModule {
  UiRuntime: new (host: UiHost) => BuiltRuntime
}

interface BuiltHost extends UiHost {
  readonly browserUrls: string[]
  hostDispose(): Promise<void>
}

interface UiFixture {
  readonly runtime: BuiltRuntime
  readonly projectDirectory: string
  dispose(): Promise<void>
}

async function startUiFixture(): Promise<UiFixture> {
  if (!existsSync(serverEntry)) throw new Error(missingBuildMessage)
  const built = await import(pathToFileURL(serverEntry).href) as BuiltServerModule
  const projectDirectory = tempDir("dev-rover-e2e-project-")
  const disposals = new Set<() => void | Promise<void>>()
  const host: BuiltHost = {
    project: { name: "e2e-project", directory: projectDirectory },
    version: "e2e-1.0.0",
    assetRoot: uiAssetRoot,
    browserUrls: [],
    openBrowser(url: string) {
      host.browserUrls.push(url)
    },
    registerDisposal(cleanup: () => void | Promise<void>) {
      disposals.add(cleanup)
      return () => disposals.delete(cleanup)
    },
    async hostDispose() {
      for (const cleanup of [...disposals]) {
        disposals.delete(cleanup)
        await cleanup()
      }
    },
  }
  const runtime = new built.UiRuntime(host)
  return {
    runtime,
    projectDirectory,
    async dispose() {
      await runtime.dispose()
      await host.hostDispose()
    },
  }
}

function tokenOf(url: string): string {
  const parsed = new URL(url)
  return parsed.hash.replace(/^#token=/, "")
}

async function waitForShell(page: Page): Promise<void> {
  await expect(page.getByText("e2e-project", { exact: true })).toBeVisible()
  await expect(page.getByRole("heading", { level: 1, name: "Projects" })).toBeVisible()
}

test("smoke journey: launch, auth, reload, status, navigation, keyboard, theme and external links", async ({ browser }) => {
  const fixture = await startUiFixture()
  const { runtime, projectDirectory } = fixture
  const opened = await runtime.open()
  const token = tokenOf(opened.url)
  const port = opened.port
  const origin = `http://127.0.0.1:${port}`
  const context = await browser.newContext({ colorScheme: "light" })
  try {
    await context.route("https://github.com/**", (route) => route.fulfill({ status: 200, contentType: "text/html", body: "<html><body>external</body></html>" }))
    const page = await context.newPage()
    const consoleErrors: string[] = []
    page.on("console", (message) => {
      if (message.type() === "error") consoleErrors.push(message.text())
    })
    page.on("pageerror", (error) => consoleErrors.push(error.message))

    await page.goto(opened.url)
    await waitForShell(page)

    const current = new URL(page.url())
    expect(current.hash).toBe("")
    expect(page.url()).not.toContain(token)
    expect(page.url()).not.toContain("token=")

    const cookies = await context.cookies(origin)
    const sessionCookie = cookies.find((cookie) => cookie.name === "dev_rover_ui_session")
    expect(sessionCookie).toBeTruthy()
    expect(sessionCookie!.httpOnly).toBe(true)
    expect(sessionCookie!.sameSite).toBe("Strict")
    expect(sessionCookie!.path).toBe("/")
    expect(sessionCookie!.value).not.toBe(token)
    expect(await page.evaluate(() => document.cookie)).not.toContain("dev_rover_ui_session")
    expect(await page.evaluate(() => JSON.stringify({ local: { ...localStorage }, session: { ...sessionStorage } }))).not.toContain(token)

    await expect(page.getByText(projectDirectory, { exact: true })).toBeVisible()
    await expect(page.getByText("Server ve2e-1.0.0", { exact: true })).toBeVisible()
    await expect(page.getByRole("navigation", { name: "Main navigation" })).toBeVisible()
    await expect(page.getByRole("main")).toHaveAttribute("id", "main-content")

    // The skip link is the first keyboard stop and moves focus to the main landmark.
    await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur())
    await page.keyboard.press("Tab")
    const skipLink = page.getByRole("link", { name: "Skip to main content" })
    await expect(skipLink).toBeFocused()
    const focusRing = await skipLink.evaluate((element) => {
      const style = getComputedStyle(element)
      return { outlineStyle: style.outlineStyle, outlineWidth: Number.parseFloat(style.outlineWidth) }
    })
    expect(focusRing.outlineStyle).toBe("solid")
    expect(focusRing.outlineWidth).toBeGreaterThanOrEqual(2)
    await page.keyboard.press("Enter")
    await expect(page.getByRole("main")).toBeFocused()

    // Reload keeps the session through the HttpOnly cookie, without any fragment token.
    await page.reload()
    await waitForShell(page)
    expect(new URL(page.url()).hash).toBe("")
    await expect(page.getByText(projectDirectory, { exact: true })).toBeVisible()

    // Navigation rail: seven active sections open placeholders and update aria-current.
    const rail = page.getByRole("navigation", { name: "Main navigation" })
    for (const label of ["Projects", "Workflow", "Work items", "Connect", "Repos", "All settings", "Doctor"]) {
      await expect(rail.getByRole("button", { name: label })).toBeVisible()
    }
    await expect(rail.getByRole("button", { name: "Projects" })).toHaveAttribute("aria-current", "page")
    await rail.getByRole("button", { name: "Doctor" }).click()
    await expect(page.getByRole("heading", { level: 1, name: "Doctor" })).toBeVisible()
    await expect(rail.getByRole("button", { name: "Doctor" })).toHaveAttribute("aria-current", "page")
    await expect(rail.getByRole("button", { name: "Projects" })).not.toHaveAttribute("aria-current")
    await expect(page.getByText("Select or add a project to run doctor.")).toBeVisible()

    // Disabled Sessions and Inbox are visible, aria-disabled and skipped by keyboard activation.
    for (const label of ["Sessions", "Inbox"]) {
      const disabled = rail.getByRole("button", { name: new RegExp(`${label} — future feature`) })
      await expect(disabled).toBeVisible()
      await expect(disabled).toBeDisabled()
      await expect(disabled).toHaveAttribute("aria-disabled", "true")
      await expect(disabled).toHaveAttribute("tabindex", "-1")
      await expect(disabled).toContainText("Future")
    }

    // Keyboard activation: Enter and Space move between active sections.
    await rail.getByRole("button", { name: "Workflow" }).focus()
    await page.keyboard.press("Enter")
    await expect(page.getByRole("heading", { level: 1, name: "Workflow" })).toBeVisible()
    await rail.getByRole("button", { name: "Work items" }).focus()
    await page.keyboard.press("Space")
    await expect(page.getByRole("heading", { level: 1, name: "Work items" })).toBeVisible()

    // Tab from the last active section skips the disabled entries and lands on the Docs link.
    await rail.getByRole("button", { name: "Doctor" }).focus()
    await page.keyboard.press("Tab")
    const docsLink = rail.getByRole("link", { name: /Docs/ })
    await expect(docsLink).toBeFocused()
    expect(await docsLink.getAttribute("target")).toBe("_blank")
    expect(await docsLink.getAttribute("rel")).toBe("noopener noreferrer")
    expect(await docsLink.getAttribute("href")).toBe("https://github.com/fabioformosa/dev-rover/blob/main/docs/reference.md")
    const githubLink = rail.getByRole("link", { name: /GitHub/ })
    expect(await githubLink.getAttribute("target")).toBe("_blank")
    expect(await githubLink.getAttribute("rel")).toBe("noopener noreferrer")
    expect(await githubLink.getAttribute("href")).toBe("https://github.com/fabioformosa/dev-rover")

    const [popup] = await Promise.all([context.waitForEvent("page"), docsLink.click()])
    await popup.waitForLoadState("domcontentloaded")
    expect(popup.url()).toBe("https://github.com/fabioformosa/dev-rover/blob/main/docs/reference.md")
    await popup.close()

    // Theme: follows system light by default, toggles, persists across reload and stores only the theme.
    await expect(page.locator("html")).toHaveAttribute("data-theme", "light")
    await page.getByRole("button", { name: "Switch to dark theme" }).click()
    await expect(page.locator("html")).toHaveAttribute("data-theme", "dark")
    expect(await page.evaluate(() => localStorage.getItem("dev-rover-ui.theme"))).toBe("dark")
    expect(await page.evaluate(() => Object.keys(localStorage))).toEqual(["dev-rover-ui.theme"])
    await page.reload()
    await waitForShell(page)
    await expect(page.locator("html")).toHaveAttribute("data-theme", "dark")
    expect(await page.evaluate(() => JSON.stringify({ local: { ...localStorage }, session: { ...sessionStorage } }))).not.toContain(token)

    // No inline script or style slipped into the CSP-protected page, and no console errors occurred.
    expect(await page.evaluate(() => document.querySelectorAll("script:not([src])").length)).toBe(0)
    expect(await page.evaluate(() => document.querySelectorAll("style").length)).toBe(0)
    expect(await page.evaluate(() => document.querySelectorAll("[style]").length)).toBe(0)
    expect(consoleErrors).toEqual([])
  } finally {
    await context.close()
    await fixture.dispose()
  }
})

test("security from the browser context: unauthenticated API, foreign Host/Origin, no CORS, CSP and frame denial", async ({ browser, request }) => {
  const fixture = await startUiFixture()
  const { runtime } = fixture
  try {
    const opened = await runtime.open()
    const port = opened.port
    const origin = `http://127.0.0.1:${port}`
    const token = tokenOf(opened.url)
    const context = await browser.newContext()
    try {
      const page = await context.newPage()

      await page.goto(`${origin}/`)
      await expect(page.getByRole("heading", { name: "Session expired" })).toBeVisible()
      const browserStatus = async (): Promise<number> => page.evaluate(async () => (await fetch("/api/status")).status)
      expect(await browserStatus()).toBe(401)

      const rawStatus = await request.get(`${origin}/api/status`)
      expect(rawStatus.status()).toBe(401)
      expect((await rawStatus.json()).error.code).toBe("UNAUTHENTICATED")
      expect(rawStatus.headers()["access-control-allow-origin"]).toBeUndefined()

      // Foreign Host is rejected.
      const badHost = await request.get(`${origin}/api/status`, { headers: { Host: "evil.test", Origin: "http://evil.test" } })
      expect(badHost.status()).toBe(403)
      // Foreign Origin on a state-changing request is rejected and does not consume the token.
      const badOrigin = await request.post(`${origin}/api/session`, {
        headers: { Origin: "http://evil.test" },
        data: { token },
      })
      expect(badOrigin.status()).toBe(403)
      expect((await badOrigin.json()).error.code).toBe("FORBIDDEN")
      expect(badOrigin.headers()["access-control-allow-origin"]).toBeUndefined()

      // Browser-side exchange: fragment token -> cookie, single use, then status works.
      const authenticated = await context.newPage()
      await authenticated.goto(opened.url)
      await waitForShell(authenticated)
      const exchangeAgain = await authenticated.evaluate(async (usedToken) => {
        const response = await fetch("/api/session", {
          method: "POST",
          credentials: "same-origin",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ token: usedToken }),
        })
        return response.status
      }, token)
      expect(exchangeAgain).toBe(401)
      expect(await browserStatus()).toBe(200)

      // Preflight is rejected without permissive CORS headers.
      const preflight = await request.fetch(`${origin}/api/status`, {
        method: "OPTIONS",
        headers: {
          Origin: "http://evil.test",
          "Access-Control-Request-Method": "GET",
          "Access-Control-Request-Headers": "content-type",
        },
      })
      expect(preflight.status()).toBe(405)
      for (const [name, value] of Object.entries(preflight.headers())) {
        expect(name.toLowerCase().startsWith("access-control-"), `${name}: ${value}`).toBe(false)
      }

      // CSP and frame denial come from the real server response.
      const pageResponse = await page.goto(`${origin}/`)
      expect(pageResponse).toBeTruthy()
      const headers = pageResponse!.headers()
      expect(headers["content-security-policy"]).toBe([
        "default-src 'self'",
        "script-src 'self'",
        "style-src 'self'",
        "font-src 'self'",
        "img-src 'self'",
        "connect-src 'self'",
        "object-src 'none'",
        "base-uri 'none'",
        "form-action 'self'",
        "frame-ancestors 'none'",
      ].join("; "))
      expect(headers["x-frame-options"]).toBe("DENY")
      expect(headers["access-control-allow-origin"]).toBeUndefined()
      await waitForShell(page)
    } finally {
      await context.close()
    }

    // Two independent browser sessions survive later invocations.
    const secondContext = await browser.newContext()
    try {
      const secondPage = await secondContext.newPage()
      const secondOpened = await runtime.open()
      await secondPage.goto(secondOpened.url)
      await expect(secondPage.getByText("e2e-project", { exact: true })).toBeVisible()
      expect(tokenOf(secondOpened.url)).not.toBe(token)
    } finally {
      await secondContext.close()
    }
  } finally {
    await fixture.dispose()
  }
})
