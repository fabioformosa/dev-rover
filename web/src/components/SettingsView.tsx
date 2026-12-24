import { useEffect, useMemo, useState, type KeyboardEvent } from "react"
import type { ConfigProperty, ConfigResponse, ConfigTab, ConfigTabId } from "../../../src/ui/contracts/index.ts"
import { ApiError, type FetchLike } from "../api.ts"
import { screenLabel, type DiagnosticFocus } from "../diagnostics-navigation.ts"
import { errorMessage } from "../errors.ts"
import { useConfig } from "../queries.ts"
import { SettingRow } from "./SettingRow.tsx"

export interface SettingsViewProps {
  readonly fetchImpl?: FetchLike
  readonly activeProjectId: string | null
  readonly unavailableMessage?: string
  readonly focus?: DiagnosticFocus
}

function LayerTabs({ tabs, activeId, onSelect }: { readonly tabs: readonly ConfigTab[]; readonly activeId: ConfigTabId; readonly onSelect: (id: ConfigTabId) => void }) {
  const onKeyDown = (event: KeyboardEvent<HTMLButtonElement>, index: number) => {
    let next: number | undefined
    if (event.key === "ArrowRight") next = (index + 1) % tabs.length
    else if (event.key === "ArrowLeft") next = (index - 1 + tabs.length) % tabs.length
    else if (event.key === "Home") next = 0
    else if (event.key === "End") next = tabs.length - 1
    if (next === undefined) return
    event.preventDefault()
    const nextTab = tabs[next]!
    onSelect(nextTab.id)
    document.getElementById(`config-tab-${nextTab.id}`)?.focus()
  }
  return (
    <div className="settings-tabs" role="tablist" aria-label="Configuration layers">
      {tabs.map((tab, index) => {
        const selected = tab.id === activeId
        return (
          <button
            key={tab.id}
            type="button"
            role="tab"
            id={`config-tab-${tab.id}`}
            aria-selected={selected}
            aria-controls="config-panel"
            tabIndex={selected ? 0 : -1}
            className={`settings-tab${selected ? " is-active" : ""}`}
            onClick={() => onSelect(tab.id)}
            onKeyDown={(event) => onKeyDown(event, index)}
          >
            {tab.label}
          </button>
        )
      })}
    </div>
  )
}

function SettingsNotices({ data, selectedRepo, onSelectRepo }: { readonly data: ConfigResponse; readonly selectedRepo: string | undefined; readonly onSelectRepo: (repo: string | undefined) => void }) {
  return (
    <>
      {data.context.kind === "hub" ? (
        <div className="settings-toolbar">
          <label className="settings-repo-label">
            <span>Repository</span>
            <select
              aria-label="Repository"
              value={selectedRepo ?? ""}
              onChange={(event) => onSelectRepo(event.target.value === "" ? undefined : event.target.value)}
            >
              <option value="">Select a repository…</option>
              {data.context.repositories.map((repository) => (
                <option key={repository.name} value={repository.name}>{repository.name}</option>
              ))}
            </select>
          </label>
          {data.context.repository ? (
            <span className="pill vi">{`Selected repository: ${data.context.repository.name}`}</span>
          ) : null}
        </div>
      ) : null}
      {data.status === "unconfigured" ? (
        <div className="settings-banner" role="status">
          <b>Project not configured</b>
          <p>{data.guidance}</p>
        </div>
      ) : null}
      {data.warnings.length > 0 ? (
        <div className="settings-warnings" role="status">
          <b>Warnings</b>
          <ul>
            {data.warnings.map((warning, index) => <li key={`${warning}-${index}`}>{warning}</li>)}
          </ul>
        </div>
      ) : null}
    </>
  )
}

