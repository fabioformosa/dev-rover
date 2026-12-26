import { existsSync, statSync } from "node:fs"
import path from "node:path"
import { isDeepStrictEqual } from "node:util"
import {
  CONFIG_GROUPS,
  adapterOptionFields,
  adapterOptionMetadata,
  catalogEntry,
  staticCatalogPaths,
  staticSchemaPaths,
  schemaNode,
  type AdapterFieldMetadata,
  type CatalogProperty,
  type ConfigConstraints,
  type PresentationMetadata,
} from "./config-catalog.ts"
import { readConfigProvenance, type ConfigReadInput, type ConfigReadSuccess } from "./config-provenance.ts"
import { defaultUserConfigPath } from "../config/load.ts"
import { isPlainObject } from "../config/jsonc.ts"
import { redactConfiguredValue, redactSubstitutions, isCredentialPath } from "../config/redact.ts"
import { sourceOf, type ConfigIssue, type ConfigLayerId, type ConfigProvenanceEntry, type DiscoveryConfig, type Sources } from "../config/index.ts"
import { ProjectsRegistryStore } from "../ui/server/registry.ts"
import { revisionsFor, writableFilePaths } from "./config-files.ts"
import { discoverRepositories, resolveRepositorySelector, safeRepositorySelector, SAFE_REPOSITORY_NAME, type ResolvedRepository } from "./project-context.ts"
import { repositoryTargets, resolveRepositoryTarget } from "./repository-targets.ts"
import type { ConfigContext, ConfigItemProperty, ConfigProvenanceEntry as ConfigProvenanceDto, ConfigProperty, ConfigResponse, ConfigRevisions, ConfigTab } from "../ui/contracts/index.ts"

export const CONFIG_TABS: readonly ConfigTab[] = [
  { id: "global", label: "Global", layers: ["user"], description: "Your user configuration file, shared by every project." },
  { id: "project", label: "Project", layers: ["project"], description: "The team's shared, committed project configuration." },
  { id: "local", label: "Local", layers: ["local"], description: "Your personal local override for this project." },
  { id: "repo", label: "Repo", layers: ["detected", "hub", "repo"], description: "Auto-detected repository checks, then hub override, then the repository file." },
]

const GROUP_LABELS = new Map(CONFIG_GROUPS.map((group) => [group.id, group.label]))
const GROUP_ORDER = new Map(CONFIG_GROUPS.map((group, index) => [group.id, index]))

function valueText(value: unknown): string {
  if (value === undefined) return "(unset)"
  const text = JSON.stringify(value) ?? String(value)
  return text.length > 80 ? `${text.slice(0, 77)}…` : text
}

function propertyValue(resolution: { effective: Record<string, unknown> }, path: string): unknown {
  let current: unknown = resolution.effective
  for (const part of path.split(".")) {
    if (!isPlainObject(current)) return undefined
    current = current[part]
  }
  return current
}

function directMap(resolution: { effective: Record<string, unknown> }, collectionPath: string): Record<string, unknown> {
  const value = propertyValue(resolution, collectionPath)
  return isPlainObject(value) ? value : {}
}

function defaultMap(defaults: Record<string, unknown>, collectionPath: string): Record<string, unknown> {
  const value = propertyValue({ effective: defaults }, collectionPath)
  return isPlainObject(value) ? value : {}
}

function entriesFor(provenance: Record<string, ConfigProvenanceEntry[]>, path: string): ConfigProvenanceEntry[] {
  const exact = provenance[path] ?? []
  if (exact.length > 0) return [...exact].sort((left, right) => left.order - right.order)
  const prefix = `${path}.`
  return Object.entries(provenance)
    .filter(([key]) => key.startsWith(prefix))
    .flatMap(([, entries]) => entries)
    .sort((left, right) => left.order - right.order)
}

interface EffectiveProvenance {
  orders: Set<number>
  winner: ConfigProvenanceEntry | undefined
  source: string
}

function provenanceByPath(entries: ConfigProvenanceEntry[]): Map<string, ConfigProvenanceEntry[]> {
  const byPath = new Map<string, ConfigProvenanceEntry[]>()
  for (const entry of entries) {
    const group = byPath.get(entry.path)
    if (group) group.push(entry)
    else byPath.set(entry.path, [entry])
  }
  return byPath
}

