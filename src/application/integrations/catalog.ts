import { existsSync, readdirSync, readFileSync, statSync } from "node:fs"
import path from "node:path"
import { parse } from "jsonc-parser"
import presetSchema from "../../../schema/preset.schema.json" with { type: "json" }
import { GITHUB_ISSUES_TOOLS } from "../../adapters/github-issues.ts"
import {
  BUILT_IN,
  AdapterError,
  bundledPresetsDir,
  readRawPresetFile,
  resolvePresetLocation,
  type Port,
  type Preset,
  type ResolvedAdapter,
} from "../../adapters/registry.ts"
import { isCredentialPath, redactConfiguredValue, redactSensitiveText } from "../../config/redact.ts"
import type {
  IntegrationAdapter,
  IntegrationCatalog,
  IntegrationCatalogProblem,
  IntegrationCondition,
  IntegrationField,
  IntegrationFieldConstraints,
  IntegrationPort,
  IntegrationPortView,
} from "../../ui/contracts/integrations.ts"
import { BUNDLED_PRESET_METADATA, BUILT_IN_METADATA, PORT_PRESENTATION, commandInfluencingOption, humanizeOptionKey, type CuratedAdapter, type CuratedField } from "./metadata.ts"
import { adapterRequirements } from "./requirements.ts"

interface PresetOrigin {
  readonly kind: "custom" | "bundled"
  readonly sourceLabel: string
}

interface DiscoveredPreset {
  readonly port: IntegrationPort
  readonly name: string
  readonly origin: PresetOrigin
  readonly preset: Preset
}

interface ScanLocation {
  readonly label: string
  readonly root: string
  readonly bundled: boolean
  readonly optional: boolean
}

const PORTS: readonly IntegrationPort[] = ["tracker", "forge", "ci", "release"]
const SAFE_SOURCE = /^[A-Za-z0-9._/-]+$/
const PRESET_OPTION_SCHEMA = presetSchema.properties.options.properties as Record<string, { type?: string; minimum?: number; description?: string }>

function isPort(value: unknown): value is Port {
  return typeof value === "string" && (PORTS as readonly string[]).includes(value)
}

function isDirectory(target: string): boolean {
  try {
    return statSync(target).isDirectory()
  } catch {
    return false
  }
}

function relativeLabel(projectDir: string, file: string): string {
  const relative = path.relative(projectDir, file)
  if (!relative.startsWith("..") && !path.isAbsolute(relative)) return relative.split(path.sep).join("/")
  return path.basename(file)
}

function safeEntryLabel(entry: string): string {
  if (!SAFE_SOURCE.test(entry)) return "configured adapters location"
  return entry.replaceAll("\\", "/").replace(/^\.\//, "").replace(/\/$/, "")
}

function missingLocationMessage(entry: string, pathLike: boolean): string {
  if (pathLike) return `Adapter preset location "${entry}" does not exist or is not a directory.`
  return `Adapter preset package "${entry}" has no presets folder.`
}

function configuredLocation(projectDir: string, entry: string, problems: IntegrationCatalogProblem[]): ScanLocation | undefined {
  if (typeof entry !== "string" || entry.trim().length === 0) {
    problems.push({ location: "adapters", message: "An entry in the configured adapters list is empty or not a string." })
    return undefined
  }
  const pathLike = entry.startsWith(".") || path.isAbsolute(entry)
  let root: string
  try {
    root = resolvePresetLocation(projectDir, entry)
  } catch (error) {
    const message = error instanceof AdapterError && !pathLike
      ? `Adapter preset package "${entry}" is not installed.`
      : `Adapter preset location "${entry}" is not usable.`
    problems.push({ location: entry, message: redactSensitiveText(message) })
    return undefined
  }
  if (!isDirectory(root)) {
    problems.push({ location: entry, message: missingLocationMessage(entry, pathLike) })
    return undefined
  }
  return { label: pathLike ? safeEntryLabel(entry) : `${entry}/presets`, root, bundled: false, optional: false }
}

/** Every preset location in resolution order, with a problem for each unusable configured entry. */
function scanLocations(projectDir: string, packages: readonly string[], problems: IntegrationCatalogProblem[]): ScanLocation[] {
  const locations: ScanLocation[] = [{
    label: ".dev-rover/adapters",
    root: path.join(projectDir, ".dev-rover", "adapters"),
    bundled: false,
    optional: true,
  }]
  for (const entry of packages) {
    const location = configuredLocation(projectDir, entry, problems)
    if (location) locations.push(location)
  }
  locations.push({ label: "bundled", root: bundledPresetsDir(), bundled: true, optional: false })
  return locations
}

function readPresetHeader(file: string): Preset {
  const text = readFileSync(file, "utf8")
  const raw = parse(text, [], { allowTrailingComma: true, disallowComments: false }) as unknown
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    throw new AdapterError("preset: the file must contain a JSON object")
  }
  const port = (raw as { port?: unknown }).port
  if (!isPort(port)) throw new AdapterError('preset: "port" must be one of tracker, forge, ci, release')
  return readRawPresetFile(file, port, path.basename(path.dirname(file)))
}

