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

/** One line per port: the adapter, where it comes from, and for MCP the tools it needs. */
async function describeAdapter(port: string, resolved: ResolvedAdapter, tools: DoctorInput["tools"], detail?: () => string): Promise<string> {
  const label = port.padEnd(13)
  const origin = resolved.source === "built-in" ? "" : ` (preset ${resolved.source})`
  const head = `${resolved.name}${resolved.base !== resolved.name ? ` → ${resolved.base}` : ""}${origin}`
  if (resolved.base === "local-md") {
    const text = detail?.() ?? ""
    return `${text.includes("does not exist") ? "⚠" : "✓"} ${label} ${head} ${text}`.trimEnd()
  }
  if (resolved.base !== "mcp") return `✓ ${label} ${head}`
  const server = String(resolved.options.server ?? "")
  if (!tools) return `✓ ${label} ${head} · MCP server ${server}`
  const offered = await tools(server)
  if (offered.length === 0) return `✗ ${label} ${head} · MCP server "${server}" offers no tools: configure it in OpenCode and sign in (/mcps)`
  const missing = toolsOf(resolved).filter((tool) => !offered.includes(tool))
  return missing.length === 0
    ? `✓ ${label} ${head} · MCP server ${server}: ${toolsOf(resolved).length} tools found`
    : `✗ ${label} ${head} · MCP server "${server}" lacks: ${missing.join(", ")}`
}

/** What would stop a run, checked before a run finds it. */
export async function doctor({ project, models, skills, tools }: DoctorInput): Promise<string[]> {
  const { config } = project
  const lines: string[] = [`✓ config        ${path.join(project.dir, ".dev-rover", "config.jsonc")}`]
  for (const warning of project.warnings) lines.push(`⚠ config        ${warning}`)
  const templates = Object.entries(config.plan.templates).map(([type, ref]) => `${type === "*" ? "any" : type}: ${ref}`)
  lines.push(`✓ work item templates: ${templates.join(" · ")}`)

  lines.push(await describeAdapter("tracker", resolveAdapter("tracker", config.tracker, { projectDir: project.dir, packages: config.adapters }), tools, () => {
    const dir = typeof config.tracker.options.dir === "string" ? config.tracker.options.dir : "tasks"
    return existsSync(path.resolve(project.dir, dir)) ? `in ${dir}` : `in ${dir}: the folder does not exist yet (explore creates it)`
  }))

  const repos = [DEFAULT_REPO, ...Object.keys(config.repos?.catalog ?? {})]
  for (const repo of repos) {
    const label = repo === DEFAULT_REPO ? "repository" : `repo ${repo}`
    try {
      const dir = project.repoDir(repo)
      const remote = await exec("git", ["remote", "get-url", "origin"], { cwd: dir })
      const main = project.repoConfig(repo).vcs.main_branch ?? "main"
      if (remote.code !== 0) {
        lines.push(`${repo === DEFAULT_REPO && repos.length > 1 ? "⚠" : "✗"} ${label.padEnd(13)} ${dir}: no remote "origin" (dev-rover merges by pushing to it)`)
        continue
      }
      const checks = project.repoConfig(repo).checks
      lines.push(`✓ ${label.padEnd(13)} ${dir} · main ${main} · checks: ${checks.map((c) => c.id).join(", ") || "none (nothing verifies the work: add \"checks\")"}`)
    } catch (error) {
      lines.push(`✗ ${label.padEnd(13)} ${String(error)}`)
    }
  }
  lines.push(await describeAdapter("ci", resolveAdapter("ci", config.ci, { projectDir: project.dir, packages: config.adapters }), tools))
  for (const repo of repos) {
    try {
      const release = project.repoConfig(repo).release
      if (release.adapter === "none" || release.adapter === "skill") continue
      const line = await describeAdapter("release", resolveAdapter("release", release, { projectDir: project.dir, packages: config.adapters }), tools)
      lines.push(repo === DEFAULT_REPO ? line : `${line} (${repo})`)
    } catch (error) {
      lines.push(`✗ release       ${repo === DEFAULT_REPO ? "" : `${repo}: `}${error instanceof Error ? error.message : String(error)}`)
    }
  }
  lines.push(`✓ worktrees     ${path.resolve(project.dir, config.vcs.worktrees)}`)
  if (config.vcs.merge.mode === "pull-request") lines.push(`✗ merge         "pull-request" is not available in this version: runs merge with "local-push"`)

  lines.push(describeModels(config, models))
  lines.push(describeRouter(config, models))

  const wanted = requiredSkills(config)
  const absent = wanted.filter((id) => !skills.includes(id))
  lines.push(absent.length === 0
    ? `✓ skills        ${wanted.join(", ")}`
    : `⚠ skills        missing: ${absent.join(", ")} — the sessions run without them; install with: npx skills add addyosmani/agent-skills`)
  for (const repo of repos) {
    try {
      const release = project.repoConfig(repo).release
      if (release.adapter !== "skill") continue
      const id = String(release.options.skill)
      const where = repo === DEFAULT_REPO ? "" : ` of ${repo}`
      lines.push(skills.includes(id) ? `✓ release       skill ${id}${where}` : `✗ release       skill ${id}${where} not found: the [release] legs would fail`)
    } catch {
      // reported with the repository above
    }
  }
  return lines
}

/** The models of every layer mapped, checked against what OpenCode offers, and the default drive mode. */
function describeModels(config: DevRoverConfig, models: string[]): string {
  const modes = config.drive_mode
  const problem = driveModeProblem(modes)
  if (problem) return `✗ models        default ${problem}`
  const mapped = DRIVE_LAYERS.filter((layer) => modes[layer])
  const missing = mapped.flatMap((layer) => {
    const model = layerModel(modes, layer)!
    return models.includes(`${model.providerID}/${model.id}`) ? [] : [`${layer} ${model.providerID}/${model.id}`]
  })
  if (missing.length > 0) return `✗ models        not offered by OpenCode: ${missing.join(", ")}`
  const listed = mapped.map((layer) => `${layer} ${modes[layer]}`).join(", ")
  return modes.default === "manual"
    ? `✓ models        default drive mode "manual": every role uses the model of the session${listed ? ` (mapped: ${listed})` : ""}`
    : `✓ models        default drive mode "${modes.default}": at most ${allowedLayers(modes).map((layer) => `${layer} ${modes[layer]}`).join(", ")}`
}

function describeRouter(config: DevRoverConfig, models: string[]): string {
  const modes = config.drive_mode
  if (modes.default === "manual") return `✓ router        off: drive mode "manual" gives every role the model of the session`
  const offered = allowedLayers(modes)
  if (offered.length < 2) return `✓ router        not needed: drive mode "${modes.default}" allows one model`
  const model = routerModel(config)
  const name = formatModelRef(model)
  if (model !== "inherit" && !models.includes(`${model.providerID}/${model.id}`)) return `✗ router        ${name} is not offered by OpenCode: set router.model`
  return `✓ router        ${name} picks among ${offered.join(", ")} for each assignment`
}
