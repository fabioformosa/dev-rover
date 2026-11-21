import { existsSync } from "node:fs"
import path from "node:path"
import { exec } from "../adapters/exec.ts"
import { resolveAdapter, toolsOf, type ResolvedAdapter } from "../adapters/registry.ts"
import { allowedLayers, DRIVE_LAYERS, driveModeProblem, formatModelRef, layerModel, type DevRoverConfig } from "../config/index.ts"
import { DEFAULT_REPO } from "../engine/types.ts"
import type { Project } from "./project.ts"
import { routerModel } from "./router.ts"
import { requiredSkills } from "./skills.ts"

export interface DoctorInput {
  project: Project
  /** "provider/model" of every model OpenCode offers. */
  models: string[]
  /** Ids of the skills OpenCode can load. */
  skills: string[]
  /** The tools an MCP server offers in this OpenCode. */
  tools?: (server: string) => Promise<string[]>
}

export interface DoctorFinding {
  severity: "error" | "warning"
  area: string
  action: string
}

interface DoctorCheck {
  line: string
  finding?: DoctorFinding
}

export interface DoctorReport {
  lines: string[]
  findings: DoctorFinding[]
}

function ok(line: string): DoctorCheck {
  return { line: `✓ ${line}` }
}

function issue(severity: DoctorFinding["severity"], area: string, line: string, action: string): DoctorCheck {
  return { line: `${severity === "error" ? "✗" : "⚠"} ${line}`, finding: { severity, area, action } }
}

export function doctorFailure(detail: string, action: string): DoctorReport {
  const check = issue("error", "config", `doctor        ${detail}`, action)
  return { lines: [check.line], findings: check.finding ? [check.finding] : [] }
}

export function renderDoctorReport(report: DoctorReport): string {
  const next = [...new Set((["error", "warning"] as const).flatMap((severity) =>
    report.findings.filter((finding) => finding.severity === severity).map((finding) => finding.action)))]
  const limit = 5
  return [
    `\`\`\`text\n${report.lines.join("\n")}\n\`\`\``,
    next.length ? `**What to fix**\n\n${next.slice(0, limit).map((action) => `- ${action}`).join("\n")}${next.length > limit ? "\n\nSee the report above for the remaining findings." : ""}` : "**No problems found by doctor.** Start with `/dev-rover explore new <idea>`, or use `/dev-rover plan <ID>` for an existing task.",
  ].join("\n\n")
}

/** One line per port: the adapter, where it comes from, and for MCP the tools it needs. */
async function describeAdapter(port: "tracker" | "ci" | "release", label: string, resolved: ResolvedAdapter, tools?: DoctorInput["tools"]): Promise<DoctorCheck> {
  const prefix = label.padEnd(13)
  const origin = resolved.source === "built-in" ? "" : ` (preset ${resolved.source})`
  const head = `${prefix} ${resolved.name}${resolved.base !== resolved.name ? ` → ${resolved.base}` : ""}${origin}`
  if (resolved.base !== "mcp") return ok(head)
  const server = String(resolved.options.server ?? "")
  if (!tools) return ok(`${head} · MCP server ${server}`)
  const offered = await tools(server)
  if (offered.length === 0) return issue("error", port, `${head} · MCP server "${server}" offers no tools: configure it in OpenCode and sign in (/mcps)`,
    `**MCP server \`${server}\` is unavailable.** Open \`/mcps\` in OpenCode and connect or sign in, or check the server name in \`/dev-rover setup\`.`)
  const needed = toolsOf(resolved)
  const missing = needed.filter((tool) => !offered.includes(tool))
  return missing.length === 0
    ? ok(`${head} · MCP server ${server}: ${needed.length} tools found`)
    : issue("error", port, `${head} · MCP server "${server}" lacks: ${missing.join(", ")}`,
      `**MCP server \`${server}\` is missing tools.** Enable the required tools listed above in OpenCode's server configuration, then run doctor again.`)
}

