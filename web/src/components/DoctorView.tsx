import type {
  DiagnosticFinding,
  DiagnosticTarget,
  DiagnosticsReport,
  DiscoveryMcpSection,
  DiscoveryMcpStatus,
  DiscoveryPrerequisiteStatus,
  DiscoveryPrerequisitesSection,
  DiscoverySectionStatus,
  DiscoverySnapshot,
} from "../../../src/ui/contracts/index.ts"
import type { FetchLike } from "../api.ts"
import { resolveDiagnosticTarget, targetLabel } from "../diagnostics-navigation.ts"
import { errorMessage } from "../errors.ts"
import { useDiagnostics, useRerunDiagnostics } from "../queries.ts"

export interface DoctorViewProps {
  readonly fetchImpl?: FetchLike
  readonly activeProjectId: string | null
  readonly revision: number
  readonly unavailableMessage?: string
  readonly onNavigate: (target: DiagnosticTarget) => void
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

function areaLabel(area: string): string {
  if (area === "ci") return "CI"
  if (area === "mcp") return "MCP"
  return `${area.charAt(0).toUpperCase()}${area.slice(1)}`
}

function countLabel(count: number, singular: string): string {
  const noun = count === 1 ? singular : `${singular}s`
  return `${count} ${noun}`
}

function actionText(action: string): string {
  return action.replaceAll("**", "").replaceAll("`", "")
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

function requiredByText(entries: DiscoveryMcpSection["items"][number]["requiredBy"]): string {
  if (!entries || entries.length === 0) return ""
  return entries.map((entry) => entry.scope ? `${entry.port} (${entry.scope})` : entry.port).join(", ")
}

function FindingItem({ finding, onNavigate }: { readonly finding: DiagnosticFinding; readonly onNavigate: (target: DiagnosticTarget) => void }) {
  const route = resolveDiagnosticTarget(finding.target)
  const content = (
    <>
      <span className={`doctor-marker ${finding.severity}`} aria-hidden="true">{finding.severity === "error" ? "✕" : "!"}</span>
      <span className="doctor-finding-body">
        <span className="doctor-finding-area">{areaLabel(finding.area)}</span>
        <span className="doctor-finding-message">{finding.message}</span>
        <span className="doctor-finding-action"><b>Suggested action:</b> {actionText(finding.action)}</span>
        {route && finding.target ? <span className="doctor-finding-destination">{targetLabel(finding.target)}</span> : null}
      </span>
    </>
  )
  return (
    <li className="doctor-finding-item">
      {route && finding.target ? (
        <button type="button" className="doctor-finding-button" onClick={() => onNavigate(finding.target!)}>
          {content}
        </button>
      ) : (
        <div className="doctor-finding-static">{content}</div>
      )}
    </li>
  )
}

function FindingSection({
  id,
  title,
  severity,
  findings,
  onNavigate,
}: {
  readonly id: string
  readonly title: string
  readonly severity: "error" | "warning"
  readonly findings: readonly DiagnosticFinding[]
  readonly onNavigate: (target: DiagnosticTarget) => void
}) {
  if (findings.length === 0) return null
  return (
    <section className={`doctor-finding-group is-${severity}`} aria-labelledby={id}>
      <h3 id={id} className="doctor-group-title">
        {title} <span className="discovery-count">{findings.length}</span>
      </h3>
      <ul className="doctor-finding-list">
        {findings.map((finding, index) => (
          <FindingItem key={`${finding.area}-${finding.message}-${index}`} finding={finding} onNavigate={onNavigate} />
        ))}
      </ul>
    </section>
  )
}

function IntegrationPanel({ snapshot }: { readonly snapshot: DiscoverySnapshot }) {
  const { mcp, skills, models } = snapshot.sections
  const notices = [
    sectionNotice("MCP servers", mcp.status, mcp.detail, mcp.guidance),
    sectionNotice("Installed skills", skills.status, skills.detail, skills.guidance),
    sectionNotice("Models", models.status, models.detail, models.guidance),
  ].filter((notice) => notice !== null)
  const installedSkills = skills.items.filter((skill) => skill.installed).length
  const missingSkills = skills.items.length - installedSkills
  const notOffered = models.configured?.filter((entry) => !entry.offered) ?? []
  return (
    <section className="discovery-section doctor-discovery-panel" aria-labelledby="doctor-integrations-title" data-informational="true">
      <h3 id="doctor-integrations-title" className="discovery-section-title">
        Integration availability <span className="discovery-count">{mcp.items.length}</span>
      </h3>
      <p className="doctor-informational-note">Informational discovery from OpenCode. It never changes doctor findings or badge counts.</p>
      {notices}
      {mcp.status === "ok" && mcp.items.length === 0 ? <p className="discovery-empty">No MCP servers reported by OpenCode.</p> : null}
      {mcp.status === "ok" && mcp.items.length > 0 ? (
        <ul className="discovery-list">
          {mcp.items.map((server) => {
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
                <p className="discovery-meta">
                  <span>Tools:</span> {server.tools.length > 0 ? server.tools.join(", ") : "none reported"}
                </p>
                {requiredBy ? <p className="discovery-meta"><span>Required by:</span> {requiredBy}</p> : null}
                {server.error ? <div className="fixbox discovery-error">{server.error}</div> : null}
              </li>
            )
          })}
        </ul>
      ) : null}
      <div className="doctor-discovery-summary">
        <p><b>Skills:</b> {countLabel(installedSkills, "skill")} installed{missingSkills > 0 ? `, ${missingSkills} missing` : ""}</p>
        <p><b>Models:</b> {countLabel(models.items.length, "provider")}{notOffered.length > 0 ? `, ${countLabel(notOffered.length, "configured reference")} not offered` : ""}</p>
      </div>
    </section>
  )
}

function PrerequisitesPanel({ section }: { readonly section: DiscoveryPrerequisitesSection }) {
  const notice = sectionNotice("Prerequisites", section.status, section.detail, section.guidance)
  const missing = section.items.filter((item) => item.status !== "ok")
  return (
    <section className="discovery-section doctor-discovery-panel" aria-labelledby="doctor-prerequisites-title" data-informational="true">
      <h3 id="doctor-prerequisites-title" className="discovery-section-title">
        Missing prerequisites <span className="discovery-count">{missing.length}</span>
      </h3>
      <p className="doctor-informational-note">Informational discovery from OpenCode. It never changes doctor findings or badge counts.</p>
      {notice}
      {section.status === "ok" && missing.length === 0 ? <p className="discovery-empty">No missing prerequisites detected.</p> : null}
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
              {item.action ? <div className="fixbox">{actionText(item.action)}</div> : null}
            </li>
          ))}
        </ul>
      ) : null}
    </section>
  )
}

