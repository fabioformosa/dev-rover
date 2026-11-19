import { existsSync } from "node:fs"
import path from "node:path"
import { exec } from "../adapters/exec.ts"
import { resolveModel, type DevRoverConfig } from "../config/index.ts"
import { DEFAULT_REPO } from "../engine/types.ts"
import type { Project } from "./project.ts"

export interface DoctorInput {
  project: Project
  /** "provider/model" of every model OpenCode offers. */
  models: string[]
  /** Ids of the skills OpenCode can load. */
  skills: string[]
}

const ROLES = ["dev", "check-fixer", "reviewer.code", "reviewer.security", "reviewer.test", "coordinator", "ci-fixer"]
const OSMANI = ["test-driven-development", "incremental-implementation", "code-review-and-quality", "interview-me", "spec-driven-development"]

/** What would stop a run, checked before a run finds it. */
export async function doctor({ project, models, skills }: DoctorInput): Promise<string[]> {
  const { config } = project
  const lines: string[] = [`✓ config        ${path.join(project.dir, ".dev-rover", "config.jsonc")}`]
  for (const warning of project.warnings) lines.push(`⚠ config        ${warning}`)
  lines.push(`✓ templates     ${Object.entries(config.plan.templates).map(([type, ref]) => `${type}: ${ref}`).join(" · ")}`)

  try {
    const dir = typeof config.tracker.options.dir === "string" ? config.tracker.options.dir : "tasks"
    const found = existsSync(path.resolve(project.dir, dir))
    lines.push(`${found ? "✓" : "⚠"} tracker       ${config.tracker.adapter} in ${dir}${found ? "" : ": the folder does not exist yet (explore creates it)"}`)
  } catch (error) {
    lines.push(`✗ tracker       ${String(error)}`)
  }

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
  lines.push(`✓ ci            ${config.ci.adapter}`)
  lines.push(`✓ worktrees     ${path.resolve(project.dir, config.vcs.worktrees)}`)
  if (config.vcs.merge.mode === "pull-request") lines.push(`✗ merge         "pull-request" is not available in this version: runs merge with "local-push"`)

  const missing = modelsMissing(config, models)
  lines.push(missing.length === 0
    ? `✓ models        drive "${config.policy.drive}": ${describeDrive(config)}`
    : `✗ models        not offered by OpenCode: ${missing.join(", ")}`)

  const absent = OSMANI.filter((id) => !skills.includes(id))
  lines.push(absent.length === 0
    ? "✓ skills        agent-skills (Addy Osmani) available"
    : `⚠ skills        missing: ${absent.join(", ")} — install with: npx skills add addyosmani/agent-skills`)
  return lines
}

function modelsMissing(config: DevRoverConfig, models: string[]): string[] {
  const missing = new Set<string>()
  for (const role of ROLES) {
    const model = resolveModel(config.drive_modes, config.policy.drive, role)
    if (model === "inherit") continue
    if (!models.includes(`${model.providerID}/${model.id}`)) missing.add(`${model.providerID}/${model.id}`)
  }
  return [...missing]
}

function describeDrive(config: DevRoverConfig): string {
  const models = new Set(ROLES.map((role) => {
    const model = resolveModel(config.drive_modes, config.policy.drive, role)
    return model === "inherit" ? "the model of the session" : `${model.providerID}/${model.id}${model.variant ? `#${model.variant}` : ""}`
  }))
  return [...models].join(", ")
}
