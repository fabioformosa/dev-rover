import { homedir } from "node:os"
import path from "node:path"
import { checksModeOf, mergeCheckLayers } from "./checks.ts"
import { defaults } from "./defaults.ts"
import { deriveChecks, derivedSource } from "./derive.ts"
import { validateDiscoveryConfig } from "./discovery.ts"
import { duration } from "./duration.ts"
import { ConfigError, type ConfigIssue } from "./errors.ts"
import { isPlainObject, readLayer, type ReadContext } from "./jsonc.ts"
import { getPath, mergeLayer, setPath } from "./merge.ts"
import { legacyIssues } from "./migrate.ts"
import { redactSubstitutions } from "./redact.ts"
import type { CheckConfig, ConfigOverride, DevRoverConfig, LimitRule, Sources } from "./types.ts"
import { validateLayer } from "./validate.ts"

export interface LoadOptions {
  /** Directory holding .dev-rover/config.jsonc (the team's configuration). */
  projectDir: string
  /** Repository the task works on: its checks are derived from it, and its .dev-rover/repo.jsonc is the highest file layer. */
  repoDir?: string
  /** Its name, as work items write it: the project's .dev-rover/repos/<name>.jsonc holds the team's exceptions for it. */
  repoName?: string
  /** Defaults to $XDG_CONFIG_HOME/dev-rover/config.jsonc or ~/.config/dev-rover/config.jsonc. */
  userConfigPath?: string
  /** Values for a single run, e.g. parsed command flags. Highest precedence. */
  overrides?: ConfigOverride[]
  env?: Record<string, string | undefined>
  /** Lets a caller redact resolved environment and file values from model-facing reports. */
  onSubstitution?: (value: string) => void
  /** Unsaved JSONC by absolute file path, for validation before an interactive save. */
  fileContents?: ReadonlyMap<string, string>
  /** Confines `${file:...}` references of the repository layer to files under this directory. */
  confineRepositoryFilesTo?: string
}

export interface ResolvedConfig {
  config: DevRoverConfig
  sources: Sources
  warnings: string[]
}

/** Every configuration source the UI and shared services can name. */
export type ConfigLayerId = "user" | "project" | "local" | "detected" | "hub" | "repo"
export type ConfigProvenanceLayer = ConfigLayerId | "override"

/** One layer that explicitly set a dotted path, including overshadowed values and explicit nulls. */
export interface ConfigProvenanceEntry {
  layer: ConfigProvenanceLayer
  /** Source label: a relative project file, an absolute user file, or `detected: …`. */
  source: string
  path: string
  value: unknown
  /** True when the explicit null deletes the inherited value (outside tracker.states). */
  removed: boolean
  /** Global application order across all layers, used to order merged provenance chains. */
  order: number
}

export interface ConfigLayerFiles {
  user: string
  project: string
  local: string
  hub?: string
  repo?: string
}

export interface ConfigLayerValues {
  user?: Record<string, unknown>
  project?: Record<string, unknown>
  local?: Record<string, unknown>
  hub?: Record<string, unknown>
  repo?: Record<string, unknown>
}

export type ConfigEvaluation =
  | {
    ok: true
    config: DevRoverConfig
    sources: Sources
    warnings: string[]
    merged: Record<string, unknown>
    provenance: Record<string, ConfigProvenanceEntry[]>
    /** Effective source label of each check id, while `sources.checks` keeps the aggregate label. */
    checkSources: Record<string, string>
    defaults: Record<string, unknown>
    layers: ConfigLayerValues
    files: ConfigLayerFiles
  }
  | {
    ok: false
    issues: ConfigIssue[]
    warnings: string[]
    layers: ConfigLayerValues
    files: ConfigLayerFiles
  }

const MERGE_MODE_RANK = { "local-merge": 0, "local-push": 0, "pull-request": 1 } as const
/** A repository name that is a plain file name: never a path out of .dev-rover/repos. */
const SAFE_NAME = /^[A-Za-z0-9_-][A-Za-z0-9._-]*$/

