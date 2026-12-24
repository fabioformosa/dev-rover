import type { AdapterContext } from "../adapters/registry.ts"
import { createForge } from "../adapters/registry.ts"
import { resolveEffectiveConfig } from "./config-provenance.ts"
import { discoverRepositories, indexRepositories } from "./project-context.ts"
import type { PrerequisiteProject } from "./prerequisites.ts"
import type { DevRoverConfig, LoadOptions, Sources } from "../config/index.ts"
import { DEFAULT_REPO } from "../engine/types.ts"

export type PrerequisiteLoadOptions = Pick<LoadOptions, "env" | "userConfigPath" | "onSubstitution">

/**
 * Opens the configuration-derived data the shared prerequisite rules need without constructing the
 * project's adapters or templates, so an unresolvable adapter is an environment prerequisite rather
 * than a configuration load failure. Forge validation still constructs MCP forges through the
 * adapter registry because it validates their operation maps and origins without calling any tool.
 */
export function openPrerequisiteProject(projectDir: string, options: PrerequisiteLoadOptions = {}): PrerequisiteProject {
  const base = {
    projectDir,
    ...(options.env ? { env: options.env } : {}),
    ...(options.userConfigPath ? { userConfigPath: options.userConfigPath } : {}),
    ...(options.onSubstitution ? { onSubstitution: options.onSubstitution } : {}),
  }
  const resolved = resolveEffectiveConfig({ ...base, repoDir: projectDir })
  const config = resolved.config
  const discovery = config.repos?.discovery ?? {}
  const discovered = discoverRepositories(projectDir, discovery)
  const hitOf = indexRepositories(discovered, discovery).hitOf
  const repoDir = (repo: string): string => (repo === DEFAULT_REPO ? projectDir : hitOf(repo).path)
  const configs = new Map<string, { config: DevRoverConfig; sources: Sources }>()
  const repoResolved = (repo: string): { config: DevRoverConfig; sources: Sources } => {
    if (repo === DEFAULT_REPO) return { config, sources: resolved.sources }
    let found = configs.get(repo)
    if (!found) {
      const hit = hitOf(repo)
      const loaded = resolveEffectiveConfig({ ...base, repoDir: hit.path, repoName: hit.name })
      found = { config: loaded.config, sources: loaded.sources }
      configs.set(repo, found)
    }
    return found
  }
  const repoConfig = (repo: string): DevRoverConfig => repoResolved(repo).config
  return {
    dir: projectDir,
    config,
    warnings: resolved.warnings,
    discovered,
    repoConfig,
    repoDir,
    repoSources: (repo) => repoResolved(repo).sources,
    forgeFor: (repo, signal) => {
      const context: AdapterContext = {
        projectDir,
        repoDir,
        // Templates are not read by an MCP forge; the script path is created lazily and never called here.
        templates: undefined as never,
        config,
        ...(signal ? { signal } : {}),
      }
      return createForge(context, repoConfig(repo), repoDir(repo))
    },
  }
}
