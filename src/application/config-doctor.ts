import { DRIVE_LAYERS } from "../config/models.ts"
import { doctor, projectFailure } from "../plugin/doctor.ts"
import { openProject } from "../plugin/project.ts"
import { requiredSkills } from "../plugin/skills.ts"
import type { ConfigDoctorReport } from "../ui/contracts/index.ts"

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
  try {
    const project = openProject(input.projectDir, {
      env: input.env,
      userConfigPath: input.userConfigPath,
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
    return {
      lines: [...report.lines],
      findings: report.findings.map((finding) => ({ ...finding })),
    }
  } catch (error) {
    const report = projectFailure(input.projectDir, error, {
      userConfigPath: input.userConfigPath,
    })
    return {
      lines: [...report.lines],
      findings: report.findings.map((finding) => ({ ...finding })),
    }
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
