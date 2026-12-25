import { createHash } from "node:crypto"
import path from "node:path"
import { CiByRepo, OperationCi, type PipelineResolution } from "../adapters/ci-ops.ts"
import { GitCli } from "../adapters/git.ts"
import { ShellChecks } from "../adapters/checks.ts"
import type { ToolCaller } from "../adapters/invokers.ts"
import { createCi, createForge, createRelease, createTracker, type AdapterContext } from "../adapters/registry.ts"
import { ReleaseByRepo, type SkillRunner } from "../adapters/release.ts"
import { resolveEffectiveConfig } from "../application/config-provenance.ts"
import { discoverRepositories, indexRepositories } from "../application/project-context.ts"
import { positiveDuration, resolveWorktreeChecks, type DevRoverConfig, type LoadOptions, type Sources, type WorktreeChecksResolution } from "../config/index.ts"
import type { ChecksPort, CiPort, ForgePort, GitPort, ReleasePort, RepoRef, TrackerPort } from "../engine/types.ts"
import { DEFAULT_REPO } from "../engine/types.ts"
import { normalize, type RepoHit } from "../repos/index.ts"
import { loadTemplate, loadTemplates, type Template, type Templates } from "../template/index.ts"

export { findProjectDir } from "../application/project-context.ts"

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
  /** The repositories found under the discovery roots, as work items name them. */
  repos: RepoRef[]
  /** The same, with paths and remotes: doctor and setup read them. */
  discovered: RepoHit[]
  repoDir(repo: string): string
  repoConfig(repo: string): DevRoverConfig
  /** Effective checks of a repository read from a task worktree working tree through the normal layering. */
  worktreeChecks(repo: string, worktree: string): WorktreeChecksResolution
  /** Where each value of a repository's settings comes from: a file, `detected: …`, or the project. */
  repoSources(repo: string): Sources
  tracker: TrackerPort
  git: GitPort
  checks: ChecksPort
  ci?: CiPort
  /** The CI pipelines of a repository as its CI has them; undefined without CI or when its adapter cannot tell. */
  resolvePipelines(repo: string): Promise<PipelineResolution | undefined>
  forgeFor(repo: string, signal?: AbortSignal): ForgePort | undefined
  release?: ReleasePort
}

export interface OpenOptions extends Pick<LoadOptions, "overrides" | "userConfigPath" | "env" | "onSubstitution" | "fileContents"> {
  signal?: AbortSignal
  skillRunner?: SkillRunner
  /** The MCP tools of OpenCode, for the "mcp" adapters. */
  tools?: ToolCaller
}

export function openProject(dir: string, options: OpenOptions = {}): Project {
  const base = { projectDir: dir, ...options }
  const resolved = resolveEffectiveConfig({ ...base, repoDir: dir })
  const config = withTrackerDefaults(resolved.config)
  const discovery = config.repos?.discovery ?? {}
  const discovered = discoverRepositories(dir, discovery)
  const hitOf = indexRepositories(discovered, discovery).hitOf
  const repoDir = (repo: string) => (repo === DEFAULT_REPO ? dir : hitOf(repo).path)
  const configs = new Map<string, { config: DevRoverConfig; sources: Sources }>()
  const repoResolved = (repo: string) => {
    if (repo === DEFAULT_REPO) return { config, sources: resolved.sources }
    let found = configs.get(repo)
    if (!found) {
      const hit = hitOf(repo)
      const loaded = resolveEffectiveConfig({ ...base, repoDir: hit.path, repoName: hit.name })
      found = { config: withTrackerDefaults(loaded.config), sources: loaded.sources }
      configs.set(repo, found)
    }
    return found
  }
  const repoConfig = (repo: string) => repoResolved(repo).config
  const worktreeChecks = (repo: string, worktree: string): WorktreeChecksResolution => {
    const repoName = repo === DEFAULT_REPO ? undefined : hitOf(repo).name
    return resolveWorktreeChecks({ ...base, worktree, ...(repoName ? { repoName } : {}) })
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
    repos: discovered.map((hit) => ({ name: hit.name, names: hit.names.filter((name) => normalize(name) !== normalize(hit.name)) })),
    discovered,
    repoDir,
    repoConfig,
    worktreeChecks,
    repoSources: (repo) => repoResolved(repo).sources,
    tracker: createTracker(context),
    git: new GitCli({ repoDir, worktreeRoot: path.resolve(dir, config.vcs.worktrees), ...(options.signal ? { signal: options.signal } : {}) }),
    checks: new ShellChecks({ timeout: positiveDuration(config.run.check_timeout), ...(options.signal ? { signal: options.signal } : {}) }),
    ...(config.ci.adapter !== "none" ? { ci: new CiByRepo(ciOf) } : {}),
    resolvePipelines: async (repo) => {
      const ci = ciOf(repo)
      return ci instanceof OperationCi ? ci.resolve() : undefined
    },
    forgeFor: (repo, signal) => createForge({ ...context, ...(signal ? { signal } : {}) }, repoConfig(repo), repoDir(repo)),
    release: new ReleaseByRepo(releaseOf),
  }
}

const LOGICAL_STATES = ["draft", "ready", "in_progress", "in_review", "done", "blocked"] as const

/**
 * A tracker that names its states itself (local-md as a field of the file, GitHub Issues as the key
 * an issue label is chosen by) reads an omitted mapping as the logical name. An explicit null still
 * means comment only, so it is preserved rather than replaced by the logical name.
 */
const LOGICAL_STATE_TRACKERS = new Set(["local-md", "github-issues"])

function withTrackerDefaults(config: DevRoverConfig): DevRoverConfig {
  if (!LOGICAL_STATE_TRACKERS.has(config.tracker.adapter)) return config
  const states = { ...config.tracker.states }
  for (const state of LOGICAL_STATES) if (states[state] === undefined) states[state] = state
  return { ...config, tracker: { ...config.tracker, states } }
}
