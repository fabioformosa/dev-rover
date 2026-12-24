import { existsSync, statSync } from "node:fs"
import { homedir } from "node:os"
import { redactSensitiveText } from "../config/redact.ts"
import { defaultUserConfigPath, DRIVE_LAYERS, formatModelRef, parseModelRef, routerModel, type DevRoverConfig, type DriveLayer } from "../config/index.ts"
import {
  DiscoverySnapshotSchema,
  type DiscoveryConfiguredModel,
  type DiscoveryMcpRequiredBy,
  type DiscoveryMcpSection,
  type DiscoveryMcpServer,
  type DiscoveryModelsSection,
  type DiscoveryPrerequisite,
  type DiscoveryPrerequisitesSection,
  type DiscoveryProvider,
  type DiscoverySkill,
  type DiscoverySkillsSection,
  type DiscoverySnapshot,
} from "../ui/contracts/discovery.ts"
import type { HostMcpStatus, UiHost } from "../ui/server/host.ts"
import { openPrerequisiteProject } from "./environment-project.ts"
import {
  errorText,
  evaluatePrerequisites,
  requiredSkillCatalog,
  type PrerequisiteCapabilityProbe,
  type PrerequisiteItem,
  type PrerequisiteProject,
  type ServerProbe,
  type ToolProbeResult,
} from "./prerequisites.ts"
import { ProjectsRegistryStore } from "../ui/server/registry.ts"

export const PREREQUISITE_CAPABILITIES = ["mcpServers", "mcpTools", "skills", "providers"] as const

type CapabilityName = (typeof PREREQUISITE_CAPABILITIES)[number]

type Probe<T> =
  | { readonly status: "ok"; readonly value: T }
  | { readonly status: "unavailable" }
  | { readonly status: "failed"; readonly detail: string }

interface HostProbes {
  readonly servers: Probe<unknown>
  readonly tools: Probe<unknown>
  readonly skills: Probe<unknown>
  readonly providers: Probe<unknown>
}

interface Parsed<T> {
  readonly value?: T
  readonly invalid: boolean
}

interface ParsedProbes {
  readonly servers: Parsed<RawMcpServer[]>
  readonly tools: Parsed<Record<string, string[]>>
  readonly skills: Parsed<RawSkill[]>
  readonly providers: Parsed<RawProvider[]>
}

type ConfigOutcome =
  | { readonly ok: true; readonly project: PrerequisiteProject }
  | { readonly ok: false; readonly error: unknown }

type Redact = (text: string) => string

interface DiscoveryServiceOptions {
  readonly registryPath: string
  readonly env?: Record<string, string | undefined>
  readonly home?: string
  readonly userConfigPath?: string
  readonly now?: () => number
}

export type DiscoveryOutcome =
  | { readonly kind: "snapshot"; readonly snapshot: DiscoverySnapshot }
  | { readonly kind: "unknown-project" }
  | { readonly kind: "project-unavailable" }

interface ProjectEntryLike {
  readonly id: string
  readonly name: string
  readonly path: string
  readonly kind: "single" | "hub"
}

const MCP_STATUSES: ReadonlySet<string> = new Set(["connected", "pending", "auth_required", "failed", "disabled", "unknown"])

