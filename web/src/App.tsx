import { useCallback, useEffect, useRef, useState, type MouseEvent } from "react"
import type { StatusResponse } from "../../src/ui/contracts/index.ts"
import { ApiError, bootstrapSession, type FetchLike } from "./api.ts"
import { NavigationRail } from "./components/NavigationRail.tsx"
import { SECTIONS } from "./navigation.ts"
import { applyTheme, initialTheme, readStoredTheme, systemTheme, writeStoredTheme, type Theme } from "./theme.ts"

type SessionState =
  | { readonly kind: "loading" }
  | { readonly kind: "ready"; readonly status: StatusResponse }
  | { readonly kind: "expired"; readonly message: string }
  | { readonly kind: "error"; readonly message: string }

const SESSION_EXPIRED_MESSAGE = "Your session is missing or expired. Run /dev-rover-ui again to open a fresh sign-in link."

export interface AppProps {
  readonly fetchImpl?: FetchLike
}

function failureState(error: unknown): SessionState {
  if (error instanceof ApiError) {
    if (error.status === 401 || error.code === "UNAUTHENTICATED") {
      return { kind: "expired", message: SESSION_EXPIRED_MESSAGE }
    }
    return { kind: "error", message: error.message }
  }
  return { kind: "error", message: "The dev-rover UI could not reach its local server. Reload to try again." }
}

export function App({ fetchImpl }: AppProps) {
  const [session, setSession] = useState<SessionState>({ kind: "loading" })
  const [activeId, setActiveId] = useState(() => SECTIONS[0]!.id)
  const [explicitTheme, setExplicitTheme] = useState(() => readStoredTheme() !== null)
  const [theme, setTheme] = useState<Theme>(() => initialTheme())
  const mainRef = useRef<HTMLElement>(null)

  const load = useCallback(async () => {
    setSession({ kind: "loading" })
    try {
      const status = await bootstrapSession(fetchImpl)
      setSession({ kind: "ready", status })
    } catch (error) {
      setSession(failureState(error))
    }
  }, [fetchImpl])

  useEffect(() => {
    let active = true
    void (async () => {
      try {
        const status = await bootstrapSession(fetchImpl)
        if (active) setSession({ kind: "ready", status })
      } catch (error) {
        if (active) setSession(failureState(error))
      }
    })()
    return () => {
      active = false
    }
  }, [fetchImpl])

  useEffect(() => {
    applyTheme(theme)
  }, [theme])

  useEffect(() => {
    if (explicitTheme || typeof window.matchMedia !== "function") return
    const media = window.matchMedia("(prefers-color-scheme: dark)")
    const onChange = () => setTheme(systemTheme())
    if (typeof media.addEventListener === "function") {
      media.addEventListener("change", onChange)
      return () => media.removeEventListener("change", onChange)
    }
    return undefined
  }, [explicitTheme])

  const toggleTheme = () => {
    const next: Theme = theme === "dark" ? "light" : "dark"
    setTheme(next)
    setExplicitTheme(true)
    writeStoredTheme(next)
  }

  const skipToMain = (event: MouseEvent<HTMLAnchorElement>) => {
    event.preventDefault()
    mainRef.current?.focus()
    mainRef.current?.scrollIntoView?.()
  }

  return (
    <>
      <a className="skip-link" href="#main-content" onClick={skipToMain}>Skip to main content</a>
      {session.kind === "loading" && (
        <div className="status-screen" role="status" aria-live="polite">
          <p className="status-kicker">dev-rover</p>
          <h1>Connecting to your project…</h1>
        </div>
      )}
      {session.kind === "expired" && (
        <div className="status-screen" role="alert">
          <p className="status-kicker">dev-rover</p>
          <h1>Session expired</h1>
          <p>{session.message}</p>
          <button type="button" className="primary-button" onClick={() => { void load() }}>Try again</button>
        </div>
      )}
      {session.kind === "error" && (
        <div className="status-screen" role="alert">
          <p className="status-kicker">dev-rover</p>
          <h1>Could not load the UI</h1>
          <p>{session.message}</p>
          <button type="button" className="primary-button" onClick={() => { void load() }}>Retry</button>
        </div>
      )}
      {session.kind === "ready" && (
        <div className="shell">
          <NavigationRail activeId={activeId} onSelect={setActiveId} />
          <main id="main-content" className="main" ref={mainRef} tabIndex={-1}>
            <header className="topbar">
              <div className="project-block">
                <p className="eyebrow">Active project</p>
                <p className="project-name">{session.status.project.name}</p>
                <p className="project-directory">{session.status.project.directory}</p>
              </div>
              <div className="topbar-actions">
                <span className="version-pill">Server v{session.status.server.version}</span>
                <button
                  type="button"
                  className="theme-toggle"
                  onClick={toggleTheme}
                  aria-label={theme === "dark" ? "Switch to light theme" : "Switch to dark theme"}
                  aria-pressed={theme === "dark"}
                >
                  {theme === "dark" ? "Light" : "Dark"}
                </button>
              </div>
            </header>
            <ActiveView sectionId={activeId} />
          </main>
        </div>
      )}
    </>
  )
}

function ActiveView({ sectionId }: { readonly sectionId: string }) {
  const section = SECTIONS.find((entry) => entry.id === sectionId) ?? SECTIONS[0]!
  return (
    <section className="view" aria-labelledby="view-title">
      <p className="view-kicker">dev-rover workspace</p>
      <h1 id="view-title">{section.label}</h1>
      <div className="placeholder-card">
        <h2>Arrives in a later slice</h2>
        <p>{section.description}</p>
      </div>
    </section>
  )
}
