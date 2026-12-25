import { z } from "zod"
import {
  ConfigPropertyEditSchema,
  CreationShapeIdSchema,
} from "./config.ts"

/** Catalog path for route fixtures and scenarios computed from the candidate draft. */
export function projectRehearsalCatalogPath(projectId: string): string {
  return `/api/projects/${encodeURIComponent(projectId)}/rehearsal/catalog`
}

/** Simulation path: deterministic, side-effect free timeline for the selected fixture and scenario. */
export function projectRehearsalSimulatePath(projectId: string): string {
  return `/api/projects/${encodeURIComponent(projectId)}/rehearsal/simulate`
}

export const REHEARSAL_FIXTURE_IDS = ["single-repo", "multi-repo-leg", "multi-leg-after", "release-leg"] as const
export const RehearsalFixtureIdSchema = z.enum(REHEARSAL_FIXTURE_IDS)
export type RehearsalFixtureId = z.infer<typeof RehearsalFixtureIdSchema>

export const REHEARSAL_SCENARIO_IDS = [
  "happy-path",
  "local-checks-fail",
  "reviewer-findings",
  "branch-ci-fail",
  "target-ci-fail",
  "approval-stop",
  "waiting-manual-pr-merge",
  "budget-check-fixes",
  "budget-dev-turns",
  "budget-target-ci-fixes",
] as const
export const RehearsalScenarioIdSchema = z.enum(REHEARSAL_SCENARIO_IDS)
export type RehearsalScenarioId = z.infer<typeof RehearsalScenarioIdSchema>

const draftFields = {
  edits: z.array(ConfigPropertyEditSchema).max(500),
  createInitial: z.boolean().optional(),
  creationShape: CreationShapeIdSchema.optional(),
}

/** Draft edits reused from the workflow preview, validated in memory by the real loader. */
export const RehearsalDraftRequestSchema = z.object(draftFields).strict()
export type RehearsalDraftRequest = z.infer<typeof RehearsalDraftRequestSchema>

export const RehearsalCatalogRequestSchema = z.object({
  ...draftFields,
  fixtureId: RehearsalFixtureIdSchema.optional(),
}).strict()
export type RehearsalCatalogRequest = z.infer<typeof RehearsalCatalogRequestSchema>

export const RehearsalSimulateRequestSchema = z.object({
  ...draftFields,
  fixtureId: RehearsalFixtureIdSchema,
  scenarioId: RehearsalScenarioIdSchema,
}).strict()
export type RehearsalSimulateRequest = z.infer<typeof RehearsalSimulateRequestSchema>

/** One property-level issue of the candidate draft; never a partial simulation. */
export const RehearsalDraftIssueSchema = z.object({
  source: z.string(),
  path: z.string().min(1),
  message: z.string(),
}).strict()
export type RehearsalDraftIssue = z.infer<typeof RehearsalDraftIssueSchema>

/** A structured reason a fixture, scenario or combination cannot run, with its setting link. */
export const RehearsalBlockingReasonSchema = z.object({
  code: z.string().min(1),
  message: z.string().min(1),
  settingPath: z.string().min(1).nullable(),
  settingLabel: z.string().min(1).nullable(),
}).strict()
export type RehearsalBlockingReason = z.infer<typeof RehearsalBlockingReasonSchema>

export const RehearsalApplicabilitySchema = z.object({
  applicable: z.boolean(),
  reasons: z.array(RehearsalBlockingReasonSchema),
}).strict()
export type RehearsalApplicability = z.infer<typeof RehearsalApplicabilitySchema>

export const RehearsalFixtureLegSchema = z.object({
  index: z.number().int().min(0),
  repos: z.array(z.string().min(1)).min(1),
  release: z.boolean(),
  after: z.array(z.number().int().min(0)).optional(),
  summary: z.string().min(1),
}).strict()
export type RehearsalFixtureLeg = z.infer<typeof RehearsalFixtureLegSchema>

export const RehearsalFixtureOptionSchema = z.object({
  id: RehearsalFixtureIdSchema,
  label: z.string().min(1),
  description: z.string(),
  legs: z.array(RehearsalFixtureLegSchema),
  applicable: z.boolean(),
  reasons: z.array(RehearsalBlockingReasonSchema),
}).strict()
export type RehearsalFixtureOption = z.infer<typeof RehearsalFixtureOptionSchema>

export const RehearsalScenarioOptionSchema = z.object({
  id: RehearsalScenarioIdSchema,
  label: z.string().min(1),
  description: z.string(),
  applicable: z.boolean(),
  reasons: z.array(RehearsalBlockingReasonSchema),
  byFixture: z.record(RehearsalFixtureIdSchema, RehearsalApplicabilitySchema),
}).strict()
export type RehearsalScenarioOption = z.infer<typeof RehearsalScenarioOptionSchema>

export const RehearsalCatalogResponseSchema = z.object({
  valid: z.boolean(),
  issues: z.array(RehearsalDraftIssueSchema),
  fixtures: z.array(RehearsalFixtureOptionSchema),
  scenarios: z.array(RehearsalScenarioOptionSchema),
}).strict()
export type RehearsalCatalogResponse = z.infer<typeof RehearsalCatalogResponseSchema>

export const RehearsalBudgetCounterSchema = z.object({
  key: z.string().min(1),
  label: z.string().min(1),
  used: z.number().int().min(0),
  max: z.number().int().min(0),
}).strict()
export type RehearsalBudgetCounter = z.infer<typeof RehearsalBudgetCounterSchema>

