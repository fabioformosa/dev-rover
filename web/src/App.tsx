import { MutationCache, QueryCache, QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { useCallback, useEffect, useRef, useState, type MouseEvent } from "react"
import type { ActiveProjectState, DiagnosticTarget, ProjectsResponse, StatusResponse } from "../../src/ui/contracts/index.ts"
import { ApiError, bootstrapSession, type FetchLike } from "./api.ts"
import { AddProjectDialog } from "./components/AddProjectDialog.tsx"
import { ConnectView } from "./components/ConnectView.tsx"
import { DoctorView } from "./components/DoctorView.tsx"
import { NavigationRail } from "./components/NavigationRail.tsx"
import { ProjectsView } from "./components/ProjectsView.tsx"
import { RepositoriesView } from "./components/RepositoriesView.tsx"
import { SettingsView } from "./components/SettingsView.tsx"
import { TopBar } from "./components/TopBar.tsx"
import { WorkflowView } from "./components/WorkflowView.tsx"
import { WorkItemsView } from "./components/WorkItemsView.tsx"
import { useConfigurationRevision } from "./configuration-revision.ts"
import { resolveDiagnosticTarget, type DiagnosticFocus, type ShellRouteState } from "./diagnostics-navigation.ts"
import { draftHasPendingChanges, useConfigDraftStore } from "./draftStore.ts"
import { errorMessage, staleReasonMessage } from "./errors.ts"
import { SECTIONS } from "./navigation.ts"
import { useDiagnostics, useProjects, useSelectActiveProject } from "./queries.ts"
import { applyTheme, initialTheme, readStoredTheme, systemTheme, writeStoredTheme, type Theme } from "./theme.ts"

type SessionState =
  | { readonly kind: "loading" }
  | { readonly kind: "ready"; readonly status: StatusResponse }
  | { readonly kind: "expired"; readonly message: string }
  | { readonly kind: "unavailable" }
  | { readonly kind: "error"; readonly message: string }

const SESSION_EXPIRED_MESSAGE = "Your session is missing or expired. Run /dev-rover-ui again to open a fresh sign-in link."
const SERVER_UNAVAILABLE_EXPLANATION = "The local dev-rover server is unreachable because it stopped or the OpenCode plugin reloaded."
const SERVER_UNAVAILABLE_INSTRUCTION = "Run /dev-rover-ui in OpenCode again and open the fresh sign-in link."

export interface AppProps {
  readonly fetchImpl?: FetchLike
  /** Pending-changes hook for later configuration editing: the top bar marks unsaved changes while true. */
  readonly dirty?: boolean
}

function isNetworkError(error: unknown): boolean {
  return error instanceof ApiError && error.code === "NETWORK_ERROR"
}

function failureState(error: unknown): SessionState {
  if (error instanceof ApiError) {
    if (error.status === 401 || error.code === "UNAUTHENTICATED") {
      return { kind: "expired", message: SESSION_EXPIRED_MESSAGE }
    }
    if (isNetworkError(error)) return { kind: "unavailable" }
    return { kind: "error", message: error.message }
  }
  return { kind: "error", message: "The dev-rover UI could not reach its local server. Reload to try again." }
}

export function App({ fetchImpl, dirty = false }: AppProps) {
  const [session, setSession] = useState<SessionState>({ kind: "loading" })
  const [queryClient] = useState(() => new QueryClient({
    defaultOptions: {
      queries: { retry: false, refetchOnWindowFocus: false },
      mutations: { retry: false },
    },
    queryCache: new QueryCache({
      onError: (error) => {
        if (isNetworkError(error)) setSession({ kind: "unavailable" })
      },
    }),
    mutationCache: new MutationCache({
      onError: (error) => {
        if (isNetworkError(error)) setSession({ kind: "unavailable" })
      },
    }),
  }))
  const [explicitTheme, setExplicitTheme] = useState(() => readStoredTheme() !== null)
  const [theme, setTheme] = useState<Theme>(() => initialTheme())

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
    if (session.kind !== "ready") queryClient.clear()
  }, [session.kind, queryClient])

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

  return (
    <>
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
      {session.kind === "unavailable" && (
        <div className="status-screen" role="alert">
          <p className="status-kicker">dev-rover</p>
          <h1>Local server unavailable</h1>
          <p>{SERVER_UNAVAILABLE_EXPLANATION}</p>
          <p>{SERVER_UNAVAILABLE_INSTRUCTION}</p>
          <button type="button" className="primary-button" onClick={() => { void load() }}>Retry</button>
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
        <QueryClientProvider client={queryClient}>
          <Shell status={session.status} fetchImpl={fetchImpl} dirty={dirty} theme={theme} onToggleTheme={toggleTheme} />
        </QueryClientProvider>
      )}
    </>
  )
}