export function loadConfig(options: LoadOptions): ResolvedConfig {
  const evaluated = evaluateConfig(options)
  if (!evaluated.ok) throw new ConfigError(evaluated.issues)
  return { config: evaluated.config, sources: evaluated.sources, warnings: evaluated.warnings }
}

/**
 * Reads, validates, merges and checks the configuration once, returning either the effective result
 * with per-layer provenance or the issues that stop it. `loadConfig` throws the same issues; the
 * configuration read API renders them.
 */
export function evaluateConfig(options: LoadOptions): ConfigEvaluation {
  const env = options.env ?? process.env
  const substitutions = new Set<string>()
  const redact = (text: string) => redactSubstitutions(text, substitutions)
  const context: ReadContext = {
    env,
    issues: [],
    warnings: [],
    redact,
    onSubstitution: (value) => {
      if (value) substitutions.add(value)
      options.onSubstitution?.(value)
    },
  }
  const label = (file: string) => configSourceLabel(file, options.projectDir)
  const { layers, files } = readConfigLayers(options, context)
  const { user, local, project } = layers

  if (!project && !context.issues.some((issue) => issue.source === label(files.project))) {
    context.issues.push({ source: label(files.project), message: "dev-rover is not configured for this project: run /dev-rover setup" })
  }
  for (const [layer, file] of [[user, files.user], [local, files.local]] as const) {
    if (layer?.limits !== undefined) {
      context.issues.push({ source: label(file), path: "limits", message: "limits can only be set by the team in .dev-rover/config.jsonc" })
    }
  }
  if (context.issues.length > 0) return { ok: false, issues: context.issues, warnings: context.warnings, layers, files }

  const { merged, sources, provenance, checkSources } = mergeConfigLayers(options, layers, files, label, context)
  if (getPath(merged, "vcs.merge.mode") === "local-push") deprecateLocalPush(merged, sources, context)
  normalize(merged)

  const discovery = getPath(merged, "repos.discovery")
  const discoveryIssues = isPlainObject(discovery)
    ? validateDiscoveryConfig(options.projectDir, discovery, (at) => sourceOf(sources, at))
    : []
  const issues = [
    ...validateLayer("effective", merged, (at) => sourceOf(sources, at), redact),
    ...discoveryIssues,
    ...context.issues,
  ]
  if (issues.length === 0) issues.push(...semanticIssues(merged as unknown as DevRoverConfig, sources, label(files.project)))
  if (issues.length > 0) return { ok: false, issues, warnings: context.warnings, layers, files }

  return {
    ok: true,
    config: merged as unknown as DevRoverConfig,
    sources,
    warnings: context.warnings,
    merged,
    provenance,
    checkSources,
    defaults: defaults(),
    layers,
    files,
  }
}

/**
 * The effective `chat.language` from the defaults and the user, project and local layers, without
 * requiring a project configuration: commands such as `/dev-rover bot` work before setup. A layer
 * that cannot be read or validated yields the default `"auto"`.
 */
export function loadChatLanguage(options: Pick<LoadOptions, "projectDir" | "userConfigPath" | "env">): string {
  const env = options.env ?? process.env
  const context: ReadContext = { env, issues: [], warnings: [] }
  const label = (file: string) => configSourceLabel(file, options.projectDir)
  const loadOptions: LoadOptions = {
    projectDir: options.projectDir,
    env,
    ...(options.userConfigPath !== undefined ? { userConfigPath: options.userConfigPath } : {}),
  }
  try {
    const { layers, files } = readConfigLayers(loadOptions, context)
    if (context.issues.length > 0) return "auto"
    const { merged } = mergeConfigLayers(loadOptions, layers, files, label, context)
    const language = getPath(merged, "chat.language")
    return typeof language === "string" && language.length >= 2 ? language : "auto"
  } catch {
    return "auto"
  }
}

