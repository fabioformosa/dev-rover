import { existsSync, statSync } from "node:fs"
import path from "node:path"
import { parse, type ParseError } from "jsonc-parser"
import { detectLocalMainBranch, type DetectedBranch } from "../config/branch.ts"
import { deriveChecks, derivedSource } from "../config/derive.ts"
import { isPlainObject } from "../config/jsonc.ts"
import { defaultUserConfigPath, sourceOf, type ConfigIssue, type ConfigProvenanceEntry, type DiscoveryConfig } from "../config/index.ts"
import { getPath } from "../config/merge.ts"
import { isCredentialPath, redactSubstitutions } from "../config/redact.ts"
import type { CheckConfig } from "../config/types.ts"
import type {
  ConfigContext,
  ConfigProperty,
  ConfigRevisions,
  ConfigStatus,
  ConfigValidationIssue,
  DiscoveryValues,
  RepositoriesResponse,
  Repository,
  RepositoryCheck,
  RepositoryOverride,
  RepositoryProblem,
  RepositorySetting,
  ConfigPreviewRequest,
} from "../ui/contracts/index.ts"
import { ProjectsRegistryStore } from "../ui/server/registry.ts"
import { isRepositorySchemaPath, repositorySchemaPaths } from "./config-catalog.ts"
import { ConfigEditService } from "./config-edit-service.ts"
import { readTextIfExists, revisionOfFile } from "./config-files.ts"
import { readConfigProvenance, type ConfigLayerDescriptor, type ConfigReadInput, type ConfigReadResolution, type ConfigReadSuccess } from "./config-provenance.ts"
import { buildConfigProperties } from "./config-service.ts"
import { SAFE_REPOSITORY_NAME, repositoryTargets, resolveRepositoryTarget, safeRepositorySelector, type RepositoryTarget } from "./repository-targets.ts"

export interface RepositoriesServiceOptions {
  readonly registryPath: string
  readonly env?: Record<string, string | undefined>
  readonly home?: string
  readonly userConfigPath?: string
  readonly configEdits?: ConfigEditService
  readonly replaceFile?: (temp: string, target: string) => Promise<void>
}

export type RepositoriesScopeError =
  | { kind: "unknown-project" }
  | { kind: "project-unavailable" }
  | { kind: "unsafe-repository"; message: string }
  | { kind: "unknown-repository" }

export type RepositoriesOutcome =
  | { kind: "response"; response: RepositoriesResponse }
  | RepositoriesScopeError
  | { kind: "invalid"; issues: ConfigIssue[] }

export type RepositoriesPreviewOutcome =
  | RepositoriesOutcome
  | { kind: "request-invalid"; message: string; path: string }

interface ProjectEntryLike {
  id: string
  name: string
  path: string
  kind: "single" | "hub"
}

const DISCOVERY_PATHS = new Set([
  "repos.discovery.roots",
  "repos.discovery.depth",
  "repos.discovery.skip",
  "repos.discovery.exclude",
  "repos.discovery.descend_into_repos",
  "repos.discovery.aliases",
])

/**
 * Repositories application service: resolves a registry project and optional repository selector
 * against the discovered list, returns effective target branch, merged checks with per-check
 * provenance, worktree hook, repository-schema overrides, owning files and isolated per-repository
 * problems, and builds the same model from in-memory candidate files for draft discovery edits.
 */
export class RepositoriesService {
  private readonly store: ProjectsRegistryStore
  private readonly env: Record<string, string | undefined>
  private readonly home: string | undefined
  private readonly userConfigPath: string | undefined
  private readonly configEdits: ConfigEditService

  constructor(options: RepositoriesServiceOptions) {
    this.store = new ProjectsRegistryStore({ filePath: options.registryPath })
    this.env = options.env ?? process.env
    this.home = options.home
    this.userConfigPath = options.userConfigPath
    this.configEdits = options.configEdits ?? new ConfigEditService({
      registryPath: options.registryPath,
      env: this.env,
      ...(this.home ? { home: this.home } : {}),
      ...(this.userConfigPath ? { userConfigPath: this.userConfigPath } : {}),
      ...(options.replaceFile ? { replaceFile: options.replaceFile } : {}),
    })
  }

  async list(projectId: string, selector?: string): Promise<RepositoriesOutcome> {
    return this.build(projectId, selector)
  }

