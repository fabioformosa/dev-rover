import { isBundledPreset, type Port, type ResolvedAdapter } from "../../adapters/registry.ts"

/** Trackers whose bundled adapters may read one work item during a safe connection test. */
const SAFE_BUNDLED_TRACKERS = new Set(["local-md", "jira", "github-issues"])

export type SafeTrackerTest =
  | { readonly allowed: true }
  | { readonly allowed: false; readonly reason: string }

/**
 * The single guard for the guided setup test and the Connect connection test: only a bundled
 * `local-md`, `jira` or `github-issues` tracker without module or operations overrides may fetch
 * one user-supplied work item. Anything else would load or run a custom implementation.
 */
export function safeTrackerTest(port: Port, resolved: ResolvedAdapter, configuredOptions: Record<string, unknown>): SafeTrackerTest {
  if (port !== "tracker") return { allowed: false, reason: "Only tracker adapters have a safe work item test." }
  if (configuredOptions.module !== undefined || configuredOptions.operations !== undefined) {
    return { allowed: false, reason: "The guided test does not run custom tracker implementations." }
  }
  if (!SAFE_BUNDLED_TRACKERS.has(resolved.name)) {
    return { allowed: false, reason: "The guided test only reads work items with bundled local-md, jira or github-issues trackers." }
  }
  if (resolved.name === "local-md") {
    return resolved.base === "local-md" && resolved.source === "built-in"
      ? { allowed: true }
      : { allowed: false, reason: "The guided test does not run custom tracker implementations." }
  }
  return isBundledPreset(resolved, resolved.name)
    ? { allowed: true }
    : { allowed: false, reason: "The guided test does not run custom tracker implementations." }
}