/** Every file layer, read and validated; a file that is absent is undefined. */
export function readConfigLayers(options: LoadOptions, context: ReadContext): { layers: ConfigLayerValues; files: ConfigLayerFiles } {
  const label = (file: string) => configSourceLabel(file, options.projectDir)
  const userPath = options.userConfigPath ?? defaultUserConfigPath(options.env ?? process.env)
  const projectFile = path.join(options.projectDir, ".dev-rover", "config.jsonc")
  const localFile = path.join(options.projectDir, ".dev-rover", "config.local.jsonc")
  const hubFile = options.repoName && SAFE_NAME.test(options.repoName) ? hubRepoFile(options.projectDir, options.repoName) : undefined
  const repoFile = options.repoDir ? path.join(options.repoDir, ".dev-rover", "repo.jsonc") : undefined
  let hub = hubFile ? readValidated(hubFile, label(hubFile), "repo", context, options.fileContents?.get(hubFile)) : undefined
  if (hub && Object.prototype.hasOwnProperty.call(hub, "checks_mode")) {
    context.issues.push({
      source: label(hubFile!),
      path: "checks_mode",
      message: "checks_mode is repository-only: set it in the repository's .dev-rover/repo.jsonc, not in a hub override file",
    })
    hub = undefined
  }
  const layers = {
    user: readValidated(userPath, label(userPath), "config", context, options.fileContents?.get(userPath)),
    project: readValidated(projectFile, label(projectFile), "config", context, options.fileContents?.get(projectFile)),
    local: readValidated(localFile, label(localFile), "config", context),
    hub,
    repo: repoFile ? readValidated(repoFile, label(repoFile), "repo", context, options.fileContents?.get(repoFile), options.confineRepositoryFilesTo) : undefined,
  }
  return { layers, files: { user: userPath, project: projectFile, local: localFile, hub: hubFile, repo: repoFile } }
}

/** The defaults, then every layer in precedence order, then the run's overrides. */
export function mergeConfigLayers(
  options: LoadOptions,
  layers: ConfigLayerValues,
  files: ConfigLayerFiles,
  label: (file: string) => string,
  context: ReadContext,
): {
  merged: Record<string, unknown>
  sources: Sources
  provenance: Record<string, ConfigProvenanceEntry[]>
  checkSources: Record<string, string>
} {
  const merged: Record<string, unknown> = {}
  const sources: Sources = {}
  const provenance: Record<string, ConfigProvenanceEntry[]> = {}
  const checkSources: Record<string, string> = {}
  let order = 0
  const explicit = (layer: Record<string, unknown>, layerId: ConfigProvenanceLayer, source: string) => {
    for (const entry of explicitEntries(layer, layerId, source, () => order++)) {
      provenance[entry.path] = [...(provenance[entry.path] ?? []), entry]
    }
  }
  const applyChecks = (checks: readonly CheckConfig[], source: string, replace: boolean) => {
    const base = replace || !Array.isArray(merged.checks) ? [] : merged.checks as CheckConfig[]
    const next = mergeCheckLayers(base, checks)
    merged.checks = next
    if (replace || checks.length === 0) {
      for (const key of Object.keys(sources)) {
        if (key === "checks" || key.startsWith("checks.")) delete sources[key]
      }
      for (const key of Object.keys(checkSources)) delete checkSources[key]
    }
    if (checks.length === 0) {
      sources.checks = source
      return
    }
    for (const check of checks) {
      sources[`checks.${check.id}`] = source
      checkSources[check.id] = source
    }
    sources.checks = source
  }
  mergeLayer(merged, defaults(), "default", sources)
  if (layers.user) {
    explicit(layers.user, "user", label(files.user))
    mergeLayer(merged, layers.user, label(files.user), sources)
  }
  if (layers.project) {
    explicit(layers.project, "project", label(files.project))
    mergeLayer(merged, layers.project, label(files.project), sources)
  }
  if (layers.local) {
    explicit(layers.local, "local", label(files.local))
    mergeLayer(merged, layers.local, label(files.local), sources)
  }
  if (options.repoDir) {
    const derived = deriveChecks(options.repoDir)
    if (derived.checks.length > 0) {
      const source = derivedSource(derived.from)
      explicit({ checks: derived.checks }, "detected", source)
      applyChecks(derived.checks, source, false)
    }
  }
  for (const [layer, file, id] of [[layers.hub, files.hub, "hub"], [layers.repo, files.repo, "repo"]] as const) {
    if (!layer || !file) continue
    checkMergeModeTightening(merged, layer, label(file), sources, context.issues)
    explicit(layer, id, label(file))
    if (Object.prototype.hasOwnProperty.call(layer, "checks") && Array.isArray(layer.checks)) {
      const replace = id === "repo" && checksModeOf(layer) === "replace"
      applyChecks(layer.checks as CheckConfig[], label(file), replace)
      const rest = { ...layer }
      delete rest.checks
      mergeLayer(merged, rest, label(file), sources)
    } else {
      mergeLayer(merged, layer, label(file), sources)
    }
  }
  for (const override of options.overrides ?? []) {
    explicit({ [override.path]: override.value }, "override", override.source)
    setPath(merged, override.path, override.value, override.source, sources)
  }
  return { merged, sources, provenance, checkSources }
}

