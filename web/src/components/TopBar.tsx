import type { ActiveProjectState, ProjectEntry, StatusResponse } from "../../../src/ui/contracts/index.ts"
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

/** Neutral health-badge placeholder: real doctor counts arrive with the Doctor slice. */
export function HealthBadge() {
  return (
    <span className="health-badge" title="Health details arrive with the Doctor slice">
      Health: not checked
    </span>
  )
}

export interface TopBarProps {
  readonly status: StatusResponse
  readonly sectionLabel: string
  readonly projects: readonly ProjectEntry[]
  readonly active: ActiveProjectState | undefined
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
        <HealthBadge />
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
