import { lstatSync, realpathSync } from "node:fs"
import path from "node:path"

/**
 * Resolves a path to its real location, following every symlink that exists and keeping the
 * still-missing tail lexically. A dangling symlink cannot be followed safely, so it is refused.
 */
export function resolvedPath(target: string): string {
  const absolute = path.resolve(target)
  const missing: string[] = []
  let current = absolute
  for (;;) {
    let exists = false
    try {
      lstatSync(current)
      exists = true
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error
    }
    if (exists) {
      try {
        return path.resolve(realpathSync(current), ...missing)
      } catch {
        throw new Error(`cannot resolve symbolic link at ${current}`)
      }
    }
    const parent = path.dirname(current)
    if (parent === current) return absolute
    missing.unshift(path.basename(current))
    current = parent
  }
}

/** True when `target` is a strict descendant of `parent` (never equal, never escaping via `..`). */
export function isStrictlyWithin(parent: string, target: string): boolean {
  const relative = path.relative(parent, target)
  return relative.length > 0 && relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative)
}