function effectiveEntryForPath(group: ConfigProvenanceEntry[], sources: Sources | undefined, fallbackSource: string): ConfigProvenanceEntry | undefined {
  const last = group.at(-1)
  if (!last) return undefined
  if (last.removed) return last
  const sourceAt = sources ? (sources[last.path] ?? sourceOf(sources, last.path)) : fallbackSource
  for (let index = group.length - 1; index >= 0; index--) {
    const entry = group[index]!
    if (!entry.removed && entry.source === sourceAt) return entry
  }
  return undefined
}

/**
 * Resolves the effective outcome per leaf path: the last explicit entry wins, a final explicit null
 * is the winning removal, and entries dropped by a later adapter switch stay overridden.
 */
function effectiveProvenance(entries: ConfigProvenanceEntry[], sources: Sources | undefined, fallbackSource: string): EffectiveProvenance {
  const orders = new Set<number>()
  let winner: ConfigProvenanceEntry | undefined
  for (const group of provenanceByPath(entries).values()) {
    const effective = effectiveEntryForPath(group, sources, fallbackSource)
    if (!effective) continue
    orders.add(effective.order)
    if (!winner || effective.order > winner.order) winner = effective
  }
  return { orders, winner, source: winner?.source ?? fallbackSource }
}

interface RowSource {
  path: string
  label: string
  group: string
  description: string
  consequences: string
  control: PresentationMetadata["control"]
  type: string
  constraints: ConfigConstraints
  metadata: PresentationMetadata
  value: unknown
  valuePresent: boolean
  defaultValue: unknown
  hasDefault: boolean
  source: string
  entries: ConfigProvenanceEntry[]
  sources?: Sources
  substitutions: string[]
  adapter?: { port: string; adapter: string | null; known: boolean }
  dynamic?: boolean
  collectionPath?: string
  itemProperties?: ConfigItemProperty[]
  condition?: { visible: boolean; reason?: string }
  allowedValues?: unknown[]
}

function redactYourText(value: unknown, path: string, substitutions: string[]): unknown {
  return redactConfiguredValue(value, path, substitutions)
}

function buildPropertyText(entries: ConfigProvenanceEntry[], winner: number | undefined, effectiveOrders: ReadonlySet<number>, effectiveRedacted: unknown, valuePresent: boolean, explicitlySetToDefault: boolean, source: string): string | undefined {
  if (entries.length === 0) return undefined
  if (new Set(entries.map((entry) => entry.path)).size > 1) return buildContainerText(entries, effectiveOrders, explicitlySetToDefault)
  const last = entries.at(-1)!
  const describe = (entry: ConfigProvenanceEntry) => entry.removed
    ? `${entry.source} removes the inherited value (explicit null)`
    : `${entry.source} sets ${valueText(entry.value)}`
  if (entries.length === 1) {
    if (last.removed) return `${last.source} removes the inherited value; the effective value is unset by that null.`
    if (explicitlySetToDefault) return `Effective value ${valueText(effectiveRedacted)} comes from ${last.source}, which explicitly sets it to its default value; unlike inheriting the default, this is explicitly configured.`
    return `Effective value ${valueText(effectiveRedacted)} comes from ${last.source}, which sets it explicitly.`
  }
  const head = describe(entries[0]!)
  const transitions = entries.slice(1).map((higher, index) => {
    const lower = entries[index]!
    return higher.removed
      ? `${higher.source} overrides ${lower.source} and removes the inherited value (null)`
      : `${higher.source} overrides ${lower.source} with ${valueText(higher.value)}`
  })
  const winning = winner === undefined ? undefined : entries.find((entry) => entry.order === winner)
  const conclusion = conclusionText(winning, valuePresent, last, effectiveRedacted, source)
  const suffix = explicitlySetToDefault && winning ? " It is explicitly set to its default value." : ""
  return `Higher-priority layers override lower ones: ${head}; ${transitions.join("; ")}. ${conclusion}${suffix}`
}

function containerOutcome(effective: ConfigProvenanceEntry | undefined): string {
  if (effective?.removed) return `the value stays unset: ${effective.source} removed it`
  if (effective) return `the effective value comes from ${effective.source}`
  return "no explicit entry is effective"
}

