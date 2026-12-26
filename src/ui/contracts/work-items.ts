import { z } from "zod"
import {
  ConfigPreviewRequestSchema,
  ConfigPreviewResponseSchema,
  ConfigPropertyEditSchema,
  ConfigRevisionSchema,
  TemplateFileEditSchema,
} from "./config.ts"

/** Work items lifecycle read path; the model is derived from the effective configuration. */
export function projectWorkItemsLifecyclePath(projectId: string): string {
  return `/api/projects/${encodeURIComponent(projectId)}/work-items/lifecycle`
}

/** Draft-driven lifecycle preview path; the client submits property edits and template file drafts. */
export function projectWorkItemsLifecyclePreviewPath(projectId: string): string {
  return `${projectWorkItemsLifecyclePath(projectId)}/preview`
}

/** Template inventory path; GET reads the persisted project, POST applies the draft. */
export function projectWorkItemsTemplatesPath(projectId: string): string {
  return `/api/projects/${encodeURIComponent(projectId)}/work-items/templates`
}

/** Server-side template parse and acceptance-criteria preview path. */
export function projectWorkItemsTemplatesPreviewPath(projectId: string): string {
  return `${projectWorkItemsTemplatesPath(projectId)}/preview`
}

/** Draft action creating a project override of a built-in template. */
export function projectWorkItemsTemplateOverridePath(projectId: string): string {
  return `${projectWorkItemsTemplatesPath(projectId)}/override`
}

/** Draft action resetting a built-in override back to its built-in template. */
export function projectWorkItemsTemplateResetPath(projectId: string): string {
  return `${projectWorkItemsTemplatesPath(projectId)}/reset`
}

/** Draft action removing an unreferenced custom project template. */
export function projectWorkItemsTemplateRemovePath(projectId: string): string {
  return `${projectWorkItemsTemplatesPath(projectId)}/remove`
}

export const LOGICAL_STATES = ["draft", "ready", "in_progress", "in_review", "done", "blocked"] as const
export const LogicalStateSchema = z.enum(LOGICAL_STATES)
export type LogicalStateId = z.infer<typeof LogicalStateSchema>

export const LogicalStateMappingKindSchema = z.enum(["mapped", "comment-only", "unmapped"])
export type LogicalStateMappingKind = z.infer<typeof LogicalStateMappingKindSchema>

export const LifecycleOriginSchema = z.enum(["explicit", "inherited", "default"])
export type LifecycleOrigin = z.infer<typeof LifecycleOriginSchema>

export const LogicalStateMappingSchema = z.object({
  state: LogicalStateSchema,
  label: z.string().min(1),
  effective: z.string().nullable(),
  kind: LogicalStateMappingKindSchema,
  commentOnly: z.boolean(),
  source: z.string().min(1),
  configured: z.boolean(),
  explicitInProject: z.boolean(),
  origin: LifecycleOriginSchema,
}).strict()
export type LogicalStateMapping = z.infer<typeof LogicalStateMappingSchema>

export const LifecycleListControlSchema = z.object({
  path: z.string().min(1),
  label: z.string().min(1),
  value: z.array(z.string()),
  allowedValues: z.array(LogicalStateSchema).optional(),
  source: z.string().min(1),
  explicitlyConfigured: z.boolean(),
  explicitInProject: z.boolean(),
}).strict()
export type LifecycleListControl = z.infer<typeof LifecycleListControlSchema>

export const LifecycleScalarControlSchema = z.object({
  path: z.string().min(1),
  label: z.string().min(1),
  value: z.string(),
  allowedValues: z.array(LogicalStateSchema),
  source: z.string().min(1),
  explicitlyConfigured: z.boolean(),
  explicitInProject: z.boolean(),
}).strict()
export type LifecycleScalarControl = z.infer<typeof LifecycleScalarControlSchema>

