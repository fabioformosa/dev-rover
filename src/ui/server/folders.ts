import { randomBytes } from "node:crypto"
import { existsSync, readdirSync, realpathSync, statSync, type Dirent } from "node:fs"
import { homedir } from "node:os"
import path from "node:path"
import type {
  BrowseResponse,
  BrowseRoot,
  FolderCrumb,
  FolderEntry,
  FolderMarker,
  ProjectInspection,
} from "../contracts/index.ts"
import { forbiddenError, notFoundError, UiServiceError, validationError } from "./errors.ts"
import { expandUserPath, FolderInspectionError, inspectCanonicalFolder, type InspectFolderOptions } from "./inspect.ts"

export interface BrowseRootInput {
  readonly label: string
  readonly kind: "home" | "filesystem"
  readonly path: string
}

const FOLDER_ID_PATTERN = /^[A-Za-z0-9_-]{4,64}$/
const MAX_SUGGESTIONS = 20

/** The explicit host roots the picker starts from: the user home and the filesystem roots. */
export function defaultBrowseRoots(home: string = homedir()): BrowseRootInput[] {
  const roots: BrowseRootInput[] = []
  if (existsSync(home)) roots.push({ label: "Home", kind: "home", path: home })
  for (const root of filesystemRoots()) roots.push({ label: root, kind: "filesystem", path: root })
  return roots
}

export function filesystemRoots(): string[] {
  if (process.platform === "win32") {
    const drives: string[] = []
    for (let code = "A".charCodeAt(0); code <= "Z".charCodeAt(0); code++) {
      const root = `${String.fromCharCode(code)}:\\`
      if (existsSync(root)) drives.push(root)
    }
    return drives.length > 0 ? drives : [path.parse(process.cwd()).root]
  }
  return ["/"]
}

interface RootState {
  readonly id: string
  readonly label: string
  readonly kind: "home" | "filesystem"
  readonly canonicalPath: string
}

interface BoundDirectory {
  readonly canonicalPath: string
  readonly rootId: string
}

/**
 * Directory picker service: starts from explicit host roots, addresses every directory by an opaque
 * server-issued identifier bound to that canonical directory, and exposes only directory names plus
 * Git/hub markers. Files are never listed, and links resolving outside the browse root are not
 * navigable.
 */
export class FolderBrowser {
  private readonly roots: RootState[] = []
  private readonly directories = new Map<string, BoundDirectory>()
  private readonly directoryIds = new Map<string, string>()
  private readonly markers = new Map<string, FolderMarker | null>()

  constructor(options: { readonly roots?: readonly BrowseRootInput[]; readonly home?: string } = {}) {
    const home = options.home ?? homedir()
    const inputs = options.roots ?? defaultBrowseRoots(home)
    const seen = new Set<string>()
    for (const input of inputs) {
      let canonical: string
      try {
        canonical = realpathSync(input.path)
        if (!statSync(canonical).isDirectory()) continue
      } catch {
        continue
      }
      const key = canonicalKey(canonical)
      if (seen.has(key)) continue
      seen.add(key)
        const root: RootState = { id: this.issueId(), label: input.label, kind: input.kind, canonicalPath: canonical }
      this.roots.push(root)
      this.bindDirectory(canonical, root.id, root.id)
    }
  }

  get rootList(): BrowseRoot[] {
    return this.roots.map((root) => ({ id: root.id, label: root.label, kind: root.kind }))
  }

  /** Resolves a server-issued folder identifier to its canonical directory, re-checking it is usable. */
  resolveFolderId(id: string, field = "folderId"): string {
    return this.resolveBound(id, field).canonicalPath
  }

  browse(id?: string): BrowseResponse {
    const target = id === undefined ? this.defaultTarget() : this.resolveBound(id, "id")
    const { canonicalPath, root } = target
    const entries = this.listEntries(canonicalPath, root)
    const suggestions = entries.filter((entry) => entry.navigable && entry.marker !== null)
    return {
      roots: this.rootList,
      current: { id: this.bindDirectory(canonicalPath, root.id), name: this.displayName(canonicalPath, root), marker: this.markerOf(canonicalPath) },
      crumbs: this.crumbsFor(canonicalPath, root),
      entries,
      suggestions,
    }
  }

