import { z } from "zod"

/**
 * Shared transport contracts of the embedded dev-rover UI. The server and the React app both import
 * these schemas and the DTOs inferred from them; frontend code imports this module only, never the
 * server or any OpenCode module.
 */

export const SESSION_COOKIE = "dev_rover_ui_session"
export const TOKEN_EXCHANGE_PATH = "/api/session"
export const STATUS_PATH = "/api/status"
export const PROJECTS_PATH = "/api/projects"
export const ACTIVE_PROJECT_PATH = "/api/projects/active"
export const INSPECT_PROJECT_PATH = "/api/projects/inspect"
export const FOLDERS_BROWSE_PATH = "/api/folders/browse"
export const FOLDERS_SUGGESTIONS_PATH = "/api/folders/suggestions"

export const ERROR_CODES = {
  VALIDATION_ERROR: 400,
  UNAUTHENTICATED: 401,
  FORBIDDEN: 403,
  NOT_FOUND: 404,
  METHOD_NOT_ALLOWED: 405,
  REGISTRY_CORRUPT: 500,
  INTERNAL_ERROR: 500,
} as const

/** Status of a configuration validation failure; kept outside ERROR_CODES so existing status mappings stay unchanged. */
export const CONFIG_INVALID_STATUS = 422
/** Status of a stale or missing expected revision on save; kept outside ERROR_CODES as well. */
export const CONFIG_CONFLICT_STATUS = 409

export type ErrorCode = keyof typeof ERROR_CODES | "CONFIG_INVALID" | "CONFIG_CONFLICT"

export const ErrorCodeSchema = z.enum([
  "VALIDATION_ERROR",
  "UNAUTHENTICATED",
  "FORBIDDEN",
  "NOT_FOUND",
  "METHOD_NOT_ALLOWED",
  "CONFIG_INVALID",
  "CONFIG_CONFLICT",
  "REGISTRY_CORRUPT",
  "INTERNAL_ERROR",
])

export const ErrorDetailSchema = z.object({
  path: z.string(),
  message: z.string(),
})

export const ErrorEnvelopeSchema = z.object({
  error: z.object({
    code: ErrorCodeSchema,
    message: z.string(),
    details: z.array(ErrorDetailSchema).optional(),
  }),
})

export type ErrorDetail = z.infer<typeof ErrorDetailSchema>
export type ErrorEnvelope = z.infer<typeof ErrorEnvelopeSchema>

/** Body of `POST /api/session`: the single-use bootstrap token taken from the URL fragment. */
export const TokenExchangeRequestSchema = z.object({
  token: z.string().min(1),
}).strict()

export type TokenExchangeRequest = z.infer<typeof TokenExchangeRequestSchema>

/** `POST /api/session` success: the session lives in the HttpOnly cookie the response sets. */
export const TokenExchangeResponseSchema = z.object({
  authenticated: z.literal(true),
})

export type TokenExchangeResponse = z.infer<typeof TokenExchangeResponseSchema>

/** `GET /api/status`: the host-resolved project and the installed server version. */
export const StatusResponseSchema = z.object({
  project: z.object({
    name: z.string().min(1),
    directory: z.string().min(1),
  }),
  server: z.object({
    version: z.string().min(1),
  }),
})

export type StatusResponse = z.infer<typeof StatusResponseSchema>

/** A project registry identifier: server-generated, never a path or a path fragment. */
export const ProjectIdSchema = z.string().regex(/^[A-Za-z0-9_-]{1,64}$/, "Invalid project identifier.")

export type ProjectId = z.infer<typeof ProjectIdSchema>

/** A server-issued folder-picker identifier: opaque, no separators or traversal segments. */
export const FolderIdSchema = z.string().regex(/^[A-Za-z0-9_-]{4,64}$/, "Invalid folder identifier.")

export type FolderId = z.infer<typeof FolderIdSchema>

export const ProjectKindSchema = z.enum(["single", "hub"])
export type ProjectKind = z.infer<typeof ProjectKindSchema>

export const FolderMarkerSchema = z.enum(["git", "hub"])
export type FolderMarker = z.infer<typeof FolderMarkerSchema>

/** Metadata recorded when a folder is inspected: configuration presence only, never its contents. */
export const ProjectMetadataSchema = z.object({
  repositoryCount: z.number().int().min(0),
  maxDepth: z.number().int().min(0),
  hasConfig: z.boolean(),
}).strict()

export type ProjectMetadata = z.infer<typeof ProjectMetadataSchema>

/** One registry entry: the canonical path is stored, never a client-supplied path. */
export const ProjectEntrySchema = z.object({
  id: ProjectIdSchema,
  name: z.string().min(1),
  path: z.string().min(1),
  kind: ProjectKindSchema,
  metadata: ProjectMetadataSchema.optional(),
}).strict()