export const DerivedLifecycleStepSchema = z.object({
  id: z.enum(["explored", "planned"]),
  label: z.string().min(1),
  description: z.string(),
  targetPath: z.string().min(1),
  targetState: z.string(),
  acceptedEntryPath: z.string().min(1),
  acceptedEntryStates: z.array(LogicalStateSchema),
  accepted: z.boolean(),
}).strict()
export type DerivedLifecycleStep = z.infer<typeof DerivedLifecycleStepSchema>

export const LifecycleIntegrationSourceSchema = z.enum(["built-in", "bundled", "custom", "unknown", "none"])
export type LifecycleIntegrationSource = z.infer<typeof LifecycleIntegrationSourceSchema>

export const LifecycleIntegrationSchema = z.object({
  adapter: z.string().nullable(),
  label: z.string().min(1),
  description: z.string(),
  source: LifecycleIntegrationSourceSchema,
  known: z.boolean(),
  canEnumerateStatuses: z.literal(false),
  statusesNote: z.string().min(1),
  mutationNote: z.string().min(1),
  explanation: z.string().min(1),
  optionKeys: z.array(z.string()),
}).strict()
export type LifecycleIntegration = z.infer<typeof LifecycleIntegrationSchema>

export const UnsupportedLifecycleModeSchema = z.object({
  id: z.string().min(1),
  label: z.string().min(1),
  reason: z.string().min(1),
}).strict()
export type UnsupportedLifecycleMode = z.infer<typeof UnsupportedLifecycleModeSchema>

export const WorkItemsLifecycleSchema = z.object({
  states: z.array(LogicalStateMappingSchema).length(6),
  suggestions: z.array(z.string()),
  trackerEntryStates: LifecycleListControlSchema,
  trackerFinishedStates: LifecycleListControlSchema,
  exploreTargetState: LifecycleScalarControlSchema,
  planEntryStates: LifecycleListControlSchema,
  planTargetState: LifecycleScalarControlSchema,
  derived: z.object({
    explored: DerivedLifecycleStepSchema,
    planned: DerivedLifecycleStepSchema,
  }).strict(),
  integration: LifecycleIntegrationSchema,
  unsupported: z.array(UnsupportedLifecycleModeSchema),
}).strict()
export type WorkItemsLifecycle = z.infer<typeof WorkItemsLifecycleSchema>

/** Both `GET .../lifecycle` and `POST .../lifecycle/preview` return the server-derived model and preview. */
export const WorkItemsLifecycleResponseSchema = z.object({
  lifecycle: WorkItemsLifecycleSchema,
  preview: ConfigPreviewResponseSchema,
}).strict()
export type WorkItemsLifecycleResponse = z.infer<typeof WorkItemsLifecycleResponseSchema>

export const TemplateUsageSchema = z.object({
  key: z.string().min(1),
  scope: z.enum(["plan", "explore"]),
  type: z.string().optional(),
  value: z.string().min(1),
}).strict()
export type TemplateUsage = z.infer<typeof TemplateUsageSchema>

export const TemplateDraftOperationSchema = z.enum(["create", "update", "delete"])
export type TemplateDraftOperation = z.infer<typeof TemplateDraftOperationSchema>

export const TemplateInventoryEntrySchema = z.object({
  ref: z.string().min(1),
  name: z.string().min(1),
  kind: z.enum(["builtin", "project"]),
  source: z.string().min(1),
  editable: z.boolean(),
  exists: z.boolean(),
  canonical: z.boolean(),
  builtinOrigin: z.string().min(1).nullable(),
  active: z.boolean(),
  usage: z.array(TemplateUsageSchema),
  content: z.string(),
  revision: ConfigRevisionSchema,
  draftOperation: TemplateDraftOperationSchema.nullable().optional(),
}).strict()
export type TemplateInventoryEntry = z.infer<typeof TemplateInventoryEntrySchema>

export const PlanTemplateAssignmentSchema = z.object({
  type: z.string().min(1),
  path: z.string().min(1),
  effective: z.string().nullable(),
  explicitInProject: z.boolean(),
  explicitValue: z.string().nullable().optional(),
  source: z.string().min(1),
  required: z.boolean(),
}).strict()
export type PlanTemplateAssignment = z.infer<typeof PlanTemplateAssignmentSchema>

