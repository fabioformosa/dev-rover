import type {
  DiscoveryMcpSection,
  DiscoveryMcpServer,
  DiscoveryMcpStatus,
  DiscoveryModelsSection,
  DiscoveryPrerequisitesSection,
  DiscoveryPrerequisiteStatus,
  DiscoverySectionStatus,
  DiscoverySkill,
  DiscoverySkillsSection,
  DiscoverySnapshot,
} from "../../../src/ui/contracts/index.ts"
import type { FetchLike } from "../api.ts"
import { errorMessage } from "../errors.ts"
import { useDiscovery, useRefreshDiscovery } from "../queries.ts"

export interface ConnectViewProps {
  readonly fetchImpl?: FetchLike
  readonly activeProjectId: string | null
  readonly unavailableMessage?: string
}

const MCP_STATUS_LABEL: Record<DiscoveryMcpStatus, string> = {
  connected: "Connected",
  pending: "Pending",
  auth_required: "Sign-in required",
  failed: "Failed",
  disabled: "Disabled",
  unknown: "Unknown",
}

const MCP_STATUS_PILL: Record<DiscoveryMcpStatus, string> = {
  connected: "ok",
  pending: "warn",
  auth_required: "warn",
  failed: "error",
  disabled: "unknown",
  unknown: "unknown",
}

const PREREQUISITE_LABEL: Record<DiscoveryPrerequisiteStatus, string> = {
  ok: "OK",
  warning: "Warning",
  error: "Error",
  unknown: "Unknown",
}

const PREREQUISITE_PILL: Record<DiscoveryPrerequisiteStatus, string> = {
  ok: "ok",
  warning: "warn",
  error: "error",
  unknown: "unknown",
}

function sectionNotice(title: string, status: DiscoverySectionStatus, detail?: string, guidance?: string) {
  if (status === "ok") return null
  return (
    <div className="discovery-notice" role="status">
      <b>{`${title} discovery ${status === "failed" ? "failed" : "is unavailable"}`}</b>
      {detail ? <p>{detail}</p> : null}
      {guidance ? <p>{guidance}</p> : null}
    </div>
  )
}

function mcpGuidance(status: DiscoveryMcpStatus): string | undefined {
  switch (status) {
    case "auth_required":
      return "Sign in to this MCP server in OpenCode (/mcps), then Refresh."
    case "failed":
      return "Check this MCP server in OpenCode (/mcps), then Refresh."
    case "disabled":
      return "Enable this MCP server in OpenCode, then Refresh."
    case "pending":
      return "Wait for this MCP server to finish connecting, then Refresh."
    case "unknown":
      return "OpenCode did not report this server's state. Check it in OpenCode (/mcps), then Refresh."
    case "connected":
      return undefined
  }
}

function requiredByText(entries: DiscoveryMcpServer["requiredBy"]): string {
  if (!entries || entries.length === 0) return ""
  return entries.map((entry) => entry.scope ? `${entry.port} (${entry.scope})` : entry.port).join(", ")
}

function McpSection({ section }: { readonly section: DiscoveryMcpSection }) {
  const notice = sectionNotice("MCP servers", section.status, section.detail, section.guidance)
  return (
    <section className="discovery-section" aria-labelledby="discovery-mcp-title">
      <h3 id="discovery-mcp-title" className="discovery-section-title">
        MCP servers <span className="discovery-count">{section.items.length}</span>
      </h3>
      {notice}
      {section.status === "ok" && section.items.length === 0 ? <p className="discovery-empty">No MCP servers reported by OpenCode.</p> : null}
      {section.status === "ok" && section.items.length > 0 ? (
        <ul className="discovery-list">
          {section.items.map((server) => {
            const guidance = mcpGuidance(server.status)
            const requiredBy = requiredByText(server.requiredBy)
            return (
              <li key={server.name} className="discovery-item">
                <div className="discovery-item-head">
                  <span className="discovery-item-name">
                    <b>{server.title ?? server.name}</b>
                    {server.title && server.title !== server.name ? <code>{server.name}</code> : null}
                  </span>
                  <span className={`pill ${MCP_STATUS_PILL[server.status]}`}>{MCP_STATUS_LABEL[server.status]}</span>
                </div>
                <div className="discovery-meta">
                  <span>Tools:</span>{" "}
                  {server.tools.length > 0
                    ? server.tools.map((tool) => <code key={tool} className="discovery-chip">{tool}</code>)
                    : <span className="discovery-muted">none reported</span>}
                </div>
                {requiredBy ? <p className="discovery-meta"><span>Required by:</span> {requiredBy}</p> : null}
                {server.error ? <div className="fixbox discovery-error">{server.error}</div> : null}
                {guidance ? <div className="fixbox">{guidance}</div> : null}
              </li>
            )
          })}
        </ul>
      ) : null}
    </section>
  )
}

