import { lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import path from "node:path"
import type { GatePort } from "../engine/types.ts"

/** Safe group name: lowercase letters, digits, dashes and underscores, starting with a letter or digit. */
export const DIRECTIONS_GROUP_PATTERN = /^[a-z0-9][a-z0-9_-]*$/

export type DirectionsScope = "project" | "group" | "repository"

/** One repository discovery found, with the repository configuration that may declare its group. */
export interface DirectionsRepository {
  name: string
  /** Every name the repository answers to, as discovery reports it. */
  names?: readonly string[]
  path: string
  /** True when this repository is the project directory itself. */
  root?: boolean
  config?: { directions_group?: unknown }
}

/** One stored directions file, with its provenance and full content. */
export interface DirectionsEntry {
  scope: DirectionsScope
  /** `project`, the group name, or the repository's canonical name. */
  target: string
  /** Absolute path of the directions file. */
  path: string
  content: string
}

/** The binding precedence instruction the loader sends with every bundle. */
export const DIRECTIONS_PRECEDENCE =
  "Directions precedence is project → group → repository: a narrower level may specialize a broader one " +
  "but must never weaken it. If any direction contradicts a broader one, stop and ask the human."

/** The ordered, source-tagged directions of a work item's repositories. */
export interface DirectionsBundle {
  entries: DirectionsEntry[]
  precedence: string
}

export class DirectionsError extends Error {
  constructor(message: string) {
    super(message)
    this.name = "DirectionsError"
  }
}

export function isValidDirectionsGroup(value: unknown): value is string {
  return typeof value === "string" && DIRECTIONS_GROUP_PATTERN.test(value)
}

export function projectDirectionsFile(projectDir: string): string {
  return path.join(projectDir, ".dev-rover", "directions.md")
}

export function directionsGroupsDir(projectDir: string): string {
  return path.join(projectDir, ".dev-rover", "directions", "groups")
}

export function groupDirectionsFile(projectDir: string, group: string): string {
  if (!isValidDirectionsGroup(group)) {
    throw new DirectionsError(
      `invalid directions group ${JSON.stringify(group)}: expected a safe lowercase name matching ${DIRECTIONS_GROUP_PATTERN.source} ` +
      "for .dev-rover/directions/groups/<group>.md",
    )
  }
  return path.join(directionsGroupsDir(projectDir), `${group}.md`)
}

export function repositoryDirectionsFile(repoDir: string): string {
  return path.join(repoDir, ".dev-rover", "directions.md")
}

function repoKey(dir: string): string {
  const resolved = path.resolve(dir)
  return process.platform === "win32" ? resolved.toLowerCase() : resolved
}

function isRootRepository(repository: DirectionsRepository, projectDir: string): boolean {
  return repository.root === true || repoKey(repository.path) === repoKey(projectDir)
}

function findRepository(repositories: readonly DirectionsRepository[], name: string, projectDir: string): DirectionsRepository {
  const key = name.trim().toLowerCase()
  if (key === "." || key === "the project") {
    const root = repositories.find((repository) => isRootRepository(repository, projectDir))
    if (root) return root
  }
  const matches = uniqueRepositories(repositories.filter((repository) =>
    [repository.name, ...(repository.names ?? [])].some((candidate) => candidate.trim().toLowerCase() === key)))
  if (matches.length === 1) return matches[0]!
  if (matches.length > 1) {
    throw new DirectionsError(`directions repository "${name}" is ambiguous: ${matches.map((repository) => repository.path).join(", ")}`)
  }
  const known = repositories.map((repository) => repository.name).join(", ") || "none"
  throw new DirectionsError(`unknown repository "${name}" for directions: discovered repositories are ${known}`)
}

function uniqueRepositories(repositories: readonly DirectionsRepository[]): DirectionsRepository[] {
  const seen = new Set<string>()
  return repositories.filter((repository) => {
    const key = repoKey(repository.path)
    if (seen.has(key)) return false
    seen.add(key)
    return true
  })
}

export interface ResolvedDirectionsTarget {
  scope: DirectionsScope
  target: string
  path: string
}

interface ResolvedDirectionsTargetInfo extends ResolvedDirectionsTarget {
  /** The project or repository root the directions file must stay inside. */
  root: string
}

function resolveDirectionsTargetInfo(
  projectDir: string,
  repositories: readonly DirectionsRepository[],
  scope: DirectionsScope,
  target?: string,
): ResolvedDirectionsTargetInfo {
  if (scope === "project") {
    return { scope, target: "project", path: projectDirectionsFile(projectDir), root: projectDir }
  }
  if (scope === "group") {
    if (typeof target !== "string" || target.trim() === "") {
      throw new DirectionsError("directions for a group need the group name as target")
    }
    const group = target.trim()
    return { scope, target: group, path: groupDirectionsFile(projectDir, group), root: projectDir }
  }
  if (scope === "repository") {
    if (typeof target !== "string" || target.trim() === "") {
      throw new DirectionsError("directions for a repository need the repository name as target")
    }
    const repository = findRepository(repositories, target, projectDir)
    return { scope, target: repository.name, path: repositoryDirectionsFile(repository.path), root: repository.path }
  }
  throw new DirectionsError(`unknown directions scope ${JSON.stringify(scope)}: expected project, group or repository`)
}

/** Derives and validates the one allowed directions path of the chosen scope and target. */
export function resolveDirectionsTarget(
  projectDir: string,
  repositories: readonly DirectionsRepository[],
  scope: DirectionsScope,
  target?: string,
): ResolvedDirectionsTarget {
  const { scope: resolvedScope, target: resolvedTarget, path: file } = resolveDirectionsTargetInfo(projectDir, repositories, scope, target)
  return { scope: resolvedScope, target: resolvedTarget, path: file }
}

function isWithinRoot(root: string, candidate: string): boolean {
  const relative = path.relative(root, candidate)
  return relative !== "" && !relative.startsWith("..") && !path.isAbsolute(relative)
}

function pathLexists(file: string): boolean {
  try {
    lstatSync(file)
    return true
  } catch {
    return false
  }
}

/**
 * The validated path of a directions target below the expected project or repository root. Any
 * symbolic link on the target or on any path component below the root is refused, even when it
 * stays inside the root; an escaping link is reported as resolving outside the root.
 */
function throwSymbolicLinkError(next: string, realRoot: string, file: string, root: string, label: string): never {
  let resolved: string | undefined
  try {
    resolved = realpathSync.native(next)
  } catch {
    resolved = undefined
  }
  if (resolved !== undefined && !isWithinRoot(realRoot, resolved)) {
    throw new DirectionsError(
      `${label} at ${file} resolves outside its allowed root ${root}: refusing to follow a symbolic link outside the project or repository`,
    )
  }
  if (resolved === undefined) {
    throw new DirectionsError(`${label} at ${file} cannot be resolved safely: ${next} is a symbolic link that is dangling or cyclic`)
  }
  throw new DirectionsError(
    `${label} at ${file} must not traverse a symbolic link: ${next} is a symbolic link; ` +
    `directions must live at the expected path below ${root} without symbolic links`,
  )
}

function resolveDirectionsPath(file: string, root: string, label: string): string {
  const lexicalRoot = path.resolve(root)
  const target = path.resolve(file)
  const relativeToRoot = path.relative(lexicalRoot, target)
  if (relativeToRoot === "" || relativeToRoot.startsWith("..") || path.isAbsolute(relativeToRoot)) {
    throw new DirectionsError(
      `${label} at ${file} resolves outside its allowed root ${root}: refusing to follow a symbolic link outside the project or repository`,
    )
  }
  let realRoot = lexicalRoot
  try {
    realRoot = realpathSync.native(lexicalRoot)
  } catch {
    // The root does not exist yet: its lexical path is the boundary the target must stay under.
  }
  const segments = relativeToRoot.split(path.sep)
  let current = realRoot
  for (let index = 0; index < segments.length; index++) {
    const next = path.join(current, segments[index]!)
    let stat: ReturnType<typeof lstatSync>
    try {
      stat = lstatSync(next)
    } catch {
      // The first component that does not exist: no link can hide below it.
      return path.join(current, ...segments.slice(index))
    }
    if (stat.isSymbolicLink()) throwSymbolicLinkError(next, realRoot, file, root, label)
    if (!stat.isDirectory() && index < segments.length - 1) {
      throw new DirectionsError(`${label} at ${file} cannot be resolved safely: ${next} is not a directory`)
    }
    current = next
  }
  return current
}

function readDirectionsFile(file: string, label: string, root: string): string | undefined {
  const validated = resolveDirectionsPath(file, root, label)
  if (!pathLexists(validated)) return undefined
  const content = readFileSync(validated, "utf8")
  if (content.trim() === "") throw new DirectionsError(`${label} is empty or whitespace-only: expected a Markdown bullet list at ${file}`)
  return content
}

/**
 * Loads the ordered, source-tagged directions of a work item's repositories: the project directions
 * once, then each distinct group in order of first appearance among the work item's repositories,
 * then each repository's directions in work-item order. Optional absent files are skipped; unknown
 * repositories and invalid or missing declared group files are clear errors.
 */
export function loadDirections(input: {
  projectDir: string
  repositories: readonly DirectionsRepository[]
  targets: readonly string[]
}): DirectionsBundle {
  const { projectDir, repositories, targets } = input
  const entries: DirectionsEntry[] = []
  const seenFiles = new Set<string>()

  const pushEntry = (scope: DirectionsScope, target: string, file: string, label: string, root: string) => {
    const key = repoKey(file)
    if (seenFiles.has(key)) return
    seenFiles.add(key)
    const content = readDirectionsFile(file, label, root)
    if (content === undefined) return
    entries.push({ scope, target, path: file, content })
  }

  pushEntry("project", "project", projectDirectionsFile(projectDir), "project directions", projectDir)

  const resolved = targets.map((target) => findRepository(repositories, target, projectDir))
  const groupOrder: string[] = []
  for (const repository of uniqueRepositories(resolved)) {
    const declared = repository.config?.directions_group
    if (declared === undefined) continue
    if (!isValidDirectionsGroup(declared)) {
      const expected = path.join(projectDir, ".dev-rover", "directions", "groups", "<group>.md")
      throw new DirectionsError(
        `repository "${repository.name}" declares invalid directions_group ${JSON.stringify(declared)}: ` +
        `expected a safe lowercase group name matching ${DIRECTIONS_GROUP_PATTERN.source} for .dev-rover/directions/groups/<group>.md, ` +
        `at ${expected}`,
      )
    }
    const file = groupDirectionsFile(projectDir, declared)
    const validated = resolveDirectionsPath(file, projectDir, `directions for group "${declared}" declared by repository "${repository.name}"`)
    if (!pathLexists(validated)) {
      throw new DirectionsError(
        `repository "${repository.name}" declares directions group "${declared}", but its directions file does not exist: expected ${file}`,
      )
    }
    if (!groupOrder.includes(declared)) groupOrder.push(declared)
  }
  for (const group of groupOrder) {
    pushEntry("group", group, groupDirectionsFile(projectDir, group), `directions for group "${group}"`, projectDir)
  }

  for (const repository of uniqueRepositories(resolved)) {
    if (isRootRepository(repository, projectDir)) continue
    pushEntry("repository", repository.name, repositoryDirectionsFile(repository.path), `directions for repository "${repository.name}"`, repository.path)
  }

  return { entries, precedence: DIRECTIONS_PRECEDENCE }
}

/** Every existing directions file of the project, grouped in scope order for display and targeting. */
function directionsEntryLabel(scope: DirectionsScope, target: string): string {
  return scope === "project" ? "directions for project" : `directions for ${scope} "${target}"`
}

export function listDirections(projectDir: string, repositories: readonly DirectionsRepository[]): DirectionsEntry[] {
  const entries: DirectionsEntry[] = []
  const seenFiles = new Set<string>()
  const push = (scope: DirectionsScope, target: string, file: string, root: string) => {
    const key = repoKey(file)
    if (seenFiles.has(key)) return
    const validated = resolveDirectionsPath(file, root, directionsEntryLabel(scope, target))
    if (!pathLexists(validated)) return
    seenFiles.add(key)
    entries.push({ scope, target, path: file, content: readFileSync(validated, "utf8") })
  }

  push("project", "project", projectDirectionsFile(projectDir), projectDir)
  const groupsDir = resolveDirectionsPath(directionsGroupsDir(projectDir), projectDir, "directions groups directory")
  if (pathLexists(groupsDir)) {
    const groups = readdirSync(groupsDir, { withFileTypes: true })
      .filter((entry) => (entry.isFile() || entry.isSymbolicLink()) && entry.name.endsWith(".md"))
      .map((entry) => entry.name.slice(0, -3))
      .filter(isValidDirectionsGroup)
      .sort((a, b) => a.localeCompare(b))
    for (const group of groups) push("group", group, groupDirectionsFile(projectDir, group), projectDir)
  }
  const named = uniqueRepositories(repositories).sort((a, b) => a.name.localeCompare(b.name))
  for (const repository of named) {
    if (isRootRepository(repository, projectDir)) continue
    push("repository", repository.name, repositoryDirectionsFile(repository.path), repository.path)
  }
  return entries
}

/** A path as a reader sees it: project-relative when inside the project, absolute otherwise. */
export function directionsDisplayPath(file: string, projectDir: string): string {
  const relative = path.relative(projectDir, file)
  if (!relative.startsWith("..") && !path.isAbsolute(relative)) return relative.split(path.sep).join("/")
  return file
}

export const DIRECTIONS_EXPLANATION =
  "Directions are persistent Markdown guidance shared across a project, a group of repositories or one repository, " +
  "so work can rely on stable decisions without asking the same questions every time. They live at three levels: " +
  "project (`.dev-rover/directions.md`), group (`.dev-rover/directions/groups/<group>.md`) and repository " +
  "(`<repo>/.dev-rover/directions.md`). Precedence is project → group → repository: a narrower level may specialize " +
  "but never weaken a broader one, and a contradiction stops to ask the human. Nothing is written or deleted " +
  "without your explicit approval."

function entryBullet(entry: DirectionsEntry, projectDir: string): string {
  const where = directionsDisplayPath(entry.path, projectDir)
  let text = entry.content.replace(/\r\n/g, "\n")
  while (text.endsWith("\n")) text = text.slice(0, -1)
  const lines = text.split("\n")
  if (lines.length === 1) return `- **${entry.target}** · \`${where}\`: ${lines[0]}`
  const body = lines.map((line) => (line ? `  ${line}` : "")).join("\n")
  return `- **${entry.target}** · \`${where}\`:\n${body}`
}

const SCOPE_HEADINGS: ReadonlyArray<[DirectionsScope, string]> = [
  ["project", "Project"],
  ["group", "Group"],
  ["repository", "Repository"],
]

/** The existing directions grouped by level as Markdown bullet lists, or a line saying there are none. */
export function renderDirectionsListing(entries: readonly DirectionsEntry[], projectDir: string): string {
  if (entries.length === 0) return "No directions exist yet."
  const sections = SCOPE_HEADINGS.flatMap(([scope, heading]) => {
    const found = entries.filter((entry) => entry.scope === scope)
    if (found.length === 0) return []
    return [`### ${heading}`, "", ...found.map((entry) => entryBullet(entry, projectDir))]
  })
  return sections.join("\n\n")
}

/** The opening of `/dev-rover directions`: what directions are, what exists and the four choices. */
export function directionsOpening(entries: readonly DirectionsEntry[], projectDir: string): string {
  return [
    "**dev-rover directions**",
    "",
    DIRECTIONS_EXPLANATION,
    "",
    renderDirectionsListing(entries, projectDir),
    "",
    "What would you like to do?",
    "- create new directions",
    "- ask questions about existing directions",
    "- rewrite an existing directions file",
    "- delete an existing directions file",
  ].join("\n")
}

/** Rejects empty, whitespace-only and non-bullet-list directions; returns the exact content to write. */
export function validateDirectionsContent(content: unknown): string {
  if (typeof content !== "string") throw new DirectionsError("directions content must be a string")
  if (content.trim() === "") throw new DirectionsError("directions content must not be empty or whitespace-only")
  const lines = content.split(/\r?\n/)
  let bullets = 0
  for (const [index, line] of lines.entries()) {
    if (line.trim() === "") continue
    if (/^[-*+]\s+\S/.test(line)) {
      bullets++
      continue
    }
    if (/^\s+\S/.test(line)) continue
    throw new DirectionsError(
      `directions content must be a Markdown bullet list with one direction per bullet: line ${index + 1} does not start with "- "`,
    )
  }
  if (bullets === 0) throw new DirectionsError('directions content must contain at least one Markdown bullet (a line starting with "- ")')
  return content
}

export interface DirectionsChangeDeps {
  projectDir: string
  repositories: readonly DirectionsRepository[]
  gate: GatePort
}

export type DirectionsChangeInput =
  | { action: "write"; scope: DirectionsScope; target?: string; content: string }
  | { action: "delete"; scope: DirectionsScope; target?: string }

export interface DirectionsChangeOutcome {
  status: "written" | "deleted" | "not-approved"
  scope: DirectionsScope
  target: string
  path: string
}

function scopeLabel(scope: DirectionsScope, target: string): string {
  return scope === "project" ? "project" : `${scope}: ${target}`
}

function writeSummary(resolved: ResolvedDirectionsTarget, content: string): string {
  return [
    `Write directions (${scopeLabel(resolved.scope, resolved.target)})`,
    `Path: ${resolved.path}`,
    "",
    content,
  ].join("\n")
}

function deleteSummary(resolved: ResolvedDirectionsTarget): string {
  return [
    `Delete directions (${scopeLabel(resolved.scope, resolved.target)})`,
    `Path: ${resolved.path}`,
  ].join("\n")
}

/**
 * The only writer of directions files: validates the exact allowed path, content and group-delete
 * guard, asks the `dev-rover.directions` gate with the path and exact content or deletion target,
 * and writes or deletes only after explicit approval. A refusal leaves the filesystem unchanged.
 */
export async function applyDirectionsChange(
  deps: DirectionsChangeDeps,
  input: DirectionsChangeInput,
): Promise<DirectionsChangeOutcome> {
  const resolved = resolveDirectionsTargetInfo(deps.projectDir, deps.repositories, input.scope, input.target)
  const label = `directions ${input.action} (${scopeLabel(resolved.scope, resolved.target)})`
  const validatedBeforeGate = resolveDirectionsPath(resolved.path, resolved.root, label)
  let content = ""
  if (input.action === "write") {
    content = validateDirectionsContent(input.content)
  }
  const summary = input.action === "write" ? writeSummary(resolved, content) : deleteSummary(resolved)

  if (input.action === "delete") {
    if (!pathLexists(validatedBeforeGate)) {
      throw new DirectionsError(`no directions file exists to delete at ${resolved.path}`)
    }
    if (resolved.scope === "group") {
      const declaring = deps.repositories
        .filter((repository) => repository.config?.directions_group === resolved.target)
        .map((repository) => repository.name)
      if (declaring.length > 0) {
        throw new DirectionsError(
          `cannot delete directions for group "${resolved.target}": it is still declared by repositories ${declaring.join(", ")}; ` +
          "update their directions_group configuration first",
        )
      }
    }
  }

  const approved = await deps.gate.approve({ action: "directions", summary })
  if (!approved) return { status: "not-approved", scope: resolved.scope, target: resolved.target, path: resolved.path }

  // Revalidate after the approval wait so a path replaced by a symbolic link meanwhile is never written or deleted.
  const validatedPath = resolveDirectionsPath(resolved.path, resolved.root, label)
  if (input.action === "write") {
    mkdirSync(path.dirname(validatedPath), { recursive: true })
    writeFileSync(validatedPath, content, "utf8")
    return { status: "written", scope: resolved.scope, target: resolved.target, path: resolved.path }
  }
  rmSync(validatedPath)
  return { status: "deleted", scope: resolved.scope, target: resolved.target, path: resolved.path }
}