interface ShellProps {
  readonly status: StatusResponse
  readonly fetchImpl?: FetchLike
  readonly dirty: boolean
  readonly theme: Theme
  readonly onToggleTheme: () => void
}

function Shell({ status, fetchImpl, dirty, theme, onToggleTheme }: ShellProps) {
  const revision = useConfigurationRevision()
  const [route, setRoute] = useState<ShellRouteState>(() => ({ sectionId: SECTIONS[0]!.id }))
  const [pickerOpen, setPickerOpen] = useState(false)
  const [toast, setToast] = useState<string | null>(null)
  const [actionError, setActionError] = useState<string | null>(null)
  const mainRef = useRef<HTMLElement>(null)
  const projectsQuery = useProjects(fetchImpl)
  const selectActive = useSelectActiveProject(fetchImpl)
  const draftDirty = useConfigDraftStore((state) => draftHasPendingChanges(state))
  const projects = projectsQuery.data?.projects ?? []
  const active = projectsQuery.data?.active
  const activeId = route.sectionId
  const section = SECTIONS.find((entry) => entry.id === activeId) ?? SECTIONS[0]!
  const activeProjectId = active?.state === "usable" ? active.project.id : null
  const diagnosticsQuery = useDiagnostics(activeProjectId, revision, fetchImpl)

  const selectSection = (id: string) => {
    setRoute({ sectionId: id })
    setActionError(null)
  }

  const navigateTarget = (target: DiagnosticTarget) => {
    const next = resolveDiagnosticTarget(target)
    if (!next) return
    setRoute(next)
    setActionError(null)
  }

  useEffect(() => {
    if (!toast) return undefined
    const timer = setTimeout(() => setToast(null), 4000)
    return () => clearTimeout(timer)
  }, [toast])

  useEffect(() => () => {
    useConfigDraftStore.getState().reset()
  }, [])

  const notify = (message: string) => {
    setToast(message)
    setActionError(null)
  }

  const selectProject = async (id: string) => {
    setActionError(null)
    try {
      await selectActive.mutateAsync(id)
      setRoute((current) => ({ sectionId: current.sectionId }))
      setToast("Active project switched.")
    } catch (failure) {
      setActionError(errorMessage(failure, "The active project could not be switched."))
    }
  }

  const skipToMain = (event: MouseEvent<HTMLAnchorElement>) => {
    event.preventDefault()
    mainRef.current?.focus()
    mainRef.current?.scrollIntoView?.()
  }

  const staleNotice = active && active.state === "stale" ? (
    <div className="stale-banner" role="alert">
      <div>
        <b>Active project is stale</b>
        <p>{`“${active.project.name}” — ${staleReasonMessage(active.reason)} No other project was selected automatically. Restore the folder, remove it from Projects, or choose another project.`}</p>
      </div>
      {activeId !== "projects" ? (
        <button type="button" className="btn sm" onClick={() => selectSection("projects")}>Open Projects</button>
      ) : null}
    </div>
  ) : null

  return (
    <>
      <a className="skip-link" href="#main-content" onClick={skipToMain}>Skip to main content</a>
      <div className="shell">
        <NavigationRail activeId={activeId} onSelect={selectSection} />
        <main id="main-content" className="main" ref={mainRef} tabIndex={-1}>
          <TopBar
            status={status}
            sectionLabel={section.label}
            projects={projects}
            active={active}
            health={{
              projectId: activeProjectId,
              report: diagnosticsQuery.data,
              loading: Boolean(activeProjectId) && diagnosticsQuery.isPending,
            }}
            theme={theme}
            dirty={dirty || draftDirty}
            onToggleTheme={onToggleTheme}
            onSelectProject={(id) => { void selectProject(id) }}
            onAddProject={() => setPickerOpen(true)}
            onAllProjects={() => selectSection("projects")}
          />
          {staleNotice}
          {actionError ? <p className="alert-line" role="alert">{actionError}</p> : null}
          <ShellSection
            activeId={activeId}
            fetchImpl={fetchImpl}
            projectsData={projectsQuery.data}
            projectsError={projectsQuery.error}
            projectsPending={projectsQuery.isPending}
            active={active}
            revision={revision}
            focus={route.focus}
            onNavigate={navigateTarget}
            onRetry={() => { void projectsQuery.refetch() }}
            onOpenPicker={() => setPickerOpen(true)}
            onNotify={notify}
            onOpenSettings={() => selectSection("settings")}
          />
          {pickerOpen ? (
            <AddProjectDialog
              fetchImpl={fetchImpl}
              onClose={() => setPickerOpen(false)}
              onAdded={(result) => {
                notify(result.created ? "Project added." : "Already in the list — switched to it.")
              }}
            />
          ) : null}
          {toast ? <div className="toast" role="status">{toast}</div> : null}
        </main>
      </div>
    </>
  )
}