function buildContainerText(entries: ConfigProvenanceEntry[], effectiveOrders: ReadonlySet<number>, explicitlySetToDefault: boolean): string {
  const details = [...provenanceByPath(entries).entries()].map(([propertyPath, group]) => {
    const chain = group.map((entry, index) => {
      if (index === 0) {
        return entry.removed ? `${entry.source} removes the inherited value (explicit null)` : `${entry.source} sets ${valueText(entry.value)}`
      }
      const lower = group[index - 1]!
      return entry.removed
        ? `${entry.source} overrides ${lower.source} and removes the inherited value (null)`
        : `${entry.source} overrides ${lower.source} with ${valueText(entry.value)}`
    }).join("; ")
    const effective = group.filter((entry) => effectiveOrders.has(entry.order)).at(-1)
    return `${propertyPath}: ${chain}; ${containerOutcome(effective)}`
  })
  const suffix = explicitlySetToDefault ? " It is explicitly set to its default value." : ""
  return `Explicit descendant settings: ${details.join(". ")}.${suffix}`
}

function conclusionText(winning: ConfigProvenanceEntry | undefined, valuePresent: boolean, last: ConfigProvenanceEntry, effectiveRedacted: unknown, source: string): string {
  if (winning?.removed) return `The value stays unset: ${winning.source} removed it.`
  if (winning !== undefined) return `The effective value ${valueText(effectiveRedacted)} comes from ${winning.source}.`
  if (valuePresent) return `The effective value ${valueText(effectiveRedacted)} falls back to its default (source ${source}).`
  if (last.removed) return `The value stays unset: ${last.source} removed it.`
  return "No explicit value is effective."
}

function makeRow(input: RowSource): ConfigProperty {
  const redactedValue = input.valuePresent ? redactYourText(input.value, input.path, input.substitutions) : null
  const redactedDefault = input.hasDefault ? redactYourText(input.defaultValue, input.path, input.substitutions) : null
  const explicitlyConfigured = input.entries.length > 0
  const explicitlySetToDefault = explicitlyConfigured && input.valuePresent && input.hasDefault && isDeepStrictEqual(input.value, input.defaultValue)
  const effective = effectiveProvenance(input.entries, input.sources, input.source)
  const winner = effective.winner?.order
  const source = effective.source
  const provenance: ConfigProvenanceDto[] = input.entries.map((entry) => ({
    layer: entry.layer as ConfigLayerId,
    source: entry.source,
    value: entry.removed ? null : redactYourText(entry.value, entry.path, input.substitutions),
    removed: entry.removed,
    isEffective: effective.orders.has(entry.order),
  }))
  const redactedEntries = input.entries.map((entry, index) => ({
    ...entry,
    value: provenance[index]!.value,
  }))
  const explanationEntries = redactedEntries.map((entry, index) => ({
    ...entry,
    path: input.entries[index]!.path,
    removed: entry.removed,
  }))
  const overrideExplanation = buildPropertyText(
    explanationEntries,
    winner,
    effective.orders,
    redactedValue,
    input.valuePresent,
    explicitlySetToDefault,
    source,
  )
  const shownJson = JSON.stringify(redactedValue ?? null)
  const redacted = isCredentialPath(input.path) || shownJson.includes("[redacted]")
  const constraints: ConfigConstraints = { ...input.constraints }
  const allowedValues = input.metadata.allowedValues ?? input.allowedValues ?? constraints.allowedValues
  if (allowedValues !== undefined) constraints.allowedValues = allowedValues
  const conditional = input.condition ?? { visible: true }
  const row: ConfigProperty = {
    path: input.path,
    label: input.label,
    group: input.group,
    groupLabel: GROUP_LABELS.get(input.group) ?? input.group,
    description: input.description,
    consequences: input.consequences,
    control: input.control,
    type: input.type,
    ...(allowedValues !== undefined ? { allowedValues } : {}),
    constraints,
    defaultValue: redactedDefault ?? null,
    hasDefault: input.hasDefault,
    value: redactedValue,
    valuePresent: input.valuePresent,
    source,
    explicitlyConfigured,
    explicitlySetToDefault,
    provenance,
    ...(overrideExplanation !== undefined ? { overrideExplanation } : {}),
    overridden: input.entries.length > 1 && provenance.some((entry) => !entry.isEffective),
    deprecated: input.metadata.deprecated === true,
    ...(input.metadata.deprecationNote !== undefined ? { deprecationNote: input.metadata.deprecationNote } : {}),
    examples: input.metadata.examples ?? [],
    conditional,
    workflow: { elements: input.metadata.workflow ?? [] },
    ...(input.adapter ? { adapter: input.adapter } : {}),
    ...(input.metadata.collection ? { collection: input.metadata.collection } : {}),
    dynamic: input.dynamic === true,
    ...(input.collectionPath ? { collectionPath: input.collectionPath } : {}),
    redacted,
    commandInfluencing: input.metadata.commandInfluencing === true,
    ...(input.itemProperties ? { itemProperties: input.itemProperties } : {}),
  }
  return row as ConfigProperty & { allowedValues?: unknown[] }
}