  async preview(projectId: string, selector: string | undefined, request: ConfigPreviewRequest): Promise<RepositoriesPreviewOutcome> {
    const candidate = await this.configEdits.candidate(projectId, selector, request)
    if (candidate.kind !== "candidate") return candidate
    return this.build(projectId, selector, candidate.fileContents)
  }

  private async build(projectId: string, selector: string | undefined, fileContents?: ReadonlyMap<string, string>): Promise<RepositoriesOutcome> {
    const registry = await this.store.read()
    const project = registry.projects.find((entry) => entry.id === projectId) as ProjectEntryLike | undefined
    if (!project) return { kind: "unknown-project" }
    if (!usableDirectory(project.path)) return { kind: "project-unavailable" }
    if (selector !== undefined && selector !== "" && !safeRepositorySelector(selector)) {
      return { kind: "unsafe-repository", message: "Invalid repository selector. Use a repository name, never a path." }
    }
    const base: ConfigReadInput = {
      projectDir: project.path,
      env: this.env,
      userConfigPath: this.userConfigPath ?? defaultUserConfigPath(this.env, this.home),
      ...(fileContents ? { fileContents } : {}),
    }
    const preliminary = readConfigProvenance(base)
    if (preliminary.kind === "invalid") return { kind: "invalid", issues: preliminary.issues }
    const discovery = discoveryOf(preliminary)
    const aliases = discovery.aliases ?? {}
    const targets = repositoryTargets(project.path, project.kind, discovery)
    const requested = selector && selector.length > 0 ? selector : undefined
    const selectedTarget = requested ? resolveRepositoryTarget(targets, requested, aliases) : undefined
    // A candidate discovery edit may legitimately remove the previously selected repository:
    // preview still returns the rescan without failing on the vanished selector.
    if (requested && !selectedTarget && !fileContents) return { kind: "unknown-repository" }
    const effectiveSelected = selectedTarget ?? (project.kind === "single" ? targets[0] : undefined)
    const repositories = targets.map((target) => this.repositoryModel(project, target, base))
    const warnings = uniqueStrings(preliminary.warnings)
    const issues: ConfigValidationIssue[] = repositories.flatMap((model) => model.problems.map((problem) => ({
      source: problem.owningFile ?? problem.source,
      ...(problem.path ? { path: problem.path } : {}),
      message: problem.message,
    })))
    const status: ConfigStatus = preliminary.kind === "unconfigured" ? "unconfigured" : "ok"
    const context = configContext(project.kind, effectiveSelected, targets)
    const properties = buildConfigProperties(preliminary)
    const discoveryProperties = properties.filter((property) => DISCOVERY_PATHS.has(property.path) || property.path.startsWith("repos.discovery.aliases."))
    const response: RepositoriesResponse = {
      status,
      project: { kind: project.kind, name: project.name },
      context,
      discovery: {
        owningFile: ".dev-rover/config.jsonc",
        editable: status !== "unconfigured",
        values: discoveryValues(discovery, preliminary.substitutions),
        properties: discoveryProperties,
      },
      repositories,
      selectedRepository: effectiveSelected?.id ?? null,
      valid: repositories.every((repository) => repository.valid),
      issues,
      revisions: revisionsFor(project.path, effectiveSelected),
      warnings,
      ...(status === "unconfigured" ? { guidance: "This project has no .dev-rover/config.jsonc yet. Repositories are listed with the built-in discovery defaults until the project is configured." } : {}),
    }
    return { kind: "response", response }
  }

  private repositoryModel(project: ProjectEntryLike, target: RepositoryTarget, base: ConfigReadInput): Repository {
    const detected = detectLocalMainBranch(target.path)
    const resolution = readConfigProvenance({
      ...base,
      repoDir: target.path,
      ...(target.kind === "child" ? { repoName: target.name } : {}),
    })
    const files = repositoryFiles(project.path, target)
    const rawLayers = rawOverlayLayers(project.path, target, base.fileContents)
    if (resolution.kind === "invalid") return this.invalidRepository(target, detected, resolution, files, rawLayers)
    return this.validRepository(target, detected, resolution, files, rawLayers)
  }

