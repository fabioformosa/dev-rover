import { render, screen, waitFor, within } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { App } from "./App.tsx"
import { THEME_STORAGE_KEY } from "./theme.ts"

const STATUS = {
  project: { name: "demo-project", directory: "C:\\work\\demo-project" },
  server: { version: "1.2.3" },
}

const EMPTY_PROJECTS = { projects: [], active: { state: "none" } }

function response(body: unknown, status = 200): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
  } as Response
}

function readyFetch() {
  return vi.fn(async (url: string) => {
    if (url === "/api/session") return response({ authenticated: true })
    if (url === "/api/projects") return response(EMPTY_PROJECTS)
    return response(STATUS)
  })
}

function mockMatchMedia(dark: boolean) {
  const listeners = new Set<() => void>()
  const media = {
    matches: dark,
    media: "(prefers-color-scheme: dark)",
    addEventListener: (_event: string, listener: () => void) => listeners.add(listener),
    removeEventListener: (_event: string, listener: () => void) => listeners.delete(listener),
  }
  window.matchMedia = vi.fn().mockImplementation(() => media) as unknown as typeof window.matchMedia
  return { setDark(value: boolean) { media.matches = value; for (const listener of listeners) listener() } }
}

beforeEach(() => {
  mockMatchMedia(false)
})

describe("authenticated shell", () => {
  it("exchanges the fragment token, removes the fragment and renders project and server identity", async () => {
    window.history.replaceState(null, "", "/#token=fresh-token")
    const replaceSpy = vi.spyOn(window.history, "replaceState")
    const calls: Array<{ url: string; init?: RequestInit; hash: string }> = []
    const fetchImpl = vi.fn(async (url: string, init?: RequestInit) => {
      calls.push({ url, init, hash: window.location.hash })
      if (url === "/api/session") return response({ authenticated: true })
      if (url === "/api/projects") return response(EMPTY_PROJECTS)
      return response(STATUS)
    })

    render(<App fetchImpl={fetchImpl} />)

    expect(await screen.findByText("demo-project")).toBeInTheDocument()
    expect(screen.getByText("C:\\work\\demo-project")).toBeInTheDocument()
    expect(screen.getByText("Server v1.2.3")).toBeInTheDocument()
    expect(calls[0]!.url).toBe("/api/session")
    expect(calls[0]!.hash).toBe("")
    expect(replaceSpy).toHaveBeenCalled()
    expect(window.location.hash).toBe("")
    expect(Object.keys(window.localStorage)).not.toContain("token")
    const stored = Object.values(window.localStorage)
    expect(stored.join("\n")).not.toContain("fresh-token")
  })

  it("shows a recoverable session-expired state for a 401 and recovers on retry", async () => {
    window.history.replaceState(null, "", "/#token=reused")
    let attempts = 0
    const fetchImpl = vi.fn(async (url: string) => {
      if (url === "/api/session") {
        attempts++
        if (attempts === 1) return response({ error: { code: "UNAUTHENTICATED", message: "Invalid or expired session token." } }, 401)
        return response({ authenticated: true })
      }
      if (url === "/api/projects") return response(EMPTY_PROJECTS)
      return response(STATUS)
    })
    const user = userEvent.setup()
    render(<App fetchImpl={fetchImpl} />)

    expect(await screen.findByRole("heading", { name: "Session expired" })).toBeInTheDocument()
    expect(screen.getByText(/Your session is missing or expired\. Run \/dev-rover-ui again to open a fresh sign-in link\./)).toBeInTheDocument()
    expect(screen.queryByRole("navigation", { name: "Main navigation" })).not.toBeInTheDocument()
    expect(window.location.hash).toBe("")

    await user.click(screen.getByRole("button", { name: "Try again" }))
    expect(await screen.findByText("demo-project")).toBeInTheDocument()
  })

  it("shows the full-screen Local server unavailable state when bootstrap cannot reach the server and retries", async () => {
    let attempts = 0
    const fetchImpl = vi.fn(async (url: string) => {
      attempts++
      if (attempts === 1) throw new TypeError("fetch failed")
      if (url === "/api/session") return response({ authenticated: true })
      if (url === "/api/projects") return response(EMPTY_PROJECTS)
      return response(STATUS)
    })
    const user = userEvent.setup()
    render(<App fetchImpl={fetchImpl} />)

    const alert = await screen.findByRole("alert")
    expect(within(alert).getByRole("heading", { name: "Local server unavailable" })).toBeInTheDocument()
    expect(alert).toHaveTextContent("The local dev-rover server is unreachable because it stopped or the OpenCode plugin reloaded.")
    expect(alert).toHaveTextContent("Run /dev-rover-ui in OpenCode again and open the fresh sign-in link.")
    expect(screen.queryByRole("navigation", { name: "Main navigation" })).not.toBeInTheDocument()
    expect(screen.queryByText("demo-project")).not.toBeInTheDocument()

    await user.click(within(alert).getByRole("button", { name: "Retry" }))
    expect(await screen.findByText("demo-project")).toBeInTheDocument()
    expect(screen.queryByRole("alert")).not.toBeInTheDocument()
  })

  it("shows Local server unavailable when a later API request fails with NETWORK_ERROR and Retry reruns bootstrap", async () => {
    let statusCalls = 0
    let projectsCalls = 0
    const fetchImpl = vi.fn(async (url: string) => {
      if (url === "/api/session") return response({ authenticated: true })
      if (url === "/api/status") {
        statusCalls++
        return response(STATUS)
      }
      if (url === "/api/projects") {
        projectsCalls++
        if (projectsCalls === 1) throw new TypeError("fetch failed")
        return response(EMPTY_PROJECTS)
      }
      return response(STATUS)
    })
    const user = userEvent.setup()
    render(<App fetchImpl={fetchImpl} />)

    const alert = await screen.findByRole("alert")
    expect(within(alert).getByRole("heading", { name: "Local server unavailable" })).toBeInTheDocument()
    expect(alert).toHaveTextContent("stopped or the OpenCode plugin reloaded")
    expect(alert).toHaveTextContent("/dev-rover-ui")
    expect(alert).toHaveTextContent("fresh sign-in link")
    expect(screen.queryByRole("navigation", { name: "Main navigation" })).not.toBeInTheDocument()
    expect(screen.queryByText("demo-project")).not.toBeInTheDocument()
    expect(statusCalls).toBe(1)

    await user.click(within(alert).getByRole("button", { name: "Retry" }))
    expect(await screen.findByRole("heading", { level: 2, name: "Add your first project" })).toBeInTheDocument()
    expect(statusCalls).toBe(2)
    expect(screen.queryByRole("alert")).not.toBeInTheDocument()
  })
})

