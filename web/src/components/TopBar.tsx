import type { ActiveProjectState, DiagnosticsReport, ProjectEntry, StatusResponse } from "../../../src/ui/contracts/index.ts"
import type { Theme } from "../theme.ts"
import { ProjectSwitcher } from "./ProjectSwitcher.tsx"

/**
 * Pending-changes indicator hook for later configuration editing: pass the dirty flag and it renders
 * a neutral unsaved-changes marker only while dirty is true.
 */
export function PendingChangesIndicator({ dirty }: { readonly dirty: boolean }) {
  if (!dirty) return null
  return <span className="pending-changes" role="status">Unsaved changes</span>
}

export interface HealthState {
  readonly projectId: string | null
  readonly report: DiagnosticsReport | undefined
  readonly loading: boolean
}

function countLabel(count: number, singular: string): string {
  const noun = count === 1 ? singular : `${singular}s`
  return `${count} ${noun}`
}

function healthTone(errors: number, warnings: number): "error" | "warning" | "ok" {
  if (errors > 0) return "error"
  if (warnings > 0) return "warning"
  return "ok"
}

/** Header health badge: neutral until the shared diagnostics report arrives, then doctor error/warning counts. */
export function HealthBadge({ state }: { readonly state?: HealthState }) {
  if (!state?.projectId) {
    return (
      <span className="health-badge" data-state="neutral" title="Select a project to check its health.">
        Health: not checked
      </span>
    )
  }
  if (!state.report) {
    return (
      <span
        className="health-badge"
        data-state={state.loading ? "loading" : "neutral"}
        aria-busy={state.loading ? "true" : undefined}
        title={state.loading ? "Checking the current project's doctor diagnostics." : "Doctor diagnostics are not available yet."}
      >
        Health: not checked
      </span>
    )
  }
  const { errors, warnings } = state.report.counts
  const tone = healthTone(errors, warnings)
  const label = `Health: ${countLabel(errors, "error")}, ${countLabel(warnings, "warning")}`
  return (
    <span
      className={`health-badge is-${tone}`}
      data-state={tone}
      aria-live="polite"
      title={tone === "ok" ? "No problems found by doctor." : `Doctor findings for this project: ${label.slice("Health: ".length)}.`}
    >
      {label}
    </span>
  )
}

export interface TopBarProps {
  readonly status: StatusResponse
  readonly sectionLabel: string
  readonly projects: readonly ProjectEntry[]
  readonly active: ActiveProjectState | undefined
  readonly health?: HealthState
  readonly theme: Theme
  readonly dirty: boolean
  readonly onToggleTheme: () => void
  readonly onSelectProject: (id: string) => void
  readonly onAddProject: () => void
  readonly onAllProjects: () => void
}

export function TopBar({
  status,
  sectionLabel,
  projects,
  active,
  health,
  theme,
  dirty,
  onToggleTheme,
  onSelectProject,
  onAddProject,
  onAllProjects,
}: TopBarProps) {
  const showSwitcher = projects.length > 0 && active !== undefined
  return (
    <header className="topbar">
      <div className="topbar-left">
        {showSwitcher ? (
          <>
            <ProjectSwitcher
              projects={projects}
              active={active}
              onSelect={onSelectProject}
              onAddProject={onAddProject}
              onAllProjects={onAllProjects}
            />
            <span className="crumb" aria-hidden="true">/</span>
            <h1 id="view-title">{sectionLabel}</h1>
          </>
        ) : (
          <>
            <div className="project-block">
              <p className="eyebrow">Server project</p>
              <p className="project-name">{status.project.name}</p>
              <p className="project-directory">{status.project.directory}</p>
            </div>
            <h1 id="view-title" className="topbar-title">{sectionLabel}</h1>
          </>
        )}
      </div>
      <div className="topbar-actions">
        <PendingChangesIndicator dirty={dirty} />
        <HealthBadge state={health} />
        <span className="version-pill">Server v{status.server.version}</span>
        {sectionLabel === "Projects" && projects.length > 0 ? (
          <button type="button" className="btn pri" onClick={onAddProject}>+ Add project</button>
        ) : null}
        <button
          type="button"
          className="theme-toggle"
          onClick={onToggleTheme}
          aria-label={theme === "dark" ? "Switch to light theme" : "Switch to dark theme"}
          aria-pressed={theme === "dark"}
        >
          {theme === "dark" ? "Light" : "Dark"}
        </button>
      </div>
    </header>
  )
}