export const RehearsalBudgetsSchema = z.object({
  devTurns: RehearsalBudgetCounterSchema,
  checkFixes: RehearsalBudgetCounterSchema,
  targetCiFixes: RehearsalBudgetCounterSchema,
}).strict()
export type RehearsalBudgets = z.infer<typeof RehearsalBudgetsSchema>

export const RehearsalRetriesSchema = z.object({
  devTurns: z.number().int().min(0),
  checkFixes: z.number().int().min(0),
  targetCiFixes: z.number().int().min(0),
  total: z.number().int().min(0),
}).strict()
export type RehearsalRetries = z.infer<typeof RehearsalRetriesSchema>

export const RehearsalEventStatusSchema = z.enum(["done", "failed", "rework", "gate", "wait", "stopped", "info"])
export type RehearsalEventStatus = z.infer<typeof RehearsalEventStatusSchema>

export const RehearsalTimelineEventSchema = z.object({
  id: z.string().min(1),
  tick: z.number().int().min(0),
  nodeId: z.string().min(1),
  loopId: z.string().min(1).optional(),
  legIndex: z.number().int().min(0),
  repo: z.string().min(1).optional(),
  step: z.string().min(1),
  status: RehearsalEventStatusSchema,
  message: z.string().min(1),
  budgets: RehearsalBudgetsSchema,
  retries: RehearsalRetriesSchema,
}).strict()
export type RehearsalTimelineEvent = z.infer<typeof RehearsalTimelineEventSchema>

export const RehearsalTickSchema = z.object({
  index: z.number().int().min(0),
  activeNodeIds: z.array(z.string().min(1)),
  activeLoopIds: z.array(z.string().min(1)),
  events: z.array(RehearsalTimelineEventSchema),
  budgets: RehearsalBudgetsSchema,
  retries: RehearsalRetriesSchema,
}).strict()
export type RehearsalTick = z.infer<typeof RehearsalTickSchema>

export const RehearsalOutcomeSchema = z.object({
  status: z.enum(["done", "stopped", "waiting"]),
  message: z.string().min(1),
  reason: z.string().min(1).optional(),
}).strict()
export type RehearsalOutcome = z.infer<typeof RehearsalOutcomeSchema>

export const RehearsalFindingsSchema = z.object({
  gate: z.enum(["none", "must-fix", "all"]),
  rounds: z.number().int().min(0),
  mustFix: z.number().int().min(0),
  note: z.number().int().min(0),
  actionable: z.number().int().min(0),
  reworkRounds: z.number().int().min(0),
}).strict()
export type RehearsalFindings = z.infer<typeof RehearsalFindingsSchema>

export const RehearsalTimelineSchema = z.object({
  fixtureId: RehearsalFixtureIdSchema,
  scenarioId: RehearsalScenarioIdSchema,
  ticks: z.array(RehearsalTickSchema),
  events: z.array(RehearsalTimelineEventSchema),
  outcome: RehearsalOutcomeSchema,
  budgets: RehearsalBudgetsSchema,
  retries: RehearsalRetriesSchema,
  findings: RehearsalFindingsSchema,
}).strict()
export type RehearsalTimeline = z.infer<typeof RehearsalTimelineSchema>

export const RehearsalGraphNodeSchema = z.object({
  id: z.string().min(1),
  kind: z.enum(["leg", "repo", "step"]),
  legIndex: z.number().int().min(0),
  repo: z.string().min(1).optional(),
  stepId: z.string().min(1).optional(),
  label: z.string().min(1),
}).strict()
export type RehearsalGraphNode = z.infer<typeof RehearsalGraphNodeSchema>

export const RehearsalLoopKindSchema = z.enum(["checks", "review", "branch-ci", "target-ci"])

export const RehearsalGraphEdgeSchema = z.object({
  id: z.string().min(1),
  from: z.string().min(1),
  to: z.string().min(1),
  kind: z.enum(["leg", "repo", "sequence", "dependency", "feedback"]),
  loopKind: RehearsalLoopKindSchema.optional(),
}).strict()
export type RehearsalGraphEdge = z.infer<typeof RehearsalGraphEdgeSchema>

export const RehearsalWorkflowGraphSchema = z.object({
  fixtureId: RehearsalFixtureIdSchema,
  nodes: z.array(RehearsalGraphNodeSchema),
  edges: z.array(RehearsalGraphEdgeSchema),
}).strict()
export type RehearsalWorkflowGraph = z.infer<typeof RehearsalWorkflowGraphSchema>

export const RehearsalSimulateReadySchema = z.object({
  status: z.literal("ready"),
  fixtureId: RehearsalFixtureIdSchema,
  scenarioId: RehearsalScenarioIdSchema,
  timeline: RehearsalTimelineSchema,
  workflow: RehearsalWorkflowGraphSchema,
}).strict()
export type RehearsalSimulateReady = z.infer<typeof RehearsalSimulateReadySchema>

export const RehearsalSimulateBlockedSchema = z.object({
  status: z.literal("blocked"),
  reason: z.enum(["invalid-draft", "inapplicable"]),
  fixtureId: RehearsalFixtureIdSchema,
  scenarioId: RehearsalScenarioIdSchema,
  issues: z.array(RehearsalDraftIssueSchema),
  blockers: z.array(RehearsalBlockingReasonSchema),
}).strict()
export type RehearsalSimulateBlocked = z.infer<typeof RehearsalSimulateBlockedSchema>

export const RehearsalSimulateResponseSchema = z.discriminatedUnion("status", [
  RehearsalSimulateReadySchema,
  RehearsalSimulateBlockedSchema,
])
export type RehearsalSimulateResponse = z.infer<typeof RehearsalSimulateResponseSchema>
