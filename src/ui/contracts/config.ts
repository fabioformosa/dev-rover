import { z } from "zod"

/** Configuration read path; the project id is a registry identifier, never a path. */
export function projectConfigPath(projectId: string): string {
  return `/api/projects/${encodeURIComponent(projectId)}/config`
}

/** Preview path for the draft; the client submits property edits, never file paths. */
export function projectConfigPreviewPath(projectId: string): string {
  return `/api/projects/${encodeURIComponent(projectId)}/config/preview`
}

/** Save path for the draft; the client submits the same edits plus expected content revisions. */
export function projectConfigSavePath(projectId: string): string {
  return `/api/projects/${encodeURIComponent(projectId)}/config/save`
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
  commandInfluencing: z.boolean(),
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

export const ConfigFileIdSchema = z.enum(["project", "hub", "repo", "gitignore", "template"])
export type ConfigFileId = z.infer<typeof ConfigFileIdSchema>

/** A draft operation on a template Markdown file under `.dev-rover/`; `null` content deletes the file. */
export const TemplateFileEditSchema = z.object({
  path: z.string().min(1).max(512),
  content: z.string().max(1_000_000).nullable(),
  create: z.boolean().optional(),
}).strict()
export type TemplateFileEdit = z.infer<typeof TemplateFileEditSchema>

/** The only layers a draft edit may target; user and local layers stay read-only provenance sources. */
export const WritableConfigLayerSchema = z.enum(["project", "hub", "repo"])
export type WritableConfigLayer = z.infer<typeof WritableConfigLayerSchema>

/** SHA-256 of the exact UTF-8 file content, or null when the file does not exist. */
export const ConfigRevisionSchema = z.string().regex(/^[0-9a-f]{64}$/, "Expected a SHA-256 content revision.").nullable()
export type ConfigRevision = z.infer<typeof ConfigRevisionSchema>

export const ConfigRevisionsSchema = z.object({
  project: ConfigRevisionSchema,
  hub: ConfigRevisionSchema,
  repo: ConfigRevisionSchema,
  gitignore: ConfigRevisionSchema,
  /** Template file revisions keyed by project-relative source, for files in the draft. */
  templates: z.record(z.string().min(1), ConfigRevisionSchema).optional(),
}).strict()
export type ConfigRevisions = z.infer<typeof ConfigRevisionsSchema>

export const ConfigResponseSchema = z.object({
  status: ConfigStatusSchema,
  context: ConfigContextSchema,
  tabs: z.array(ConfigTabSchema),
  layers: z.array(ConfigLayerSchema),
  properties: z.array(ConfigPropertySchema),
  warnings: z.array(z.string()),
  guidance: z.string().optional(),
  revisions: ConfigRevisionsSchema,
}).strict()
export type ConfigResponse = z.infer<typeof ConfigResponseSchema>

/** A dotted property path; reserved prototype keys are refused before they reach JSONC editing. */
export const ConfigPropertyPathSchema = z.string().min(1).max(512).refine((value) => {
  if (!/^[^.\u0000-\u001f](?:[^.\u0000-\u001f]|\.[^.\u0000-\u001f])*$/.test(value)) return false
  return value.split(".").every((segment) => segment.length > 0
    && segment !== "__proto__"
    && segment !== "constructor"
    && segment !== "prototype")
}, "Invalid property path.")
export type ConfigPropertyPath = z.infer<typeof ConfigPropertyPathSchema>

export const ConfigSetEditSchema = z.object({
  kind: z.literal("set"),
  layer: WritableConfigLayerSchema,
  path: ConfigPropertyPathSchema,
  value: z.json(),
}).strict()
export type ConfigSetEdit = z.infer<typeof ConfigSetEditSchema>

export const ConfigRemoveEditSchema = z.object({
  kind: z.literal("remove"),
  layer: WritableConfigLayerSchema,
  path: ConfigPropertyPathSchema,
}).strict()
export type ConfigRemoveEdit = z.infer<typeof ConfigRemoveEditSchema>

export const ConfigPropertyEditSchema = z.discriminatedUnion("kind", [
  ConfigSetEditSchema,
  ConfigRemoveEditSchema,
])
export type ConfigPropertyEdit = z.infer<typeof ConfigPropertyEditSchema>

export const CreationShapeIdSchema = z.enum(["local-branch", "pushed-branch", "pull-request", "defaults", "blank"])
export type CreationShapeId = z.infer<typeof CreationShapeIdSchema>

export const ConfigPreviewRequestSchema = z.object({
  edits: z.array(ConfigPropertyEditSchema).max(500),
  createInitial: z.boolean().optional(),
  creationShape: CreationShapeIdSchema.optional(),
  templateFiles: z.array(TemplateFileEditSchema).max(200).optional(),
}).strict()
export type ConfigPreviewRequest = z.infer<typeof ConfigPreviewRequestSchema>

export const ConfigValidationIssueSchema = z.object({
  source: z.string(),
  path: z.string().optional(),
  message: z.string(),
}).strict()
export type ConfigValidationIssue = z.infer<typeof ConfigValidationIssueSchema>

export const ConfigFileChangeSchema = z.object({
  layer: ConfigFileIdSchema,
  source: z.string().min(1),
  operation: z.enum(["create", "update", "delete"]),
  editable: z.boolean(),
  previousRevision: ConfigRevisionSchema,
  revision: ConfigRevisionSchema,
  diff: z.string(),
}).strict()
export type ConfigFileChange = z.infer<typeof ConfigFileChangeSchema>

export const ConfigSensitiveChangeSchema = z.object({
  layer: WritableConfigLayerSchema,
  path: z.string().min(1),
  label: z.string().min(1),
  operation: z.enum(["set", "remove"]),
  warning: z.string().min(1),
}).strict()
export type ConfigSensitiveChange = z.infer<typeof ConfigSensitiveChangeSchema>

export const ConfigPreviewResponseSchema = z.object({
  status: ConfigStatusSchema,
  context: ConfigContextSchema,
  layers: z.array(ConfigLayerSchema),
  properties: z.array(ConfigPropertySchema),
  warnings: z.array(z.string()),
  valid: z.boolean(),
  issues: z.array(ConfigValidationIssueSchema),
  revisions: ConfigRevisionsSchema,
  affectedFiles: z.array(ConfigFileChangeSchema),
  sensitiveChanges: z.array(ConfigSensitiveChangeSchema),
  guidance: z.string().optional(),
}).strict()
export type ConfigPreviewResponse = z.infer<typeof ConfigPreviewResponseSchema>

/** Expected base revisions for every affected file; missing a file is a conflict, never an overwrite. */
export const ExpectedRevisionsSchema = z.object({
  project: ConfigRevisionSchema.optional(),
  hub: ConfigRevisionSchema.optional(),
  repo: ConfigRevisionSchema.optional(),
  gitignore: ConfigRevisionSchema.optional(),
  /** Expected base revisions of template files keyed by project-relative source. */
  templates: z.record(z.string().min(1), ConfigRevisionSchema).optional(),
}).strict()
export type ExpectedRevisions = z.infer<typeof ExpectedRevisionsSchema>

export const ConfigSaveRequestSchema = z.object({
  edits: z.array(ConfigPropertyEditSchema).max(500),
  createInitial: z.boolean().optional(),
  creationShape: CreationShapeIdSchema.optional(),
  templateFiles: z.array(TemplateFileEditSchema).max(200).optional(),
  expectedRevisions: ExpectedRevisionsSchema,
}).strict()
export type ConfigSaveRequest = z.infer<typeof ConfigSaveRequestSchema>

export const ConfigDoctorFindingSchema = z.object({
  severity: z.enum(["error", "warning"]),
  area: z.string(),
  action: z.string(),
}).strict()
export type ConfigDoctorFinding = z.infer<typeof ConfigDoctorFindingSchema>

export const ConfigDoctorReportSchema = z.object({
  lines: z.array(z.string()),
  findings: z.array(ConfigDoctorFindingSchema),
}).strict()
export type ConfigDoctorReport = z.infer<typeof ConfigDoctorReportSchema>

export const ConfigSaveFileResultSchema = z.object({
  layer: ConfigFileIdSchema,
  source: z.string().min(1),
  status: z.enum(["replaced", "deleted", "untouched"]),
  editable: z.boolean(),
  previousRevision: ConfigRevisionSchema,
  revision: ConfigRevisionSchema,
  error: z.string().optional(),
}).strict()
export type ConfigSaveFileResult = z.infer<typeof ConfigSaveFileResultSchema>

export const ConfigSavedResponseSchema = z.object({
  status: z.literal("saved"),
  files: z.array(ConfigSaveFileResultSchema),
  revisions: ConfigRevisionsSchema,
  doctor: ConfigDoctorReportSchema,
}).strict()
export type ConfigSavedResponse = z.infer<typeof ConfigSavedResponseSchema>

export const ConfigPartialSaveResponseSchema = z.object({
  status: z.literal("partial"),
  files: z.array(ConfigSaveFileResultSchema),
  revisions: ConfigRevisionsSchema,
  guidance: z.string().min(1),
}).strict()
export type ConfigPartialSaveResponse = z.infer<typeof ConfigPartialSaveResponseSchema>

export const ConfigSaveResponseSchema = z.discriminatedUnion("status", [
  ConfigSavedResponseSchema,
  ConfigPartialSaveResponseSchema,
])
export type ConfigSaveResponse = z.infer<typeof ConfigSaveResponseSchema>