/** Every leaf an explicit layer sets, including explicit nulls; objects recurse, arrays are leaves. */
function explicitEntries(
  layer: Record<string, unknown>,
  layerId: ConfigProvenanceLayer,
  source: string,
  nextOrder: () => number,
  prefix = "",
): ConfigProvenanceEntry[] {
  const entries: ConfigProvenanceEntry[] = []
  for (const [key, value] of Object.entries(layer)) {
    if (key === "$schema") continue
    const at = prefix ? `${prefix}.${key}` : key
    if (value !== null && typeof value === "object" && !Array.isArray(value)) {
      entries.push(...explicitEntries(value as Record<string, unknown>, layerId, source, nextOrder, at))
      continue
    }
    entries.push({
      layer: layerId,
      source,
      path: at,
      value: structuredClone(value),
      removed: value === null && !(at.startsWith("tracker.states.") && at !== "tracker.states"),
      order: nextOrder(),
    })
  }
  return entries
}

/** `local-push` was renamed to `local-merge`: keep reading old files, but say what to write instead. */
function deprecateLocalPush(merged: Record<string, unknown>, sources: Sources, context: ReadContext) {
  const source = sourceOf(sources, "vcs.merge.mode")
  context.warnings.push(`${source}: vcs.merge.mode "local-push" is deprecated; use "local-merge" instead`)
  setPath(merged, "vcs.merge.mode", "local-merge", source, sources)
}

function readValidated(file: string, source: string, kind: "config" | "repo", context: ReadContext, contents?: string, fileRoot?: string) {
  const layer = readLayer(file, source, context, contents, fileRoot !== undefined ? { fileRoot } : undefined)
  if (!layer) return undefined
  // An old shape gets the name of its migration, not the schema's "unknown key".
  const legacy = legacyIssues(layer, kind, source)
  if (legacy.length > 0) {
    context.issues.push(...legacy)
    return undefined
  }
  const issues = validateLayer(kind, layer, source, context.redact)
  context.issues.push(...issues)
  return issues.length === 0 ? layer : undefined
}

function checkMergeModeTightening(merged: Record<string, unknown>, repo: Record<string, unknown>, source: string, sources: Sources, issues: ConfigIssue[]) {
  const requested = getPath(repo, "vcs.merge.mode") as keyof typeof MERGE_MODE_RANK | undefined
  const current = getPath(merged, "vcs.merge.mode") as keyof typeof MERGE_MODE_RANK
  if (requested && MERGE_MODE_RANK[requested] < MERGE_MODE_RANK[current]) {
    issues.push({
      source,
      path: "vcs.merge.mode",
      message: `a repository can only tighten merge rules: "${requested}" would loosen "${current}" set by ${sourceOf(sources, "vcs.merge.mode")}`,
    })
  }
}

