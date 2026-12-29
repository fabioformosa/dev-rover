import { existsSync, readFileSync, statSync } from "node:fs"
import path from "node:path"

const REMOTE_REF = /^(?:[a-z][a-z0-9+.-]*:|\/\/|#)/i

/**
 * Verifies the built artifact before the build reports success: `dist/ui/index.html`, every local
 * asset it references (including CSS `url(...)` assets) and the compiled UI server entry must exist.
 * Throws with the missing path, so the build fails instead of shipping a broken bundle.
 */
export function verifyBuildOutput(outDir: string): void {
  const root = path.resolve(outDir)
  const uiRoot = path.join(root, "ui")
  const index = path.join(uiRoot, "index.html")
  if (!isFile(index)) throw new Error(`dist is incomplete, missing: ui/index.html`)

  const html = readFileSync(index, "utf8")
  const missing: string[] = []
  collectMissingAssets(root, uiRoot, html, missing)

  const serverEntry = path.join(root, "src", "ui", "server", "index.js")
  if (!isFile(serverEntry)) missing.push("src/ui/server/index.js")

  const containmentLauncher = path.join(root, "src", "adapters", "containment-launcher.js")
  if (!isFile(containmentLauncher)) missing.push("src/adapters/containment-launcher.js")

  if (missing.length > 0) {
    throw new Error(`dist is incomplete, missing: ${[...new Set(missing)].join(", ")}`)
  }
}

function collectMissingAssets(root: string, uiRoot: string, html: string, missing: string[]): void {
  for (const reference of extractHtmlReferences(html)) {
    const target = resolveLocalReference(uiRoot, "", reference)
    if (!target) {
      missing.push(`ui/${reference}`)
      continue
    }
    if (!isFile(target)) {
      missing.push(path.relative(root, target).replaceAll("\\", "/"))
      continue
    }
    if (target.toLowerCase().endsWith(".css")) collectMissingCssAssets(uiRoot, target, missing)
  }
}

function collectMissingCssAssets(uiRoot: string, cssFile: string, missing: string[]): void {
  const base = path.dirname(path.relative(uiRoot, cssFile))
  for (const url of extractCssUrls(readFileSync(cssFile, "utf8"))) {
    if (REMOTE_REF.test(url) || url.startsWith("data:")) continue
    const asset = resolveLocalReference(uiRoot, base, url)
    if (!asset || !isFile(asset)) missing.push(url)
  }
}

function isFile(file: string): boolean {
  try {
    return statSync(file).isFile()
  } catch {
    return false
  }
}

export function extractHtmlReferences(html: string): string[] {
  const references: string[] = []
  for (const match of html.matchAll(/\b(?:src|href)\s*=\s*["']([^"']+)["']/gi)) {
    const value = match[1]!.trim()
    if (!value || REMOTE_REF.test(value)) continue
    references.push(value)
  }
  return references
}

export function extractCssUrls(css: string): string[] {
  const urls: string[] = []
  for (const match of css.matchAll(/url\(\s*(?:"([^"]+)"|'([^']+)'|([^)\s]+))\s*\)/gi)) {
    const value = (match[1] ?? match[2] ?? match[3] ?? "").trim()
    if (value) urls.push(value)
  }
  return urls
}

/** Resolves a reference relative to the built UI root, rejecting anything that escapes it. */
function resolveLocalReference(uiRoot: string, base: string, reference: string): string | undefined {
  const clean = reference.split(/[?#]/, 1)[0] ?? ""
  if (!clean) return undefined
  const baseDir = path.join(uiRoot, base)
  const target = clean.startsWith("/") ? path.join(uiRoot, clean.slice(1)) : path.resolve(baseDir, clean)
  const relative = path.relative(uiRoot, target)
  if (relative.startsWith("..") || path.isAbsolute(relative)) return undefined
  return target
}

export function hasBuiltUi(outDir: string): boolean {
  return existsSync(path.join(outDir, "ui", "index.html"))
}
