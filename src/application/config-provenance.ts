import { existsSync } from "node:fs"
import path from "node:path"
import {
  ConfigError,
  configSourceLabel,
  defaultUserConfigPath,
  evaluateConfig,
  hubRepoFile,
  type ConfigIssue,
  type ConfigLayerId,
  type ConfigProvenanceEntry,
  type LoadOptions,
  type ResolvedConfig,
  type Sources,
} from "../config/index.ts"
import { deriveChecks, derivedSource } from "../config/derive.ts"
import { defaults } from "../config/defaults.ts"
import { redactIssueMessage, redactSubstitutions } from "../config/redact.ts"
import { SAFE_REPOSITORY_NAME } from "./project-context.ts"

export interface ConfigLayerDescriptor {
  id: ConfigLayerId
  label: string
  /** Exact source label the loader uses: relative project file, absolute user file, or `detected: …`. */
  source: string
  kind: "config" | "repo" | "detected"
  present: boolean
}

export type ConfigReadInput = Pick<LoadOptions, "projectDir" | "repoDir" | "repoName" | "userConfigPath" | "env" | "fileContents">

export interface ConfigReadSuccess {
  kind: "ok" | "unconfigured"
  projectConfigured: boolean
  layers: ConfigLayerDescriptor[]
  effective: Record<string, unknown>
  defaults: Record<string, unknown>
  sources: Sources
  /** Effective source label of each check id, while `sources.checks` keeps the aggregate label. */
  checkSources: Record<string, string>
  provenance: Record<string, ConfigProvenanceEntry[]>
  warnings: string[]
  /** Resolved substitution values captured while reading files; callers redact them from output. */
  substitutions: string[]
}

export interface ConfigReadInvalid {
  kind: "invalid"
  issues: ConfigIssue[]
  warnings: string[]
  layers: ConfigLayerDescriptor[]
  substitutions: string[]
}

export type ConfigReadResolution = ConfigReadSuccess | ConfigReadInvalid

export function layerDescriptors(input: ConfigReadInput): ConfigLayerDescriptor[] {
  const env = input.env ?? process.env
  const userPath = input.userConfigPath ?? defaultUserConfigPath(env)
  const projectDir = input.projectDir
  const hubFile = input.repoName && SAFE_REPOSITORY_NAME.test(input.repoName) ? hubRepoFile(projectDir, input.repoName) : undefined
  const repoFile = input.repoDir ? path.join(input.repoDir, ".dev-rover", "repo.jsonc") : undefined
  const derived = input.repoDir ? deriveChecks(input.repoDir) : { checks: [], from: [] }
  const present = (file: string) => existsSync(file) || input.fileContents?.has(file) === true
  const projectFile = path.join(projectDir, ".dev-rover", "config.jsonc")
  const localFile = path.join(projectDir, ".dev-rover", "config.local.jsonc")
  return [
    {
      id: "user",
      label: "Global",
      source: configSourceLabel(userPath, projectDir),
      kind: "config",
      present: present(userPath),
    },
    {
      id: "project",
      label: "Project",
      source: configSourceLabel(projectFile, projectDir),
      kind: "config",
      present: present(projectFile),
    },
    {
      id: "local",
      label: "Local",
      source: configSourceLabel(localFile, projectDir),
      kind: "config",
      present: present(localFile),
    },
    {
      id: "detected",
      label: "Detected checks",
      source: derived.from.length > 0 ? derivedSource(derived.from) : "detected",
      kind: "detected",
      present: derived.checks.length > 0,
    },
    {
      id: "hub",
      label: "Repository override",
      source: hubFile ? configSourceLabel(hubFile, projectDir) : ".dev-rover/repos/<repository>.jsonc",
      kind: "repo",
      present: hubFile !== undefined && present(hubFile),
    },
    {
      id: "repo",
      label: "Repository",
      source: repoFile ? configSourceLabel(repoFile, projectDir) : ".dev-rover/repo.jsonc",
      kind: "repo",
      present: repoFile !== undefined && present(repoFile),
    },
  ]
}

/**
 * Shared throwing entry for the existing flows (project opening, setup draft, doctor failure):
 * returns the same effective configuration and sources as `loadConfig`, through the same evaluation.
 */
export function resolveEffectiveConfig(options: LoadOptions): ResolvedConfig {
  const evaluated = evaluateConfig(options)
  if (!evaluated.ok) throw new ConfigError(evaluated.issues)
  return { config: evaluated.config, sources: evaluated.sources, warnings: evaluated.warnings }
}

/**
 * Reads the layered configuration with complete provenance. An unconfigured project returns the
 * defaults inventory; a configured one uses the same validation and merge path as `loadConfig`, and
 * returns redacted issues instead of throwing when reading, migrating or validating fails.
 */
export function readConfigProvenance(input: ConfigReadInput): ConfigReadResolution {
  const projectFile = path.join(input.projectDir, ".dev-rover", "config.jsonc")
  const layers = layerDescriptors(input)
  if (!existsSync(projectFile) && !input.fileContents?.has(projectFile)) {
    const base = structuredClone(defaults())
    return {
      kind: "unconfigured",
      projectConfigured: false,
      layers,
      effective: base,
      defaults: structuredClone(defaults()),
      sources: {},
      checkSources: {},
      provenance: {},
      warnings: [],
      substitutions: [],
    }
  }
  const substitutions = new Set<string>()
  const evaluated = evaluateConfig({
    projectDir: input.projectDir,
    ...(input.repoDir ? { repoDir: input.repoDir } : {}),
    ...(input.repoName ? { repoName: input.repoName } : {}),
    ...(input.userConfigPath ? { userConfigPath: input.userConfigPath } : {}),
    ...(input.env ? { env: input.env } : {}),
    ...(input.fileContents ? { fileContents: input.fileContents } : {}),
    onSubstitution: (value) => { if (value) substitutions.add(value) },
  })
  const values = [...substitutions]
  if (!evaluated.ok) {
    const issues = evaluated.issues.map((issue) => ({
      ...issue,
      ...(issue.path !== undefined ? { path: issue.path } : {}),
      message: redactIssueMessage(issue, values),
    }))
    return {
      kind: "invalid",
      issues,
      warnings: evaluated.warnings.map((warning) => redactSubstitutions(warning, values)),
      layers,
      substitutions: values,
    }
  }
  return {
    kind: "ok",
    projectConfigured: true,
    layers,
    effective: evaluated.merged,
    defaults: evaluated.defaults,
    sources: evaluated.sources,
    checkSources: evaluated.checkSources,
    provenance: evaluated.provenance,
    warnings: evaluated.warnings.map((warning) => redactSubstitutions(warning, values)),
    substitutions: values,
  }
}

export { redactIssueMessage }