/** What would stop a run, checked before a run finds it. */
export async function doctor({ project, models, skills, tools }: DoctorInput): Promise<DoctorReport> {
  const { config } = project
  const results = [ok(`config        ${path.join(project.dir, ".dev-rover", "config.jsonc")}`)]
  for (const warning of project.warnings) results.push(issue("warning", "config", `config        ${warning}`,
    "**A configuration value could not be loaded.** Set the missing environment variable or restore the referenced file listed above."))
  const templates = Object.entries(config.plan.templates).map(([type, ref]) => `${type === "*" ? "any" : type}: ${ref}`)
  results.push(ok(`work item templates: ${templates.join(" · ")}`))

  const tracker = resolveAdapter("tracker", config.tracker, { projectDir: project.dir, packages: config.adapters })
  if (tracker.base === "local-md") {
    const dir = typeof tracker.options.dir === "string" ? tracker.options.dir : "tasks"
    const line = `tracker       local-md in ${dir}`
    results.push(existsSync(path.resolve(project.dir, dir)) ? ok(line)
      : issue("warning", "tracker", `${line}: the folder does not exist yet (explore creates it)`,
        `**The work item folder \`${dir}\` doesn't exist yet.** That's normal for a new project: \`/dev-rover explore new <idea>\` creates it. If you already have tasks, point Setup → Tracker at their folder.`))
  } else results.push(await describeAdapter("tracker", "tracker", tracker, tools))

  const repos = [DEFAULT_REPO, ...Object.keys(config.repos?.catalog ?? {})]
  for (const repo of repos) {
    const label = repo === DEFAULT_REPO ? "repository" : `repo ${repo}`
    try {
      const dir = project.repoDir(repo)
      const remote = await exec("git", ["remote", "get-url", "origin"], { cwd: dir })
      const main = project.repoConfig(repo).vcs.main_branch ?? "main"
      if (remote.code !== 0) {
        const catalogRoot = repo === DEFAULT_REPO && repos.length > 1
        results.push(issue(catalogRoot ? "warning" : "error", "repository", `${label.padEnd(13)} ${dir}: no remote "origin" (dev-rover merges by pushing to it)`,
          catalogRoot
            ? "**The project root has no `origin`.** Ignore this if only the configured child repositories receive changes; otherwise add the root's Git remote."
            : `**${label} has no Git remote named \`origin\`.** From \`${dir}\`, run \`git remote add origin <repo-url>\` with the repository's push URL.`))
        if (catalogRoot) continue
      }
      const checks = project.repoConfig(repo).checks
      const line = `${label.padEnd(13)} ${dir} · main ${main} · checks: `
      if (checks.length) {
        if (remote.code === 0) results.push(ok(`${line}${checks.map((c) => c.id).join(", ")}`))
      } else results.push(issue("warning", "repository", `${line}none (nothing verifies the work: add "checks")`,
        `**${label} has no local checks.** ${repo === DEFAULT_REPO ? "Open `/dev-rover setup` → Repository and accept the detected commands or enter the command your team uses." : `Add the commands that verify a change to \`${dir}/.dev-rover/repo.jsonc\` under \`checks\`.`}`))
    } catch (error) {
      results.push(issue("error", "repository", `${label.padEnd(13)} ${String(error)}`,
        `**Couldn't check ${label}.** Verify its path and configuration from the error above, and make sure Git is installed.`))
    }
  }
  for (const repo of repos.length === 1 ? repos : repos.slice(1)) {
    const label = repo === DEFAULT_REPO ? "ci" : `ci (${repo})`
    try {
      results.push(await describeAdapter("ci", label, resolveAdapter("ci", project.repoConfig(repo).ci, { projectDir: project.dir, packages: config.adapters }), tools))
    } catch (error) {
      results.push(issue("error", "ci", `${label.padEnd(13)} ${error instanceof Error ? error.message : String(error)}`,
        `**${label} isn't configured correctly.** ${repo === DEFAULT_REPO ? "Open `/dev-rover setup` → CI" : `Edit the CI options in the \`${repo}\` repository's \`repo.jsonc\``} and fill in the missing settings shown above.`))
    }
  }
  for (const repo of repos) {
    try {
      const release = project.repoConfig(repo).release
      if (release.adapter === "none" || release.adapter === "skill") continue
      results.push(await describeAdapter("release", repo === DEFAULT_REPO ? "release" : `release (${repo})`, resolveAdapter("release", release, { projectDir: project.dir, packages: config.adapters }), tools))
    } catch (error) {
      results.push(issue("error", "release", `release       ${repo === DEFAULT_REPO ? "" : `${repo}: `}${error instanceof Error ? error.message : String(error)}`,
        `**Release settings${repo === DEFAULT_REPO ? "" : ` for \`${repo}\``} need attention.** Fix the adapter or options shown above${repo === DEFAULT_REPO ? " in `/dev-rover setup` → Release" : " in that repository's `repo.jsonc`"}.`))
    }
  }
  results.push(ok(`worktrees     ${path.resolve(project.dir, config.vcs.worktrees)}`))
  if (config.vcs.merge.mode === "pull-request") results.push(issue("error", "repository", `merge         "pull-request" is not available in this version: runs merge with "local-push"`,
    "**Pull-request mode isn't supported yet.** Switch to `local-push` in Setup → Repository, provided the target branch allows direct pushes."))

  results.push(describeModels(config, models), describeRouter(config, models))

  const wanted = requiredSkills(config)
  const absent = wanted.filter((id) => !skills.includes(id))
  results.push(absent.length === 0
    ? ok(`skills        ${wanted.join(", ")}`)
    : issue("warning", "skills", `skills        missing: ${absent.join(", ")} — the sessions run without them; install with: npx skills add addyosmani/agent-skills`,
      "**Recommended skills are missing.** Runs can continue without them. To install them, run `npx skills add addyosmani/agent-skills`."))
  for (const repo of repos) {
    try {
      const release = project.repoConfig(repo).release
      if (release.adapter !== "skill") continue
      const id = String(release.options.skill)
      const where = repo === DEFAULT_REPO ? "" : ` of ${repo}`
      results.push(skills.includes(id) ? ok(`release       skill ${id}${where}`)
        : issue("error", "release", `release       skill ${id}${where} not found: the [release] legs would fail`,
          `**Release skill \`${id}\`${where} isn't installed.** Install it in OpenCode or choose an available skill or a different release adapter.`))
    } catch {
      // reported with the repository above
    }
  }
  return { lines: results.map(({ line }) => line), findings: results.flatMap(({ finding }) => finding ? [finding] : []) }
}

