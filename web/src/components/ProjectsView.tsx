import { useState } from "react"
import type { ProjectsResponse, ProjectEntry } from "../../../src/ui/contracts/index.ts"
import type { FetchLike } from "../api.ts"
import { errorMessage } from "../errors.ts"
import { useRemoveProject, useSelectActiveProject } from "../queries.ts"
import { ConfirmDialog } from "./DialogKit.tsx"
import { PathAddForm } from "./PathAddForm.tsx"

export interface ProjectsViewProps {
  readonly fetchImpl?: FetchLike
  readonly data: ProjectsResponse | undefined
  readonly error: unknown
  readonly pending: boolean
  readonly onRetry: () => void
  readonly onOpenPicker: () => void
  readonly onNotify: (message: string) => void
}

function initialOf(name: string): string {
  return name.trim().charAt(0).toUpperCase() || "?"
}

function repositoryCountText(project: ProjectEntry): string {
  const count = project.metadata?.repositoryCount ?? 0
  const noun = count === 1 ? "repository" : "repositories"
  return `${count} ${noun}`
}

function kindDescription(project: ProjectEntry): string {
  const metadata = project.metadata
  if (project.kind === "hub") {
    if (!metadata) return "Hub"
    return `Hub · ${repositoryCountText(project)} · max depth ${metadata.maxDepth}`
  }
  return metadata ? `Single repository · max depth ${metadata.maxDepth}` : "Single repository"
}

function configLabel(project: ProjectEntry): string {
  if (!project.metadata) return "Not inspected"
  return project.metadata.hasConfig ? "dev-rover config" : "No configuration yet"
}

/** Projects home: empty state, filterable personal list, typed-path add, removal with confirmation. */
export function ProjectsView({ fetchImpl, data, error, pending, onRetry, onOpenPicker, onNotify }: ProjectsViewProps) {
  const selectActive = useSelectActiveProject(fetchImpl)
  const removeProject = useRemoveProject(fetchImpl)
  const [filter, setFilter] = useState("")
  const [actionError, setActionError] = useState<string | null>(null)
  const [removeTarget, setRemoveTarget] = useState<ProjectEntry | null>(null)
  const [removeError, setRemoveError] = useState<string | null>(null)

  if (pending && !data) {
    return (
      <section className="view" aria-labelledby="view-title">
        <div className="status-card" role="status">Loading projects…</div>
      </section>
    )
  }
  if (error && !data) {
    return (
      <section className="view" aria-labelledby="view-title">
        <div className="error-card" role="alert">
          <h2>Projects could not be loaded</h2>
          <p>{errorMessage(error, "The local server could not load your projects.")}</p>
          <button type="button" className="btn" onClick={onRetry}>Retry</button>
        </div>
      </section>
    )
  }
  if (!data) {
    return (
      <section className="view" aria-labelledby="view-title">
        <div className="status-card" role="status">Loading projects…</div>
      </section>
    )
  }

  const { projects, active } = data
  if (projects.length === 0) {
    return (
      <section className="view projects-view" aria-labelledby="view-title">
        <div className="empty">
          <div className="in">
            <div className="glyph" aria-hidden="true">
              <svg viewBox="0 0 24 24">
                <path d="M3 6h6l2 2h10v11H3z" />
                <path d="M12 11v5M9.5 13.5h5" />
              </svg>
            </div>
            <h2>Add your first project</h2>
            <p>
              Pick a local folder with a Git repository, or a hub folder with several. If it has no{" "}
              <code>.dev-rover/config.jsonc</code> yet, it will be created when you first save.
            </p>
            <button type="button" className="btn pri big" onClick={onOpenPicker}>Choose a folder.</button>
            <PathAddForm
              fetchImpl={fetchImpl}
              showSuggestions
              onAdded={(result) => onNotify(result.created ? "Project added." : "Already in the list — switched to it.")}
            />
          </div>
        </div>
      </section>
    )
  }

  const needle = filter.trim().toLowerCase()
  const visible = needle
    ? projects.filter((project) => `${project.name}\n${project.path}`.toLowerCase().includes(needle))
    : projects

  const selectProject = async (project: ProjectEntry) => {
    setActionError(null)
    try {
      await selectActive.mutateAsync(project.id)
    } catch (failure) {
      setActionError(errorMessage(failure, "The active project could not be switched."))
    }
  }

  const confirmRemove = async () => {
    if (!removeTarget) return
    setRemoveError(null)
    try {
      await removeProject.mutateAsync(removeTarget.id)
      setRemoveTarget(null)
      onNotify("Removed from the list. Files untouched.")
    } catch (failure) {
      setRemoveError(errorMessage(failure, "The project could not be removed from the list."))
    }
  }

  return (
    <section className="view projects-view" aria-labelledby="view-title">
      <input
        className="srch"
        placeholder={`Filter ${projects.length} projects.`}
        aria-label="Filter projects"
        value={filter}
        onChange={(event) => setFilter(event.target.value)}
      />
      {actionError ? <p className="err-line" role="alert">{actionError}</p> : null}
      {visible.length === 0 ? (
        <p className="empty-filter" role="status">No projects match “{filter.trim()}”.</p>
      ) : (
        <div className="plist">
          {visible.map((project) => {
            const isActive = active.state !== "none" && active.project.id === project.id
            const isStale = active.state === "stale" && active.project.id === project.id
            const hasConfig = project.metadata?.hasConfig === true
            return (
              <div className={`prow${isActive ? " cur" : ""}`} key={project.id}>
                <button
                  type="button"
                  className="prow-open"
                  aria-current={isActive ? "true" : undefined}
                  onClick={() => { void selectProject(project) }}
                >
                  <span className="av" aria-hidden="true">{initialOf(project.name)}</span>
                  <span className="nm">
                    <b>{project.name}</b>
                    <small>{project.path}</small>
                  </span>
                  <span className="wf">{kindDescription(project)}</span>
                  <span className="prow-pills">
                    <span className={`pill ${hasConfig ? "ok" : "new"}`}>{configLabel(project)}</span>
                    {isActive ? <span className={`pill ${isStale ? "error" : "vi"}`}>{isStale ? "Stale" : "Active"}</span> : null}
                  </span>
                </button>
                <button
                  type="button"
                  className="ib"
                  aria-label={`Remove ${project.name} from list`}
                  title="Remove from list (files stay)"
                  onClick={() => {
                    setRemoveError(null)
                    setRemoveTarget(project)
                  }}
                >
                  ×
                </button>
              </div>
            )
          })}
        </div>
      )}
      <p className="proto">
        Projects are listed in <code>projects.json</code> in your dev-rover config directory. Removing one never deletes its files.
      </p>
      {removeTarget ? (
        <ConfirmDialog
          title="Remove project from list?"
          message={<span>Remove <strong>{removeTarget.name}</strong> from your project list? Files on disk are not deleted or changed.</span>}
          confirmLabel="Remove project"
          busy={removeProject.isPending}
          error={removeError}
          onConfirm={() => { void confirmRemove() }}
          onCancel={() => setRemoveTarget(null)}
        />
      ) : null}
    </section>
  )
}
