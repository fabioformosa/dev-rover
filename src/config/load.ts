import { homedir } from "node:os"
import path from "node:path"
import { defaults } from "./defaults.ts"
import { commitMessageProblem } from "./commit-message.ts"
import { deriveChecks, derivedSource } from "./derive.ts"
import { ConfigError, type ConfigIssue } from "./errors.ts"
import { readLayer, type ReadContext } from "./jsonc.ts"
import { getPath, mergeLayer, setPath } from "./merge.ts"
import { legacyIssues } from "./migrate.ts"
import type { ConfigOverride, DevRoverConfig, LimitRule, Sources } from "./types.ts"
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
}

export interface ResolvedConfig {
  config: DevRoverConfig
  sources: Sources
  warnings: string[]
}

const MERGE_MODE_RANK = { "local-merge": 0, "local-push": 0, "pull-request": 1 } as const
/** A repository name that is a plain file name: never a path out of .dev-rover/repos. */
const SAFE_NAME = /^[A-Za-z0-9_-][A-Za-z0-9._-]*$/

export function loadConfig(options: LoadOptions): ResolvedConfig {
  const env = options.env ?? process.env
  const context: ReadContext = { env, issues: [], warnings: [], ...(options.onSubstitution ? { onSubstitution: options.onSubstitution } : {}) }
  const userPath = options.userConfigPath ?? defaultUserConfigPath(env)
  const projectFile = path.join(options.projectDir, ".dev-rover", "config.jsonc")
  const localFile = path.join(options.projectDir, ".dev-rover", "config.local.jsonc")
  const label = (file: string) => configSourceLabel(file, options.projectDir)

  const user = readValidated(userPath, label(userPath), "config", context, options.fileContents?.get(userPath))
  const project = readValidated(projectFile, label(projectFile), "config", context, options.fileContents?.get(projectFile))
  const local = readValidated(localFile, label(localFile), "config", context)
  const hubFile = options.repoName && SAFE_NAME.test(options.repoName) ? hubRepoFile(options.projectDir, options.repoName) : undefined
  const hub = hubFile ? readValidated(hubFile, label(hubFile), "repo", context, options.fileContents?.get(hubFile)) : undefined
  const repoFile = options.repoDir ? path.join(options.repoDir, ".dev-rover", "repo.jsonc") : undefined
  const repo = repoFile ? readValidated(repoFile, label(repoFile), "repo", context, options.fileContents?.get(repoFile)) : undefined

  if (!project && !context.issues.some((issue) => issue.source === label(projectFile))) {
    context.issues.push({ source: label(projectFile), message: "dev-rover is not configured for this project: run /dev-rover setup" })
  }
  for (const [layer, file] of [[user, userPath], [local, localFile]] as const) {
    if (layer?.limits !== undefined) {
      context.issues.push({ source: label(file), path: "limits", message: "limits can only be set by the team in .dev-rover/config.jsonc" })
    }
  }
  if (context.issues.length > 0) throw new ConfigError(context.issues)

  const merged: Record<string, unknown> = {}
  const sources: Sources = {}
  mergeLayer(merged, defaults(), "default", sources)
  if (user) mergeLayer(merged, user, label(userPath), sources)
  if (project) mergeLayer(merged, project, label(projectFile), sources)
  if (local) mergeLayer(merged, local, label(localFile), sources)
  if (options.repoDir) {
    const derived = deriveChecks(options.repoDir)
    if (derived.checks.length > 0) mergeLayer(merged, { checks: derived.checks }, derivedSource(derived.from), sources)
  }
  for (const [layer, file] of [[hub, hubFile], [repo, repoFile]] as const) {
    if (!layer || !file) continue
    checkMergeModeTightening(merged, layer, label(file), sources, context.issues)
    mergeLayer(merged, layer, label(file), sources)
  }
  for (const override of options.overrides ?? []) setPath(merged, override.path, override.value, override.source, sources)
  if (getPath(merged, "vcs.merge.mode") === "local-push") {
    const source = sourceOf(sources, "vcs.merge.mode")
    context.warnings.push(`${source}: vcs.merge.mode "local-push" is deprecated; use "local-merge" instead`)
    setPath(merged, "vcs.merge.mode", "local-merge", source, sources)
  }
  normalize(merged)

  const issues = [
    ...validateLayer("effective", merged, (at) => sourceOf(sources, at)),
    ...context.issues,
  ]
  if (issues.length === 0) issues.push(...semanticIssues(merged as unknown as DevRoverConfig, sources, label(projectFile)))
  if (issues.length > 0) throw new ConfigError(issues)

  return { config: merged as unknown as DevRoverConfig, sources, warnings: context.warnings }
}

function readValidated(file: string, source: string, kind: "config" | "repo", context: ReadContext, contents?: string) {
  const layer = readLayer(file, source, context, contents)
  if (!layer) return undefined
  // An old shape gets the name of its migration, not the schema's "unknown key".
  const legacy = legacyIssues(layer, kind, source)
  if (legacy.length > 0) {
    context.issues.push(...legacy)
    return undefined
  }
  const issues = validateLayer(kind, layer, source)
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
    if (port === "tracker") value.states ??= {}
    if (port === "release") value.params ??= {}
  }
}

function semanticIssues(config: DevRoverConfig, sources: Sources, projectLabel: string): ConfigIssue[] {
  const issues: ConfigIssue[] = []
  if (!config.tracker?.adapter) {
    issues.push({ source: projectLabel, path: "tracker.adapter", message: "no tracker configured: run /dev-rover setup" })
  }
  const commitProblem = commitMessageProblem(config.vcs.commit_message)
  if (commitProblem) {
    issues.push({ source: sourceOf(sources, "vcs.commit_message"), path: "vcs.commit_message", message: commitProblem })
  }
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
    const violation = checkLimit(value, effectiveRule)
    if (violation) {
      issues.push({
        source: sourceOf(sources, key),
        path: key,
        message: `${JSON.stringify(value)} is not allowed by the project limits: ${violation}`,
      })
    }
  }
  return issues
}

function checkLimit(value: unknown, rule: LimitRule): string | undefined {
  if (Array.isArray(rule)) {
    const allowed = rule.map((item) => JSON.stringify(item))
    return allowed.includes(JSON.stringify(value)) ? undefined : `allowed values are ${rule.map(String).join(", ")}`
  }
  if (typeof value !== "number") return "a numeric limit applies to a non-numeric value"
  if (rule.min !== undefined && value < rule.min) return `must be at least ${rule.min}`
  if (rule.max !== undefined && value > rule.max) return `must be at most ${rule.max}`
  return undefined
}

/** The layer that set a path, or the closest ancestor/descendant that was set. */
function sourceOf(sources: Sources, at: string): string {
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

export function defaultUserConfigPath(env: Record<string, string | undefined> = process.env): string {
  const base = env.XDG_CONFIG_HOME ?? path.join(homedir(), ".config")
  return path.join(base, "dev-rover", "config.jsonc")
}

/** Project files are shown relative to the project; everything else as an absolute path. */
export function configSourceLabel(file: string, projectDir: string): string {
  const relative = path.relative(projectDir, file)
  if (!relative.startsWith("..") && !path.isAbsolute(relative)) return relative.split(path.sep).join("/")
  return file
}
