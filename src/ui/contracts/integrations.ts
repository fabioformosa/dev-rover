import { z } from "zod"
import { ConfigPreviewRequestSchema } from "./config.ts"

/** Project-scoped read of the shared integration catalog: ports, adapters, presets, fields and problems. */
export function projectIntegrationCatalogPath(projectId: string): string {
  return `/api/projects/${encodeURIComponent(projectId)}/integrations/catalog`
}

/** Project-scoped, read-only connection test of an unsaved config-edit candidate draft. */
export function projectIntegrationTestPath(projectId: string): string {
  return `/api/projects/${encodeURIComponent(projectId)}/integrations/test`
}

export const INTEGRATION_PORTS = ["tracker", "forge", "ci", "release"] as const
export const IntegrationPortSchema = z.enum(INTEGRATION_PORTS)
export type IntegrationPort = z.infer<typeof IntegrationPortSchema>

export const INTEGRATION_CONTROLS = ["text", "number", "boolean", "select", "list", "map", "json"] as const
export const IntegrationControlSchema = z.enum(INTEGRATION_CONTROLS)
export type IntegrationControl = z.infer<typeof IntegrationControlSchema>

/** Declarative visibility condition evaluated client-side from the draft options, never adapter names. */
export const IntegrationConditionSchema = z.object({
  key: z.string().min(1),
  operator: z.enum(["present", "absent", "equals"]),
  value: z.unknown().optional(),
  reason: z.string().min(1),
}).strict()
export type IntegrationCondition = z.infer<typeof IntegrationConditionSchema>

export const IntegrationFieldConstraintsSchema = z.object({
  required: z.boolean().optional(),
  allowedValues: z.array(z.unknown()).optional(),
  min: z.number().optional(),
  max: z.number().optional(),
  minLength: z.number().optional(),
  maxLength: z.number().optional(),
  pattern: z.string().optional(),
}).strict()
export type IntegrationFieldConstraints = z.infer<typeof IntegrationFieldConstraintsSchema>

export const IntegrationFieldSchema = z.object({
  /** Option-relative dotted path, for example `options.project`. */
  path: z.string().min(1),
  key: z.string().min(1),
  label: z.string().min(1),
  help: z.string(),
  control: IntegrationControlSchema,
  type: z.string().min(1),
  constraints: IntegrationFieldConstraintsSchema,
  required: z.boolean(),
  hasDefault: z.boolean(),
  defaultValue: z.unknown().optional(),
  credential: z.boolean(),
  sensitive: z.boolean(),
  conditional: IntegrationConditionSchema.optional(),
  examples: z.array(z.string()).optional(),
}).strict()
export type IntegrationField = z.infer<typeof IntegrationFieldSchema>

export const INTEGRATION_TEST_KINDS = ["tracker-fetch", "mcp", "github-forge", "release-skill", "none"] as const
export const IntegrationTestKindSchema = z.enum(INTEGRATION_TEST_KINDS)
export type IntegrationTestKind = z.infer<typeof IntegrationTestKindSchema>

export const IntegrationAdapterTestSchema = z.object({
  kind: IntegrationTestKindSchema,
  supportsWorkItemId: z.boolean(),
  summary: z.string().min(1),
}).strict()
export type IntegrationAdapterTest = z.infer<typeof IntegrationAdapterTestSchema>

export const IntegrationMcpRequirementsSchema = z.object({
  serverField: z.literal("server"),
  requiredTools: z.array(z.string().min(1)),
  serverDefault: z.string().min(1).optional(),
}).strict()
export type IntegrationMcpRequirements = z.infer<typeof IntegrationMcpRequirementsSchema>

export const IntegrationAdapterSchema = z.object({
  name: z.string().min(1),
  label: z.string().min(1),
  description: z.string(),
  kind: z.enum(["built-in", "preset"]),
  base: z.string().min(1),
  source: z.enum(["built-in", "bundled", "custom"]),
  sourceLabel: z.string().min(1),
  fields: z.array(IntegrationFieldSchema),
  mcp: IntegrationMcpRequirementsSchema.optional(),
  test: IntegrationAdapterTestSchema,
}).strict()
export type IntegrationAdapter = z.infer<typeof IntegrationAdapterSchema>

export const IntegrationPortViewSchema = z.object({
  port: IntegrationPortSchema,
  label: z.string().min(1),
  description: z.string(),
  adapters: z.array(IntegrationAdapterSchema),
}).strict()
export type IntegrationPortView = z.infer<typeof IntegrationPortViewSchema>

export const IntegrationCatalogProblemSchema = z.object({
  location: z.string().min(1),
  message: z.string().min(1),
  port: IntegrationPortSchema.optional(),
}).strict()
export type IntegrationCatalogProblem = z.infer<typeof IntegrationCatalogProblemSchema>

export const IntegrationCatalogSchema = z.object({
  ports: z.array(IntegrationPortViewSchema),
  problems: z.array(IntegrationCatalogProblemSchema),
}).strict()
export type IntegrationCatalog = z.infer<typeof IntegrationCatalogSchema>

export const CONNECTION_TEST_STATUSES = [
  "success",
  "invalid-config",
  "auth",
  "missing-mcp",
  "missing-tools",
  "missing-skill",
  "origin-mismatch",
  "unsupported-live-test",
  "discovery-unavailable",
] as const
export const ConnectionTestStatusSchema = z.enum(CONNECTION_TEST_STATUSES)
export type ConnectionTestStatus = z.infer<typeof ConnectionTestStatusSchema>

/** Accepts the same config-edit draft (property edits + optional initial scaffold) as preview/save. */
export const ConnectionTestRequestSchema = z.object({
  port: IntegrationPortSchema,
  draft: ConfigPreviewRequestSchema,
  trackerWorkItemId: z.string().trim().min(1).max(200).optional(),
}).strict()
export type ConnectionTestRequest = z.infer<typeof ConnectionTestRequestSchema>

export const ConnectionTestResultSchema = z.object({
  port: IntegrationPortSchema,
  adapter: z.string().min(1),
  status: ConnectionTestStatusSchema,
  message: z.string().min(1),
  guidance: z.string().min(1).optional(),
  details: z.array(z.string()).optional(),
}).strict()
export type ConnectionTestResult = z.infer<typeof ConnectionTestResultSchema>
