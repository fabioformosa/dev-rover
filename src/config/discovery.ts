import { existsSync, realpathSync, statSync } from "node:fs"
import path from "node:path"
import type { ConfigIssue } from "./errors.ts"
import { isPlainObject } from "./jsonc.ts"

const SAFE_REPOSITORY_NAME = /^[A-Za-z0-9_-][A-Za-z0-9._-]*$/

/**
 * Validates discovery settings that are paths or names: roots stay project-relative without `..`,
 * absolute paths or symlink escapes; exclude globs and skip names cannot traverse; alias targets
 * and hub/root names stay plain identifiers.
 */
export function validateDiscoveryConfig(
  projectDir: string,
  discovery: Record<string, unknown>,
  sourceOf: (at: string) => string,
): ConfigIssue[] {
  const issues: ConfigIssue[] = []
  const push = (at: string, message: string) => issues.push({ source: sourceOf(at), path: at, message })
  validateRoots(projectDir, discovery.roots, push)
  validateExclude(discovery.exclude, push)
  validateSkip(discovery.skip, push)
  validateAliases(discovery.aliases, push)
  return issues
}

type PushIssue = (at: string, message: string) => void

function validateRoots(projectDir: string, roots: unknown, push: PushIssue): void {
  if (!Array.isArray(roots)) return
  for (const root of roots) {
    if (typeof root !== "string") continue
    const problem = rootProblem(projectDir, root)
    if (problem) push("repos.discovery.roots", `discovery root ${JSON.stringify(root)} ${problem}`)
  }
}

function validateExclude(exclude: unknown, push: PushIssue): void {
  if (!Array.isArray(exclude)) return
  for (const value of exclude) {
    if (typeof value !== "string") continue
    const problem = globProblem(value)
    if (problem) push("repos.discovery.exclude", `discovery exclude entry ${JSON.stringify(value)} ${problem}`)
  }
}

function validateSkip(skip: unknown, push: PushIssue): void {
  if (!Array.isArray(skip)) return
  for (const value of skip) {
    if (typeof value !== "string") continue
    const problem = directoryNameProblem(value)
    if (problem) push("repos.discovery.skip", `skipped directory name ${JSON.stringify(value)} ${problem}`)
  }
}

function validateAliases(aliases: unknown, push: PushIssue): void {
  if (!isPlainObject(aliases)) return
  for (const [mention, target] of Object.entries(aliases)) {
    if (mention.trim().length === 0) push("repos.discovery.aliases", "alias mention cannot be blank")
    if (typeof target !== "string") continue
    if (SAFE_REPOSITORY_NAME.test(target) && !target.includes("..")) continue
    push(`repos.discovery.aliases.${mention}`, `alias target ${JSON.stringify(target)} must be a plain repository name, never a path`)
  }
}

/** Whether a candidate discovery root stays inside the canonical project root. */
export function rootProblem(projectDir: string, root: string): string | undefined {
  const syntax = rootSyntaxProblem(root)
  if (syntax) return syntax
  const resolved = path.resolve(projectDir, root)
  return rootEscapeProblem(projectDir, resolved) ?? rootTypeProblem(resolved)
}

function rootSyntaxProblem(root: string): string | undefined {
  if (root.trim().length === 0) return "cannot be empty"
  if (root.includes("\0")) return "cannot contain NUL characters"
  if (isAbsolutePath(root)) return "must be project-relative, not absolute"
  if (root.split(/[\\/]+/).filter((segment) => segment.length > 0).includes("..")) return "cannot contain '..'"
  return undefined
}

function isAbsolutePath(value: string): boolean {
  return /^[A-Za-z]:/.test(value) || value.startsWith("/") || value.startsWith("\\") || path.isAbsolute(value) || path.win32.isAbsolute(value)
}

function rootEscapeProblem(projectDir: string, resolved: string): string | undefined {
  if (!inside(projectDir, resolved)) return "escapes the project directory"
  const projectReal = realpathIfExists(projectDir)
  if (!projectReal) return undefined
  const existing = nearestExisting(resolved)
  const existingReal = existing ? realpathIfExists(existing) : undefined
  if (existingReal && !inside(projectReal, existingReal)) return "escapes the project directory through a symbolic link"
  if (!existsSync(resolved)) return undefined
  const targetReal = realpathIfExists(resolved)
  if (targetReal && !inside(projectReal, targetReal)) return "escapes the project directory through a symbolic link"
  return undefined
}

function rootTypeProblem(resolved: string): string | undefined {
  if (!existsSync(resolved)) return undefined
  try {
    const targetReal = realpathIfExists(resolved)
    if (!statSync(targetReal ?? resolved).isDirectory()) return "is not a directory"
  } catch {
    return "is not accessible"
  }
  return undefined
}

function globProblem(pattern: string): string | undefined {
  if (pattern.trim().length === 0) return "cannot be empty"
  if (pattern.includes("\0")) return "cannot contain NUL characters"
  if (isAbsolutePath(pattern)) return "must be project-relative, not absolute"
  if (pattern.split(/[\\/]+/).includes("..")) return "cannot contain '..'"
  return undefined
}

function directoryNameProblem(name: string): string | undefined {
  if (name.trim().length === 0) return "cannot be empty"
  if (name.includes("\0")) return "cannot contain NUL characters"
  if (name === "." || name === ".." || name.includes("/") || name.includes("\\")) return "must be one directory name, not a path"
  return undefined
}

function inside(root: string, candidate: string): boolean {
  const normalize = (value: string) => process.platform === "win32" ? value.toLowerCase() : value
  const relative = path.relative(normalize(root), normalize(candidate))
  return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative))
}

function realpathIfExists(file: string): string | undefined {
  try {
    if (!existsSync(file)) return undefined
    return realpathSync(file)
  } catch {
    return undefined
  }
}

function nearestExisting(target: string): string | undefined {
  let current = target
  for (;;) {
    if (existsSync(current)) return current
    const parent = path.dirname(current)
    if (parent === current) return undefined
    current = parent
  }
}