describe("navigation and accessibility", () => {
  it("renders landmarks, headings, skip link and the seven active sections with placeholders", async () => {
    const user = userEvent.setup()
    render(<App fetchImpl={readyFetch()} />)

    expect(await screen.findByText("demo-project")).toBeInTheDocument()
    const nav = screen.getByRole("navigation", { name: "Main navigation" })
    const main = screen.getByRole("main")
    expect(main).toHaveAttribute("id", "main-content")
    expect(main).toHaveAttribute("tabindex", "-1")
    expect(screen.getByRole("heading", { level: 1, name: "Projects" })).toBeInTheDocument()
    expect(await screen.findByRole("heading", { level: 2, name: "Add your first project" })).toBeInTheDocument()

    const skip = screen.getByRole("link", { name: "Skip to main content" })
    expect(skip).toHaveAttribute("href", "#main-content")
    skip.focus()
    await user.keyboard("{Enter}")
    expect(main).toHaveFocus()

    const labels = ["Projects", "Workflow", "Work items", "Connect", "Repos", "All settings", "Doctor"]
    for (const label of labels) {
      expect(within(nav).getByRole("button", { name: label })).toBeInTheDocument()
    }
    expect(within(nav).getByRole("button", { name: "Projects" })).toHaveAttribute("aria-current", "page")
    expect(within(nav).getByRole("button", { name: "Doctor" })).not.toHaveAttribute("aria-current")

    await user.click(within(nav).getByRole("button", { name: "Doctor" }))
    expect(screen.getByRole("heading", { level: 1, name: "Doctor" })).toBeInTheDocument()
    expect(within(nav).getByRole("button", { name: "Doctor" })).toHaveAttribute("aria-current", "page")
    expect(within(nav).getByRole("button", { name: "Projects" })).not.toHaveAttribute("aria-current")
    expect(screen.getByText("Select or add a project to run doctor.")).toBeInTheDocument()
  })

  it("supports keyboard activation and skips disabled Sessions and Inbox entries", async () => {
    const user = userEvent.setup()
    render(<App fetchImpl={readyFetch()} />)
    expect(await screen.findByText("demo-project")).toBeInTheDocument()
    const nav = screen.getByRole("navigation", { name: "Main navigation" })

    for (const label of ["Sessions", "Inbox"]) {
      const button = within(nav).getByRole("button", { name: new RegExp(`${label} — future feature`) })
      expect(button).toBeDisabled()
      expect(button).toHaveAttribute("aria-disabled", "true")
      expect(button).toHaveAttribute("tabindex", "-1")
      expect(within(button).getByText("Future")).toBeInTheDocument()
    }

    const workflow = within(nav).getByRole("button", { name: "Workflow" })
    workflow.focus()
    await user.keyboard("{Enter}")
    expect(screen.getByRole("heading", { level: 1, name: "Workflow" })).toBeInTheDocument()

    const items = within(nav).getByRole("button", { name: "Work items" })
    items.focus()
    await user.keyboard(" ")
    expect(screen.getByRole("heading", { level: 1, name: "Work items" })).toBeInTheDocument()

    const doctor = within(nav).getByRole("button", { name: "Doctor" })
    doctor.focus()
    await user.tab()
    expect(within(nav).getByRole("link", { name: /Docs/ })).toHaveFocus()
  })

  it("renders external Docs and GitHub links opening in a new tab safely", async () => {
    render(<App fetchImpl={readyFetch()} />)
    expect(await screen.findByText("demo-project")).toBeInTheDocument()
    const nav = screen.getByRole("navigation", { name: "Main navigation" })
    const docs = within(nav).getByRole("link", { name: /Docs/ })
    expect(docs).toHaveAttribute("href", "https://github.com/fabioformosa/dev-rover/blob/main/docs/reference.md")
    expect(docs).toHaveAttribute("target", "_blank")
    expect(docs).toHaveAttribute("rel", "noopener noreferrer")
    const github = within(nav).getByRole("link", { name: /GitHub/ })
    expect(github).toHaveAttribute("href", "https://github.com/fabioformosa/dev-rover")
    expect(github).toHaveAttribute("target", "_blank")
    expect(github).toHaveAttribute("rel", "noopener noreferrer")
  })
})

