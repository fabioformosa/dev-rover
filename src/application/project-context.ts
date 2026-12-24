import { existsSync } from "node:fs"
import path from "node:path"
import type { DiscoveryConfig } from "../config/types.ts"
import { aliasTarget, matchRepo, normalize } from "../repos/match.ts"
import { scanRepos, type RepoHit } from "../repos/scan.ts"

/** A repository name that is a plain file name: never a path out of .dev-rover/repos or a discovery root. */
export const SAFE_REPOSITORY_NAME = /^[A-Za-z0-9_-][A-Za-z0-9._-]*$/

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

export interface RepositoryIndex {
  /** Resolves a mention (name, origin slug or alias) to one discovered repository, with the shared error messages. */
  hitOf(mention: string): RepoHit
  /** A suggestion for an unresolved mention, for error text. */
  closest(mention: string): string | undefined
}

/** Indexes discovered repositories by every name they answer to and their configured aliases. */
export function indexRepositories(discovered: RepoHit[], discovery: Pick<DiscoveryConfig, "roots" | "aliases"> = {}): RepositoryIndex {
  const aliases = discovery.aliases ?? {}
  const byName = new Map<string, RepoHit[]>()
  for (const hit of discovered) {
    for (const name of new Set(hit.names.map(normalize))) {
      byName.set(name, [...(byName.get(name) ?? []), hit])
    }
  }
  const hitOf = (repo: string): RepoHit => {
    const key = normalize(repo)
    const canonical = aliasTarget(aliases, repo, key)
    const candidates = byName.get(normalize(canonical ?? repo)) ?? []
    if (candidates.length === 1) return candidates[0]!
    if (candidates.length > 1) {
      throw new Error(`repository "${repo}" is ambiguous: ${candidates.map((hit) => hit.path).join(", ")}. Remove the extra clone, or add one of them to repos.discovery.exclude`)
    }
    const suggestion = closestRepos(repo, discovered, aliases)
    const closest = suggestion ? ` Closest: ${suggestion}.` : ""
    const roots = discovery.roots ?? ["."]
    throw new Error(`repository "${repo}" was not found under repos.discovery.roots (${roots.join(", ")}).${closest} Clone it, add its root in repos.discovery.roots, or fix the name`)
  }
  return { hitOf, closest: (mention) => closestRepos(mention, discovered, aliases) }
}

/** The names closest to a mention, for the error of a repository nobody found. */
export function closestRepos(mention: string, hits: RepoHit[], aliases: Record<string, string>): string | undefined {
  const result = matchRepo(mention, hits, { aliases })
  if (result.status === "matched") return result.hit.target.name
  if (result.status === "ambiguous") return result.candidates.map((hit) => hit.target.name).join(", ")
  return result.nearest.map(({ target }) => target.name).join(", ") || undefined
}

/** Scans the repositories a project's discovery settings describe. */
export function discoverRepositories(projectDir: string, discovery: DiscoveryConfig = {}): RepoHit[] {
  return scanRepos(projectDir, discovery)
}

export type RepositorySelectorError = "malformed" | "unknown"

/** Validates a client repository selector: a plain repository name, never a path or traversal. */
export function safeRepositorySelector(selector: string): boolean {
  return typeof selector === "string"
    && selector.length > 0
    && selector.length <= 128
    && SAFE_REPOSITORY_NAME.test(selector)
    && !selector.includes("..")
    && !selector.includes("/")
    && !selector.includes("\\")
    && !selector.includes("\0")
}

export interface ResolvedRepository {
  /** The canonical repository name used by dev-rover: the origin slug or folder name. */
  name: string
  /** Absolute path of the repository checkout. */
  path: string
  /** Every name this repository answers to. */
  names: string[]
}

/** Resolves a validated repository selector against discovered repositories without reading any path from the client. */
export function resolveRepositorySelector(discovered: RepoHit[], selector: string, aliases: Record<string, string> = {}): ResolvedRepository | undefined {
  const key = normalize(selector)
  const canonical = aliasTarget(aliases, selector, key)
  const wanted = canonical === undefined ? [key] : [key, normalize(canonical)]
  for (const hit of discovered) {
    const names = new Set([hit.name, ...hit.names].map(normalize))
    if (wanted.some((name) => names.has(name))) {
      return { name: hit.name, path: hit.path, names: hit.names }
    }
  }
  return undefined
}