  private defaultTarget(): { canonicalPath: string; root: RootState } {
    const root = this.roots.find((entry) => entry.kind === "home") ?? this.roots[0]
    if (!root) throw new UiServiceError(500, "INTERNAL_ERROR", "No browsable folder is available.")
    return this.resolveRoot(root)
  }

  private resolveBound(id: string, field: string): { canonicalPath: string; root: RootState } {
    this.assertIdentifier(id, field)
    const bound = this.directories.get(id)
    if (!bound) throw notFoundError("Folder is not available.")
    const root = this.roots.find((entry) => entry.id === bound.rootId)
    if (!root) throw notFoundError("Folder is not available.")
    let real: string
    try {
      real = realpathSync(bound.canonicalPath)
    } catch {
      throw notFoundError("Folder is not available.")
    }
    if (!withinRoot(root.canonicalPath, real)) throw forbiddenError("Folder is outside the browse root.")
    if (!samePath(real, bound.canonicalPath)) throw notFoundError("Folder is not available.")
    let stats
    try {
      stats = statSync(real)
    } catch {
      throw notFoundError("Folder is not available.")
    }
    if (!stats.isDirectory()) throw notFoundError("Folder is not available.")
    return { canonicalPath: real, root }
  }

  private resolveRoot(root: RootState): { canonicalPath: string; root: RootState } {
    let real: string
    try {
      real = realpathSync(root.canonicalPath)
    } catch {
      throw notFoundError("Folder is not available.")
    }
    if (!samePath(real, root.canonicalPath)) throw notFoundError("Folder is not available.")
    return { canonicalPath: real, root }
  }

  private listEntries(currentDir: string, root: RootState): FolderEntry[] {
    let dirents
    try {
      dirents = readdirSync(currentDir, { withFileTypes: true })
    } catch {
      throw validationError("Folder cannot be read.", "id")
    }
    const entries: FolderEntry[] = []
    for (const dirent of dirents) {
      if (dirent.name === ".git") continue
      if (!dirent.isDirectory() && !dirent.isSymbolicLink()) continue
      const real = this.realDirectory(path.join(currentDir, dirent.name))
      if (!real) continue
      if (!withinRoot(root.canonicalPath, real)) {
        entries.push({ id: null, name: dirent.name, marker: null, navigable: false, reason: "Link points outside the browse root." })
        continue
      }
      entries.push({
        id: this.bindDirectory(real, root.id),
        name: dirent.name,
        marker: this.markerOf(real),
        navigable: true,
      })
    }
    entries.sort((left, right) => left.name.localeCompare(right.name, undefined, { sensitivity: "base" }))
    return entries
  }

  private realDirectory(candidate: string): string | undefined {
    try {
      const real = realpathSync(candidate)
      return statSync(real).isDirectory() ? real : undefined
    } catch {
      return undefined
    }
  }

  private markerOf(canonicalDir: string): FolderMarker | null {
    const key = canonicalKey(canonicalDir)
    if (this.markers.has(key)) return this.markers.get(key) ?? null
    let marker: FolderMarker | null = null
    try {
      marker = inspectCanonicalFolder(canonicalDir).kind === "single" ? "git" : "hub"
    } catch {
      marker = null
    }
    this.markers.set(key, marker)
    return marker
  }

  private crumbsFor(currentDir: string, root: RootState): FolderCrumb[] {
    const crumbs: FolderCrumb[] = [{
      id: root.id,
      name: root.kind === "home" ? "~" : root.label,
    }]
    if (samePath(currentDir, root.canonicalPath)) return crumbs
    const relative = path.relative(root.canonicalPath, currentDir)
    const segments = relative.split(path.sep).filter(Boolean)
    let accumulated = root.canonicalPath
    for (const segment of segments) {
      accumulated = path.join(accumulated, segment)
      crumbs.push({ id: this.bindDirectory(accumulated, root.id), name: segment })
    }
    return crumbs
  }

  private displayName(canonicalDir: string, root: RootState): string {
    if (samePath(canonicalDir, root.canonicalPath)) return root.kind === "home" ? "~" : root.label
    return path.basename(canonicalDir) || root.label
  }