function row(input: RowSource): ConfigProperty {
  return makeRow(input)
}

function conditionFor(metadata: PresentationMetadata, config: Record<string, unknown>): { visible: boolean; reason?: string } {
  if (!metadata.conditional) return { visible: true }
  const visible = metadata.conditional.visible(config)
  return visible ? { visible: true } : { visible: false, reason: metadata.conditional.reason }
}

function staticRow(catalog: CatalogProperty, resolution: ConfigReadSuccess): ConfigProperty {
  const config = resolution.effective
  const path = catalog.path
  const value = propertyValue(resolution, path)
  const valuePresent = value !== undefined
  const source = resolution.sources[path] ?? sourceOf(resolution.sources, path)
  const entries = entriesFor(resolution.provenance, path)
  const itemProperties = itemPropertiesFor(path)
  return row({
    path,
    label: catalog.metadata.label,
    group: catalog.metadata.group,
    description: catalog.metadata.description,
    consequences: catalog.metadata.consequences,
    control: catalog.metadata.control,
    type: catalog.type,
    constraints: catalog.constraints,
    metadata: catalog.metadata,
    value,
    valuePresent,
    defaultValue: catalog.defaultValue,
    hasDefault: catalog.hasDefault,
    source,
    entries,
    sources: resolution.sources,
    substitutions: resolution.substitutions,
    condition: conditionFor(catalog.metadata, config),
    ...(itemProperties.length > 0 ? { itemProperties } : {}),
  })
}

function itemPropertiesFor(path: string): ConfigItemProperty[] {
  return staticSchemaPaths()
    .filter((candidate) => candidate.startsWith(`${path}[].`))
    .map((candidate) => {
      const entry = catalogEntry(candidate)
      const node = schemaNode(candidate)
      return {
        path: candidate,
        label: entry?.metadata.label ?? candidate,
        description: entry?.metadata.description ?? node?.description ?? "",
        type: entry?.type ?? "any",
        constraints: entry?.constraints ?? {},
      }
    })
    .filter((item) => item.label.length > 0)
}

function dynamicRow(input: {
  path: string
  metadata: PresentationMetadata
  type: string
  constraints: ConfigConstraints
  value: unknown
  defaultValue: unknown
  hasDefault: boolean
  source: string
  entries: ConfigProvenanceEntry[]
  substitutions: string[]
  config: Record<string, unknown>
  adapter?: { port: string; adapter: string | null; known: boolean }
  collectionPath: string
  allowedValues?: unknown[]
}): ConfigProperty {
  const valuePresent = input.value !== undefined
  return row({
    path: input.path,
    label: input.metadata.label,
    group: input.metadata.group,
    description: input.metadata.description,
    consequences: input.metadata.consequences,
    control: input.metadata.control,
    type: input.type,
    constraints: input.constraints,
    metadata: input.metadata,
    value: input.value,
    valuePresent,
    defaultValue: input.defaultValue,
    hasDefault: input.hasDefault,
    source: input.source,
    entries: input.entries,
    substitutions: input.substitutions,
    condition: input.metadata.conditional ? conditionFor(input.metadata, input.config) : { visible: true },
    adapter: input.adapter,
    dynamic: true,
    collectionPath: input.collectionPath,
    ...(input.allowedValues !== undefined ? { allowedValues: input.allowedValues } : {}),
  })
}

function humanize(key: string): string {
  const words = key.replace(/[._-]+/g, " ").trim()
  return words.length === 0 ? key : `${words.charAt(0).toUpperCase()}${words.slice(1)}`
}

function genericType(value: unknown): string {
  if (Array.isArray(value)) {
    const item = value[0]
    return item === undefined ? "array" : `array<${typeof item}>`
  }
  if (isPlainObject(value)) return "object"
  if (value === null || value === undefined) return "any"
  return typeof value
}