function SkillItem({ skill }: { readonly skill: DiscoverySkill }) {
  return (
    <li className="discovery-item">
      <div className="discovery-item-head">
        <span className="discovery-item-name">
          <b>{skill.name}</b>
          {skill.name !== skill.id ? <code>{skill.id}</code> : null}
        </span>
        <span className="discovery-pills">
          <span className={`pill ${skill.installed ? "ok" : "error"}`}>{skill.installed ? "Installed" : "Missing"}</span>
          {skill.required ? <span className="pill vi">Required</span> : null}
        </span>
      </div>
      {skill.description ? <p className="discovery-description">{skill.description}</p> : null}
      {skill.requiredBy && skill.requiredBy.length > 0 ? (
        <p className="discovery-meta"><span>Required by:</span> {skill.requiredBy.join(", ")}</p>
      ) : null}
    </li>
  )
}

function SkillsSection({ section }: { readonly section: DiscoverySkillsSection }) {
  const notice = sectionNotice("Installed skills", section.status, section.detail, section.guidance)
  const missing = section.items.filter((skill) => !skill.installed)
  return (
    <section className="discovery-section" aria-labelledby="discovery-skills-title">
      <h3 id="discovery-skills-title" className="discovery-section-title">
        Agent skills <span className="discovery-count">{section.items.length}</span>
      </h3>
      {notice}
      {missing.length > 0 ? (
        <div className="fixbox">
          Install missing skills with <code>npx skills add addyosmani/agent-skills</code>
          {missing.some((skill) => skill.requiredBy?.includes("release") || skill.requiredBy?.some((reason) => reason.startsWith("release:"))) 
            ? " or choose an available skill for the release adapter" : ""}
          , then Refresh.
        </div>
      ) : null}
      {section.status === "ok" && section.items.length === 0 ? <p className="discovery-empty">No agent skills reported by OpenCode.</p> : null}
      {section.status === "ok" && section.items.length > 0 ? (
        <ul className="discovery-list">
          {section.items.map((skill) => <SkillItem key={skill.id} skill={skill} />)}
        </ul>
      ) : null}
    </section>
  )
}

function ModelsSection({ section }: { readonly section: DiscoveryModelsSection }) {
  const notice = sectionNotice("Models", section.status, section.detail, section.guidance)
  const missingRefs = section.configured?.filter((entry) => !entry.offered) ?? []
  return (
    <section className="discovery-section" aria-labelledby="discovery-models-title">
      <h3 id="discovery-models-title" className="discovery-section-title">
        Models <span className="discovery-count">{section.items.length}</span>
      </h3>
      {notice}
      {missingRefs.length > 0 ? (
        <div className="fixbox">
          Configured models not offered by the host: {missingRefs.map((entry) => `${entry.layer} ${entry.ref}`).join(", ")}. Open <code>/dev-rover setup</code> → AI Models and map an offered model, or select <code>manual</code>, then Refresh.
        </div>
      ) : null}
      {section.status === "ok" ? (
        <>
          {section.items.length === 0 ? <p className="discovery-empty">No model providers reported by OpenCode.</p> : (
            <ul className="discovery-list">
              {section.items.map((provider) => (
                <li key={provider.providerID} className="discovery-item">
                  <div className="discovery-item-head">
                    <span className="discovery-item-name">
                      <b>{provider.name ?? provider.providerID}</b>
                      {provider.name ? <code>{provider.providerID}</code> : null}
                    </span>
                    <span className="pill muted">{`${provider.models.length} models`}</span>
                  </div>
                  {provider.models.length > 0 ? (
                    <div className="discovery-meta">
                      {provider.models.map((model) => (
                        <span key={model.id} className="discovery-model">
                          <span>{model.name ?? model.id}</span>
                          {model.name && model.name !== model.id ? <code>{model.id}</code> : null}
                        </span>
                      ))}
                    </div>
                  ) : <p className="discovery-muted">No models offered.</p>}
                </li>
              ))}
            </ul>
          )}
          {section.configured && section.configured.length > 0 ? (
            <div className="discovery-subsection">
              <h4>Configured references</h4>
              <ul className="discovery-configured">
                {section.configured.map((entry) => (
                  <li key={entry.layer}>
                    <span className="pill vi">{entry.layer}</span>
                    <code>{entry.ref}</code>
                    <span className={`pill ${entry.offered ? "ok" : "error"}`}>{entry.offered ? "Offered" : "Not offered"}</span>
                  </li>
                ))}
              </ul>
            </div>
          ) : null}
        </>
      ) : null}
    </section>
  )
}