  private invalidRepository(
    target: RepositoryTarget,
    detected: DetectedBranch,
    resolution: Extract<ConfigReadResolution, { kind: "invalid" }>,
    files: Repository["files"],
    rawLayers: RawOverlayLayers,
  ): Repository {
    const detectedDefs = deriveChecks(target.path)
    const detectedSource = detectedDefs.from.length > 0 ? derivedSource(detectedDefs.from) : "detected"
    const detectedChecks = detectedDefs.checks.map((check) => checkDto(check, {
      detected: true,
      configured: false,
      source: detectedSource,
      layer: "detected",
      owningFile: null,
      overridden: false,
    }))
    const layerOf = (source: string): ConfigLayerDescriptor | undefined => resolution.layers.find((layer) => layer.source === source)
    const problems: RepositoryProblem[] = resolution.issues.map((issue) => {
      const layer = layerOf(issue.source)
      const layerId = layer?.id ?? null
      const editable = layerId === "hub" || layerId === "repo"
      return {
        source: issue.source,
        ...(issue.path ? { path: issue.path, settingKey: issue.path } : {}),
        message: issue.message,
        layer: layerId,
        owningFile: issue.source,
        editable,
        readOnly: !editable,
      }
    })
    const emptyWorktree = (settingPath: string): RepositorySetting => ({
      path: settingPath,
      value: null,
      valuePresent: false,
      source: "default",
      layer: null,
      owningFile: null,
      explicitlyConfigured: false,
      provenance: [],
    })
    return {
      id: target.id,
      name: target.name,
      names: target.names,
      origin: target.origin ?? null,
      path: target.relativePath,
      kind: target.kind,
      hasHubLayer: target.hasHubLayer,
      valid: false,
      targetBranch: {
        effective: detected.branch,
        detected: detected.branch,
        detectedFrom: detected.from,
        source: "detected",
        layer: "detected",
        owningFile: null,
        explicitlyConfigured: false,
      },
      checks: detectedChecks,
      detectedChecks,
      checksMode: rawLayers.repo?.checks_mode === "merge" ? "merge" : "replace",
      checksCleared: false,
      worktree: {
        run: emptyWorktree("worktree.run"),
        watch: { ...emptyWorktree("worktree.watch"), value: [] },
        timeout: emptyWorktree("worktree.timeout"),
        effective: { run: null, watch: [], timeout: null },
        owningFile: null,
        source: "default",
      },
      settings: [],
      overrides: [],
      files,
      problems,
    }
  }

  private validRepository(
    target: RepositoryTarget,
    detected: DetectedBranch,
    resolution: ConfigReadSuccess,
    files: Repository["files"],
    rawLayers: RawOverlayLayers,
  ): Repository {
    const properties = buildConfigProperties(resolution)
    const propByPath = new Map(properties.map((property) => [property.path, property]))
    const detectedChecks = detectedChecksOf(target.path)
    return {
      id: target.id,
      name: target.name,
      names: target.names,
      origin: target.origin ?? null,
      path: target.relativePath,
      kind: target.kind,
      hasHubLayer: target.hasHubLayer,
      valid: true,
      targetBranch: targetBranchOf(propByPath, detected, resolution),
      checks: effectiveChecksOf(resolution, detectedChecks),
      detectedChecks,
      checksMode: resolution.effective.checks_mode === "merge" ? "merge" : "replace",
      checksCleared: checksClearedOf(resolution),
      worktree: worktreeOf(resolution, propByPath),
      settings: repositorySettingsOf(resolution, propByPath),
      overrides: buildOverrides(resolution, rawLayers),
      files,
      problems: [],
    }
  }
}

function layerIdOfSource(resolution: ConfigReadSuccess, source: string): RepositorySetting["layer"] {
  if (source === "default") return null
  if (source.startsWith("detected")) return "detected"
  return resolution.layers.find((layer) => layer.source === source)?.id ?? null
}

function owningFileOfSource(source: string): string | null {
  if (source === "default" || source.startsWith("detected")) return null
  return source
}

function settingOfProperty(resolution: ConfigReadSuccess, property: ConfigProperty | undefined, fallbackPath: string, fallbackValue: unknown = null): RepositorySetting {
  if (!property) {
    return {
      path: fallbackPath,
      value: fallbackValue,
      valuePresent: fallbackValue !== null && fallbackValue !== undefined,
      source: "default",
      layer: null,
      owningFile: null,
      explicitlyConfigured: false,
      provenance: [],
    }
  }
  return {
    path: property.path,
    value: property.value,
    valuePresent: property.valuePresent,
    source: property.source,
    layer: layerIdOfSource(resolution, property.source),
    owningFile: owningFileOfSource(property.source),
    explicitlyConfigured: property.explicitlyConfigured,
    provenance: property.provenance,
  }
}

