import { existsSync, statSync } from "node:fs"
import { homedir } from "node:os"
import { defaultUserConfigPath } from "../config/load.ts"
import { redactSensitiveText } from "../config/redact.ts"
import { doctor, projectFailure, type DoctorFinding, type DoctorInput, type DoctorReport } from "./doctor.ts"
import type { DiscoveryService } from "./discovery.ts"
import {
  DiagnosticTargetSchema,
  DiagnosticsReportSchema,
  type DiagnosticFinding,
  type DiagnosticTarget,
  type DiagnosticsReport,
  type DiscoverySnapshot,
  type DiscoverySectionStatus,
} from "../ui/contracts/index.ts"
import type { UiHost } from "../ui/server/host.ts"
import { ProjectsRegistryStore } from "../ui/server/registry.ts"
import { openProject } from "../plugin/project.ts"

export type DiagnosticsOutcome =
  | { readonly kind: "report"; readonly report: DiagnosticsReport }
  | { readonly kind: "unknown-project" }
  | { readonly kind: "project-unavailable" }

export interface DiagnosticsServiceOptions {
  readonly registryPath: string
  readonly env?: Record<string, string | undefined>
  readonly home?: string
  readonly userConfigPath?: string
  readonly now?: () => number
  readonly discoveries: DiscoveryService
}

interface ProjectEntryLike {
  readonly id: string
  readonly name: string
  readonly path: string
  readonly kind: "single" | "hub"
}

function usableDirectory(dir: string): boolean {
  try {
    return existsSync(dir) && statSync(dir).isDirectory()
  } catch {
    return false
  }
}

function capabilityProbe(status: DiscoverySectionStatus, detail?: string) {
  if (status === "ok") return { status: "ok" as const }
  return { status, ...(detail ? { detail } : {}) } as const
}

/**
 * The doctor inputs the CLI receives from the host, rebuilt from a discovery snapshot:
 * offered models, installed skill ids and MCP tools, plus each capability's probe status.
 */
export function doctorDiscoveryInputs(snapshot: DiscoverySnapshot): Pick<DoctorInput, "models" | "skills" | "tools" | "modelsProbe" | "skillsProbe" | "toolsProbe"> {
  const models = snapshot.sections.models.items.flatMap((provider) =>
    provider.models.map((model) => `${provider.providerID}/${model.id}`))
  const skills = snapshot.sections.skills.items.filter((skill) => skill.installed).map((skill) => skill.id)
  const mcp = snapshot.sections.mcp
  const toolsByServer = new Map(mcp.items.map((server) => [server.name, [...server.tools]]))
  const toolsProbe = capabilityProbe(mcp.status, mcp.detail)
  const inputs: Pick<DoctorInput, "models" | "skills" | "tools" | "modelsProbe" | "skillsProbe" | "toolsProbe"> = {
    models,
    skills,
    modelsProbe: capabilityProbe(snapshot.sections.models.status, snapshot.sections.models.detail),
    skillsProbe: capabilityProbe(snapshot.sections.skills.status, snapshot.sections.skills.detail),
    toolsProbe,
  }
  if (toolsProbe.status === "ok") {
    inputs.tools = async (server: string) => toolsByServer.get(server) ?? []
  }
  return inputs
}

function redactFinding(finding: DoctorFinding, redact: (text: string) => string): DiagnosticFinding {
  const target = redactTarget(finding.target, redact)
  return {
    severity: finding.severity,
    area: redact(finding.area),
    message: redact(finding.message || finding.action),
    action: redact(finding.action),
    ...(target ? { target } : {}),
  }
}

function redactTarget(target: DiagnosticTarget | undefined, redact: (text: string) => string): DiagnosticTarget | undefined {
  if (!target) return undefined
  const candidate = {
    screen: target.screen,
    ...(target.section !== undefined ? { section: redact(target.section) } : {}),
    ...(target.property !== undefined ? { property: redact(target.property) } : {}),
    ...(target.repository !== undefined ? { repository: redact(target.repository) } : {}),
  }
  const parsed = DiagnosticTargetSchema.safeParse(candidate)
  return parsed.success ? parsed.data : undefined
}

function reportFrom(input: {
  generatedAt: number
  report: DoctorReport
  snapshot: DiscoverySnapshot
  substitutions: ReadonlySet<string>
}): DiagnosticsReport {
  const redact = (text: string) => redactSensitiveText(text, input.substitutions)
  const findings = input.report.findings.map((finding) => redactFinding(finding, redact))
  const counts = {
    errors: findings.filter((finding) => finding.severity === "error").length,
    warnings: findings.filter((finding) => finding.severity === "warning").length,
  }
  return DiagnosticsReportSchema.parse({
    generatedAt: new Date(input.generatedAt).toISOString(),
    findings,
    counts,
    discovery: input.snapshot,
  })
}

/**
 * Shared server diagnostics: resolves a registry project, builds a fresh discovery snapshot,
 * feeds it into the shared doctor rules (or converts a load failure through projectFailure),
 * and redacts every free-text field before the report crosses the API.
 */
export class DiagnosticsService {
  private readonly store: ProjectsRegistryStore
  private readonly env: Record<string, string | undefined>
  private readonly home: string | undefined
  private readonly userConfigPath: string | undefined
  private readonly now: () => number
  private readonly discoveries: DiscoveryService

  constructor(options: DiagnosticsServiceOptions) {
    this.store = new ProjectsRegistryStore({ filePath: options.registryPath })
    this.env = options.env ?? process.env
    this.home = options.home
    this.userConfigPath = options.userConfigPath
    this.now = options.now ?? Date.now
    this.discoveries = options.discoveries
  }

  async diagnose(projectId: string, host: UiHost): Promise<DiagnosticsOutcome> {
    const registry = await this.store.read()
    const project = registry.projects.find((entry) => entry.id === projectId) as ProjectEntryLike | undefined
    if (!project) return { kind: "unknown-project" }
    if (!usableDirectory(project.path)) return { kind: "project-unavailable" }

    const discovery = await this.discoveries.discover(projectId, host)
    if (discovery.kind === "unknown-project") return { kind: "unknown-project" }
    if (discovery.kind === "project-unavailable") return { kind: "project-unavailable" }
    const snapshot = discovery.snapshot

    const substitutions = new Set<string>()
    const collect = (value: string) => {
      if (value) substitutions.add(value)
    }
    const env = this.env
    const userConfigPath = this.userConfigPath ?? defaultUserConfigPath(env, this.home ?? homedir())
    let report: DoctorReport
    try {
      const opened = openProject(project.path, { env, userConfigPath, onSubstitution: collect })
      report = await doctor({
        project: opened,
        ...doctorDiscoveryInputs(snapshot),
        env,
      })
    } catch (error) {
      report = projectFailure(project.path, error, { env, userConfigPath, onSubstitution: collect })
    }
    return {
      kind: "report",
      report: reportFrom({ generatedAt: this.now(), report, snapshot, substitutions }),
    }
  }
}