/** Adapter-specific containers always exist, even after a higher layer switched adapter. */
function normalize(merged: Record<string, unknown>) {
  for (const port of ["tracker", "forge", "ci", "release"]) {
    const value = merged[port] as Record<string, unknown> | undefined
    if (!value) continue
    value.options ??= {}
    if (port === "tracker") {
      value.states ??= {}
      value.finished_states ??= []
    }
    if (port === "release") value.params ??= {}
  }
  for (const port of ["tracker", "pr"]) {
    const value = merged[port] as Record<string, unknown> | undefined
    const signature = value?.["dev-rover-signature"]
    if (typeof signature === "string") value!["dev-rover-signature"] = signature.trim()
  }
}

function semanticIssues(config: DevRoverConfig, sources: Sources, projectLabel: string): ConfigIssue[] {
  const issues: ConfigIssue[] = []
  if (!config.tracker?.adapter) {
    issues.push({ source: projectLabel, path: "tracker.adapter", message: "no tracker configured: run /dev-rover setup" })
  }
  issues.push(...finishedStateIssues(config, sources))
  const target = config.plan.target_state
  if (!config.tracker.entry_states.includes(target)) {
    issues.push({
      source: sourceOf(sources, "plan.target_state"),
      path: "plan.target_state",
      message: `"${target}" is not one of tracker.entry_states (${config.tracker.entry_states.join(", ")}): run would refuse every planned work item`,
    })
  }
  const explored = config.explore.target_state
  if (!config.plan.entry_states.includes(explored)) {
    issues.push({
      source: sourceOf(sources, "explore.target_state"),
      path: "explore.target_state",
      message: `"${explored}" is not one of plan.entry_states (${config.plan.entry_states.join(", ")}): plan would refuse every explored work item`,
    })
  }
  if (!config.plan.templates["*"]) {
    issues.push({
      source: sourceOf(sources, "plan.templates"),
      path: "plan.templates",
      message: `needs a "*" entry: the template of every work item type without its own`,
    })
  }
  for (const [key, rule] of Object.entries(config.limits)) {
    const value = getPath(config, key)
    if (value === undefined) continue
    const effectiveRule = key === "vcs.merge.mode" && Array.isArray(rule)
      ? rule.map((item) => item === "local-push" ? "local-merge" : item)
      : rule
    const violation = limitViolation(value, effectiveRule)
    if (violation) {
      issues.push({
        source: sourceOf(sources, key),
        path: key,
        message: `${JSON.stringify(value)} is not allowed by the project limits: ${violation}`,
      })
    }
  }
  issues.push(...checkCeilingIssues(config, sources))
  return issues
}

/** Something must count as finished: the written done state, or one of the states dependencies accept. */
function finishedStateIssues(config: DevRoverConfig, sources: Sources): ConfigIssue[] {
  const issues: ConfigIssue[] = []
  const done = config.tracker.states.done
  const doneIsBlank = done === null || (typeof done === "string" && done.trim() === "")
  const hasFinishedState = config.tracker.finished_states.some((state) => state.trim() !== "")
  // A blank name is not a state: left in, it would match a tracker item that carries no status at all.
  if (typeof done === "string" && done.trim() === "") {
    issues.push({
      source: sourceOf(sources, "tracker.states.done"),
      path: "tracker.states.done",
      message: "tracker.states.done is blank: name the tracker state a run writes when it finishes, or set it to null and list the finished states in tracker.finished_states",
    })
  }
  if (doneIsBlank && !hasFinishedState) {
    issues.push({
      source: sourceOf(sources, "tracker.states.done"),
      path: "tracker.finished_states",
      message: "nothing would ever count as finished: tracker.states.done is null or blank and tracker.finished_states lists no state; map a done state or list at least one finished state",
    })
  }
  return issues
}