function targetBranchLayer(explicit: boolean, layer: RepositorySetting["layer"]): Repository["targetBranch"]["layer"] {
  if (!explicit) return "detected"
  if (layer === "hub" || layer === "repo") return layer
  return "default"
}

function targetBranchOf(propByPath: ReadonlyMap<string, ConfigProperty>, detected: DetectedBranch, resolution: ConfigReadSuccess): Repository["targetBranch"] {
  const mainBranch = propByPath.get("vcs.main_branch")
  const explicit = mainBranch?.explicitlyConfigured === true && typeof mainBranch.value === "string" && mainBranch.value.length > 0
  const layer = explicit ? layerIdOfSource(resolution, mainBranch.source) : null
  return {
    effective: explicit ? mainBranch.value as string : detected.branch,
    detected: detected.branch,
    detectedFrom: detected.from,
    source: explicit ? mainBranch.source : "detected",
    layer: targetBranchLayer(explicit, layer),
    owningFile: explicit ? owningFileOfSource(mainBranch.source) : null,
    explicitlyConfigured: explicit,
  }
}

function detectedChecksOf(repoDir: string): RepositoryCheck[] {
  const derived = deriveChecks(repoDir)
  const source = derived.from.length > 0 ? derivedSource(derived.from) : "detected"
  return derived.checks.map((check) => checkDto(check, {
    detected: true,
    configured: false,
    source,
    layer: "detected",
    owningFile: null,
    overridden: false,
  }))
}

function effectiveChecksOf(resolution: ConfigReadSuccess, detectedChecks: readonly RepositoryCheck[]): RepositoryCheck[] {
  const effective = Array.isArray(resolution.effective.checks) ? resolution.effective.checks as CheckConfig[] : []
  return effective.map((check) => {
    const source = resolution.checkSources[check.id] ?? resolution.sources[`checks.${check.id}`] ?? resolution.sources.checks ?? sourceOf(resolution.sources, "checks")
    const layer = checkLayerOf(resolution, source)
    const isDetected = detectedChecks.some((candidate) => candidate.id === check.id)
    const configured = layer !== "detected"
    const redacted = redactSubstitutedValues(check, resolution.substitutions) as CheckConfig
    return checkDto(redacted, {
      detected: isDetected,
      configured,
      source,
      layer,
      owningFile: layer === "detected" ? null : source,
      overridden: isDetected && configured,
    })
  })
}

function checkLayerOf(resolution: ConfigReadSuccess, source: string): RepositoryCheck["layer"] {
  if (source.startsWith("detected")) return "detected"
  const layerId = layerIdOfSource(resolution, source)
  if (layerId === "hub" || layerId === "repo") return layerId
  return "detected"
}

function checksClearedOf(resolution: ConfigReadSuccess): boolean {
  const entries = resolution.provenance.checks ?? []
  const last = [...entries].reverse().find((entry) => !entry.removed && Array.isArray(entry.value))
  return last !== undefined && Array.isArray(last.value) && last.value.length === 0
}

function worktreeOf(resolution: ConfigReadSuccess, propByPath: ReadonlyMap<string, ConfigProperty>): Repository["worktree"] {
  const run = settingOfProperty(resolution, propByPath.get("worktree.run"), "worktree.run")
  const watch = settingOfProperty(resolution, propByPath.get("worktree.watch"), "worktree.watch", [])
  const timeout = settingOfProperty(resolution, propByPath.get("worktree.timeout"), "worktree.timeout")
  const value = isPlainObject(resolution.effective.worktree)
    ? redactSubstitutedValues(resolution.effective.worktree, resolution.substitutions) as Record<string, unknown>
    : {}
  const hookSources = [run, watch, timeout].filter((setting) => setting.explicitlyConfigured).reverse()
  const owner = hookSources.find((setting) => setting.layer === "repo") ?? hookSources.find((setting) => setting.layer === "hub")
  return {
    run,
    watch,
    timeout,
    effective: {
      run: typeof value.run === "string" ? value.run : null,
      watch: Array.isArray(value.watch) ? value.watch.filter((item): item is string => typeof item === "string") : [],
      timeout: typeof value.timeout === "string" ? value.timeout : null,
    },
    owningFile: owner?.owningFile ?? null,
    source: owner?.source ?? "default",
  }
}