function readPresetAt(file: string, label: string, problems: IntegrationCatalogProblem[]): { name: string; preset: Preset } | undefined {
  const name = path.basename(path.dirname(file))
  try {
    return { name, preset: readPresetHeader(file) }
  } catch (error) {
    const detail = error instanceof Error ? error.message.replaceAll(file, label) : String(error)
    problems.push({ location: label, message: redactSensitiveText(`Preset "${name}" is unusable: ${detail}`) })
    return undefined
  }
}

function safeSourceLabel(location: ScanLocation, name: string): string {
  return `${location.label.replace(/\/$/, "")}/${name}/preset.jsonc`
}

function scanLocation(location: ScanLocation, projectDir: string, problems: IntegrationCatalogProblem[]): DiscoveredPreset[] {
  if (!existsSync(location.root)) {
    if (!location.optional) problems.push({ location: location.label, message: `Adapter preset location "${location.label}" does not exist.` })
    return []
  }
  if (!isDirectory(location.root)) {
    problems.push({ location: location.label, message: `Adapter preset location "${location.label}" is not a directory.` })
    return []
  }
  const names = readdirSync(location.root, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort((left, right) => left.localeCompare(right))
  const found: DiscoveredPreset[] = []
  for (const name of names) {
    const file = path.join(location.root, name, "preset.jsonc")
    if (!existsSync(file)) continue
    const label = location.bundled ? `bundled/${name}/preset.jsonc` : relativeLabel(projectDir, file)
    const parsed = readPresetAt(file, label, problems)
    if (!parsed) continue
    found.push({
      name: parsed.name,
      port: parsed.preset.port as IntegrationPort,
      preset: parsed.preset,
      origin: location.bundled
        ? { kind: "bundled", sourceLabel: "bundled" }
        : { kind: "custom", sourceLabel: safeSourceLabel(location, parsed.name) },
    })
  }
  return found
}

function discoverPresets(projectDir: string, packages: readonly string[], problems: IntegrationCatalogProblem[]): DiscoveredPreset[] {
  const seen = new Set<string>()
  const presets: DiscoveredPreset[] = []
  for (const location of scanLocations(projectDir, packages, problems)) {
    for (const found of scanLocation(location, projectDir, problems)) {
      if (seen.has(found.name)) continue
      seen.add(found.name)
      presets.push(found)
    }
  }
  return presets
}

function schemaConstraints(key: string): IntegrationFieldConstraints {
  const schema = PRESET_OPTION_SCHEMA[key]
  return schema && typeof schema.minimum === "number" ? { min: schema.minimum } : {}
}

function inferControl(value: unknown, schemaType: string | undefined): Pick<IntegrationField, "control" | "type"> {
  if (schemaType === "object") return { control: "json", type: "object" }
  if (schemaType === "number") return { control: "number", type: "number" }
  if (schemaType === "string") return { control: "text", type: "string" }
  if (Array.isArray(value)) return { control: "list", type: "array" }
  if (typeof value === "number") return { control: "number", type: "number" }
  if (typeof value === "boolean") return { control: "boolean", type: "boolean" }
  if (typeof value === "object" && value !== null) return { control: "json", type: "object" }
  return { control: "text", type: "string" }
}

function fieldFromCurated(curated: CuratedField, presetValue: unknown, hasPresetKey: boolean): IntegrationField {
  const credential = isCredentialPath(`options.${curated.key}`)
  const sensitive = credential || commandInfluencingOption(curated.key)
  const required = (hasPresetKey && presetValue === null) || curated.required === true
  const rawDefault = hasPresetKey && presetValue !== null && presetValue !== undefined ? presetValue : curated.defaultValue
  const defaultValue = rawDefault === undefined ? undefined : redactConfiguredValue(rawDefault, `options.${curated.key}`, [])
  const constraints: IntegrationFieldConstraints = {
    ...(curated.constraints ?? {}),
    ...(required ? { required: true } : {}),
  }
  return {
    path: `options.${curated.key}`,
    key: curated.key,
    label: redactSensitiveText(curated.label),
    help: redactSensitiveText(curated.help),
    control: curated.control,
    type: curated.type,
    constraints,
    required,
    hasDefault: defaultValue !== undefined,
    ...(defaultValue !== undefined ? { defaultValue } : {}),
    credential,
    sensitive,
    ...(curated.conditional ? { conditional: curated.conditional } : {}),
    ...(curated.examples ? { examples: curated.examples.map((example) => redactSensitiveText(example)) } : {}),
  }
}

function inferField(key: string, value: unknown): IntegrationField {
  const schema = PRESET_OPTION_SCHEMA[key]
  const inferred = inferControl(value, schema?.type)
  const credential = isCredentialPath(`options.${key}`)
  const sensitive = credential || commandInfluencingOption(key)
  const required = value === null
  const hasDefault = value !== null && value !== undefined
  const defaultValue = hasDefault ? redactConfiguredValue(value, `options.${key}`, []) : undefined
  return {
    path: `options.${key}`,
    key,
    label: humanizeOptionKey(key),
    help: schema?.description ?? `Option "${key}" of this preset.`,
    control: inferred.control,
    type: inferred.type,
    constraints: { ...schemaConstraints(key), ...(required ? { required: true } : {}) },
    required,
    hasDefault,
    ...(defaultValue !== undefined ? { defaultValue } : {}),
    credential,
    sensitive,
  }
}

function adapterTestFor(port: IntegrationPort, base: string, curated: CuratedAdapter | undefined) {
  if (curated) return curated.test
  if (base === "mcp") {
    return {
      kind: "mcp" as const,
      supportsWorkItemId: false,
      summary: "Checks through discovery that the MCP server is configured, connected and offers the required tools.",
    }
  }
  if (port === "release" && base === "skill") {
    return {
      kind: "release-skill" as const,
      supportsWorkItemId: false,
      summary: "Checks through discovery that the configured release skill is installed.",
    }
  }
  return {
    kind: "none" as const,
    supportsWorkItemId: false,
    summary: "Validates adapter resolution and options only; custom presets never execute commands or modules during tests.",
  }
}

function presetFields(preset: Preset, curated: CuratedAdapter | undefined, bundled: boolean): IntegrationField[] {
  const options = preset.options ?? {}
  if (!bundled || !curated) return Object.keys(options).map((key) => inferField(key, options[key]))
  const curatedKeys = new Set(curated.fields.map((field) => field.key))
  const fields = curated.fields.map((field) => fieldFromCurated(field, options[field.key], Object.hasOwn(options, field.key)))
  for (const key of Object.keys(options)) {
    if (!curatedKeys.has(key)) fields.push(inferField(key, options[key]))
  }
  return fields
}

function mcpRequirementsFor(port: IntegrationPort, name: string, base: string, preset: Preset, bundled: boolean): IntegrationAdapter["mcp"] | undefined {
  const options = preset.options ?? {}
  const bundledGithubIssues = bundled && port === "tracker" && name === "github-issues" && base === "script"
  if (base !== "mcp" && !bundledGithubIssues) return undefined
  const server = typeof options.server === "string" && options.server.length > 0 ? options.server : undefined
  const resolved: ResolvedAdapter = { name, base, options, source: "built-in" }
  const requiredTools = bundledGithubIssues ? [...GITHUB_ISSUES_TOOLS] : adapterRequirements(port, resolved).requiredTools
  return {
    serverField: "server",
    requiredTools,
    ...(server !== undefined ? { serverDefault: server } : {}),
  }
}

function adapterFromPreset(found: DiscoveredPreset): IntegrationAdapter {
  const { port, name, preset, origin } = found
  const bundled = origin.kind === "bundled"
  const curated = bundled ? BUNDLED_PRESET_METADATA[`${port}:${name}`] : undefined
  const description = redactSensitiveText(preset.description ?? curated?.description ?? `Custom ${port} preset "${name}".`)
  const mcp = mcpRequirementsFor(port, name, preset.extends, preset, bundled)
  return {
    name,
    label: curated?.label ?? humanizeOptionKey(name),
    description,
    kind: "preset",
    base: preset.extends,
    source: bundled ? "bundled" : "custom",
    sourceLabel: origin.sourceLabel,
    fields: presetFields(preset, curated, bundled),
    ...(mcp ? { mcp } : {}),
    test: adapterTestFor(port, preset.extends, curated),
  }
}

function builtInAdapter(port: IntegrationPort, name: string): IntegrationAdapter {
  const curated = BUILT_IN_METADATA[`${port}:${name}`]
  if (!curated) {
    return {
      name,
      label: humanizeOptionKey(name),
      description: `Built-in ${port} adapter "${name}".`,
      kind: "built-in",
      base: name,
      source: "built-in",
      sourceLabel: "built-in",
      fields: [],
      test: { kind: "none", supportsWorkItemId: false, summary: "Validates adapter resolution and options only; no safe live test is available." },
    }
  }
  const fields = curated.fields.map((field) => fieldFromCurated(field, undefined, false))
  const mcp = name === "mcp" ? { serverField: "server" as const, requiredTools: [] } : undefined
  return {
    name,
    label: curated.label,
    description: redactSensitiveText(curated.description),
    kind: "built-in",
    base: name,
    source: "built-in",
    sourceLabel: "built-in",
    fields,
    ...(mcp ? { mcp } : {}),
    test: curated.test,
  }
}

/**
 * Builds the shared integration catalog for one project: every built-in adapter and every preset from
 * `.dev-rover/adapters/`, each configured `adapters` location and the bundled presets, with curated
 * metadata for bundled keys and inferred fields for custom presets.
 */
export function buildIntegrationCatalog(projectDir: string, packages: readonly string[]): IntegrationCatalog {
  const problems: IntegrationCatalogProblem[] = []
  const presets = discoverPresets(projectDir, packages, problems)
  const ports: IntegrationPortView[] = PORTS.map((port) => {
    const adapters = BUILT_IN[port].map((name) => builtInAdapter(port, name))
    for (const found of presets) if (found.port === port) adapters.push(adapterFromPreset(found))
    return { port, label: PORT_PRESENTATION[port].label, description: PORT_PRESENTATION[port].description, adapters }
  })
  return { ports, problems }
}

/** Reads the configured `adapters` list even when another part of the configuration is invalid. */
export function configuredAdapterPackages(projectDir: string): string[] {
  try {
    const raw = parse(readFileSync(path.join(projectDir, ".dev-rover", "config.jsonc"), "utf8"), [], {
      allowTrailingComma: true,
      disallowComments: false,
    }) as unknown
    if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return []
    const adapters = (raw as { adapters?: unknown }).adapters
    return Array.isArray(adapters) ? adapters.filter((entry): entry is string => typeof entry === "string") : []
  } catch {
    return []
  }
}

/** Evaluates a declarative field visibility condition against draft option values. */
export function integrationConditionVisible(condition: IntegrationCondition | undefined, options: Record<string, unknown>): boolean {
  if (!condition) return true
  const value = options[condition.key]
  const empty = value === undefined || value === null || (typeof value === "string" && value.trim() === "") || (Array.isArray(value) && value.length === 0)
  switch (condition.operator) {
    case "present": return !empty
    case "absent": return empty
    case "equals": return JSON.stringify(value) === JSON.stringify(condition.value)
  }
}
