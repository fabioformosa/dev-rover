import { existsSync, realpathSync } from "node:fs"
import path from "node:path"
import { redactUrlCredentials } from "../config/redact.ts"
import type { DiscoveryConfig } from "../config/types.ts"
import { scanRepos } from "../repos/scan.ts"
import { aliasTarget, normalize } from "../repos/match.ts"

/** One repository the server can list and resolve selectors against; client input never becomes a path. */
export interface RepositoryTarget {
  /** Safe server-generated selector identifier. */
  id: string
  name: string
  names: string[]
  /** Origin URL with embedded credentials and sensitive query values replaced by markers. */
  origin?: string
  path: string
  kind: "root" | "child"
  /** True for child checkouts of a hub, which own a `.dev-rover/repos/<name>.jsonc` layer. */
  hasHubLayer: boolean
  relativePath: string
}

/** Safe repository identifier: a plain file name, never a path or traversal. */
export const SAFE_REPOSITORY_NAME = /^[A-Za-z0-9_-][A-Za-z0-9._-]*$/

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

/**
 * Lists the repositories of a project with the root project entry first, then discovered child
 * checkouts for hubs. A synthesized root entry represents a hub project folder that is not itself
 * a Git checkout.
 */
export function repositoryTargets(projectDir: string, projectKind: "single" | "hub", discovery: DiscoveryConfig = {}): RepositoryTarget[] {
  const root = path.resolve(projectDir)
  const hits = scanRepos(root, discovery)
  const rootHit = hits.find((hit) => samePath(hit.path, root))
  const rootFallback = rootHit ?? {
    name: path.basename(root) || "repository",
    names: [path.basename(root) || "repository"],
    path: root,
  }
  const rootBase = safeNameOrFallback(rootFallback.name, "root")
  const singleRoot = (id: string): RepositoryTarget => ({
    id,
    name: rootFallback.name,
    names: rootFallback.names,
    ...(rootFallback.origin ? { origin: redactUrlCredentials(rootFallback.origin) } : {}),
    path: root,
    kind: "root",
    hasHubLayer: false,
    relativePath: ".",
  })
  if (projectKind === "single") return [singleRoot(rootBase)]
  const projectReal = realpathIfExists(root)
  const children: RepositoryTarget[] = []
  for (const hit of hits) {
    if (samePath(hit.path, root)) continue
    if (!projectReal) continue
    const hitReal = realpathIfExists(hit.path)
    if (!hitReal || !isInside(projectReal, hitReal)) continue
    const id = uniqueId(safeNameOrFallback(hit.name, "repository"), children)
    children.push({
      id,
      name: hit.name,
      names: hit.names,
      ...(hit.origin ? { origin: redactUrlCredentials(hit.origin) } : {}),
      path: hit.path,
      kind: "child",
      hasHubLayer: true,
      relativePath: relativePathOf(root, hit.path),
    })
  }
  children.sort((left, right) => left.id.localeCompare(right.id))
  // Children keep their canonical selectors; the root is only assigned a non-colliding one.
  const rootTarget = singleRoot(uniqueId(rootBase, children))
  return [rootTarget, ...children]
}

/** Resolves a validated selector by repository id, name, alternative names or configured aliases. */
export function resolveRepositoryTarget(targets: readonly RepositoryTarget[], selector: string, aliases: Record<string, string> = {}): RepositoryTarget | undefined {
  const key = normalize(selector)
  const canonical = aliasTarget(aliases, selector, key)
  const wanted = new Set([key, ...(canonical ? [normalize(canonical)] : [])])
  // Discovered children always win over the synthetic root so the root selector cannot shadow them.
  const ordered = [...targets.filter((target) => target.kind !== "root"), ...targets.filter((target) => target.kind === "root")]
  // Exact server-shaped ids win across all targets before alternative names and aliases.
  for (const target of ordered) {
    if (target.id.toLowerCase() === key || normalize(target.id) === key) return target
  }
  for (const target of ordered) {
    const names = new Set([target.id, target.name, ...target.names].map(normalize))
    if ([...wanted].some((name) => names.has(name))) return target
  }
  return undefined
}

function safeNameOrFallback(name: string, fallback: string): string {
  const cleaned = name.replace(/[^A-Za-z0-9._-]/g, "-").replace(/^[.]+/, "").slice(0, 120)
  if (cleaned && SAFE_REPOSITORY_NAME.test(cleaned) && !cleaned.includes("..")) return cleaned
  return fallback
}

function uniqueId(base: string, existing: readonly RepositoryTarget[]): string {
  const taken = new Set<string>()
  for (const target of existing) {
    for (const name of [target.id, target.name, ...target.names]) {
      taken.add(name.toLowerCase())
      taken.add(normalize(name))
    }
  }
  const isFree = (candidate: string) => !taken.has(candidate.toLowerCase()) && !taken.has(normalize(candidate))
  if (isFree(base)) return base
  for (let suffix = 2; suffix < 1000; suffix++) {
    const candidate = `${base}-${suffix}`
    if (isFree(candidate)) return candidate
  }
  return `${base}-${existing.length}`
}

function relativePathOf(root: string, target: string): string {
  const relative = path.relative(root, target)
  return relative === "" ? "." : relative.split(path.sep).join("/")
}

function realpathIfExists(target: string): string | undefined {
  try {
    if (!existsSync(target)) return undefined
    return realpathSync(target)
  } catch {
    return undefined
  }
}

function samePath(left: string, right: string): boolean {
  const a = path.resolve(left)
  const b = path.resolve(right)
  return process.platform === "win32" ? a.toLowerCase() === b.toLowerCase() : a === b
}

function isInside(root: string, candidate: string): boolean {
  const normalizePath = (value: string) => process.platform === "win32" ? value.toLowerCase() : value
  const relative = path.relative(normalizePath(root), normalizePath(candidate))
  return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative))
}