/** Every check's own ceiling against the same `run.check_timeout` cap: the check id, value and limit are named. */
function checkCeilingIssues(config: DevRoverConfig, sources: Sources): ConfigIssue[] {
  const rule = config.limits["run.check_timeout"]
  if (!rule) return []
  const issues: ConfigIssue[] = []
  for (const check of config.checks) {
    if (check.timeout === undefined) continue
    const violation = limitViolation(check.timeout, rule)
    if (violation) {
      issues.push({
        source: sources[`checks.${check.id}`] ?? sourceOf(sources, "checks"),
        path: `checks.${check.id}.timeout`,
        message: `check "${check.id}": ${JSON.stringify(check.timeout)} is not allowed by the project limits: ${violation}`,
      })
    }
  }
  return issues
}

/** Why a value breaks a limit, if it does. Duration values compare as durations, numbers as numbers. */
export function limitViolation(value: unknown, rule: LimitRule): string | undefined {
  if (Array.isArray(rule)) return allowlistViolation(value, rule)
  if (typeof value === "string") return durationViolation(value, rule)
  if (typeof value !== "number") return "a numeric limit applies to a non-numeric value"
  if (typeof rule.min === "string" || typeof rule.max === "string") return "a duration limit cannot bound a number"
  if (rule.min !== undefined && value < rule.min) return `must be at least ${rule.min}`
  if (rule.max !== undefined && value > rule.max) return `must be at most ${rule.max}`
  return undefined
}

function allowlistViolation(value: unknown, rule: unknown[]): string | undefined {
  const allowed = rule.map((item) => JSON.stringify(item))
  return allowed.includes(JSON.stringify(value)) ? undefined : `allowed values are ${rule.map(String).join(", ")}`
}

function durationViolation(value: string, rule: { min?: number | string; max?: number | string }): string | undefined {
  const ms = parseDuration(value)
  if (ms === undefined) return "a duration limit applies to a non-duration value"
  const min = parseDuration(rule.min)
  const max = parseDuration(rule.max)
  if (rule.min !== undefined && min === undefined) return `a duration limit needs a duration such as "30m", not ${JSON.stringify(rule.min)}`
  if (rule.max !== undefined && max === undefined) return `a duration limit needs a duration such as "30m", not ${JSON.stringify(rule.max)}`
  if (min !== undefined && ms < min) return `must be at least ${JSON.stringify(rule.min)}`
  if (max !== undefined && ms > max) return `must be at most ${JSON.stringify(rule.max)}`
  return undefined
}

function parseDuration(value: number | string | undefined): number | undefined {
  if (typeof value !== "string") return undefined
  try {
    return duration(value)
  } catch {
    return undefined
  }
}

/** The layer that set a path, or the closest ancestor/descendant that was set. */
export function sourceOf(sources: Sources, at: string): string {
  if (sources[at]) return sources[at]
  const parts = at.split(".")
  while (parts.length > 0) {
    parts.pop()
    const ancestor = sources[parts.join(".")]
    if (ancestor) return ancestor
  }
  const descendant = Object.keys(sources).find((key) => key.startsWith(`${at}.`))
  return descendant ? sources[descendant]! : "default"
}

/** The team's exceptions for a repository it does not own, kept in the project. */
export function hubRepoFile(projectDir: string, repoName: string): string {
  return path.join(projectDir, ".dev-rover", "repos", `${repoName}.jsonc`)
}

/** The per-user dev-rover configuration directory: `$XDG_CONFIG_HOME/dev-rover` or `~/.config/dev-rover`. */
export function defaultUserConfigDir(env: Record<string, string | undefined> = process.env, home: string = homedir()): string {
  const base = env.XDG_CONFIG_HOME ?? path.join(home, ".config")
  return path.join(base, "dev-rover")
}

export function defaultUserConfigPath(env: Record<string, string | undefined> = process.env, home: string = homedir()): string {
  return path.join(defaultUserConfigDir(env, home), "config.jsonc")
}

/** Project files are shown relative to the project; everything else as an absolute path. */
export function configSourceLabel(file: string, projectDir: string): string {
  const relative = path.relative(projectDir, file)
  if (!relative.startsWith("..") && !path.isAbsolute(relative)) return relative.split(path.sep).join("/")
  return file
}
