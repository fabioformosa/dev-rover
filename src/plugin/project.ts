import { createHash } from "node:crypto"
import { existsSync } from "node:fs"
import path from "node:path"
import { CiByRepo } from "../adapters/ci-ops.ts"
import { GitCli } from "../adapters/git.ts"
import { ShellChecks } from "../adapters/checks.ts"
import type { ToolCaller } from "../adapters/invokers.ts"
import { createCi, createForge, createRelease, createTracker, type AdapterContext } from "../adapters/registry.ts"
import { ReleaseByRepo, type SkillRunner } from "../adapters/release.ts"
import { loadConfig, type ConfigOverride, type DevRoverConfig, type LoadOptions, type Sources } from "../config/index.ts"
import type { ChecksPort, CiPort, ForgePort, GitPort, ReleasePort, TrackerPort } from "../engine/types.ts"
import { DEFAULT_REPO } from "../engine/types.ts"
import { loadTemplate, loadTemplates, type Template, type Templates } from "../template/index.ts"

/** Everything a phase needs about the project: configuration, templates and the adapters. */
export interface Project {
  dir: string
  /** Scopes the plugin storage: the same task id in two projects is two runs. */
  key: string
  config: DevRoverConfig
  sources: Sources
  warnings: string[]
  templates: Templates
  exploreTemplates: { container: Template; item: Template }
  repoDir(repo: string): string
  repoConfig(repo: string): DevRoverConfig
  tracker: TrackerPort
  git: GitPort
  checks: ChecksPort
  ci?: CiPort
  forgeFor(repo: string, signal?: AbortSignal): ForgePort | undefined
  release?: ReleasePort
}

/** The directory holding .dev-rover/config.jsonc, from `start` upwards; `fallback` when there is none. */
export function findProjectDir(start: string, fallback: string): string {
  let dir = path.resolve(start)
  for (;;) {
    if (existsSync(path.join(dir, ".dev-rover", "config.jsonc"))) return dir
    const parent = path.dirname(dir)
    if (parent === dir) return fallback
    dir = parent
  }
}

export interface OpenOptions extends Pick<LoadOptions, "overrides" | "userConfigPath" | "env" | "onSubstitution" | "fileContents"> {
  signal?: AbortSignal
  skillRunner?: SkillRunner
  /** The MCP tools of OpenCode, for the "mcp" adapters. */
  tools?: ToolCaller
}

export function openProject(dir: string, options: OpenOptions = {}): Project {
  const base = { projectDir: dir, ...options }
  const resolved = loadConfig({ ...base, repoDir: dir })
  const config = withTrackerDefaults(resolved.config)
  const catalog = config.repos?.catalog ?? {}
  const repoDir = (repo: string) => {
    if (repo === DEFAULT_REPO) return dir
    const entry = catalog[repo]
    if (!entry) throw new Error(`repository "${repo}" is not in repos.catalog`)
    return path.resolve(dir, entry.path)
  }
  const configs = new Map<string, DevRoverConfig>()
  const repoConfig = (repo: string) => {
    if (repo === DEFAULT_REPO) return config
    let found = configs.get(repo)
    if (!found) {
      found = withTrackerDefaults(loadConfig({ ...base, repoDir: repoDir(repo) }).config)
      configs.set(repo, found)
    }
    return found
  }

  const templates = loadTemplates(config.plan.templates, { projectDir: dir, requireAcceptanceCriteria: config.tracker.require_acceptance_criteria })
  const exploreTemplates = { container: loadTemplate(config.explore.templates.container, dir), item: loadTemplate(config.explore.templates.item, dir) }
  const context: AdapterContext = {
    projectDir: dir, repoDir, templates, config,
    ...(options.signal ? { signal: options.signal } : {}),
    ...(options.tools ? { tools: options.tools } : {}),
    ...(options.skillRunner ? { skillRunner: options.skillRunner } : {}),
  }
  const releases = new Map<string, ReleasePort | undefined>()
  const releaseOf = (repo: string) => {
    if (!releases.has(repo)) releases.set(repo, createRelease(context, repoConfig(repo)))
    return releases.get(repo)
  }
  const cis = new Map<string, CiPort | undefined>()
  const ciOf = (repo: string) => {
    if (!cis.has(repo)) cis.set(repo, createCi(context, repoConfig(repo), repoDir(repo)))
    return cis.get(repo)
  }

  return {
    dir,
    key: createHash("sha1").update(path.resolve(dir).toLowerCase()).digest("hex").slice(0, 12),
    config,
    sources: resolved.sources,
    warnings: resolved.warnings,
    templates,
    exploreTemplates,
    repoDir,
    repoConfig,
    tracker: createTracker(context),
    git: new GitCli({ repoDir, worktreeRoot: path.resolve(dir, config.vcs.worktrees), ...(options.signal ? { signal: options.signal } : {}) }),
    checks: new ShellChecks(options.signal ? { signal: options.signal } : {}),
    ...(config.ci.adapter !== "none" ? { ci: new CiByRepo(ciOf) } : {}),
    forgeFor: (repo, signal) => createForge({ ...context, ...(signal ? { signal } : {}) }, repoConfig(repo), repoDir(repo)),
    release: new ReleaseByRepo(releaseOf),
  }
}

const LOGICAL_STATES = ["draft", "ready", "in_progress", "in_review", "done", "blocked"] as const

/**
 * An unmapped state means "do not transition" for a tracker with its own workflow. In local-md the
 * state is just a field of the file: there, an unmapped state is written with its logical name.
 */
function withTrackerDefaults(config: DevRoverConfig): DevRoverConfig {
  if (config.tracker.adapter !== "local-md") return config
  const states = Object.fromEntries(LOGICAL_STATES.map((state) => [state, config.tracker.states[state] ?? state]))
  return { ...config, tracker: { ...config.tracker, states } }
}