function DiscoveryPanels({ snapshot }: { readonly snapshot: DiscoverySnapshot }) {
  return (
    <div className="doctor-discovery-panels" aria-label="Discovery information">
      <IntegrationPanel snapshot={snapshot} />
      <PrerequisitesPanel section={snapshot.sections.prerequisites} />
    </div>
  )
}

function ReportView({ report, onNavigate }: { readonly report: DiagnosticsReport; readonly onNavigate: (target: DiagnosticTarget) => void }) {
  const errors = report.findings.filter((finding) => finding.severity === "error")
  const warnings = report.findings.filter((finding) => finding.severity === "warning")
  return (
    <>
      <p className="doctor-summary" role="status">
        <span className="pill error">{countLabel(report.counts.errors, "error")}</span>
        <span className="pill warn">{countLabel(report.counts.warnings, "warning")}</span>
      </p>
      {report.findings.length === 0 ? (
        <div className="doctor-clean" role="status">
          <span className="doctor-marker ok" aria-hidden="true">✓</span>
          <div>
            <h3>No problems found by doctor.</h3>
            <p>Configuration and integrations passed every doctor check.</p>
          </div>
        </div>
      ) : null}
      <FindingSection id="doctor-errors-title" title="Blocking errors" severity="error" findings={errors} onNavigate={onNavigate} />
      <FindingSection id="doctor-warnings-title" title="Warnings" severity="warning" findings={warnings} onNavigate={onNavigate} />
      <DiscoveryPanels snapshot={report.discovery} />
    </>
  )
}

/** Doctor screen: shared blocking errors and warnings with actions, plus separate discovery panels. */
export function DoctorView({ fetchImpl, activeProjectId, revision, unavailableMessage, onNavigate }: DoctorViewProps) {
  const diagnostics = useDiagnostics(activeProjectId, revision, fetchImpl)
  const rerun = useRerunDiagnostics(activeProjectId, revision, fetchImpl)

  if (!activeProjectId) {
    return (
      <section className="view doctor-view" aria-labelledby="view-title">
        <div className="status-card" role="status">
          {unavailableMessage ?? "Select or add a project to run doctor."}
        </div>
      </section>
    )
  }

  const rerunning = rerun.isPending && rerun.variables === activeProjectId
  const data = diagnostics.data
  const error = diagnostics.error ?? rerun.error
  const retry = () => {
    if (rerun.error) rerun.mutate(activeProjectId)
    else void diagnostics.refetch()
  }

  return (
    <section className="view doctor-view" aria-labelledby="view-title">
      <div className="doctor-panel">
        <header className="discovery-head">
          <div>
            <p className="eyebrow">Doctor</p>
            <h2 id="doctor-title" className="discovery-title">Project health</h2>
          </div>
          {data ? (
            <div className="discovery-refresh">
              <span className="discovery-refreshed">
                Last checked: <time dateTime={data.generatedAt}>{data.generatedAt}</time>
              </span>
              <button
                type="button"
                className="btn"
                disabled={rerunning}
                aria-busy={rerunning}
                onClick={() => rerun.mutate(activeProjectId)}
              >
                {rerunning ? "Re-running." : "Re-run"}
              </button>
            </div>
          ) : null}
        </header>

        {error && data ? (
          <div className="error-banner discovery-error-banner" role="alert">
            <div>
              <b>Doctor could not be re-run</b>
              <p>{errorMessage(error, "The local server could not run doctor.")}</p>
            </div>
            <button type="button" className="btn sm" onClick={retry}>Retry</button>
          </div>
        ) : null}

        {!data && diagnostics.isPending ? (
          <div className="status-card" role="status" aria-live="polite" aria-busy="true">
            Running doctor checks and discovery.
          </div>
        ) : null}

        {!data && !diagnostics.isPending ? (
          <div className="error-card" role="alert">
            <h2>Doctor could not be loaded</h2>
            <p>{errorMessage(diagnostics.error, "The local server could not run doctor.")}</p>
            <button type="button" className="btn" onClick={() => { void diagnostics.refetch() }}>Retry</button>
          </div>
        ) : null}

        {data ? <ReportView report={data} onNavigate={onNavigate} /> : null}
      </div>
    </section>
  )
}
