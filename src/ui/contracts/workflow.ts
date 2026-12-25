import { z } from "zod"
import {
  ConfigContextSchema,
  ConfigPreviewResponseSchema,
  ConfigPropertyEditSchema,
  ConfigStatusSchema,
  ConfigValidationIssueSchema,
  CreationShapeIdSchema,
  WritableConfigLayerSchema,
} from "./config.ts"

/** Workflow model read path; the model is derived from the effective configuration of the draft. */
export function projectWorkflowPath(projectId: string): string {
  return `/api/projects/${encodeURIComponent(projectId)}/workflow`
}

/** Draft-driven workflow preview path; the client submits property edits, never file paths. */
export function projectWorkflowPreviewPath(projectId: string): string {
  return `${projectWorkflowPath(projectId)}/preview`
}

export const WORKFLOW_TAB_IDS = ["run", "review", "plan", "capture", "explore"] as const
export const WorkflowTabIdSchema = z.enum(WORKFLOW_TAB_IDS)
export type WorkflowTabId = z.infer<typeof WorkflowTabIdSchema>

export const WorkflowOriginSchema = z.enum(["explicit", "inherited", "detected", "default"])
export type WorkflowOrigin = z.infer<typeof WorkflowOriginSchema>

export const WorkflowLaneSchema = z.object({
  id: z.string().min(1),
  label: z.string().min(1),
  description: z.string(),
}).strict()
export type WorkflowLane = z.infer<typeof WorkflowLaneSchema>

export const WorkflowStepStateSchema = z.enum(["on", "off", "conditional"])
export type WorkflowStepState = z.infer<typeof WorkflowStepStateSchema>

export const WorkflowStepSchema = z.object({
  id: z.string().min(1),
  lane: z.string().min(1),
  label: z.string().min(1),
  summary: z.string(),
  description: z.string(),
  state: WorkflowStepStateSchema,
  reason: z.string().optional(),
  keys: z.array(z.string().min(1)),
  configured: z.boolean(),
  source: z.enum(["configuration", "fixed"]),
  readOnlyExplanation: z.string().optional(),
}).strict()
export type WorkflowStep = z.infer<typeof WorkflowStepSchema>

export const WorkflowLoopKindSchema = z.enum(["checks", "review", "branch-ci", "target-ci", "review-comments", "review-head"])
export type WorkflowLoopKind = z.infer<typeof WorkflowLoopKindSchema>

export const WorkflowLoopSchema = z.object({
  id: z.string().min(1),
  from: z.string().min(1),
  to: z.string().min(1).nullable(),
  label: z.string().min(1),
  kind: WorkflowLoopKindSchema,
  active: z.boolean(),
  reason: z.string().optional(),
  limit: z.string().optional(),
  budgetKey: z.string().optional(),
}).strict()
export type WorkflowLoop = z.infer<typeof WorkflowLoopSchema>

export const HumanReviewPointSchema = z.enum(["never", "before-merge", "before-push"])
export type HumanReviewPoint = z.infer<typeof HumanReviewPointSchema>

export const WorkflowCheckpointSlotSchema = z.object({
  value: z.enum(["before-push", "before-merge"]),
  label: z.string().min(1),
  description: z.string(),
  valid: z.boolean(),
  reason: z.string().optional(),
  afterStepId: z.string().min(1),
}).strict()
export type WorkflowCheckpointSlot = z.infer<typeof WorkflowCheckpointSlotSchema>

export const WorkflowLegGateSchema = z.object({
  leg: z.enum(["first", "later", "every"]),
  point: HumanReviewPointSchema,
  derived: z.boolean(),
  explanation: z.string().min(1),
}).strict()
export type WorkflowLegGate = z.infer<typeof WorkflowLegGateSchema>

export const WorkflowCheckpointSchema = z.object({
  value: HumanReviewPointSchema,
  active: z.boolean(),
  label: z.string().min(1),
  summary: z.string(),
  explanation: z.string(),
  slots: z.array(WorkflowCheckpointSlotSchema),
  legGates: z.array(WorkflowLegGateSchema),
  notes: z.array(z.string()),
}).strict()
export type WorkflowCheckpoint = z.infer<typeof WorkflowCheckpointSchema>

export const WorkflowTabSchema = z.object({
  id: WorkflowTabIdSchema,
  label: z.string().min(1),
  command: z.string().min(1),
  description: z.string(),
  lanes: z.array(WorkflowLaneSchema),
  steps: z.array(WorkflowStepSchema),
  loops: z.array(WorkflowLoopSchema),
  checkpoint: WorkflowCheckpointSchema.optional(),
}).strict()
export type WorkflowTab = z.infer<typeof WorkflowTabSchema>

export const WorkflowProvenanceSchema = z.object({
  path: z.string().min(1),
  origin: WorkflowOriginSchema,
  layer: WritableConfigLayerSchema,
  resetAvailable: z.boolean(),
}).strict()
export type WorkflowProvenance = z.infer<typeof WorkflowProvenanceSchema>

export const WorkflowLensCountsSchema = z.object({
  explicit: z.number().int().min(0),
  inherited: z.number().int().min(0),
  detected: z.number().int().min(0),
  default: z.number().int().min(0),
}).strict()
export type WorkflowLensCounts = z.infer<typeof WorkflowLensCountsSchema>

export type { CreationShapeId } from "./config.ts"

export const WorkflowCreationShapeSchema = z.object({
  id: CreationShapeIdSchema,
  label: z.string().min(1),
  description: z.string(),
  keys: z.array(z.string().min(1)),
  edits: z.array(ConfigPropertyEditSchema),
  saveable: z.boolean(),
  reason: z.string().optional(),
}).strict()
export type WorkflowCreationShape = z.infer<typeof WorkflowCreationShapeSchema>

export const WorkflowCreationSchema = z.object({
  available: z.boolean(),
  shapes: z.array(WorkflowCreationShapeSchema),
  guidance: z.string().optional(),
}).strict()
export type WorkflowCreation = z.infer<typeof WorkflowCreationSchema>

export const WorkflowUnavailableSchema = z.object({
  id: z.string().min(1),
  label: z.string().min(1),
  reason: z.string().min(1),
}).strict()
export type WorkflowUnavailable = z.infer<typeof WorkflowUnavailableSchema>

export const WorkflowValidationSchema = z.object({
  valid: z.boolean(),
  issues: z.array(ConfigValidationIssueSchema),
}).strict()
export type WorkflowValidation = z.infer<typeof WorkflowValidationSchema>

export const WorkflowModelSchema = z.object({
  status: ConfigStatusSchema,
  context: ConfigContextSchema,
  validation: WorkflowValidationSchema,
  tabs: z.array(WorkflowTabSchema),
  provenance: z.array(WorkflowProvenanceSchema),
  lensCounts: WorkflowLensCountsSchema,
  creation: WorkflowCreationSchema,
  unavailable: z.array(WorkflowUnavailableSchema),
}).strict()
export type WorkflowModel = z.infer<typeof WorkflowModelSchema>

export const WorkflowResponseSchema = z.object({
  model: WorkflowModelSchema,
  preview: ConfigPreviewResponseSchema,
}).strict()
export type WorkflowResponse = z.infer<typeof WorkflowResponseSchema>