function adapterFieldType(field: AdapterFieldMetadata): string {
  switch (field.control) {
    case "number": return "number"
    case "boolean": return "boolean"
    case "select": return "enum"
    case "multi-select": return "array<enum>"
    case "list": return "array<string>"
    case "map":
    case "object":
    case "json": return "object"
    case "duration": return "string"
    default: return "string"
  }
}

function mapEntryRow(
  resolution: ConfigReadSuccess,
  collectionPath: string,
  key: string,
  value: unknown,
  defaults: Record<string, unknown>,
): ConfigProperty {
  const base = catalogEntry(collectionPath)
  const metadata = base?.metadata ?? {
    label: humanize(key),
    group: "adapters",
    description: `Configured entry ${key} of ${collectionPath}.`,
    consequences: `Changes ${collectionPath}.`,
    control: "json" as const,
  }
  const dynamicPath = `${collectionPath}.${key}`
  const entries = entriesFor(resolution.provenance, dynamicPath)
  const source = resolution.sources[dynamicPath] ?? sourceOf(resolution.sources, dynamicPath)
  const defaultValue = defaults[key]
  return dynamicRow({
    path: dynamicPath,
    metadata: { ...metadata, label: `${humanize(key)}`, description: metadata.description, consequences: metadata.consequences },
    type: genericType(value),
    constraints: {},
    value,
    defaultValue,
    hasDefault: defaultValue !== undefined,
    source,
    entries,
    substitutions: resolution.substitutions,
    config: resolution.effective,
    collectionPath,
  })
}

type AdapterPortName = "tracker" | "forge" | "ci" | "release"

function adapterOf(resolution: ConfigReadSuccess, port: AdapterPortName): string | undefined {
  const portConfig = propertyValue(resolution, port)
  if (isPlainObject(portConfig) && typeof portConfig.adapter === "string") return portConfig.adapter
  if (port === "tracker") return undefined
  return "none"
}

function adapterGroup(port: AdapterPortName): string {
  switch (port) {
    case "tracker": return "tracker"
    case "ci": return "ci"
    case "forge": return "forge"
    case "release": return "release"
  }
}

function allowedConstraint(allowed: unknown[] | undefined): ConfigConstraints {
  return allowed === undefined ? {} : { allowedValues: allowed }
}

function adapterFieldOptionRow(
  resolution: ConfigReadSuccess,
  port: AdapterPortName,
  adapter: string,
  field: ReturnType<typeof adapterOptionFields>[number],
  options: Record<string, unknown>,
  defaults: Record<string, unknown>,
): ConfigProperty {
  const group = adapterGroup(port)
  const dynamicPath = `${port}.options.${field.key}`
  const hasDefault = field.defaultValue !== undefined || defaults[field.key] !== undefined
  return dynamicRow({
    path: dynamicPath,
    metadata: { ...field, group },
    type: adapterFieldType(field),
    constraints: allowedConstraint(field.allowedValues),
    value: options[field.key],
    defaultValue: hasDefault ? (field.defaultValue ?? defaults[field.key]) : undefined,
    hasDefault,
    source: resolution.sources[dynamicPath] ?? sourceOf(resolution.sources, dynamicPath),
    entries: entriesFor(resolution.provenance, dynamicPath),
    substitutions: resolution.substitutions,
    config: resolution.effective,
    adapter: { port, adapter, known: true },
    collectionPath: `${port}.options`,
    ...(field.allowedValues === undefined ? {} : { allowedValues: field.allowedValues }),
  })
}

