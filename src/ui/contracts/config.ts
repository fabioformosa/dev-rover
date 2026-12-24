import { z } from "zod"

/** Read-only configuration path; the project id is a registry identifier, never a path. */
export function projectConfigPath(projectId: string): string {
  return `/api/projects/${encodeURIComponent(projectId)}/config`
}

export const ConfigLayerIdSchema = z.enum(["user", "project", "local", "detected", "hub", "repo"])
export type ConfigLayerId = z.infer<typeof ConfigLayerIdSchema>

export const ConfigTabIdSchema = z.enum(["global", "project", "local", "repo"])
export type ConfigTabId = z.infer<typeof ConfigTabIdSchema>

export const ConfigTabSchema = z.object({
  id: ConfigTabIdSchema,
  label: z.string().min(1),
  layers: z.array(ConfigLayerIdSchema).min(1),
  description: z.string(),
}).strict()
export type ConfigTab = z.infer<typeof ConfigTabSchema>

export const ConfigLayerSchema = z.object({
  id: ConfigLayerIdSchema,
  label: z.string().min(1),
  source: z.string().min(1),
  kind: z.enum(["config", "repo", "detected"]),
  present: z.boolean(),
}).strict()
export type ConfigLayer = z.infer<typeof ConfigLayerSchema>

export const ConfigConstraintsSchema = z.object({
  required: z.boolean().optional(),
  min: z.number().optional(),
  max: z.number().optional(),
  minLength: z.number().optional(),
  maxLength: z.number().optional(),
  pattern: z.string().optional(),
  allowedValues: z.array(z.unknown()).optional(),
  uniqueItems: z.boolean().optional(),
  itemType: z.string().optional(),
  valueType: z.string().optional(),
}).strict()
export type ConfigConstraints = z.infer<typeof ConfigConstraintsSchema>

export const ConfigProvenanceEntrySchema = z.object({
  layer: ConfigLayerIdSchema,
  source: z.string().min(1),
  value: z.unknown(),
  removed: z.boolean(),
  isEffective: z.boolean(),
}).strict()
export type ConfigProvenanceEntry = z.infer<typeof ConfigProvenanceEntrySchema>

export const ConfigItemPropertySchema = z.object({
  path: z.string().min(1),
  label: z.string().min(1),
  description: z.string(),
  type: z.string(),
  constraints: ConfigConstraintsSchema,
}).strict()
export type ConfigItemProperty = z.infer<typeof ConfigItemPropertySchema>

export const CONFIG_CONTROLS = [
  "text",
  "number",
  "boolean",
  "select",
  "multi-select",
  "list",
  "map",
  "object",
  "duration",
  "json",
] as const

export const ConfigControlSchema = z.enum(CONFIG_CONTROLS)
export type ConfigControl = z.infer<typeof ConfigControlSchema>

export const ConfigPropertySchema = z.object({
  path: z.string().min(1),
  label: z.string().min(1),
  group: z.string().min(1),
  groupLabel: z.string().min(1),
  description: z.string(),
  consequences: z.string(),
  control: ConfigControlSchema,
  type: z.string(),
  allowedValues: z.array(z.unknown()).optional(),
  constraints: ConfigConstraintsSchema,
  defaultValue: z.unknown(),
  hasDefault: z.boolean(),
  value: z.unknown(),
  valuePresent: z.boolean(),
  source: z.string().min(1),
  explicitlyConfigured: z.boolean(),
  explicitlySetToDefault: z.boolean(),
  provenance: z.array(ConfigProvenanceEntrySchema),
  overrideExplanation: z.string().optional(),
  overridden: z.boolean(),
  deprecated: z.boolean(),
  deprecationNote: z.string().optional(),
  examples: z.array(z.string()),
  conditional: z.object({ visible: z.boolean(), reason: z.string().optional() }).strict(),
  workflow: z.object({ elements: z.array(z.string()) }).strict(),
  adapter: z.object({ port: z.string(), adapter: z.string().nullable(), known: z.boolean() }).strict().optional(),
  collection: z.object({ kind: z.enum(["map", "list"]), dynamic: z.boolean() }).strict().optional(),
  dynamic: z.boolean(),
  collectionPath: z.string().optional(),
  redacted: z.boolean(),
  itemProperties: z.array(ConfigItemPropertySchema).optional(),
}).strict()
export type ConfigProperty = z.infer<typeof ConfigPropertySchema>

export const ConfigContextRepositorySchema = z.object({
  name: z.string().min(1),
  selected: z.boolean(),
}).strict()

export const ConfigContextSchema = z.object({
  kind: z.enum(["single", "hub"]),
  repository: ConfigContextRepositorySchema.nullable(),
  repositories: z.array(z.object({ name: z.string().min(1) }).strict()),
  repositoryPending: z.boolean(),
  repositoryPrompt: z.string().optional(),
}).strict()
export type ConfigContext = z.infer<typeof ConfigContextSchema>

export const ConfigStatusSchema = z.enum(["ok", "unconfigured", "repository-pending"])
export type ConfigStatus = z.infer<typeof ConfigStatusSchema>

export const ConfigResponseSchema = z.object({
  status: ConfigStatusSchema,
  context: ConfigContextSchema,
  tabs: z.array(ConfigTabSchema),
  layers: z.array(ConfigLayerSchema),
  properties: z.array(ConfigPropertySchema),
  warnings: z.array(z.string()),
  guidance: z.string().optional(),
}).strict()
export type ConfigResponse = z.infer<typeof ConfigResponseSchema>
