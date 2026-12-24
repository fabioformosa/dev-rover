import { useEffect, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from "react"
import type { ActiveProjectState, ProjectEntry } from "../../../src/ui/contracts/index.ts"

export interface ProjectSwitcherProps {
  readonly projects: readonly ProjectEntry[]
  readonly active: ActiveProjectState
  readonly onSelect: (id: string) => void
  readonly onAddProject: () => void
  readonly onAllProjects: () => void
}

function initialOf(name: string): string {
  return name.trim().charAt(0).toUpperCase() || "?"
}

/** Top-bar project switcher: filterable menu of registry ids, never paths, with a stale marker. */
export function ProjectSwitcher({ projects, active, onSelect, onAddProject, onAllProjects }: ProjectSwitcherProps) {
  const [open, setOpen] = useState(false)
  const [filter, setFilter] = useState("")
  const containerRef = useRef<HTMLDivElement>(null)
  const triggerRef = useRef<HTMLButtonElement>(null)
  const filterRef = useRef<HTMLInputElement>(null)
  const activeProject = active.state === "none" ? undefined : active.project

  useEffect(() => {
    if (!open) return undefined
    filterRef.current?.focus()
    const onPointerDown = (event: MouseEvent) => {
      if (containerRef.current && !containerRef.current.contains(event.target as Node)) setOpen(false)
    }
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        setOpen(false)
        triggerRef.current?.focus()
      }
    }
    document.addEventListener("mousedown", onPointerDown)
    document.addEventListener("keydown", onKeyDown)
    return () => {
      document.removeEventListener("mousedown", onPointerDown)
      document.removeEventListener("keydown", onKeyDown)
    }
  }, [open])

  const needle = filter.trim().toLowerCase()
  const visible = needle
    ? projects.filter((project) => `${project.name}\n${project.path}`.toLowerCase().includes(needle))
    : projects

  const choose = (id: string) => {
    setOpen(false)
    onSelect(id)
  }

  const onMenuKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return
    const items = [...(containerRef.current?.querySelectorAll<HTMLElement>('[role="menuitemradio"]') ?? [])]
    if (items.length === 0) return
    event.preventDefault()
    const current = items.indexOf(document.activeElement as HTMLElement)
    const offset = event.key === "ArrowDown" ? 1 : -1
    const next = (current + offset + items.length) % items.length
    items[next]?.focus()
  }

  const plural = projects.length === 1 ? "" : "s"
  const subtitle = activeProject ? activeProject.path : `${projects.length} project${plural} in your list`

  return (
    <div className="switcher" ref={containerRef}>
      <button
        type="button"
        className="switch"
        ref={triggerRef}
        aria-haspopup="menu"
        aria-expanded={open}
        onClick={() => setOpen((value) => !value)}
      >
        <span className="av" aria-hidden="true">{activeProject ? initialOf(activeProject.name) : "?"}</span>
        <span className="switch-text">
          <b>{activeProject ? activeProject.name : "Choose a project"}</b>
          <small>{subtitle}</small>
        </span>
        {active.state === "stale" ? <span className="pill error">Stale</span> : null}
        <span className="chev" aria-hidden="true">▾</span>
      </button>
      {open ? (
        <div className="menu" role="menu" aria-label="Project switcher" onKeyDown={onMenuKeyDown}>
          <input
            ref={filterRef}
            placeholder="Find project."
            aria-label="Find project"
            value={filter}
            onChange={(event) => setFilter(event.target.value)}
          />
          <ul>
            {visible.length === 0 ? (
              <li className="menu-empty">No matching projects.</li>
            ) : visible.map((project) => {
              const selected = active.state !== "none" && active.project.id === project.id
              return (
                <li key={project.id}>
                  <button
                    type="button"
                    role="menuitemradio"
                    aria-checked={selected}
                    className={selected ? "act" : ""}
                    onClick={() => choose(project.id)}
                  >
                    <span className="av" aria-hidden="true">{initialOf(project.name)}</span>
                    <span className="menu-project">
                      <b>{project.name}</b>
                      <small>{project.path}</small>
                    </span>
                    {selected ? <span className="ud" aria-hidden="true" /> : null}
                  </button>
                </li>
              )
            })}
          </ul>
          <div className="foot">
            <button type="button" onClick={() => { setOpen(false); onAddProject() }}>+ Add project</button>
            <button type="button" onClick={() => { setOpen(false); onAllProjects() }}>All projects</button>
          </div>
        </div>
      ) : null}
    </div>
  )
}