function repositorySettingsOf(resolution: ConfigReadSuccess, propByPath: ReadonlyMap<string, ConfigProperty>): RepositorySetting[] {
  const settings: RepositorySetting[] = []
  for (const settingPath of repositorySchemaPaths()) {
    if (settingPath === "checks" || settingPath.startsWith("worktree.") || !isRepositorySchemaPath(settingPath)) continue
    const property = propByPath.get(settingPath)
    if (property) settings.push(settingOfProperty(resolution, property, property.path))
  }
  return settings
}

function checkDto(check: CheckConfig, flags: Pick<RepositoryCheck, "detected" | "configured" | "source" | "layer" | "owningFile" | "overridden">): RepositoryCheck {
  return {
    id: check.id,
    run: check.run,
    ...(check.targeted !== undefined ? { targeted: check.targeted } : {}),
    ...(check.when !== undefined ? { when: check.when } : {}),
    ...(check.blocking !== undefined ? { blocking: check.blocking } : {}),
    ...(check.timeout !== undefined ? { timeout: check.timeout } : {}),
    ...flags,
  }
}

interface RawOverlayLayers {
  readonly hub?: Record<string, unknown>
  readonly repo?: Record<string, unknown>
}

function rawOverlayLayers(projectDir: string, target: RepositoryTarget, fileContents?: ReadonlyMap<string, string>): RawOverlayLayers {
  const hubFile = target.kind === "child" && SAFE_REPOSITORY_NAME.test(target.name) && !target.name.includes("..")
    ? path.join(projectDir, ".dev-rover", "repos", `${target.name}.jsonc`)
    : undefined
  const repoFile = path.join(target.path, ".dev-rover", "repo.jsonc")
  return {
    ...(hubFile ? { hub: parseRawLayer(hubFile, fileContents) } : {}),
    repo: parseRawLayer(repoFile, fileContents),
  }
}

function parseRawLayer(file: string, fileContents?: ReadonlyMap<string, string>): Record<string, unknown> | undefined {
  const text = fileContents?.get(file) ?? readTextIfExists(file)
  if (text === undefined) return undefined
  const errors: ParseError[] = []
  const parsed: unknown = parse(text, errors, { allowTrailingComma: true, disallowComments: false })
  if (errors.length > 0 || !isPlainObject(parsed)) return undefined
  return parsed
}

function rawOverrideValue(entry: ConfigProvenanceEntry, rawLayers: RawOverlayLayers): unknown {
  let rawLayer: Record<string, unknown> | undefined
  if (entry.layer === "hub") rawLayer = rawLayers.hub
  else if (entry.layer === "repo") rawLayer = rawLayers.repo
  if (rawLayer === undefined) return entry.value
  const raw = getPath(rawLayer, entry.path)
  return raw === undefined ? entry.value : raw
}

function buildOverrides(resolution: ConfigReadSuccess, rawLayers: RawOverlayLayers): RepositoryOverride[] {
  const overrides: RepositoryOverride[] = []
  for (const entries of Object.values(resolution.provenance)) {
    const last = entries.at(-1)
    const effectiveEntry = last !== undefined && !last.removed ? last : undefined
    for (const entry of entries as readonly ConfigProvenanceEntry[]) {
      if ((entry.layer !== "hub" && entry.layer !== "repo") || entry.removed) continue
      overrides.push({
        layer: entry.layer,
        path: entry.path,
        value: redactRawConfiguredValue(rawOverrideValue(entry, rawLayers), entry.path, resolution.substitutions),
        source: entry.source,
        owningFile: entry.source,
        effective: entry === effectiveEntry,
      })
    }
  }
  return overrides
}

const SUBSTITUTION_PLACEHOLDER = /\{(?:env|file):[^}]+\}/g

/** Editable layer values keep their raw {env:...}/{file:...} placeholders while literal secret values and credential fields stay hidden. */
function redactRawConfiguredValue(value: unknown, at: string, substitutions: readonly string[]): unknown {
  if (isCredentialPath(at)) return "[redacted]"
  if (typeof value === "string") return redactOutsidePlaceholders(value, substitutions)
  if (Array.isArray(value)) return value.map((item, index) => redactRawConfiguredValue(item, `${at}.${index}`, substitutions))
  if (isPlainObject(value)) {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, redactRawConfiguredValue(item, at ? `${at}.${key}` : key, substitutions)]))
  }
  return value
}

