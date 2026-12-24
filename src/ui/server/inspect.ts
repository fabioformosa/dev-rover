import { existsSync, readdirSync, realpathSync, statSync } from "node:fs"
import { homedir } from "node:os"
import path from "node:path"
import { scanRepos } from "../../repos/scan.ts"
import type { ProjectInspection, StaleReason } from "../contracts/index.ts"

export type FolderFailureReason =
  | "invalid-path"
  | "missing"
  | "not-a-directory"
  | "unreadable"
  | "not-a-repository"

const FAILURE_MESSAGES: Record<FolderFailureReason, string> = {
  "invalid-path": "Invalid folder path.",
  missing: "Folder not found.",
  "not-a-directory": "Path is not a directory.",
  unreadable: "Folder cannot be read.",
  "not-a-repository": "No Git repository was found in this folder or its subfolders.",
}

/** A folder that cannot be inspected as a project, with a stable machine reason and safe message. */
export class FolderInspectionError extends Error {
  readonly reason: FolderFailureReason

  constructor(reason: FolderFailureReason) {
    super(FAILURE_MESSAGES[reason])
    this.name = "FolderInspectionError"
    this.reason = reason
  }
}

export interface InspectFolderOptions {
  readonly home?: string
}

/**
 * Validates and expands a typed folder path: `~` and `~/…` use the host home, relative paths and
 * traversal segments (`..`) are rejected, and the result is absolute. Symlinks stay resolvable here;
 * the caller canonicalises with `realpath`.
 */
export function expandUserPath(raw: string, home: string = homedir()): string {
  if (typeof raw !== "string") throw new FolderInspectionError("invalid-path")
  const value = raw.trim()
  if (value.length === 0 || value.includes("\0")) throw new FolderInspectionError("invalid-path")
  const segments = value.split(/[\\/]+/)
  if (segments.includes("..")) throw new FolderInspectionError("invalid-path")
  let expanded = value
  if (value === "~") expanded = home
  else if (value.startsWith("~/") || value.startsWith("~\\")) expanded = path.join(home, value.slice(2))
  if (!path.isAbsolute(expanded)) throw new FolderInspectionError("invalid-path")
  return path.resolve(expanded)
}

/** Inspects a typed folder path, resolving symlinks to a canonical path before classification. */
export function inspectFolderPath(raw: string, options: InspectFolderOptions = {}): ProjectInspection {
  const resolved = expandUserPath(raw, options.home ?? homedir())
  return inspectCanonicalFolder(resolved)
}

/** Inspects an already resolved folder, canonicalising it once more with `realpath`. */
export function inspectCanonicalFolder(folder: string): ProjectInspection {
  if (!folder || folder.includes("\0")) throw new FolderInspectionError("invalid-path")
  const canonical = canonicalDirectory(folder)
  return inspectDirectory(canonical)
}

/** Re-resolves and re-validates a stored canonical path for the active project. */
export type ActivePathValidation =
  | { readonly ok: true; readonly inspection: ProjectInspection }
  | { readonly ok: false; readonly reason: StaleReason }

export function revalidateActivePath(canonicalPath: string): ActivePathValidation {
  let real: string
  try {
    real = realpathSync(canonicalPath)
  } catch (error) {
    return { ok: false, reason: fsStaleReason(error) }
  }
  if (!samePath(real, canonicalPath)) return { ok: false, reason: "path-changed" }
  try {
    if (!statSync(real).isDirectory()) return { ok: false, reason: "not-a-directory" }
    return { ok: true, inspection: inspectDirectory(real) }
  } catch (error) {
    if (error instanceof FolderInspectionError) return { ok: false, reason: inspectionToStale(error.reason) }
    return { ok: false, reason: "unreadable" }
  }
}

function canonicalDirectory(folder: string): string {
  let real: string
  try {
    real = realpathSync(folder)
  } catch (error) {
    throw new FolderInspectionError(fsFailureReason(error))
  }
  let stats
  try {
    stats = statSync(real)
  } catch (error) {
    throw new FolderInspectionError(fsFailureReason(error))
  }
  if (!stats.isDirectory()) throw new FolderInspectionError("not-a-directory")
  try {
    readdirSync(real)
  } catch {
    throw new FolderInspectionError("unreadable")
  }
  return real
}

function inspectDirectory(canonical: string): ProjectInspection {
  const hits = scanRepos(canonical)
  const rootHit = hits.some((hit) => hit.root === true || samePath(hit.path, canonical))
  let kind: ProjectInspection["kind"]
  let repositoryCount: number
  let maxDepth: number
  if (rootHit) {
    kind = "single"
    repositoryCount = 1
    maxDepth = 0
  } else if (hits.length > 0) {
    kind = "hub"
    repositoryCount = hits.length
    maxDepth = hits.reduce((deepest, hit) => Math.max(deepest, depthOf(canonical, hit.path)), 0)
  } else {
    throw new FolderInspectionError("not-a-repository")
  }
  return {
    canonicalPath: canonical,
    name: path.basename(canonical) || path.parse(canonical).root || canonical,
    kind,
    repositoryCount,
    maxDepth,
    hasConfig: existsSync(path.join(canonical, ".dev-rover", "config.jsonc")),
  }
}

function depthOf(root: string, hitPath: string): number {
  const relative = path.relative(root, hitPath)
  if (!relative) return 0
  return relative.split(path.sep).filter((segment) => segment.length > 0).length
}

function fsFailureReason(error: unknown): FolderFailureReason {
  const code = (error as NodeJS.ErrnoException | undefined)?.code
  if (code === "ENOENT") return "missing"
  if (code === "ENOTDIR") return "not-a-directory"
  if (code === "EACCES" || code === "EPERM") return "unreadable"
  if (code === "ELOOP" || code === "ENAMETOOLONG" || code === "EINVAL") return "invalid-path"
  return "unreadable"
}

function fsStaleReason(error: unknown): StaleReason {
  const code = (error as NodeJS.ErrnoException | undefined)?.code
  if (code === "ENOENT") return "missing"
  if (code === "ENOTDIR") return "not-a-directory"
  if (code === "EACCES" || code === "EPERM") return "unreadable"
  return "missing"
}

function inspectionToStale(reason: FolderFailureReason): StaleReason {
  if (reason === "missing") return "missing"
  if (reason === "not-a-directory") return "not-a-directory"
  if (reason === "not-a-repository") return "not-a-repository"
  if (reason === "unreadable") return "unreadable"
  return "path-changed"
}

function samePath(left: string, right: string): boolean {
  const a = path.normalize(left)
  const b = path.normalize(right)
  return process.platform === "win32" ? a.toLowerCase() === b.toLowerCase() : a === b
}
