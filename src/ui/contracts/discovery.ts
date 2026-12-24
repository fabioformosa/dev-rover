import { z } from "zod"

/** Environment discovery path for one registry project; the id is an identifier, never a path. */
export function projectDiscoveryPath(projectId: string): string {
  return `/api/projects/${encodeURIComponent(projectId)}/discovery`
}

/** Explicit refresh path for one registry project: re-queries the host and returns a fresh snapshot. */
export function projectDiscoveryRefreshPath(projectId: string): string {
  return `${projectDiscoveryPath(projectId)}/refresh`
}

export const DiscoverySectionStatusSchema = z.enum(["ok", "unavailable", "failed"])
export type DiscoverySectionStatus = z.infer<typeof DiscoverySectionStatusSchema>

export const DiscoveryMcpStatusSchema = z.enum(["connected", "pending", "auth_required", "failed", "disabled", "unknown"])
export type DiscoveryMcpStatus = z.infer<typeof DiscoveryMcpStatusSchema>

const DiscoverySectionDetailShape = {
  status: DiscoverySectionStatusSchema,
  detail: z.string().min(1).optional(),
  guidance: z.string().min(1).optional(),
}

export const DiscoveryMcpRequiredBySchema = z.object({
  port: z.enum(["tracker", "ci", "forge", "release"]),
  scope: z.string().min(1).optional(),
  server: z.string().min(1),
}).strict()
export type DiscoveryMcpRequiredBy = z.infer<typeof DiscoveryMcpRequiredBySchema>

export const DiscoveryMcpServerSchema = z.object({
  name: z.string().min(1),
  title: z.string().min(1).optional(),
  status: DiscoveryMcpStatusSchema,
  tools: z.array(z.string().min(1)),
  requiredBy: z.array(DiscoveryMcpRequiredBySchema).optional(),
  error: z.string().min(1).optional(),
}).strict()
export type DiscoveryMcpServer = z.infer<typeof DiscoveryMcpServerSchema>

export const DiscoverySkillSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  description: z.string().min(1).optional(),
  installed: z.boolean(),
  required: z.boolean().optional(),
  requiredBy: z.array(z.string().min(1)).optional(),
}).strict()
export type DiscoverySkill = z.infer<typeof DiscoverySkillSchema>

export const DiscoveryModelSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1).optional(),
}).strict()
export type DiscoveryModel = z.infer<typeof DiscoveryModelSchema>

export const DiscoveryProviderSchema = z.object({
  providerID: z.string().min(1),
  name: z.string().min(1).optional(),
  models: z.array(DiscoveryModelSchema),
}).strict()
export type DiscoveryProvider = z.infer<typeof DiscoveryProviderSchema>

export const DISCOVERY_CONFIGURED_LAYERS = ["default", "eco", "cruise", "expedition", "router"] as const
export const DiscoveryConfiguredLayerSchema = z.enum(DISCOVERY_CONFIGURED_LAYERS)
export type DiscoveryConfiguredLayer = z.infer<typeof DiscoveryConfiguredLayerSchema>

export const DiscoveryConfiguredModelSchema = z.object({
  layer: DiscoveryConfiguredLayerSchema,
  ref: z.string().min(1),
  offered: z.boolean(),
}).strict()
export type DiscoveryConfiguredModel = z.infer<typeof DiscoveryConfiguredModelSchema>

export const DISCOVERY_PREREQUISITE_PORTS = ["tracker", "ci", "forge", "release", "skills", "models", "config"] as const
export const DiscoveryPrerequisitePortSchema = z.enum(DISCOVERY_PREREQUISITE_PORTS)
export type DiscoveryPrerequisitePort = z.infer<typeof DiscoveryPrerequisitePortSchema>

export const DiscoveryPrerequisiteStatusSchema = z.enum(["ok", "warning", "error", "unknown"])
export type DiscoveryPrerequisiteStatus = z.infer<typeof DiscoveryPrerequisiteStatusSchema>

export const DiscoveryPrerequisiteSchema = z.object({
  id: z.string().min(1),
  port: DiscoveryPrerequisitePortSchema,
  scope: z.string().min(1).optional(),
  status: DiscoveryPrerequisiteStatusSchema,
  message: z.string().min(1),
  action: z.string().min(1).optional(),
}).strict()
export type DiscoveryPrerequisite = z.infer<typeof DiscoveryPrerequisiteSchema>

export const DiscoveryMcpSectionSchema = z.object({
  ...DiscoverySectionDetailShape,
  items: z.array(DiscoveryMcpServerSchema),
}).strict()
export type DiscoveryMcpSection = z.infer<typeof DiscoveryMcpSectionSchema>

export const DiscoverySkillsSectionSchema = z.object({
  ...DiscoverySectionDetailShape,
  items: z.array(DiscoverySkillSchema),
}).strict()
export type DiscoverySkillsSection = z.infer<typeof DiscoverySkillsSectionSchema>

export const DiscoveryModelsSectionSchema = z.object({
  ...DiscoverySectionDetailShape,
  items: z.array(DiscoveryProviderSchema),
  configured: z.array(DiscoveryConfiguredModelSchema).optional(),
}).strict()
export type DiscoveryModelsSection = z.infer<typeof DiscoveryModelsSectionSchema>

export const DiscoveryPrerequisitesSectionSchema = z.object({
  ...DiscoverySectionDetailShape,
  items: z.array(DiscoveryPrerequisiteSchema),
}).strict()
export type DiscoveryPrerequisitesSection = z.infer<typeof DiscoveryPrerequisitesSectionSchema>

export const DiscoverySnapshotSchema = z.object({
  generatedAt: z.iso.datetime(),
  sections: z.object({
    mcp: DiscoveryMcpSectionSchema,
    skills: DiscoverySkillsSectionSchema,
    models: DiscoveryModelsSectionSchema,
    prerequisites: DiscoveryPrerequisitesSectionSchema,
  }).strict(),
}).strict()
export type DiscoverySnapshot = z.infer<typeof DiscoverySnapshotSchema>
