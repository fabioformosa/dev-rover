import { z } from "zod"
import { ConfigContextSchema, ConfigPropertySchema, ConfigProvenanceEntrySchema, ConfigRevisionsSchema, ConfigStatusSchema, ConfigValidationIssueSchema } from "./config.ts"

const ProjectKindSchema = z.enum(["single", "hub"])

/** Repositories read model for one project; the project id is a registry identifier, never a path. */
export function projectRepositoriesPath(projectId: string): string {
  return `/api/projects/${encodeURIComponent(projectId)}/repositories`
}

/** Candidate repositories model: validates draft edits in memory and rescans discovery without writing. */
export function projectRepositoriesPreviewPath(projectId: string): string {
  return `/api/projects/${encodeURIComponent(projectId)}/repositories/preview`
}

export const CheckDefinitionSchema = z.object({
  id: z.string().min(1),
  run: z.string().min(1),
  targeted: z.string().min(1).optional(),
  when: z.enum(["always", "before-merge"]).optional(),
  blocking: z.boolean().optional(),
  timeout: z.string().min(1).optional(),
}).strict()
export type CheckDefinition = z.infer<typeof CheckDefinitionSchema>

export const RepositoryCheckSchema = CheckDefinitionSchema.extend({
  detected: z.boolean(),
  configured: z.boolean(),
  source: z.string().min(1),
  layer: z.enum(["detected", "hub", "repo"]),
  owningFile: z.string().nullable(),
  overridden: z.boolean(),
}).strict()
export type RepositoryCheck = z.infer<typeof RepositoryCheckSchema>

export const RepositorySettingSchema = z.object({
  path: z.string().min(1),
  value: z.unknown(),
  valuePresent: z.boolean(),
  source: z.string().min(1),
  layer: z.enum(["user", "project", "local", "detected", "hub", "repo"]).nullable(),
  owningFile: z.string().nullable(),
  explicitlyConfigured: z.boolean(),
  provenance: z.array(ConfigProvenanceEntrySchema),
}).strict()
export type RepositorySetting = z.infer<typeof RepositorySettingSchema>

export const RepositoryProblemSchema = z.object({
  source: z.string().min(1),
  path: z.string().optional(),
  settingKey: z.string().optional(),
  message: z.string().min(1),
  layer: z.enum(["user", "project", "local", "detected", "hub", "repo"]).nullable(),
  owningFile: z.string().nullable(),
  editable: z.boolean(),
  readOnly: z.boolean(),
}).strict()
export type RepositoryProblem = z.infer<typeof RepositoryProblemSchema>

export const RepositoryOverrideSchema = z.object({
  layer: z.enum(["hub", "repo"]),
  path: z.string().min(1),
  value: z.unknown(),
  source: z.string().min(1),
  owningFile: z.string().min(1),
  effective: z.boolean(),
}).strict()
export type RepositoryOverride = z.infer<typeof RepositoryOverrideSchema>

export const RepositorySchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  names: z.array(z.string().min(1)),
  origin: z.string().min(1).nullable(),
  path: z.string().min(1),
  kind: z.enum(["root", "child"]),
  hasHubLayer: z.boolean(),
  valid: z.boolean(),
  targetBranch: z.object({
    effective: z.string().min(1),
    detected: z.string().min(1),
    detectedFrom: z.enum(["origin-head", "current-branch", "fallback"]),
    source: z.string().min(1),
    layer: z.enum(["detected", "hub", "repo", "default"]),
    owningFile: z.string().nullable(),
    explicitlyConfigured: z.boolean(),
  }).strict(),
  checks: z.array(RepositoryCheckSchema),
  detectedChecks: z.array(RepositoryCheckSchema),
  checksMode: z.enum(["replace", "merge"]),
  checksCleared: z.boolean(),
  worktree: z.object({
    run: RepositorySettingSchema,
    watch: RepositorySettingSchema,
    timeout: RepositorySettingSchema,
    effective: z.object({
      run: z.string().nullable(),
      watch: z.array(z.string()),
      timeout: z.string().nullable(),
    }).strict(),
    owningFile: z.string().nullable(),
    source: z.string().min(1),
  }).strict(),
  settings: z.array(RepositorySettingSchema),
  overrides: z.array(RepositoryOverrideSchema),
  files: z.object({
    project: z.string().min(1),
    hub: z.string().nullable(),
    repo: z.string().min(1),
  }).strict(),
  problems: z.array(RepositoryProblemSchema),
}).strict()
export type Repository = z.infer<typeof RepositorySchema>

export const DiscoveryValuesSchema = z.object({
  roots: z.array(z.string()),
  depth: z.number().int(),
  skip: z.array(z.string()),
  exclude: z.array(z.string()),
  descend_into_repos: z.boolean(),
  aliases: z.record(z.string(), z.string()),
}).strict()
export type DiscoveryValues = z.infer<typeof DiscoveryValuesSchema>

export const RepositoriesResponseSchema = z.object({
  status: ConfigStatusSchema,
  project: z.object({
    kind: ProjectKindSchema,
    name: z.string().min(1),
  }).strict(),
  context: ConfigContextSchema,
  discovery: z.object({
    owningFile: z.string().min(1),
    editable: z.boolean(),
    values: DiscoveryValuesSchema,
    properties: z.array(ConfigPropertySchema),
  }).strict(),
  repositories: z.array(RepositorySchema),
  selectedRepository: z.string().nullable(),
  valid: z.boolean(),
  issues: z.array(ConfigValidationIssueSchema),
  revisions: ConfigRevisionsSchema,
  warnings: z.array(z.string()),
  guidance: z.string().optional(),
}).strict()
export type RepositoriesResponse = z.infer<typeof RepositoriesResponseSchema>

/** Draft edits for the repositories candidate scan: the same property edits the shared preview takes. */
export { ConfigPreviewRequestSchema as RepositoriesPreviewRequestSchema, type ConfigPreviewRequest as RepositoriesPreviewRequest } from "./config.ts"