function redactOutsidePlaceholders(text: string, substitutions: readonly string[]): string {
  if (substitutions.length === 0) return text
  let result = ""
  let last = 0
  for (const match of text.matchAll(SUBSTITUTION_PLACEHOLDER)) {
    const index = match.index ?? 0
    result += redactSubstitutions(text.slice(last, index), substitutions)
    result += match[0]
    last = index + match[0].length
  }
  result += redactSubstitutions(text.slice(last), substitutions)
  return result
}

function repositoryFiles(projectDir: string, target: RepositoryTarget): Repository["files"] {
  const hub = target.kind === "child" && SAFE_REPOSITORY_NAME.test(target.name) && !target.name.includes("..")
    ? `.dev-rover/repos/${target.name}.jsonc`
    : null
  return {
    project: ".dev-rover/config.jsonc",
    hub,
    repo: target.kind === "root" ? ".dev-rover/repo.jsonc" : `${target.relativePath}/.dev-rover/repo.jsonc`,
  }
}

function discoveryOf(resolution: ConfigReadResolution): DiscoveryConfig {
  if (resolution.kind === "invalid") return {}
  const repos = resolution.effective.repos
  const discovery = isPlainObject(repos) ? repos.discovery : undefined
  return isPlainObject(discovery) ? discovery as DiscoveryConfig : {}
}

function redactSubstitutedValues(value: unknown, substitutions: readonly string[]): unknown {
  if (substitutions.length === 0) return value
  if (typeof value === "string") return redactSubstitutions(value, substitutions)
  if (Array.isArray(value)) return value.map((item) => redactSubstitutedValues(item, substitutions))
  if (isPlainObject(value)) {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, redactSubstitutedValues(item, substitutions)]))
  }
  return value
}

function discoveryValues(discovery: DiscoveryConfig, substitutions: readonly string[]): DiscoveryValues {
  const redacted = redactSubstitutedValues(discovery, substitutions) as DiscoveryConfig
  return {
    roots: Array.isArray(redacted.roots) ? redacted.roots.filter((root): root is string => typeof root === "string") : ["."],
    depth: typeof redacted.depth === "number" ? redacted.depth : 8,
    skip: Array.isArray(redacted.skip) ? redacted.skip.filter((item): item is string => typeof item === "string") : [],
    exclude: Array.isArray(redacted.exclude) ? redacted.exclude.filter((item): item is string => typeof item === "string") : [],
    descend_into_repos: redacted.descend_into_repos === true,
    aliases: isPlainObject(redacted.aliases)
      ? Object.fromEntries(Object.entries(redacted.aliases).filter((entry): entry is [string, string] => typeof entry[1] === "string"))
      : {},
  }
}

function configContext(
  kind: "single" | "hub",
  selected: RepositoryTarget | undefined,
  targets: readonly RepositoryTarget[],
): ConfigContext {
  const repositories = targets.map((target) => ({ name: target.name }))
  if (kind === "single") {
    return {
      kind,
      repository: selected ? { name: selected.name, selected: true } : null,
      repositories,
      repositoryPending: false,
    }
  }
  if (selected) {
    return {
      kind,
      repository: { name: selected.name, selected: true },
      repositories,
      repositoryPending: false,
    }
  }
  return {
    kind,
    repository: null,
    repositories,
    repositoryPending: true,
    repositoryPrompt: "Select a repository to inspect its configuration and repository-scoped layers. dev-rover never guesses a repository in a hub.",
  }
}

function revisionsFor(projectDir: string, selected: RepositoryTarget | undefined): ConfigRevisions {
  const projectFile = path.join(projectDir, ".dev-rover", "config.jsonc")
  const gitignore = path.join(projectDir, ".gitignore")
  const hubFile = selected?.kind === "child" && SAFE_REPOSITORY_NAME.test(selected.name) && !selected.name.includes("..")
    ? path.join(projectDir, ".dev-rover", "repos", `${selected.name}.jsonc`)
    : undefined
  const repoFile = selected ? path.join(selected.path, ".dev-rover", "repo.jsonc") : undefined
  return {
    project: revisionOfFile(projectFile),
    hub: hubFile ? revisionOfFile(hubFile) : null,
    repo: repoFile ? revisionOfFile(repoFile) : null,
    gitignore: revisionOfFile(gitignore),
  }
}

function usableDirectory(dir: string): boolean {
  try {
    return existsSync(dir) && statSync(dir).isDirectory()
  } catch {
    return false
  }
}

function uniqueStrings(values: readonly string[]): string[] {
  return [...new Set(values)]
}
