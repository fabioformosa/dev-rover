import type { ReactNode } from "react"
import { EXTERNAL_LINKS, FUTURE_SECTIONS, SECTIONS } from "../navigation.ts"

export interface NavigationRailProps {
  readonly activeId: string
  readonly onSelect: (id: string) => void
}

const SECTION_ICONS: Record<string, ReactNode> = {
  projects: (
    <>
      <rect x="3" y="4" width="7" height="7" rx="1" />
      <rect x="14" y="4" width="7" height="7" rx="1" />
      <rect x="3" y="14" width="7" height="7" rx="1" />
      <path d="M17.5 14v7M14 17.5h7" />
    </>
  ),
  workflow: (
    <>
      <circle cx="6" cy="5" r="2" />
      <circle cx="6" cy="19" r="2" />
      <circle cx="18" cy="12" r="2" />
      <path d="M6 7v10M6 9c0 3 12 0 12 3" />
    </>
  ),
  "work-items": (
    <>
      <rect x="5" y="4" width="14" height="17" rx="1" />
      <path d="M9 4v-1h6v1M9 10h6M9 14h6M9 18h3" />
    </>
  ),
  connect: <path d="M9 7V3M15 7V3M7 7h10v4a5 5 0 0 1-10 0zM12 16v5" />,
  repos: (
    <>
      <rect x="4" y="4" width="16" height="6" rx="1" />
      <rect x="4" y="14" width="16" height="6" rx="1" />
    </>
  ),
  settings: <path d="M4 6h16M4 12h16M4 18h10" />,
  doctor: (
    <>
      <circle cx="12" cy="12" r="8" />
      <path d="M8.5 12l2.5 2.5 4.5-5" />
    </>
  ),
  sessions: (
    <>
      <circle cx="12" cy="12" r="8" />
      <path d="M12 8v4l3 2" />
    </>
  ),
  inbox: <path d="M4 13l3-8h10l3 8v6H4zM4 13h5l1 2h4l1-2h5" />,
  docs: <path d="M5 4h10l4 4v12H5zM14 4v5h5" />,
  github: <path d="M9 19c-4 1-4-2-6-2m12 4v-3.5c0-1 .1-1.4-.5-2 2.8-.3 5.5-1.4 5.5-6a4.6 4.6 0 0 0-1.3-3.2 4.2 4.2 0 0 0-.1-3.2s-1-.3-3.4 1.3a11.6 11.6 0 0 0-6 0C6.8 2.8 5.7 3.1 5.7 3.1a4.2 4.2 0 0 0-.1 3.2A4.6 4.6 0 0 0 4.3 9.5c0 4.6 2.7 5.7 5.5 6-.6.6-.6 1.2-.5 2V21" />,
}

function RailIcon({ id }: { readonly id: string }) {
  return (
    <svg className="nav-icon" viewBox="0 0 24 24" aria-hidden="true" focusable="false">
      {SECTION_ICONS[id] ?? SECTION_ICONS.projects}
    </svg>
  )
}

export function NavigationRail({ activeId, onSelect }: NavigationRailProps) {
  return (
    <nav className="rail" aria-label="Main navigation">
      <div className="brand">
        <span className="brand-mark" aria-hidden="true">
          <svg viewBox="0 0 24 24" focusable="false">
            <path d="M7 12h10l-1.2 3.5H8.2z" />
            <path d="M15 12V6.5" />
            <rect x="13" y="4" width="5" height="2.5" rx=".8" />
            <path d="M9 12V9.5M8 9.5h2" />
            <path d="M9 15.5L6 18.5M12 15.5v3M15 15.5l3 3" />
            <circle cx="6" cy="19.5" r="1.4" />
            <circle cx="12" cy="19.5" r="1.4" />
            <circle cx="18" cy="19.5" r="1.4" />
          </svg>
        </span>
        <span className="brand-name">dev-rover</span>
      </div>
      <ul className="nav-list">
        {SECTIONS.map((section) => {
          const active = section.id === activeId
          return (
            <li key={section.id}>
              <button
                type="button"
                className={`nav-item${active ? " is-active" : ""}`}
                aria-current={active ? "page" : undefined}
                onClick={() => onSelect(section.id)}
              >
                <RailIcon id={section.id} />
                <span className="nav-label">{section.label}</span>
              </button>
            </li>
          )
        })}
        {FUTURE_SECTIONS.map((section) => (
          <li key={section.id}>
            <button
              type="button"
              className="nav-item is-future"
              disabled
              aria-disabled="true"
              tabIndex={-1}
              aria-label={`${section.label} — future feature`}
            >
              <RailIcon id={section.id} />
              <span className="nav-label">{section.label}</span>
              <span className="future-tag">Future</span>
            </button>
          </li>
        ))}
      </ul>
      <div className="rail-footer">
        <ul className="external-list">
          {EXTERNAL_LINKS.map((link) => (
            <li key={link.id}>
              <a className="external-link" href={link.href} target="_blank" rel="noopener noreferrer">
                <RailIcon id={link.id} />
                <span className="nav-label">{link.label}</span>
                <span className="external-glyph" aria-hidden="true">↗</span>
              </a>
            </li>
          ))}
        </ul>
      </div>
    </nav>
  )
}
