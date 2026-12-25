import { availableParallelism } from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"

export const ROOT = path.resolve(fileURLToPath(new URL("..", import.meta.url)))

/** The isolated output the E2E build writes and every Playwright spec reads. */
export function e2eOutDir(root = ROOT, env = process.env): string {
  return path.resolve(root, env.DEV_ROVER_E2E_OUT ?? "dist-e2e")
}

/** Playwright workers: parallel by default, bounded by the available CPUs, never fewer than two. */
export function e2eWorkers(cpus = availableParallelism(), override = process.env.DEV_ROVER_E2E_WORKERS): number {
  if (override !== undefined) {
    const requested = Number(override)
    if (Number.isInteger(requested) && requested > 0) return requested
  }
  return Math.max(2, Math.min(4, cpus))
}