describe("themes", () => {
  it("follows the system preference by default and toggles to a persisted light/dark choice", async () => {
    const media = mockMatchMedia(true)
    const user = userEvent.setup()
    const first = render(<App fetchImpl={readyFetch()} />)
    expect(await screen.findByText("demo-project")).toBeInTheDocument()
    expect(document.documentElement.dataset.theme).toBe("dark")
    expect(screen.getByRole("button", { name: "Switch to light theme" })).toBeInTheDocument()

    media.setDark(false)
    await waitFor(() => {
      expect(document.documentElement.dataset.theme).toBe("light")
    })
    expect(screen.getByRole("button", { name: "Switch to dark theme" })).toBeInTheDocument()

    await user.click(screen.getByRole("button", { name: "Switch to dark theme" }))
    expect(document.documentElement.dataset.theme).toBe("dark")
    expect(window.localStorage.getItem(THEME_STORAGE_KEY)).toBe("dark")
    expect(screen.getByRole("button", { name: "Switch to light theme" })).toBeInTheDocument()

    await user.click(screen.getByRole("button", { name: "Switch to light theme" }))
    expect(document.documentElement.dataset.theme).toBe("light")
    expect(window.localStorage.getItem(THEME_STORAGE_KEY)).toBe("light")

    first.unmount()
    mockMatchMedia(true)
    render(<App fetchImpl={readyFetch()} />)
    expect(await screen.findByText("demo-project")).toBeInTheDocument()
    expect(document.documentElement.dataset.theme).toBe("light")
    expect(Object.keys(window.localStorage)).toEqual([THEME_STORAGE_KEY])
  })

  it("starts light when the system preference is light", async () => {
    render(<App fetchImpl={readyFetch()} />)
    expect(await screen.findByText("demo-project")).toBeInTheDocument()
    expect(document.documentElement.dataset.theme).toBe("light")
    expect(screen.getByRole("button", { name: "Switch to dark theme" })).toBeInTheDocument()
  })
})