function settingsUnavailableMessage(active: ActiveProjectState | undefined, pending: boolean): string | undefined {
  if (pending) return "Loading projects…"
  if (active?.state === "stale") return "The active project is stale. Restore its folder, remove it, or choose another project to inspect its configuration."
  return undefined
}

interface ShellSectionProps {
  readonly activeId: string
  readonly fetchImpl?: FetchLike
  readonly projectsData: ProjectsResponse | undefined
  readonly projectsError: unknown
  readonly projectsPending: boolean
  readonly active: ActiveProjectState | undefined
  readonly revision: number
  readonly focus?: DiagnosticFocus
  readonly onNavigate: (target: DiagnosticTarget) => void
  readonly onRetry: () => void
  readonly onOpenPicker: () => void
  readonly onNotify: (message: string) => void
  readonly onOpenSettings: () => void
}

function ShellSection({ activeId, fetchImpl, projectsData, projectsError, projectsPending, active, revision, focus, onNavigate, onRetry, onOpenPicker, onNotify, onOpenSettings }: ShellSectionProps) {
  const activeProjectId = active?.state === "usable" ? active.project.id : null
  const unavailableMessage = settingsUnavailableMessage(active, projectsPending)
  if (activeId === "projects") {
    return (
      <ProjectsView
        fetchImpl={fetchImpl}
        data={projectsData}
        error={projectsError}
        pending={projectsPending}
        onRetry={onRetry}
        onOpenPicker={onOpenPicker}
        onNotify={onNotify}
      />
    )
  }
  switch (activeId) {
    case "workflow":
      return (
        <WorkflowView
          fetchImpl={fetchImpl}
          activeProjectId={activeProjectId}
          unavailableMessage={unavailableMessage}
          onOpenSetting={(path) => onNavigate({ screen: "settings", property: path })}
        />
      )
    case "work-items":
      return (
        <WorkItemsView
          fetchImpl={fetchImpl}
          activeProjectId={activeProjectId}
          unavailableMessage={unavailableMessage}
        />
      )
    case "settings":
      return <SettingsView fetchImpl={fetchImpl} activeProjectId={activeProjectId} unavailableMessage={unavailableMessage} focus={focus} />
    case "repos":
      return <RepositoriesView fetchImpl={fetchImpl} activeProjectId={activeProjectId} unavailableMessage={unavailableMessage} />
    case "connect":
      return (
        <ConnectView
          fetchImpl={fetchImpl}
          activeProjectId={activeProjectId}
          unavailableMessage={unavailableMessage}
          onOpenSettings={onOpenSettings}
        />
      )
    case "doctor":
      return <DoctorView fetchImpl={fetchImpl} activeProjectId={activeProjectId} revision={revision} unavailableMessage={unavailableMessage} onNavigate={onNavigate} />
    default:
      return <ActiveView sectionId={activeId} />
  }
}

function ActiveView({ sectionId }: { readonly sectionId: string }) {
  const section = SECTIONS.find((entry) => entry.id === sectionId) ?? SECTIONS[0]!
  return (
    <section className="view" aria-labelledby="view-title">
      <div className="placeholder-card">
        <h2>Arrives in a later slice</h2>
        <p>{section.description}</p>
      </div>
    </section>
  )
}