  private assertIdentifier(id: string, field: string): void {
    if (typeof id !== "string" || !FOLDER_ID_PATTERN.test(id)) throw validationError("Invalid folder identifier.", field)
  }

  private issueId(): string {
    let id = ""
    do {
      id = `d_${randomBytes(9).toString("base64url")}`
    } while (this.directories.has(id))
    return id
  }

  private bindDirectory(canonicalPath: string, rootId: string, fixedId?: string): string {
    const key = `${rootId}\0${canonicalKey(canonicalPath)}`
    const existing = this.directoryIds.get(key)
    if (existing) return existing
    const id = fixedId ?? this.issueId()
    this.directoryIds.set(key, id)
    this.directories.set(id, { canonicalPath, rootId })
    return id
  }
}

/**
 * Direct Git/hub folders near a typed path: uses the typed path's own directory when it is a plain
 * parent directory, and the parent directory when the path is a project folder, a file or missing.
 * Every candidate passes the same inspection as add/inspect; unavailable parents return an empty list.
 */
export function suggestNearbyProjects(rawPath: string, options: InspectFolderOptions = {}): ProjectInspection[] {
  const expanded = expandUserPath(rawPath, options.home ?? homedir())
  const target = nearbyTarget(expanded)
  const canonicalDirectory = existingDirectory(target.directory)
  if (!canonicalDirectory) return []
  const dirents = directoryEntries(canonicalDirectory)
  if (!dirents) return []
  const suggestions: ProjectInspection[] = []
  for (const dirent of dirents) {
    const suggestion = suggestionForEntry(canonicalDirectory, dirent, target.excluded)
    if (suggestion) suggestions.push(suggestion)
    if (suggestions.length >= MAX_SUGGESTIONS) break
  }
  suggestions.sort((left, right) => left.name.localeCompare(right.name, undefined, { sensitivity: "base" }))
  return suggestions
}

interface NearbyTarget {
  readonly directory: string
  readonly excluded?: string
}

function nearbyTarget(expanded: string): NearbyTarget {
  try {
    const real = realpathSync(expanded)
    if (!statSync(real).isDirectory()) return { directory: path.dirname(expanded) }
    return projectKind(real) === "single"
      ? { directory: path.dirname(real), excluded: canonicalKey(real) }
      : { directory: real }
  } catch {
    return { directory: path.dirname(expanded) }
  }
}

function projectKind(canonicalDir: string): ProjectInspection["kind"] | undefined {
  try {
    return inspectCanonicalFolder(canonicalDir).kind
  } catch (error) {
    if (!(error instanceof FolderInspectionError)) throw error
    return undefined
  }
}

function existingDirectory(directory: string): string | undefined {
  try {
    const canonical = realpathSync(directory)
    return statSync(canonical).isDirectory() ? canonical : undefined
  } catch {
    return undefined
  }
}

function directoryEntries(directory: string): Dirent[] | undefined {
  try {
    return readdirSync(directory, { withFileTypes: true })
  } catch {
    return undefined
  }
}

function suggestionForEntry(canonicalDirectory: string, dirent: Dirent, excluded?: string): ProjectInspection | undefined {
  if (dirent.name === ".git") return undefined
  if (!dirent.isDirectory() && !dirent.isSymbolicLink()) return undefined
  const real = existingDirectory(path.join(canonicalDirectory, dirent.name))
  if (!real || !withinRoot(canonicalDirectory, real)) return undefined
  if (excluded && canonicalKey(real) === excluded) return undefined
  try {
    return inspectCanonicalFolder(real)
  } catch (error) {
    if (error instanceof FolderInspectionError) return undefined
    throw error
  }
}

function withinRoot(root: string, candidate: string): boolean {
  const left = canonicalKey(root)
  const right = canonicalKey(candidate)
  if (left === right) return true
  const relative = path.relative(left, right)
  return relative.length > 0 && !relative.startsWith("..") && !path.isAbsolute(relative)
}

function samePath(left: string, right: string): boolean {
  return canonicalKey(path.resolve(left)) === canonicalKey(path.resolve(right))
}

function canonicalKey(value: string): string {
  const normalized = path.normalize(value)
  return process.platform === "win32" ? normalized.toLowerCase() : normalized
}
