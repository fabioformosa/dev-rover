import { RUN_FLAGS } from "../command/flags.ts"
import { ConfigError } from "../config/errors.ts"
import { loadConfig, type LoadOptions, type ResolvedConfig } from "../config/load.ts"
import { getPath } from "../config/merge.ts"
import { redactConfiguredValue, redactSubstitutions } from "../config/redact.ts"
import type { Sources } from "../config/types.ts"

/** The effective value the current configuration gives a configuration-backed flag. */
export type EffectiveValue =
  | { available: true; value: string; source: string }
  | { available: false; reason: string }

/** What the help can show for the effective configuration, read without network calls. */
export interface EffectiveConfig {
  values: ReadonlyMap<string, { value: string; source: string }>
  releaseParams: Readonly<Record<string, unknown>>
  /** Set when no effective value can be established for any flag. */
  unavailable?: string
}

export interface EffectiveInput {
  /** The project directory holding .dev-rover/config.jsonc. */
  projectDir?: string
  /** The repository the run would work on; its .dev-rover/repo.jsonc is the last file layer. */
  repoDir?: string
  /** Replaces the file-backed configuration, for tests and for callers that already resolved it. */
  load?: (options: LoadOptions) => ResolvedConfig
}

/**
 * Reads the configuration that would apply to a run in this workspace and turns each run flag's
 * config path into a display value. It never guesses: a missing workspace, a repository-dependent
 * value that cannot be read yet, or an invalid configuration becomes an explicit reason.
 */
export function resolveEffectiveConfig(input: EffectiveInput): EffectiveConfig {
  if (!input.projectDir) {
    return {
      values: new Map(),
      releaseParams: {},
      unavailable: "The session has no workspace directory yet, so the configuration cannot be read.",
    }
  }
  if (!input.repoDir) {
    return {
      values: new Map(),
      releaseParams: {},
      unavailable: "The repository for this workspace is not known yet, so repository-dependent values cannot be determined.",
    }
  }

  let resolved: ResolvedConfig
  // The same redaction the runtime applies to reports: no resolved secret reaches the composer.
  const substitutions = new Set<string>()
  try {
    resolved = (input.load ?? loadConfig)({
      projectDir: input.projectDir,
      repoDir: input.repoDir,
      env: typeof process === "undefined" ? {} : process.env,
      onSubstitution: (value) => {
        if (value) substitutions.add(value)
      },
    })
  } catch (error) {
    let message: string
    if (error instanceof ConfigError) {
      const issues = error.issues.map((issue) => {
        const path = issue.path ? `${issue.path}: ` : ""
        return `${issue.source}: ${path}${issue.message}`
      }).join("; ")
      message = `The configuration is invalid: ${issues}`
    } else {
      const detail = error instanceof Error ? error.message : String(error)
      message = `The configuration could not be read: ${detail}`
    }
    return {
      values: new Map(),
      releaseParams: {},
      unavailable: redactSubstitutions(message, substitutions),
    }
  }

  const values = new Map<string, { value: string; source: string }>()
  for (const definition of Object.values(RUN_FLAGS)) {
    const value = getPath(resolved.config, definition.path)
    if (value === undefined) continue
    values.set(definition.path, {
      value: display(redactConfiguredValue(value, definition.path, substitutions)),
      source: sourceOf(resolved.sources, definition.path),
    })
  }

  return {
    values,
    releaseParams: redactConfiguredValue(resolved.config.release?.params ?? {}, "release.params", substitutions) as Record<string, unknown>,
  }
}

export function effectiveFor(config: EffectiveConfig, path: string): EffectiveValue {
  if (config.unavailable) return { available: false, reason: config.unavailable }
  const found = config.values.get(path)
  if (!found) return { available: false, reason: "No value for this key is present in the current configuration." }
  return { available: true, value: found.value, source: found.source }
}

function display(value: unknown): string {
  if (Array.isArray(value)) return value.map(String).join(",")
  if (typeof value === "string") return value
  return String(value)
}

/** The layer that set a path, or the closest ancestor that was set. */
function sourceOf(sources: Sources, at: string): string {
  if (sources[at]) return sources[at]
  const parts = at.split(".")
  while (parts.length > 0) {
    parts.pop()
    const ancestor = sources[parts.join(".")]
    if (ancestor) return ancestor
  }
  return "default"
}
