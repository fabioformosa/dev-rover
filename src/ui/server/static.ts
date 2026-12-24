import { readFile, stat } from "node:fs/promises"
import path from "node:path"

/** MIME type by file extension for the built browser bundle. */
export const MIME_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".map": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".ttf": "font/ttf",
  ".txt": "text/plain; charset=utf-8",
}

export function contentTypeFor(filePath: string): string {
  return MIME_TYPES[path.extname(filePath).toLowerCase()] ?? "application/octet-stream"
}

export type AssetResolution =
  | { kind: "file"; filePath: string; contentType: string }
  | { kind: "fallback"; filePath: string; contentType: string }
  | { kind: "forbidden" }
  | { kind: "not-found" }

/**
 * Maps a request pathname to a file strictly inside `assetRoot`.
 *
 * Traversal attempts (decoded `..` segments, backslashes, NUL bytes, malformed escapes and paths
 * that resolve outside the root) are rejected as forbidden. Existing directories are never listed;
 * only the root directory maps to `index.html`. A missing non-root path falls back to the built
 * `index.html` so the SPA can render its own routes.
 */
export async function resolveAsset(assetRoot: string, pathname: string): Promise<AssetResolution> {
  let decoded: string
  try {
    decoded = decodeURIComponent(pathname)
  } catch {
    return { kind: "forbidden" }
  }
  if (!decoded.startsWith("/") || decoded.includes("\0") || decoded.includes("\\")) {
    return { kind: "forbidden" }
  }
  const segments = decoded.split("/")
  if (segments.some((segment) => segment === "..")) return { kind: "forbidden" }

  const root = path.resolve(assetRoot)
  const relative = decoded.slice(1)
  const target = path.resolve(root, relative)
  const inside = path.relative(root, target)
  if (inside.startsWith("..") || path.isAbsolute(inside)) return { kind: "forbidden" }

  if (!relative) return indexFile(root, "fallback")

  let info
  try {
    info = await stat(target)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return indexFile(root, "fallback")
    throw error
  }
  if (info.isDirectory()) {
    // The root maps to index.html; any other directory is never listed.
    if (target === root) return indexFile(root, "file")
    return { kind: "not-found" }
  }
  if (!info.isFile()) return { kind: "not-found" }
  return { kind: "file", filePath: target, contentType: contentTypeFor(target) }
}

export async function readAsset(resolution: Extract<AssetResolution, { filePath: string }>): Promise<Buffer> {
  return readFile(resolution.filePath)
}

async function indexFile(root: string, kind: "file" | "fallback"): Promise<AssetResolution> {
  const filePath = path.join(root, "index.html")
  try {
    const info = await stat(filePath)
    if (!info.isFile()) return { kind: "not-found" }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { kind: "not-found" }
    throw error
  }
  return { kind, filePath, contentType: MIME_TYPES[".html"]! }
}