export const ExploreTemplateAssignmentSchema = z.object({
  path: z.string().min(1),
  effective: z.string(),
  explicitInProject: z.boolean(),
  explicitValue: z.string().optional(),
  source: z.string().min(1),
}).strict()
export type ExploreTemplateAssignment = z.infer<typeof ExploreTemplateAssignmentSchema>

export const TemplateAssignmentsSchema = z.object({
  plan: z.array(PlanTemplateAssignmentSchema),
  explore: z.object({
    container: ExploreTemplateAssignmentSchema,
    item: ExploreTemplateAssignmentSchema,
  }).strict(),
}).strict()
export type TemplateAssignments = z.infer<typeof TemplateAssignmentsSchema>

export const TemplateInventorySchema = z.object({
  templates: z.array(TemplateInventoryEntrySchema),
  availableTemplates: z.array(z.string()),
  assignments: TemplateAssignmentsSchema,
  requireAcceptanceCriteria: z.boolean(),
}).strict()
export type TemplateInventory = z.infer<typeof TemplateInventorySchema>

export const TemplateSectionViewSchema = z.object({
  title: z.string(),
  required: z.boolean(),
  acceptanceCriteria: z.boolean(),
  route: z.boolean(),
  guidance: z.string(),
}).strict()
export type TemplateSectionView = z.infer<typeof TemplateSectionViewSchema>

export const TemplateViewSchema = z.object({
  name: z.string().min(1),
  guidance: z.string(),
  sections: z.array(TemplateSectionViewSchema),
}).strict()
export type TemplateView = z.infer<typeof TemplateViewSchema>

export const TemplatePreviewSchema = z.object({
  ref: z.string().min(1),
  valid: z.boolean(),
  acceptanceCriteriaRequired: z.boolean(),
  template: TemplateViewSchema.nullable(),
  errors: z.array(z.string()),
}).strict()
export type TemplatePreview = z.infer<typeof TemplatePreviewSchema>

export const TemplatePreviewRequestSchema = z.object({
  ref: z.string().min(1).max(512),
  content: z.string().max(1_000_000),
  draft: ConfigPreviewRequestSchema.optional(),
}).strict()
export type TemplatePreviewRequest = z.infer<typeof TemplatePreviewRequestSchema>

export const TemplateOverrideRequestSchema = z.object({
  ref: z.string().min(1).max(128),
  draft: ConfigPreviewRequestSchema.optional(),
}).strict()
export type TemplateOverrideRequest = z.infer<typeof TemplateOverrideRequestSchema>

export const TemplateOverrideResponseSchema = z.object({
  edits: z.array(ConfigPropertyEditSchema),
  templateFile: TemplateFileEditSchema,
}).strict()
export type TemplateOverrideResponse = z.infer<typeof TemplateOverrideResponseSchema>

export const TemplateResetRequestSchema = z.object({
  path: z.string().min(1).max(512),
  draft: ConfigPreviewRequestSchema.optional(),
}).strict()
export type TemplateResetRequest = z.infer<typeof TemplateResetRequestSchema>

export const TemplateResetResponseSchema = z.object({
  edits: z.array(ConfigPropertyEditSchema),
  templateFile: TemplateFileEditSchema.nullable(),
  kept: z.boolean(),
  remainingReferences: z.array(TemplateUsageSchema),
}).strict()
export type TemplateResetResponse = z.infer<typeof TemplateResetResponseSchema>

export const TemplateRemoveRequestSchema = TemplateResetRequestSchema
export type TemplateRemoveRequest = z.infer<typeof TemplateRemoveRequestSchema>

export const TemplateRemoveResponseSchema = z.object({
  templateFile: TemplateFileEditSchema.nullable(),
  kept: z.boolean(),
  remainingReferences: z.array(TemplateUsageSchema),
}).strict()
export type TemplateRemoveResponse = z.infer<typeof TemplateRemoveResponseSchema>