export type ProjectEntry = z.infer<typeof ProjectEntrySchema>

/** Result of a server-side folder inspection: classification, repository count/depth and config presence. */
export const ProjectInspectionSchema = z.object({
  canonicalPath: z.string().min(1),
  name: z.string().min(1),
  kind: ProjectKindSchema,
  repositoryCount: z.number().int().min(0),
  maxDepth: z.number().int().min(0),
  hasConfig: z.boolean(),
}).strict()

export type ProjectInspection = z.infer<typeof ProjectInspectionSchema>

/** Why the persisted active project is no longer usable; the server never substitutes another one. */
export const StaleReasonSchema = z.enum([
  "missing",
  "not-a-directory",
  "not-a-repository",
  "unreadable",
  "path-changed",
])

export type StaleReason = z.infer<typeof StaleReasonSchema>

export const ActiveProjectStateSchema = z.discriminatedUnion("state", [
  z.object({ state: z.literal("none") }).strict(),
  z.object({ state: z.literal("usable"), project: ProjectEntrySchema }).strict(),
  z.object({ state: z.literal("stale"), project: ProjectEntrySchema, reason: StaleReasonSchema }).strict(),
])

export type ActiveProjectState = z.infer<typeof ActiveProjectStateSchema>

export const ProjectsResponseSchema = z.object({
  projects: z.array(ProjectEntrySchema),
  active: ActiveProjectStateSchema,
})

export type ProjectsResponse = z.infer<typeof ProjectsResponseSchema>

export const ActiveProjectResponseSchema = z.object({
  active: ActiveProjectStateSchema,
})

export type ActiveProjectResponse = z.infer<typeof ActiveProjectResponseSchema>

/** Inspect and add address a folder either by typed path or by server-issued picker identifier. */
export const FolderTargetRequestSchema = z.union([
  z.object({ path: z.string().min(1) }).strict(),
  z.object({ folderId: z.string().min(1) }).strict(),
])

export type FolderTargetRequest = z.infer<typeof FolderTargetRequestSchema>

export const InspectProjectResponseSchema = z.object({
  inspection: ProjectInspectionSchema,
})

export type InspectProjectResponse = z.infer<typeof InspectProjectResponseSchema>

export const AddProjectResponseSchema = z.object({
  project: ProjectEntrySchema,
  created: z.boolean(),
})

export type AddProjectResponse = z.infer<typeof AddProjectResponseSchema>

export const SetActiveProjectRequestSchema = z.object({
  id: z.string().min(1),
}).strict()

export type SetActiveProjectRequest = z.infer<typeof SetActiveProjectRequestSchema>

export const RemoveProjectResponseSchema = z.object({
  removedId: ProjectIdSchema,
  active: ActiveProjectStateSchema,
})

export type RemoveProjectResponse = z.infer<typeof RemoveProjectResponseSchema>

export const BrowseRootSchema = z.object({
  id: FolderIdSchema,
  label: z.string().min(1),
  kind: z.enum(["home", "filesystem"]),
}).strict()

export type BrowseRoot = z.infer<typeof BrowseRootSchema>

export const FolderCrumbSchema = z.object({
  id: FolderIdSchema,
  name: z.string().min(1),
}).strict()

export type FolderCrumb = z.infer<typeof FolderCrumbSchema>

/** One directory entry of the picker: a name, a server-issued id and Git/hub metadata only. */
export const FolderEntrySchema = z.object({
  id: FolderIdSchema.nullable(),
  name: z.string().min(1),
  marker: FolderMarkerSchema.nullable(),
  navigable: z.boolean(),
  reason: z.string().optional(),
}).strict()

export type FolderEntry = z.infer<typeof FolderEntrySchema>

export const BrowseResponseSchema = z.object({
  roots: z.array(BrowseRootSchema),
  current: z.object({
    id: FolderIdSchema,
    name: z.string().min(1),
    marker: FolderMarkerSchema.nullable(),
  }).strict(),
  crumbs: z.array(FolderCrumbSchema),
  entries: z.array(FolderEntrySchema),
  suggestions: z.array(FolderEntrySchema),
})

export type BrowseResponse = z.infer<typeof BrowseResponseSchema>

export const SuggestionsRequestSchema = z.object({
  path: z.string().min(1),
}).strict()

export type SuggestionsRequest = z.infer<typeof SuggestionsRequestSchema>

export const SuggestionsResponseSchema = z.object({
  suggestions: z.array(ProjectInspectionSchema),
})

export type SuggestionsResponse = z.infer<typeof SuggestionsResponseSchema>

export * from "./config.ts"
export * from "./diagnostics.ts"
export * from "./discovery.ts"
export * from "./integrations.ts"
export * from "./rehearsal.ts"
export * from "./repositories.ts"
export * from "./workflow.ts"
export * from "./work-items.ts"