function nonEmpty(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

interface RawMcpServer {
  readonly name: string
  readonly title?: string
  readonly status: HostMcpStatus
  readonly error?: string
}

interface RawSkill {
  readonly id: string
  readonly name: string
  readonly description?: string
}

interface RawModel {
  readonly id: string
  readonly name?: string
}

interface RawProvider {
  readonly providerID: string
  readonly name?: string
  readonly models: readonly RawModel[]
}

function parseMcpServer(item: unknown): RawMcpServer | undefined {
  if (!isRecord(item)) return undefined
  const name = nonEmpty(item.name)
  if (!name) return undefined
  const rawStatus = typeof item.status === "string" ? item.status : "unknown"
  const status = (MCP_STATUSES.has(rawStatus) ? rawStatus : "unknown") as HostMcpStatus
  const title = nonEmpty(item.title)
  const error = nonEmpty(item.error)
  return { name, ...(title ? { title } : {}), status, ...(error ? { error } : {}) }
}

function parseMcpServers(value: unknown): RawMcpServer[] | undefined {
  if (!Array.isArray(value)) return undefined
  return value.map(parseMcpServer).filter((server): server is RawMcpServer => server !== undefined)
}

function parseMcpTools(value: unknown): Record<string, string[]> | undefined {
  if (!isRecord(value)) return undefined
  const tools: Record<string, string[]> = {}
  for (const [server, names] of Object.entries(value)) {
    if (!Array.isArray(names)) continue
    tools[server] = [...new Set(names.map(nonEmpty).filter((name): name is string => name !== undefined))]
  }
  return tools
}

function parseSkill(item: unknown): RawSkill | undefined {
  if (!isRecord(item)) return undefined
  const id = nonEmpty(item.id)
  const name = nonEmpty(item.name)
  if (!id || !name) return undefined
  const description = nonEmpty(item.description)
  return { id, name, ...(description ? { description } : {}) }
}

function parseSkills(value: unknown): RawSkill[] | undefined {
  if (!Array.isArray(value)) return undefined
  return value.map(parseSkill).filter((skill): skill is RawSkill => skill !== undefined)
}

function parseModel(item: unknown): RawModel | undefined {
  if (!isRecord(item)) return undefined
  const id = nonEmpty(item.id)
  if (!id) return undefined
  const name = nonEmpty(item.name)
  return { id, ...(name ? { name } : {}) }
}

function parseProvider(item: unknown): RawProvider | undefined {
  if (!isRecord(item)) return undefined
  const providerID = nonEmpty(item.providerID)
  if (!providerID) return undefined
  const models = Array.isArray(item.models)
    ? item.models.map(parseModel).filter((model): model is RawModel => model !== undefined)
    : []
  const name = nonEmpty(item.name)
  return { providerID, ...(name ? { name } : {}), models }
}

function parseProviders(value: unknown): RawProvider[] | undefined {
  if (!Array.isArray(value)) return undefined
  return value.map(parseProvider).filter((provider): provider is RawProvider => provider !== undefined)
}

const CAPABILITY_METHOD: Record<CapabilityName, keyof UiHost> = {
  mcpServers: "listMcpServers",
  mcpTools: "listMcpTools",
  skills: "listSkills",
  providers: "listProviders",
}

async function probeCapability<T>(host: UiHost, key: CapabilityName): Promise<Probe<T>> {
  const method = host[CAPABILITY_METHOD[key]] as unknown
  if (typeof method !== "function") return { status: "unavailable" }
  try {
    return { status: "ok", value: await (method as () => Promise<T>).call(host) }
  } catch (error) {
    return { status: "failed", detail: error instanceof Error ? error.message : String(error) }
  }
}

function usableDirectory(dir: string): boolean {
  try {
    return existsSync(dir) && statSync(dir).isDirectory()
  } catch {
    return false
  }
}

const CAPABILITY_LABELS: Record<CapabilityName, string> = {
  mcpServers: "MCP servers",
  mcpTools: "MCP tools",
  skills: "installed skills",
  providers: "providers and models",
}

const CAPABILITY_GUIDANCE: Record<CapabilityName, string> = {
  mcpServers: "MCP server discovery is unavailable in this host. Check the MCP servers in OpenCode (/mcps), then refresh discovery.",
  mcpTools: "MCP tool discovery is unavailable in this host. Check the MCP servers in OpenCode (/mcps), then refresh discovery.",
  skills: "Skill discovery is unavailable in this host. Check OpenCode's skills configuration, then refresh discovery.",
  providers: "Model discovery is unavailable in this host. Check OpenCode's provider configuration, then refresh discovery.",
}

function failedOrUnavailable<T>(probe: Probe<T>, name: CapabilityName, redact: Redact): { status: "unavailable" | "failed"; detail: string; guidance: string } {
  if (probe.status === "failed") {
    return {
      status: "failed",
      detail: redact(`${CAPABILITY_LABELS[name]} discovery failed: ${probe.detail}`),
      guidance: redact(CAPABILITY_GUIDANCE[name]),
    }
  }
  return {
    status: "unavailable",
    detail: redact(`${CAPABILITY_LABELS[name]} discovery is not available in this host.`),
    guidance: redact(CAPABILITY_GUIDANCE[name]),
  }
}

function sectionFailure<T>(
  probe: Probe<T>,
  invalid: boolean,
  invalidDetail: string,
  name: CapabilityName,
  redact: Redact,
): { status: "unavailable" | "failed"; detail: string; guidance: string } {
  const broken: Probe<T> = probe.status === "ok" && invalid ? { status: "failed", detail: invalidDetail } : probe
  return failedOrUnavailable(broken, name, redact)
}

function parseIfOk<T>(probe: Probe<unknown>, parser: (value: unknown) => T | undefined): Parsed<T> {
  if (probe.status !== "ok") return { invalid: false }
  const value = parser(probe.value)
  return value === undefined ? { invalid: true } : { value, invalid: false }
}

function capabilityProbeOf(probe: Probe<unknown>, invalid: boolean, invalidDetail: string): PrerequisiteCapabilityProbe {
  if (probe.status === "ok" && !invalid) return { status: "ok" }
  if (probe.status === "ok") return { status: "failed", detail: invalidDetail }
  if (probe.status === "failed") return { status: "failed", ...(probe.detail ? { detail: probe.detail } : {}) }
  return { status: "unavailable" }
}

function toolsLookupOf(probe: Probe<unknown>, invalid: boolean, tools: Record<string, string[]> | undefined): (server: string) => ToolProbeResult {
  if (probe.status === "ok" && !invalid) return (server) => ({ status: "ok", tools: tools?.[server] ?? [] })
  if (probe.status === "failed") return () => ({ status: "failed", detail: probe.detail })
  if (probe.status === "ok") return () => ({ status: "failed", detail: "the host returned an invalid MCP tool payload" })
  return () => ({ status: "unavailable" })
}

function serverLookupOf(probe: Probe<unknown>, invalid: boolean, servers: RawMcpServer[] | undefined): (server: string) => ServerProbe | undefined {
  if (probe.status !== "ok" || invalid) return () => ({ status: "unknown" })
  return (server) => {
    const found = servers?.find((candidate) => candidate.name === server)
    if (!found) return undefined
    return { status: found.status, ...(found.error ? { error: found.error } : {}) }
  }
}

function modelStringsOf(providers: readonly RawProvider[]): string[] {
  const models = new Set<string>()
  for (const provider of providers) for (const model of provider.models) models.add(`${provider.providerID}/${model.id}`)
  return [...models]
}

function configuredReferences(config: DevRoverConfig, offered: ReadonlySet<string>): DiscoveryConfiguredModel[] {
  const refs: DiscoveryConfiguredModel[] = []
  const modes = config.drive_mode
  if (modes.default === "manual") {
    refs.push({ layer: "default", ref: "manual", offered: true })
  } else {
    const value = modes[modes.default as DriveLayer]
    if (typeof value === "string" && value.length > 0) {
      const model = parseModelRef(value)
      refs.push({ layer: "default", ref: value, offered: model !== "inherit" && offered.has(`${model.providerID}/${model.id}`) })
    } else {
      refs.push({ layer: "default", ref: modes.default, offered: false })
    }
  }
  for (const layer of DRIVE_LAYERS) {
    const ref = modes[layer]
    if (typeof ref !== "string" || ref.length === 0) continue
    const model = parseModelRef(ref)
    refs.push({ layer, ref, offered: model !== "inherit" && offered.has(`${model.providerID}/${model.id}`) })
  }
  const router = routerModel(config)
  refs.push({
    layer: "router",
    ref: formatModelRef(router),
    offered: router === "inherit" || offered.has(`${router.providerID}/${router.id}`),
  })
  return refs
}

function prereqDto(item: PrerequisiteItem, redact: Redact): DiscoveryPrerequisite {
  return {
    id: redact(item.id),
    port: item.port,
    ...(item.scope ? { scope: redact(item.scope) } : {}),
    status: item.status,
    message: redact(item.message),
    ...(item.action ? { action: redact(item.action) } : {}),
  }
}

function configFailureSection(error: unknown, redact: Redact): DiscoveryPrerequisitesSection {
  return {
    status: "failed",
    items: [],
    detail: redact(errorText(error)),
    guidance: "Fix the configuration problems shown above or in All settings, then refresh discovery or run /dev-rover doctor.",
  }
}

function probeDetailText(name: CapabilityName, probe: Probe<unknown>, invalid: boolean): string {
  if (probe.status === "failed") return `${CAPABILITY_LABELS[name]}: ${probe.detail}`
  if (invalid) return `${CAPABILITY_LABELS[name]}: the host returned an invalid payload`
  return `${CAPABILITY_LABELS[name]}: unavailable`
}

function brokenCapabilityEntries(probes: HostProbes, parsed: ParsedProbes): Array<[CapabilityName, Probe<unknown>, boolean]> {
  const entries: Array<[CapabilityName, Probe<unknown>, boolean]> = [
    ["mcpServers", probes.servers, parsed.servers.invalid],
    ["mcpTools", probes.tools, parsed.tools.invalid],
    ["skills", probes.skills, parsed.skills.invalid],
    ["providers", probes.providers, parsed.providers.invalid],
  ]
  return entries.filter(([, probe, invalid]) => probe.status !== "ok" || invalid)
}

function prerequisitesSectionFrom(
  items: PrerequisiteItem[],
  probes: HostProbes,
  parsed: ParsedProbes,
  redact: Redact,
): DiscoveryPrerequisitesSection {
  if (!items.some((item) => item.status === "unknown")) {
    return { status: "ok", items: items.map((item) => prereqDto(item, redact)) }
  }
  const broken = brokenCapabilityEntries(probes, parsed)
  const failed = broken.some(([, probe, invalid]) => probe.status === "failed" || (invalid && probe.status === "ok"))
  const details = broken.map(([name, probe, invalid]) => probeDetailText(name, probe, invalid))
  const detail = details.length > 0
    ? `Some prerequisites could not be evaluated (${details.join("; ")}).`
    : "Some prerequisites could not be evaluated because a host capability was unavailable."
  return {
    status: failed ? "failed" : "unavailable",
    items: items.map((item) => prereqDto(item, redact)),
    detail: redact(detail),
    guidance: "Reload OpenCode or check its MCP, skills and provider configuration, then refresh discovery.",
  }
}

async function buildPrerequisiteResult(
  configOutcome: ConfigOutcome,
  probes: HostProbes,
  parsed: ParsedProbes,
  redact: Redact,
): Promise<{ section: DiscoveryPrerequisitesSection; items: PrerequisiteItem[] }> {
  if (!configOutcome.ok) {
    return { section: configFailureSection(configOutcome.error, redact), items: [] }
  }
  const project = configOutcome.project
  const models = capabilityProbeOf(probes.providers, parsed.providers.invalid, "the host returned an invalid provider payload")
  const skills = capabilityProbeOf(probes.skills, parsed.skills.invalid, "the host returned an invalid skill payload")
  const items = await evaluatePrerequisites(project, {
    models: models.status === "ok" ? modelStringsOf(parsed.providers.value ?? []) : [],
    skills: skills.status === "ok" ? (parsed.skills.value ?? []).map((skill) => skill.id) : [],
    modelsProbe: models,
    skillsProbe: skills,
    toolsFor: toolsLookupOf(probes.tools, parsed.tools.invalid, parsed.tools.value),
    serverFor: serverLookupOf(probes.servers, parsed.servers.invalid, parsed.servers.value),
  })
  return { section: prerequisitesSectionFrom(items, probes, parsed, redact), items }
}

function requiredByEntry(item: PrerequisiteItem): DiscoveryMcpRequiredBy | undefined {
  if (!item.server) return undefined
  if (item.port !== "tracker" && item.port !== "ci" && item.port !== "forge" && item.port !== "release") return undefined
  return { port: item.port, ...(item.scope ? { scope: item.scope } : {}), server: item.server }
}

function requiredByMap(items: PrerequisiteItem[]): Map<string, DiscoveryMcpRequiredBy[]> {
  const byServer = new Map<string, DiscoveryMcpRequiredBy[]>()
  for (const item of items) {
    const entry = requiredByEntry(item)
    if (!entry) continue
    const entries = byServer.get(entry.server) ?? []
    if (!entries.some((existing) => existing.port === entry.port && existing.scope === entry.scope)) entries.push(entry)
    byServer.set(entry.server, entries)
  }
  return byServer
}

function mcpServerItem(
  server: RawMcpServer,
  tools: Record<string, string[]> | undefined,
  requiredBy: Map<string, DiscoveryMcpRequiredBy[]>,
  redact: Redact,
): DiscoveryMcpServer {
  const context = requiredBy.get(server.name)
  return {
    name: redact(server.name),
    ...(server.title ? { title: redact(server.title) } : {}),
    status: server.status,
    tools: (tools?.[server.name] ?? []).map(redact),
    ...(context && context.length > 0 ? {
      requiredBy: context.map((entry) => ({
        port: entry.port,
        ...(entry.scope ? { scope: redact(entry.scope) } : {}),
        server: redact(entry.server),
      })),
    } : {}),
    ...(server.error ? { error: redact(server.error) } : {}),
  }
}

function mcpSectionOf(probes: HostProbes, parsed: ParsedProbes, requiredBy: Map<string, DiscoveryMcpRequiredBy[]>, redact: Redact): DiscoveryMcpSection {
  if (probes.servers.status !== "ok" || parsed.servers.invalid) {
    return { ...sectionFailure(probes.servers, parsed.servers.invalid, "the host returned an invalid MCP server payload", "mcpServers", redact), items: [] }
  }
  if (probes.tools.status !== "ok" || parsed.tools.invalid) {
    return { ...sectionFailure(probes.tools, parsed.tools.invalid, "the host returned an invalid MCP tool payload", "mcpTools", redact), items: [] }
  }
  return {
    status: "ok",
    items: (parsed.servers.value ?? []).map((server) => mcpServerItem(server, parsed.tools.value, requiredBy, redact)),
  }
}

function installedSkillItem(skill: RawSkill, catalog: Map<string, string[]> | undefined, redact: Redact): DiscoverySkill {
  const reasons = catalog?.get(skill.id)
  return {
    id: redact(skill.id),
    name: redact(skill.name),
    ...(skill.description ? { description: redact(skill.description) } : {}),
    installed: true,
    ...(catalog ? { required: reasons !== undefined } : {}),
    ...(reasons && reasons.length > 0 ? { requiredBy: reasons.map(redact) } : {}),
  }
}

function missingSkillItem(id: string, reasons: string[], redact: Redact): DiscoverySkill {
  return {
    id: redact(id),
    name: redact(id),
    installed: false,
    required: true,
    ...(reasons.length > 0 ? { requiredBy: reasons.map(redact) } : {}),
  }
}

function skillItemsOf(skills: RawSkill[], catalog: Map<string, string[]> | undefined, redact: Redact): DiscoverySkill[] {
  const items: DiscoverySkill[] = []
  const seen = new Set<string>()
  for (const skill of skills) {
    if (seen.has(skill.id)) continue
    seen.add(skill.id)
    items.push(installedSkillItem(skill, catalog, redact))
  }
  if (catalog) {
    for (const [id, reasons] of catalog) {
      if (!seen.has(id)) items.push(missingSkillItem(id, reasons, redact))
    }
  }
  return items
}

function skillsSectionOf(probes: HostProbes, parsed: ParsedProbes, project: PrerequisiteProject | undefined, redact: Redact): DiscoverySkillsSection {
  if (probes.skills.status !== "ok" || parsed.skills.invalid) {
    return { ...sectionFailure(probes.skills, parsed.skills.invalid, "the host returned an invalid skill payload", "skills", redact), items: [] }
  }
  const catalog = project ? requiredSkillCatalog(project) : undefined
  return { status: "ok", items: skillItemsOf(parsed.skills.value ?? [], catalog, redact) }
}

function providerItem(provider: RawProvider, redact: Redact): DiscoveryProvider {
  return {
    providerID: redact(provider.providerID),
    ...(provider.name ? { name: redact(provider.name) } : {}),
    models: provider.models.map((model) => ({
      id: redact(model.id),
      ...(model.name ? { name: redact(model.name) } : {}),
    })),
  }
}

function configuredModelsOf(project: PrerequisiteProject, providers: RawProvider[], redact: Redact): DiscoveryConfiguredModel[] {
  const offered = new Set(modelStringsOf(providers))
  return configuredReferences(project.config, offered).map((entry) => ({
    layer: entry.layer,
    ref: redact(entry.ref),
    offered: entry.offered,
  }))
}

function modelsSectionOf(probes: HostProbes, parsed: ParsedProbes, project: PrerequisiteProject | undefined, redact: Redact): DiscoveryModelsSection {
  if (probes.providers.status !== "ok" || parsed.providers.invalid) {
    return { ...sectionFailure(probes.providers, parsed.providers.invalid, "the host returned an invalid provider payload", "providers", redact), items: [] }
  }
  const providers = parsed.providers.value ?? []
  const configured = project ? configuredModelsOf(project, providers, redact) : undefined
  return {
    status: "ok",
    items: providers.map((provider) => providerItem(provider, redact)),
    ...(configured ? { configured } : {}),
  }
}

export interface BuildSnapshotOptions {
  readonly env?: Record<string, string | undefined>
  readonly home?: string
  readonly userConfigPath?: string
  readonly now?: () => number
}

async function loadHostProbes(host: UiHost): Promise<HostProbes> {
  const [servers, tools, skills, providers] = await Promise.all([
    probeCapability<unknown>(host, "mcpServers"),
    probeCapability<unknown>(host, "mcpTools"),
    probeCapability<unknown>(host, "skills"),
    probeCapability<unknown>(host, "providers"),
  ])
  return { servers, tools, skills, providers }
}

function parseProbes(probes: HostProbes): ParsedProbes {
  return {
    servers: parseIfOk(probes.servers, parseMcpServers),
    tools: parseIfOk(probes.tools, parseMcpTools),
    skills: parseIfOk(probes.skills, parseSkills),
    providers: parseIfOk(probes.providers, parseProviders),
  }
}

function loadConfigOutcome(projectDir: string, userConfigPath: string, options: BuildSnapshotOptions, onSubstitution: (value: string) => void): ConfigOutcome {
  try {
    const project = openPrerequisiteProject(projectDir, {
      ...(options.env ? { env: options.env } : {}),
      userConfigPath,
      onSubstitution,
    })
    return { ok: true, project }
  } catch (error) {
    return { ok: false, error }
  }
}

/** Builds one fresh discovery snapshot for a project directory, querying each host capability once. */
export async function buildDiscoverySnapshot(projectDir: string, host: UiHost, options: BuildSnapshotOptions = {}): Promise<DiscoverySnapshot> {
  const substitutions = new Set<string>()
  const onSubstitution = (value: string) => { if (value) substitutions.add(value) }
  const userConfigPath = options.userConfigPath
    ?? defaultUserConfigPath(options.env ?? process.env, options.home ?? homedir())
  const [probes, configOutcome] = await Promise.all([
    loadHostProbes(host),
    Promise.resolve().then(() => loadConfigOutcome(projectDir, userConfigPath, options, onSubstitution)),
  ])
  const parsed = parseProbes(probes)
  const redact: Redact = (text) => redactSensitiveText(text, substitutions)
  const prerequisiteResult = await buildPrerequisiteResult(configOutcome, probes, parsed, redact)
  const requiredBy = requiredByMap(prerequisiteResult.items)
  const project = configOutcome.ok ? configOutcome.project : undefined
  return DiscoverySnapshotSchema.parse({
    generatedAt: new Date((options.now ?? Date.now)()).toISOString(),
    sections: {
      mcp: mcpSectionOf(probes, parsed, requiredBy, redact),
      skills: skillsSectionOf(probes, parsed, project, redact),
      models: modelsSectionOf(probes, parsed, project, redact),
      prerequisites: prerequisiteResult.section,
    },
  })
}

/**
 * Discovery service for the embedded UI: resolves a registry project, builds a fresh snapshot per
 * call (no persistent cache) and coalesces concurrent in-flight runs for the same project.
 */
export class DiscoveryService {
  private readonly store: ProjectsRegistryStore
  private readonly env: Record<string, string | undefined>
  private readonly home: string | undefined
  private readonly userConfigPath: string | undefined
  private readonly now: () => number
  private readonly inFlight = new Map<string, Promise<DiscoveryOutcome>>()

  constructor(options: DiscoveryServiceOptions) {
    this.store = new ProjectsRegistryStore({ filePath: options.registryPath })
    this.env = options.env ?? process.env
    this.home = options.home
    this.userConfigPath = options.userConfigPath
    this.now = options.now ?? Date.now
  }

  discover(projectId: string, host: UiHost): Promise<DiscoveryOutcome> {
    const existing = this.inFlight.get(projectId)
    if (existing) return existing
    const run = this.run(projectId, host)
    const tracked = run.finally(() => {
      if (this.inFlight.get(projectId) === tracked) this.inFlight.delete(projectId)
    })
    this.inFlight.set(projectId, tracked)
    return tracked
  }

  private async run(projectId: string, host: UiHost): Promise<DiscoveryOutcome> {
    const registry = await this.store.read()
    const project = registry.projects.find((entry) => entry.id === projectId) as ProjectEntryLike | undefined
    if (!project) return { kind: "unknown-project" }
    if (!usableDirectory(project.path)) return { kind: "project-unavailable" }
    const snapshot = await buildDiscoverySnapshot(project.path, host, {
      env: this.env,
      ...(this.home ? { home: this.home } : {}),
      ...(this.userConfigPath ? { userConfigPath: this.userConfigPath } : {}),
      now: this.now,
    })
    return { kind: "snapshot", snapshot }
  }
}