function customAdapterOptionRow(
  resolution: ConfigReadSuccess,
  port: AdapterPortName,
  adapter: string,
  key: string,
  value: unknown,
  defaults: Record<string, unknown>,
): ConfigProperty {
  const group = adapterGroup(port)
  const dynamicPath = `${port}.options.${key}`
  const metadata = adapterOptionMetadata(port, adapter, key)
  const fallback: PresentationMetadata = metadata ?? {
    label: humanize(key),
    group,
    description: `Configured option "${key}" of the ${adapter} ${port} adapter; custom adapter options are shown from the configured values.`,
    consequences: `Changes how the ${adapter} ${port} adapter behaves. Custom keys have no schema metadata.`,
    control: "json",
  }
  const defaultValue = metadata?.defaultValue ?? defaults[key]
  return dynamicRow({
    path: dynamicPath,
    metadata: fallback,
    type: metadata ? adapterFieldType(metadata) : genericType(value),
    constraints: allowedConstraint(metadata?.allowedValues),
    value,
    defaultValue,
    hasDefault: defaultValue !== undefined,
    source: resolution.sources[dynamicPath] ?? sourceOf(resolution.sources, dynamicPath),
    entries: entriesFor(resolution.provenance, dynamicPath),
    substitutions: resolution.substitutions,
    config: resolution.effective,
    adapter: { port, adapter, known: metadata !== undefined },
    collectionPath: `${port}.options`,
    ...(metadata?.allowedValues === undefined ? {} : { allowedValues: metadata.allowedValues }),
  })
}

function adapterOptionRows(resolution: ConfigReadSuccess, port: AdapterPortName): ConfigProperty[] {
  const adapter = adapterOf(resolution, port)
  if (!adapter) return []
  const options = directMap(resolution, `${port}.options`)
  const defaults = defaultMap(resolution.defaults, `${port}.options`)
  const fields = adapterOptionFields(port, adapter)
  const knownKeys = new Set(fields.map((field) => field.key))
  const rows = fields.map((field) => adapterFieldOptionRow(resolution, port, adapter, field, options, defaults))
  for (const [key, value] of Object.entries(options)) {
    if (knownKeys.has(key)) continue
    rows.push(customAdapterOptionRow(resolution, port, adapter, key, value, defaults))
  }
  return rows
}

function checkRows(resolution: ConfigReadSuccess): ConfigProperty[] {
  const checks = propertyValue(resolution, "checks")
  if (!Array.isArray(checks)) return []
  const base = catalogEntry("checks")
  if (!base) return []
  const entries = entriesFor(resolution.provenance, "checks")
  return checks.filter((check): check is Record<string, unknown> => isPlainObject(check) && typeof check.id === "string").map((check) => {
    const id = String(check.id)
    const pathName = `checks.${id}`
    const source = resolution.checkSources[id] ?? resolution.sources[pathName] ?? resolution.sources.checks ?? sourceOf(resolution.sources, "checks")
    const checkEntries = entries.map((entry) => ({
      ...entry,
      path: pathName,
      ...(Array.isArray(entry.value) ? { value: entry.value.find((item) => isPlainObject(item) && item.id === id) ?? null } : {}),
    }))
    return dynamicRow({
      path: pathName,
      metadata: {
        ...base.metadata,
        label: `Check "${id}"`,
        description: `Configured repository check "${id}": ${redactSubstitutions(String(check.run ?? ""), resolution.substitutions)}.`,
        consequences: "This check runs during local verification and may block merging.",
      },
      type: "object",
      constraints: base.constraints,
      value: check,
      defaultValue: undefined,
      hasDefault: false,
      source,
      entries: checkEntries,
      substitutions: resolution.substitutions,
      config: resolution.effective,
      collectionPath: "checks",
    })
  })
}

/** Dynamic entries of the map collections, read from the effective configuration. */
function dynamicCollectionRows(resolution: ConfigReadSuccess): ConfigProperty[] {
  const rows: ConfigProperty[] = []
  for (const collectionPath of ["plan.templates", "repos.discovery.aliases", "release.params", "limits"]) {
    const map = directMap(resolution, collectionPath)
    const defaults = defaultMap(resolution.defaults, collectionPath)
    for (const [key, value] of Object.entries(map)) {
      rows.push(mapEntryRow(resolution, collectionPath, key, value, defaults))
    }
  }
  rows.push(...adapterOptionRows(resolution, "tracker"))
  rows.push(...adapterOptionRows(resolution, "forge"))
  rows.push(...adapterOptionRows(resolution, "ci"))
  rows.push(...adapterOptionRows(resolution, "release"))
  rows.push(...checkRows(resolution))
  return rows
}