function PrerequisitesSection({ section }: { readonly section: DiscoveryPrerequisitesSection }) {
  const notice = sectionNotice("Prerequisites", section.status, section.detail, section.guidance)
  const missing = section.items.filter((item) => item.status !== "ok")
  return (
    <section className="discovery-section" aria-labelledby="discovery-prerequisites-title">
      <h3 id="discovery-prerequisites-title" className="discovery-section-title">
        Prerequisites <span className="discovery-count">{missing.length}</span>
      </h3>
      {notice}
      {missing.length === 0 && section.status === "ok" ? (
        <p className="discovery-empty">No missing prerequisites detected.</p>
      ) : null}
      {missing.length > 0 ? (
        <ul className="discovery-list">
          {missing.map((item) => (
            <li key={item.id} className="discovery-item">
              <div className="discovery-item-head">
                <span className="discovery-item-name">
                  <b>{item.scope ? `${item.port} (${item.scope})` : item.port}</b>
                </span>
                <span className={`pill ${PREREQUISITE_PILL[item.status]}`}>{PREREQUISITE_LABEL[item.status]}</span>
              </div>
              <p className="discovery-message">{item.message}</p>
              {item.action ? <div className="fixbox">{item.action}</div> : null}
            </li>
          ))}
        </ul>
      ) : null}
    </section>
  )
}

function DiscoverySections({ snapshot }: { readonly snapshot: DiscoverySnapshot }) {
  return (
    <div className="discovery-sections">
      <McpSection section={snapshot.sections.mcp} />
      <SkillsSection section={snapshot.sections.skills} />
      <ModelsSection section={snapshot.sections.models} />
      <PrerequisitesSection section={snapshot.sections.prerequisites} />
    </div>
  )
}

/** Connect's read-only "Discovered in OpenCode" panel: environment snapshot and explicit refresh. */
export function ConnectView({ fetchImpl, activeProjectId, unavailableMessage }: ConnectViewProps) {
  const discovery = useDiscovery(activeProjectId, fetchImpl)
  const refresh = useRefreshDiscovery(fetchImpl)

  if (!activeProjectId) {
    return (
      <section className="view connect-view" aria-labelledby="discovered-title">
        <div className="status-card" role="status">
          {unavailableMessage ?? "Select or add a project to discover its OpenCode environment."}
        </div>
      </section>
    )
  }

  const refreshForProject = refresh.variables === activeProjectId
  const refreshing = refresh.isPending && refreshForProject
  const refreshError = refreshForProject ? refresh.error : undefined
  const data = discovery.data
  const error = discovery.error ?? refreshError
  const retry = () => {
    if (refreshError) refresh.mutate(activeProjectId)
    else void discovery.refetch()
  }

  return (
    <section className="view connect-view" aria-labelledby="discovered-title">
      <div className="discovery-panel">
        <header className="discovery-head">
          <div>
            <p className="eyebrow">Connect</p>
            <h2 id="discovered-title" className="discovery-title">Discovered in OpenCode</h2>
          </div>
          {data ? (
            <div className="discovery-refresh">
              <span className="discovery-refreshed">
                Last refreshed: <time dateTime={data.generatedAt}>{data.generatedAt}</time>
              </span>
              <button
                type="button"
                className="btn sm"
                disabled={refreshing}
                aria-busy={refreshing}
                onClick={() => refresh.mutate(activeProjectId)}
              >
                {refreshing ? "Refreshing…" : "Refresh"}
              </button>
            </div>
          ) : null}
        </header>

        <p className="settings-readonly" role="note">
          Read-only discovery. Integration editing, testing connections and signing in to MCP servers are hidden in this slice:
          use <code>/mcps</code> in OpenCode for sign-in and connection status; credentials stay in OpenCode, never stored by dev-rover.
        </p>

        {error && data ? (
          <div className="error-banner discovery-error-banner" role="alert">
            <div>
              <b>Environment discovery could not be refreshed</b>
              <p>{errorMessage(error, "The local server could not read the environment discovery snapshot.")}</p>
            </div>
            <button type="button" className="btn sm" onClick={retry}>Retry</button>
          </div>
        ) : null}

        {!data && discovery.isPending ? (
          <div className="status-card" role="status" aria-live="polite">Discovering your OpenCode environment…</div>
        ) : null}

        {!data && !discovery.isPending ? (
          <div className="error-card" role="alert">
            <h2>Environment discovery could not be loaded</h2>
            <p>{errorMessage(discovery.error, "The local server could not read the environment discovery snapshot.")}</p>
            <button type="button" className="btn" onClick={() => { void discovery.refetch() }}>Retry</button>
          </div>
        ) : null}

        {data ? <DiscoverySections snapshot={data} /> : null}
      </div>
    </section>
  )
}
