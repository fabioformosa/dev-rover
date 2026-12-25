import { z } from "zod"
import { DiscoverySnapshotSchema } from "./discovery.ts"

/** Doctor diagnostics path for one registry project; the id is an identifier, never a path. */
export function projectDiagnosticsPath(projectId: string): string {
  return `/api/projects/${encodeURIComponent(projectId)}/diagnostics`
}

/** Explicit Re-run path: refreshes discovery before running the shared doctor rules. */
export function projectDiagnosticsRefreshPath(projectId: string): string {
  return `${projectDiagnosticsPath(projectId)}/refresh`
}

/** Shell screens a finding may point to; screens not built yet keep the same focus parameter. */
export const DIAGNOSTIC_SCREENS = ["settings", "connect", "repos", "workflow", "work-items"] as const
export const DiagnosticScreenSchema = z.enum(DIAGNOSTIC_SCREENS)
export type DiagnosticScreen = z.infer<typeof DiagnosticScreenSchema>

const SEGMENT = "[A-Za-z0-9_]+"
const PROPERTY_PATH_PATTERN = new RegExp(`^${SEGMENT}(?:\\.${SEGMENT})*(?:\\[\\])?(?:\\.${SEGMENT})*$`)

/** A logical configuration section identifier, never a filesystem path. */
export const DiagnosticSectionSchema = z.string().min(1).max(64).regex(/^[a-z0-9][a-z0-9-]*$/, "Invalid section identifier.")
export type DiagnosticSection = z.infer<typeof DiagnosticSectionSchema>

/** A config/repo schema property path such as `tracker.adapter` or `checks`; never a path on disk. */
export const DiagnosticPropertySchema = z.string().min(1).max(160)
  .regex(PROPERTY_PATH_PATTERN, "Invalid property path.")
  .refine((value) => !value.includes(".."), "Invalid property path.")
export type DiagnosticProperty = z.infer<typeof DiagnosticPropertySchema>

/** A repository selector: a plain repository name, never a path. */
export const DiagnosticRepositorySchema = z.string().min(1).max(128).regex(/^[A-Za-z0-9_-][A-Za-z0-9._-]*$/, "Invalid repository selector.")

const targetFields = z.object({
  screen: DiagnosticScreenSchema,
  section: DiagnosticSectionSchema.optional(),
  property: DiagnosticPropertySchema.optional(),
  repository: DiagnosticRepositorySchema.optional(),
}).strict()

export const DiagnosticTargetSchema = targetFields.refine(
  (value) => value.section !== undefined || value.property !== undefined,
  { message: "A navigation target names a section or a configuration property." },
)
export type DiagnosticTarget = z.infer<typeof DiagnosticTargetSchema>

export const DiagnosticSeveritySchema = z.enum(["error", "warning"])
export type DiagnosticSeverity = z.infer<typeof DiagnosticSeveritySchema>

export const DiagnosticFindingSchema = z.object({
  severity: DiagnosticSeveritySchema,
  area: z.string().min(1),
  message: z.string().min(1),
  action: z.string().min(1),
  target: DiagnosticTargetSchema.optional(),
}).strict()
export type DiagnosticFinding = z.infer<typeof DiagnosticFindingSchema>

export const DiagnosticsCountsSchema = z.object({
  errors: z.number().int().min(0),
  warnings: z.number().int().min(0),
}).strict()
export type DiagnosticsCounts = z.infer<typeof DiagnosticsCountsSchema>

export const DiagnosticsReportSchema = z.object({
  generatedAt: z.iso.datetime(),
  findings: z.array(DiagnosticFindingSchema),
  counts: DiagnosticsCountsSchema,
  discovery: DiscoverySnapshotSchema,
}).strict()
export type DiagnosticsReport = z.infer<typeof DiagnosticsReportSchema>