/** Builds the flat grouped property inventory for a read resolution. */
export function buildConfigProperties(resolution: ConfigReadSuccess): ConfigProperty[] {
  const rows: ConfigProperty[] = []
  for (const catalogPath of staticCatalogPaths()) {
    const entry = catalogEntry(catalogPath)
    if (!entry) continue
    rows.push(staticRow(entry, resolution))
  }
  rows.push(...dynamicCollectionRows(resolution))
  const seen = new Set<string>()
  return rows
    .filter((item) => {
      const key = `${item.path}|${item.dynamic ? "dynamic" : "static"}|${item.adapter?.adapter ?? ""}`
      if (seen.has(key)) return false
      seen.add(key)
      return true
    })
    .sort((left, right) => {
      const groupDiff = (GROUP_ORDER.get(left.group) ?? 99) - (GROUP_ORDER.get(right.group) ?? 99)
      if (groupDiff !== 0) return groupDiff
      return left.path.localeCompare(right.path)
    })
}

export type ConfigReadOutcome =
  | { kind: "response"; response: ConfigResponse }
  | { kind: "invalid"; issues: ConfigIssue[] }
  | { kind: "unknown-project" }
  | { kind: "project-unavailable" }
  | { kind: "unsafe-repository"; message: string }
  | { kind: "unknown-repository" }

export interface ConfigReadServiceOptions {
  readonly registryPath: string
  readonly env?: Record<string, string | undefined>
  readonly home?: string
  readonly userConfigPath?: string
}

interface ProjectEntryLike {
  id: string
  name: string
  path: string
  kind: "single" | "hub"
}

function responseFrom(input: {
  status: ConfigResponse["status"]
  context: ConfigContext
  resolution: ConfigReadSuccess
  guidance?: string
  revisions: ConfigRevisions
}): ConfigResponse {
  return {
    status: input.status,
    context: input.context,
    tabs: CONFIG_TABS.map((tab) => ({ ...tab, layers: [...tab.layers] })),
    layers: input.resolution.layers.map((layer) => ({ ...layer })),
    properties: buildConfigProperties(input.resolution),
    warnings: [...input.resolution.warnings],
    ...(input.guidance ? { guidance: input.guidance } : {}),
    revisions: input.revisions,
  }
}

function singleRepository(projectDir: string, discovery: DiscoveryConfig): ResolvedRepository {
  const hits = discoverRepositories(projectDir, discovery)
  const root = hits.find((hit) => hit.root === true || path.resolve(hit.path) === path.resolve(projectDir))
  if (root) return { name: root.name, path: root.path, names: root.names }
  const name = path.basename(path.resolve(projectDir)) || "repository"
  return { name, path: path.resolve(projectDir), names: [name] }
}

function discoveryOf(resolution: ConfigReadSuccess | undefined): DiscoveryConfig {
  const repos = resolution ? propertyValue({ effective: resolution.effective }, "repos") : undefined
  const discovery = isPlainObject(repos) ? repos.discovery : undefined
  return isPlainObject(discovery) ? discovery as DiscoveryConfig : {}
}

/**
 * Read-only configuration service for the embedded UI and shared callers: resolves a registry project
 * and optional repository selector server-side, reads layered provenance and builds the DTO.
 */
export class ConfigReadService {
  private readonly store: ProjectsRegistryStore
  private readonly env: Record<string, string | undefined>
  private readonly home?: string
  private readonly userConfigPath?: string

  constructor(options: ConfigReadServiceOptions) {
    this.store = new ProjectsRegistryStore({ filePath: options.registryPath })
    this.env = options.env ?? process.env
    this.home = options.home
    this.userConfigPath = options.userConfigPath
  }

  async read(projectId: string, selector?: string): Promise<ConfigReadOutcome> {
    const registry = await this.store.read()
    const project = registry.projects.find((entry) => entry.id === projectId) as ProjectEntryLike | undefined
    if (!project) return { kind: "unknown-project" }
    if (!this.usableDirectory(project.path)) return { kind: "project-unavailable" }
    if (selector !== undefined && selector !== "" && !safeRepositorySelector(selector)) {
      return { kind: "unsafe-repository", message: "Invalid repository selector. Use a repository name, never a path." }
    }
    const base: ConfigReadInput = {
      projectDir: project.path,
      env: this.env,
      userConfigPath: this.userConfigPath ?? defaultUserConfigPath(this.env, this.home),
    }
    if (project.kind === "single") return this.readSingle(project, base, selector)
    return this.readHub(project, base, selector)
  }

