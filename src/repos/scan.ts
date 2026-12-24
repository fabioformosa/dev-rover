import { existsSync, readdirSync, readFileSync, statSync } from "node:fs"
import path from "node:path"
import type { DiscoveryConfig } from "../config/types.ts"

/** Directory names skipped by default: build output and editor state, never a repository. */
export const DEFAULT_SKIP = [
  "node_modules", "build", "dist", "target", "bin", "out", "coverage",
  ".git", ".gradle", ".idea", ".vscode", "__pycache__",
] as const

/** One repository found under the discovery roots. */
export interface RepoHit {
  /** The name work items and routes use: the origin slug, or the folder name when there is no remote. */
  name: string
  /** Every name this repository answers to: the origin slug and the folder name. */
  names: string[]
  /** Absolute path of the repository. */
  path: string
  /** URL of the `origin` remote, when the repository has one. */
  origin?: string
  /** True when this is the project directory itself. */
  root?: boolean
}

/**
 * Finds the repositories under `roots`, without a hand-maintained list. It never descends into a
 * repository (the check is the `.git` entry), so a workspace with hundreds of clones costs a few
 * milliseconds instead of walking their `src/` trees: set `descend_into_repos` to find clones
 * nested inside other clones.
 */
export function scanRepos(projectDir: string, config: DiscoveryConfig = {}): RepoHit[] {
  const roots = config.roots?.length ? config.roots : ["."]
  const depth = config.depth ?? 8
  const skip = new Set(config.skip ?? DEFAULT_SKIP)
  const exclude = (config.exclude ?? []).map((pattern) => globToRegExp(pattern))
  const hits: RepoHit[] = []
  const seen = new Set<string>()

  const record = (dir: string, root: boolean) => {
    const real = path.resolve(dir)
    if (seen.has(real.toLowerCase())) return
    seen.add(real.toLowerCase())
    const origin = originOf(real)
    const slug = origin ? slugOf(origin) : undefined
    const folder = path.basename(real)
    const names = unique([slug, folder].filter((name): name is string => Boolean(name)))
    hits.push({ name: slug ?? folder, names, path: real, ...(origin ? { origin } : {}), ...(root ? { root: true } : {}) })
  }

  const walk = (dir: string, level: number) => {
    if (level > depth) return
    const relative = path.relative(projectDir, dir)
    if (relative && exclude.some((test) => test.test(toSlash(relative)))) return
    if (isRepository(dir)) {
      record(dir, level === 0)
      if (!config.descend_into_repos) return
    }
    let entries
    try {
      entries = readdirSync(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      if (!entry.isDirectory() || skip.has(entry.name)) continue
      walk(path.join(dir, entry.name), level + 1)
    }
  }

  for (const root of roots) {
    const abs = path.resolve(projectDir, root)
    if (existsSync(abs)) walk(abs, 0)
  }
  return hits
}

function isRepository(dir: string): boolean {
  return existsSync(path.join(dir, ".git"))
}

/** The `origin` URL of a repository, from its `.git` config; worktrees keep it in the common dir. */
export function originOf(dir: string): string | undefined {
  try {
    const dotGit = path.join(dir, ".git")
    const stats = statSync(dotGit)
    let gitDir = dotGit
    if (!stats.isDirectory()) {
      const match = /^gitdir:\s*(\S.*)$/m.exec(readFileSync(dotGit, "utf8"))
      if (!match) return undefined
      gitDir = path.resolve(dir, match[1]!.trim())
    }
    let configFile = path.join(gitDir, "config")
    if (!existsSync(configFile)) {
      const common = path.join(gitDir, "commondir")
      if (!existsSync(common)) return undefined
      configFile = path.join(path.resolve(gitDir, readFileSync(common, "utf8").trim()), "config")
    }
    if (!existsSync(configFile)) return undefined
    return originUrl(readFileSync(configFile, "utf8"))
  } catch {
    return undefined
  }
}

function originUrl(config: string): string | undefined {
  let inOrigin = false
  for (const line of config.split(/\r?\n/)) {
    const section = /^\[remote\s+"origin"\]\s*$/i.exec(line.trim())
    if (section) {
      inOrigin = true
      continue
    }
    if (line.trim().startsWith("[")) {
      inOrigin = false
      continue
    }
    if (!inOrigin) continue
    const url = /^\s*url\s*=(.*)$/i.exec(line)
    // Git stores a local path origin with escaped backslashes: C:\\repos\\x.
    if (url) return url[1]!.trim().replaceAll("\\\\", "\\")
  }
  return undefined
}

/** `git@host:org/repo.git` or `https://host/org/repo` -> "repo". */
export function slugOf(url: string): string | undefined {
  // Query strings and fragments can carry credentials and are never part of the repository slug.
  const withoutQuery = url.trim().split(/[?#]/, 1)[0]!
  const clean = trimSlashes(withoutQuery).replace(/\.git$/i, "")
  const name = clean.split(/[/:\\]/).findLast(Boolean)
  return name || undefined
}

/** `git@host:org/repo.git` or `https://host/org/repo` -> "org": the segment before the slug. */
export function ownerOf(url: string): string | undefined {
  const clean = trimSlashes(url.trim()).replace(/\.git$/i, "").replace(/^[a-z][a-z0-9+.-]*:\/\/[^/]+/i, "").replace(/^[^@/\\]+@[^:/\\]+:/, "")
  const segments = clean.split(/[/:\\]/).filter(Boolean)
  return segments.at(-2)
}

/** Trailing slashes and backslashes removed, without backtracking over a run of them. */
function trimSlashes(value: string): string {
  let end = value.length
  while (end > 0 && (value[end - 1] === "/" || value[end - 1] === "\\")) end--
  return value.slice(0, end)
}

function unique(values: string[]): string[] {
  const seen = new Set<string>()
  return values.filter((value) => {
    const key = value.toLowerCase()
    if (seen.has(key)) return false
    seen.add(key)
    return true
  })
}

function toSlash(value: string): string {
  return value.split(path.sep).join("/")
}

/** A small glob: `*` within a segment, `**` across segments, `?` one character. */
function globToRegExp(pattern: string): RegExp {
  const escaped = toSlash(pattern).replace(/[.+^${}()|[\]\\]/g, String.raw`\$&`)
  const body = escaped
    .replaceAll("**/", "(?:.*/)?")
    .replaceAll("**", ".*")
    .replaceAll("*", "[^/]*")
    .replaceAll("?", "[^/]")
  return new RegExp(`^${body}$`, "i")
}
