import { DRIVE_LAYERS } from "../config/models.ts"
import { ConfigError } from "../config/index.ts"
import { redactSubstitutions } from "../config/redact.ts"
import { doctor, projectFailure } from "../plugin/doctor.ts"
import { openProject } from "../plugin/project.ts"
import { requiredSkills } from "../plugin/skills.ts"
import type { ConfigDoctorReport } from "../ui/contracts/index.ts"
import { redactIssueMessage } from "./config-provenance.ts"

/** Host-provided OpenCode availability used by the existing doctor rules. */
export interface ConfigDoctorContext {
  readonly models?: () => readonly string[] | Promise<readonly string[]>
  readonly skills?: () => readonly string[] | Promise<readonly string[]>
  readonly tools?: (server: string) => Promise<string[]>
}

export interface ConfigDoctorInput {
  readonly projectDir: string
  readonly env: Record<string, string | undefined>
  readonly userConfigPath: string
  readonly context?: ConfigDoctorContext
}

/**
 * Runs the same doctor rules as `/dev-rover doctor` after a successful configuration save.
 * Without a host that lists models and skills, the configured model references and required
 * skills are treated as available so only the project's own findings are reported.
 */
export async function runConfigDoctor(input: ConfigDoctorInput): Promise<ConfigDoctorReport> {
  const substitutions = new Set<string>()
  const collect = (value: string) => {
    if (value) substitutions.add(value)
  }
  try {
    const project = openProject(input.projectDir, {
      env: input.env,
      userConfigPath: input.userConfigPath,
      onSubstitution: collect,
    })
    const models = input.context?.models
      ? [...await input.context.models()]
      : configuredModels(project.config)
    const skills = input.context?.skills
      ? [...await input.context.skills()]
      : requiredSkills(project.config)
    const tools = input.context?.tools
    const report = await doctor({
      project,
      models,
      skills,
      ...(tools ? { tools } : {}),
      env: input.env,
    })
    return redactReport(report, substitutions)
  } catch (error) {
    const safeError = error instanceof ConfigError
      ? new ConfigError(error.issues.map((issue) => ({ ...issue, message: redactIssueMessage(issue, substitutions) })))
      : error
    const report = projectFailure(input.projectDir, safeError, {
      userConfigPath: input.userConfigPath,
      onSubstitution: collect,
    })
    return redactReport(report, substitutions)
  }
}

function redactReport(report: ConfigDoctorReport, substitutions: ReadonlySet<string>): ConfigDoctorReport {
  const clean = (text: string) => redactSubstitutions(text, substitutions)
  return {
    lines: report.lines.map(clean),
    findings: report.findings.map((finding) => ({
      severity: finding.severity,
      area: clean(finding.area),
      action: clean(finding.action),
    })),
  }
}

function configuredModels(config: Awaited<ReturnType<typeof openProject>>["config"]): string[] {
  const models = new Set<string>()
  for (const layer of DRIVE_LAYERS) {
    const reference = config.drive_mode[layer]
    if (typeof reference !== "string") continue
    const base = reference.split("#")[0] ?? reference
    if (base.includes("/")) models.add(base)
  }
  if (typeof config.router.model === "string" && config.router.model !== "inherit" && config.router.model.includes("/")) {
    models.add(config.router.model.split("#")[0]!)
  }
  return [...models]
}
