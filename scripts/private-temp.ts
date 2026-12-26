import { lstatSync, mkdirSync, statSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { isStrictlyWithin, resolvedPath } from "./contained-path.ts"

/**
 * Validation for the shared state the test tooling keeps in the OS temp folder.
 *
 * The cache and slot pool are shared between every checkout on this machine, so they live in a
 * user-private root under the temp folder: uid-scoped on POSIX, username-scoped where there is no
 * uid (Windows), created 0700 and accepted only when it is a real directory (never a symbolic link),
 * sits inside the OS temp root, is owned by the current user and is closed to other users. A root
 * that fails any check is untrusted: callers fail closed (cache misses, slot pool refuses entries).
 */

export interface PrivateDirectoryOptions {
  /** Override for tests: the uid expected to own the directory (null disables the uid check). */
  expectedUid?: number | null
  /** Override for tests. */
  platform?: NodeJS.Platform
  /** Override for tests. */
  tempRoot?: string
}

export interface PrivateFileOptions extends PrivateDirectoryOptions {
  maxBytes?: number
}

function currentUid(platform: NodeJS.Platform): number | null {
  if (platform === "win32") return null
  return typeof process.getuid === "function" ? process.getuid() : null
}

function normalizeForCompare(value: string, platform: NodeJS.Platform): string {
  const resolved = path.resolve(value)
  return platform === "win32" ? resolved.toLowerCase() : resolved
}

/** A stable user-scoped path segment: uid where the platform has one, a sanitized user name otherwise. */
export function userTempTag(env: NodeJS.ProcessEnv = process.env): string {
  const uid = currentUid(process.platform)
  if (uid !== null) return `u${uid}`
  const raw = env.USERNAME ?? env.USER ?? "user"
  const sanitized = raw.replace(/[^A-Za-z0-9._-]/g, "_").slice(0, 48)
  return `n${sanitized || "user"}`
}

/** True when `directory` is a real, user-private directory inside the OS temp root. */
export function isTrustedPrivateDirectory(directory: string, options: PrivateDirectoryOptions = {}): boolean {
  const platform = options.platform ?? process.platform
  const tempRoot = options.tempRoot ?? tmpdir()
  try {
    const absolute = path.resolve(directory)
    const entry = lstatSync(absolute)
    if (entry.isSymbolicLink() || !entry.isDirectory()) return false
    const resolved = resolvedPath(absolute)
    const resolvedTemp = resolvedPath(tempRoot)
    if (!isStrictlyWithin(normalizeForCompare(resolvedTemp, platform), normalizeForCompare(resolved, platform))) return false
    const stat = statSync(absolute)
    const expected = options.expectedUid === undefined ? currentUid(platform) : options.expectedUid
    if (expected !== null && stat.uid !== expected) return false
    if (platform !== "win32" && (stat.mode & 0o077) !== 0) return false
    return true
  } catch {
    return false
  }
}

/** True when `file` is a real regular file owned by the current user, with private permissions and bounded size. */
export function isTrustedPrivateFile(file: string, options: PrivateFileOptions = {}): boolean {
  const platform = options.platform ?? process.platform
  try {
    const entry = lstatSync(file)
    if (entry.isSymbolicLink() || !entry.isFile()) return false
    if (options.maxBytes !== undefined && entry.size > options.maxBytes) return false
    const expected = options.expectedUid === undefined ? currentUid(platform) : options.expectedUid
    if (expected !== null && entry.uid !== expected) return false
    if (platform !== "win32" && (entry.mode & 0o077) !== 0) return false
    return true
  } catch {
    return false
  }
}

export type DirectoryState = "trusted" | "untrusted" | "unwritable"

/**
 * Creates a private directory when missing and validates it. An existing non-directory is something
 * planted at the path: `untrusted`, fail closed, never adopt it. An existing symlink, foreign owner
 * or directory open to other users is also `untrusted`. Only a directory that genuinely cannot be
 * created is `unwritable`.
 */
export function ensurePrivateDirectory(directory: string, options: PrivateDirectoryOptions = {}): DirectoryState {
  const absolute = path.resolve(directory)
  let exists = false
  try {
    const entry = lstatSync(absolute)
    exists = true
    if (entry.isSymbolicLink()) return "untrusted"
    if (!entry.isDirectory()) return "untrusted"
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") return "untrusted"
  }
  if (!exists) {
    try {
      mkdirSync(absolute, { recursive: true, mode: 0o700 })
    } catch {
      try {
        const entry = lstatSync(absolute)
        if (entry.isSymbolicLink() || !entry.isDirectory()) return "untrusted"
      } catch {
        // The directory could not be created: leave it to the caller to run without shared state.
      }
      return "unwritable"
    }
  }
  return isTrustedPrivateDirectory(absolute, options) ? "trusted" : "untrusted"
}