function matchesSearch(property: ConfigProperty, needle: string): boolean {
  if (!needle) return true
  const haystack = [
    property.path,
    property.label,
    property.groupLabel,
    property.description,
    property.consequences,
    property.source,
    property.type,
    JSON.stringify(property.value ?? null),
    JSON.stringify(property.defaultValue ?? null),
    ...property.examples,
    ...property.provenance.map((entry) => `${entry.layer} ${entry.source} ${JSON.stringify(entry.value)}`),
  ].join("\n").toLowerCase()
  return haystack.includes(needle)
}

interface PropertyGroup {
  readonly id: string
  readonly label: string
  readonly properties: ConfigProperty[]
}

function groupedProperties(properties: readonly ConfigProperty[]): PropertyGroup[] {
  const groups = new Map<string, PropertyGroup>()
  for (const property of properties) {
    const existing = groups.get(property.groupLabel)
    if (existing) existing.properties.push(property)
    else groups.set(property.groupLabel, { id: property.group, label: property.groupLabel, properties: [property] })
  }
  return [...groups.values()]
}

type FocusMatch =
  | { readonly kind: "property"; readonly property: ConfigProperty }
  | { readonly kind: "section"; readonly group: string }

/** Read-only All settings: four layer tabs as provenance lenses over the full searchable inventory. */
export function SettingsView({ fetchImpl, activeProjectId, unavailableMessage, focus }: SettingsViewProps) {
  const [selectedRepo, setSelectedRepo] = useState<string | undefined>(undefined)
  const [activeTabId, setActiveTabId] = useState<ConfigTabId>("project")
  const [search, setSearch] = useState("")
  const configQuery = useConfig(activeProjectId, selectedRepo, fetchImpl)

  useEffect(() => {
    setSelectedRepo(undefined)
    setSearch("")
    setActiveTabId("project")
  }, [activeProjectId])

  useEffect(() => {
    if (!focus) return
    setSearch("")
    if (focus.repository) {
      setSelectedRepo(focus.repository)
      setActiveTabId("repo")
    } else {
      setActiveTabId("project")
    }
  }, [focus, activeProjectId])

  const data = configQuery.data
  const activeTab = useMemo(() => {
    if (!data) return undefined
    return data.tabs.find((tab) => tab.id === activeTabId) ?? data.tabs[0]
  }, [data, activeTabId])

  const focusMatch = useMemo<FocusMatch | undefined>(() => {
    if (!data || !focus) return undefined
    const visible = data.properties.filter((property) => property.conditional.visible)
    if (focus.property) {
      const exact = visible.find((property) => property.path === focus.property)
      if (exact) return { kind: "property", property: exact }
      const nested = visible.find((property) => property.path.startsWith(`${focus.property}.`))
      if (nested) return { kind: "property", property: nested }
    }
    if (focus.section) {
      const property = visible.find((candidate) => candidate.group === focus.section)
      if (property) return { kind: "section", group: property.group }
    }
    return undefined
  }, [data, focus])

  useEffect(() => {
    if (!focus || !data || !focusMatch) return
    if (focusMatch.kind === "property") {
      const row = document.getElementById(`setting-${focusMatch.property.path}`)
      row?.scrollIntoView?.({ block: "center" })
      row?.querySelector<HTMLButtonElement>(".setting-summary")?.focus()
      return
    }
    const heading = document.getElementById(`settings-group-${focusMatch.group}`)
    heading?.scrollIntoView?.({ block: "start" })
    heading?.focus()
  }, [focus, data, focusMatch])

  if (!activeProjectId) {
    return (
      <section className="view settings-view" aria-labelledby="view-title">
        <div className="status-card" role="status">
          {unavailableMessage ?? "Select or add a project to inspect its configuration."}
        </div>
      </section>
    )
  }

  if (configQuery.error && !data) {
    const details = configQuery.error instanceof ApiError ? configQuery.error.details : []
    return (
      <section className="view settings-view" aria-labelledby="view-title">
        <div className="error-card" role="alert">
          <h2>Configuration could not be loaded</h2>
          <p>{errorMessage(configQuery.error, "The local server could not read the configuration.")}</p>
          {details.length > 0 ? (
            <ul className="settings-error-details">
              {details.map((detail, index) => (
                <li key={`${detail.path}-${index}`}><code>{detail.path}</code>: {detail.message}</li>
              ))}
            </ul>
          ) : null}
          <button type="button" className="btn" onClick={() => { void configQuery.refetch() }}>Retry</button>
        </div>
      </section>
    )
  }

  if (configQuery.isPending || !data || !activeTab) {
    return (
      <section className="view settings-view" aria-labelledby="view-title">
        <div className="status-card" role="status">Loading configuration…</div>
      </section>
    )
  }

  const activeLayers = new Set(activeTab.layers)
  const needle = search.trim().toLowerCase()
  const visible = data.properties.filter((property) => property.conditional.visible && matchesSearch(property, needle))
  const groups = groupedProperties(visible)

  return (
    <section className="view settings-view" aria-labelledby="view-title">
      <p className="settings-readonly" role="note">
        Read-only view. Editing, reset and saving arrive in a later slice; nothing here changes your files.
      </p>

      {focus?.fallbackScreen ? (
        <p className="settings-focus-note" role="note">
          {screenLabel(focus.fallbackScreen)} arrives in a later slice; All settings focused the matching setting instead.
        </p>
      ) : null}
      {focus && !focusMatch && (focus.property || focus.section) ? (
        <p className="settings-focus-note" role="status">
          The referenced setting or section is not available in this configuration.
        </p>
      ) : null}

      <SettingsNotices data={data} selectedRepo={selectedRepo} onSelectRepo={setSelectedRepo} />

      <LayerTabs tabs={data.tabs} activeId={activeTab.id} onSelect={setActiveTabId} />

      <div
        className="settings-panel"
        id="config-panel"
        role="tabpanel"
        aria-labelledby={`config-tab-${activeTab.id}`}
      >
        <p className="settings-tab-description">
          <b>{activeTab.label}:</b> {activeTab.description}{" "}
          {data.layers.filter((layer) => activeTab.layers.includes(layer.id)).map((layer) => (
            <span key={layer.id} className={`layer-pill${layer.present ? " is-present" : ""}`}>
              {`${layer.label}: ${layer.source}${layer.present ? "" : " (absent)"}`}
            </span>
          ))}
        </p>

        {activeTab.id === "repo" && data.context.repositoryPending ? (
          <div className="settings-pending" role="status">
            <b>Repository required</b>
            <p>{data.context.repositoryPrompt ?? "Select a repository to inspect repository-scoped layers."}</p>
          </div>
        ) : null}

        <div className="settings-search">
          <label htmlFor="settings-search-input">Search settings</label>
          <input
            id="settings-search-input"
            type="search"
            placeholder="Search every setting in this tab"
            value={search}
            onChange={(event) => setSearch(event.target.value)}
          />
          <span className="settings-count" role="status">{`${visible.length} of ${data.properties.filter((property) => property.conditional.visible).length} settings shown`}</span>
        </div>

        {groups.length === 0 ? (
          <p className="empty-filter" role="status">No settings match "{search.trim()}".</p>
        ) : (
          groups.map((group) => (
            <section className="settings-group" key={group.label} aria-labelledby={`settings-group-${group.id}`}>
              <h2 id={`settings-group-${group.id}`} tabIndex={-1}>{group.label}</h2>
              <div className="settings-rows">
                {group.properties.map((property) => (
                  <SettingRow
                    key={`${property.path}-${property.adapter?.adapter ?? ""}-${property.dynamic ? "d" : "s"}`}
                    property={property}
                    activeLayerIds={activeLayers}
                    focused={focusMatch?.kind === "property" && focusMatch.property.path === property.path}
                  />
                ))}
              </div>
            </section>
          ))
        )}
      </div>
    </section>
  )
}
