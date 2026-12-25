import { readFileSync } from "node:fs"
import { availableParallelism } from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { isStrictlyWithin, resolvedPath } from "./contained-path.ts"

export const ROOT = path.resolve(fileURLToPath(new URL("..", import.meta.url)))

/** Marker file proving an existing output folder belongs to the E2E build before deleting it. */
export const E2E_BUILD_MARKER = ".dev-rover-e2e-build.json"

const E2E_OUTPUT_PATTERN = /^dist-e2e(?:-[a-z0-9][a-z0-9._-]*)?$/

/** The isolated output the E2E build writes and every Playwright spec reads. */
export function e2eOutDir(root = ROOT, env = process.env): string {
  const raw = env.DEV_ROVER_E2E_OUT
  const relative = raw === undefined ? "dist-e2e" : raw
  if (relative.trim() === "") throw new Error("e2e output: DEV_ROVER_E2E_OUT must not be empty")
  if (path.isAbsolute(relative)) throw new Error(`e2e output: DEV_ROVER_E2E_OUT must be relative to the repository, got "${relative}"`)
  if (relative.split(/[\\/]/).includes("..")) throw new Error(`e2e output: DEV_ROVER_E2E_OUT must not traverse out of the repository, got "${relative}"`)
  const candidate = path.resolve(root, relative)
  const rootReal = resolvedPath(root)
  const candidateReal = resolvedPath(candidate)
  if (!isStrictlyWithin(rootReal, candidateReal)) {
    throw new Error(`e2e output: refusing "${relative}" because it is not strictly inside ${root}`)
  }
  const fromRoot = path.relative(rootReal, candidateReal)
  const allowed = fromRoot.split(path.sep)[0] ?? ""
  if (!E2E_OUTPUT_PATTERN.test(allowed)) {
    throw new Error(`e2e output: refusing "${relative}": only isolated dist-e2e-* outputs under the repository are allowed`)
  }
  return candidate
}

/** The marker content written into an E2E build output once this build owns the folder. */
export function e2eBuildMarker(root = ROOT): string {
  return `${JSON.stringify({ tool: "dev-rover-e2e-build", root: path.resolve(root) })}\n`
}

/** True when the folder carries the marker this repository's E2E build wrote before building. */
export function hasE2eBuildMarker(root: string, out: string): boolean {
  try {
    const marker = JSON.parse(readFileSync(path.join(out, E2E_BUILD_MARKER), "utf8")) as { tool?: unknown; root?: unknown }
    return marker.tool === "dev-rover-e2e-build" && typeof marker.root === "string" && path.resolve(marker.root) === path.resolve(root)
  } catch {
    return false
  }
}

/** Playwright workers: parallel by default, bounded by the available CPUs, never fewer than two. */
export function e2eWorkers(cpus = availableParallelism(), override = process.env.DEV_ROVER_E2E_WORKERS): number {
  if (override !== undefined) {
    const requested = Number(override)
    if (Number.isInteger(requested) && requested > 0) return requested
  }
  return Math.max(2, Math.min(4, cpus))
}
