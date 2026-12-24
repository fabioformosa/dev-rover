import { EXTERNAL_LINKS, FUTURE_SECTIONS, SECTIONS } from "../navigation.ts"

export interface NavigationRailProps {
  readonly activeId: string
  readonly onSelect: (id: string) => void
}

export function NavigationRail({ activeId, onSelect }: NavigationRailProps) {
  return (
    <nav className="rail" aria-label="Main navigation">
      <div className="brand">
        <span className="brand-mark" aria-hidden="true">◆</span>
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
                {section.label}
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
              <span>{section.label}</span>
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
                {link.label}
                <span className="external-glyph" aria-hidden="true">↗</span>
              </a>
            </li>
          ))}
        </ul>
      </div>
    </nav>
  )
}