  private readSingle(project: ProjectEntryLike, base: ConfigReadInput, selector?: string): ConfigReadOutcome {
    const preliminary = readConfigProvenance(base)
    if (preliminary.kind === "invalid") return { kind: "invalid", issues: preliminary.issues }
    const discovery = discoveryOf(preliminary)
    const repository = singleRepository(project.path, discovery)
    if (selector !== undefined && selector !== "") {
      const chosen = resolveRepositorySelector([{ name: repository.name, names: repository.names, path: repository.path }], selector, discovery.aliases)
      if (!chosen) return { kind: "unknown-repository" }
    }
    const resolution = readConfigProvenance({ ...base, repoDir: project.path })
    if (resolution.kind === "invalid") return { kind: "invalid", issues: resolution.issues }
    const context: ConfigContext = {
      kind: "single",
      repository: { name: repository.name, selected: true },
      repositories: [{ name: repository.name }],
      repositoryPending: false,
    }
    return {
      kind: "response",
      response: responseFrom({
        status: resolution.kind === "unconfigured" ? "unconfigured" : "ok",
        context,
        resolution,
        revisions: revisionsFor(writableFilePaths(project.path, project.path)),
        ...(resolution.kind === "unconfigured" ? { guidance: unconfiguredGuidance() } : {}),
      }),
    }
  }

  private readHub(project: ProjectEntryLike, base: ConfigReadInput, selector?: string): ConfigReadOutcome {
    const preliminary = readConfigProvenance(base)
    if (preliminary.kind === "invalid") return { kind: "invalid", issues: preliminary.issues }
    const discovery = discoveryOf(preliminary)
    const targets = repositoryTargets(project.path, "hub", discovery)
    const discovered = discoverRepositories(project.path, discovery)
    const repositories = targets.filter((target) => target.kind === "child").map((target) => ({ name: target.name })).sort((left, right) => left.name.localeCompare(right.name))
    if (!selector) {
      const context: ConfigContext = {
        kind: "hub",
        repository: null,
        repositories,
        repositoryPending: true,
        repositoryPrompt: "Select a repository to inspect its configuration and repository-scoped layers. dev-rover never guesses a repository in a hub.",
      }
      return {
        kind: "response",
        response: responseFrom({
          status: preliminary.kind === "unconfigured" ? "unconfigured" : "repository-pending",
          context,
          resolution: preliminary,
          revisions: revisionsFor(writableFilePaths(project.path)),
          ...(preliminary.kind === "unconfigured" ? { guidance: unconfiguredGuidance() } : {}),
        }),
      }
    }
    const selectedTarget = resolveRepositoryTarget(targets, selector, discovery.aliases)
    const resolved: ResolvedRepository | undefined = selectedTarget
      ? { name: selectedTarget.name, path: selectedTarget.path, names: selectedTarget.names }
      : resolvedHubRepository(discovered, selector, discovery)
    if (!resolved) return { kind: "unknown-repository" }
    const isRoot = selectedTarget?.kind === "root" || resolved.path === path.resolve(project.path)
    const resolution = readConfigProvenance({
      ...base,
      repoDir: resolved.path,
      ...(isRoot ? {} : { repoName: resolved.name }),
    })
    if (resolution.kind === "invalid") return { kind: "invalid", issues: resolution.issues }
    const context: ConfigContext = {
      kind: "hub",
      repository: { name: resolved.name, selected: true },
      repositories,
      repositoryPending: false,
    }
    return {
      kind: "response",
      response: responseFrom({
        status: resolution.kind === "unconfigured" ? "unconfigured" : "ok",
        context,
        resolution,
        revisions: revisionsFor(writableFilePaths(project.path, resolved.path, isRoot ? undefined : resolved.name)),
        ...(resolution.kind === "unconfigured" ? { guidance: unconfiguredGuidance() } : {}),
      }),
    }
  }

  private usableDirectory(dir: string): boolean {
    try {
      return existsSync(dir) && statSync(dir).isDirectory()
    } catch {
      return false
    }
  }
}

function resolvedHubRepository(discovered: ReturnType<typeof discoverRepositories>, selector: string, discovery: DiscoveryConfig): ResolvedRepository | undefined {
  if (!SAFE_REPOSITORY_NAME.test(selector)) return undefined
  return resolveRepositorySelector(discovered, selector, discovery.aliases)
}

export function unconfiguredGuidance(): string {
  return "This project has no .dev-rover/config.jsonc yet. The inventory below shows the built-in defaults; create the initial configuration here or run /dev-rover setup to create the project configuration."
}