/** The models of every layer mapped, checked against what OpenCode offers, and the default drive mode. */
function describeModels(config: DevRoverConfig, models: string[]): DoctorCheck {
  const modes = config.drive_mode
  const problem = driveModeProblem(modes)
  if (problem) return issue("error", "models", `models        default ${problem}`,
    `**No model is set for the default drive mode \`${modes.default}\`.** Open \`/dev-rover setup\` → Models and map that tier, or select \`manual\` to use the session model.`)
  const mapped = DRIVE_LAYERS.filter((layer) => modes[layer])
  const missing = mapped.flatMap((layer) => {
    const model = layerModel(modes, layer)!
    return models.includes(`${model.providerID}/${model.id}`) ? [] : [`${layer} ${model.providerID}/${model.id}`]
  })
  if (missing.length > 0) return issue("error", "models", `models        not offered by OpenCode: ${missing.join(", ")}`,
    "**One or more configured models are unavailable.** Open `/dev-rover setup` → Models and replace the mappings listed above with models available in OpenCode.")
  const listed = mapped.map((layer) => `${layer} ${modes[layer]}`).join(", ")
  return modes.default === "manual"
    ? ok(`models        default drive mode "manual": every role uses the model of the session${listed ? ` (mapped: ${listed})` : ""}`)
    : ok(`models        default drive mode "${modes.default}": at most ${allowedLayers(modes).map((layer) => `${layer} ${modes[layer]}`).join(", ")}`)
}

function describeRouter(config: DevRoverConfig, models: string[]): DoctorCheck {
  const modes = config.drive_mode
  if (modes.default === "manual") return ok(`router        off: drive mode "manual" gives every role the model of the session`)
  const offered = allowedLayers(modes)
  if (offered.length < 2) return ok(`router        not needed: drive mode "${modes.default}" allows one model`)
  const model = routerModel(config)
  const name = formatModelRef(model)
  if (model !== "inherit" && !models.includes(`${model.providerID}/${model.id}`)) return issue("error", "models", `router        ${name} is not offered by OpenCode: set router.model`,
    "**The model that picks a tier is unavailable.** In Setup → Models, set Router model to an available model or `inherit` to use the session model.")
  return ok(`router        ${name} picks among ${offered.join(", ")} for each assignment`)
}
