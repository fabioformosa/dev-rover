import { createHash } from "node:crypto"
import { existsSync } from "node:fs"
import path from "node:path"
import { GitCli } from "../adapters/git.ts"
import { ShellChecks } from "../adapters/checks.ts"
import { LocalMdTracker } from "../adapters/local-md.ts"
import { ReleaseByRepo, releaseAdapter } from "../adapters/release.ts"
import { loadConfig, type ConfigOverride, type DevRoverConfig, type Sources } from "../config/index.ts"
import type { ChecksPort, CiPort, GitPort, ReleasePort, TrackerPort } from "../engine/types.ts"
import { DEFAULT_REPO } from "../engine/types.ts"
import { loadTemplate, loadTemplates, type Template, type Templates } from "../template/index.ts"

/** Adapters this version provides. The others are design, not code yet. */
export const SUPPORTED = {
  tracker: ["local-md"],
  ci: ["none"],
  release: ["none", "command"],
} as const

export class UnsupportedError extends Error {
  constructor(message: string) {
    super(message)
    this.name = "UnsupportedError"
  }
}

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

export function openProject(dir: string, options: { overrides?: ConfigOverride[]; userConfigPath?: string; env?: Record<string, string | undefined>; signal?: AbortSignal } = {}): Project {
  const base = { projectDir: dir, ...(options.overrides ? { overrides: options.overrides } : {}), ...(options.userConfigPath ? { userConfigPath: options.userConfigPath } : {}), ...(options.env ? { env: options.env } : {}) }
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
  const releases = new Map<string, ReleasePort | undefined>()
  const releaseOf = (repo: string) => {
    if (!releases.has(repo)) releases.set(repo, releaseAdapter(repoConfig(repo).release, repoDir, options.signal))
    return releases.get(repo)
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
    tracker: trackerFor(config, dir, templates),
    git: new GitCli({ repoDir, worktreeRoot: path.resolve(dir, config.vcs.worktrees), ...(options.signal ? { signal: options.signal } : {}) }),
    checks: new ShellChecks(options.signal ? { signal: options.signal } : {}),
    ...ciFor(config),
    release: new ReleaseByRepo(releaseOf),
  }
}

function trackerFor(config: DevRoverConfig, dir: string, templates: Templates): TrackerPort {
  const options = config.tracker.options
  switch (config.tracker.adapter) {
    case "local-md":
      return new LocalMdTracker({
        dir: path.resolve(dir, typeof options.dir === "string" ? options.dir : "tasks"),
        prefix: typeof options.prefix === "string" ? options.prefix : "DR",
        templates,
        ...(typeof options.initial_status === "string" ? { initialStatus: options.initial_status } : {}),
      })
    default:
      throw new UnsupportedError(`tracker adapter "${config.tracker.adapter}" is not available in this version of dev-rover: use "local-md"`)
  }
}

function ciFor(config: DevRoverConfig): { ci?: CiPort } {
  if (config.ci.adapter === "none") return {}
  throw new UnsupportedError(`ci adapter "${config.ci.adapter}" is not available in this version of dev-rover: use "none"`)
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
