import type {
  ConfigProperty,
  ConfigPropertyEdit,
  DiscoverySnapshot,
  IntegrationAdapter,
  IntegrationCondition,
  IntegrationField,
  IntegrationPort,
  IntegrationPortView,
} from "../../../../src/ui/contracts/index.ts"

export const REDACTED = "[redacted]"

/** Evaluates a declarative field visibility condition from catalog metadata against draft option values. */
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

export type IntegrationBadgeState =
  | "ready"
  | "needs-setup"
  | "mcp-unavailable"
  | "missing-tools"
  | "auth-needed"
  | "not-configured"
  | "unknown"

export interface IntegrationBadge {
  readonly state: IntegrationBadgeState
  readonly label: string
  readonly className: "ok" | "warn" | "error" | "unknown" | "muted"
  readonly guidance?: string
}

const BADGE: Record<IntegrationBadgeState, Omit<IntegrationBadge, "guidance">> = {
  ready: { state: "ready", label: "Ready", className: "ok" },
  "needs-setup": { state: "needs-setup", label: "Needs setup", className: "warn" },
  "mcp-unavailable": { state: "mcp-unavailable", label: "MCP unavailable", className: "error" },
  "missing-tools": { state: "missing-tools", label: "Missing tools", className: "error" },
  "auth-needed": { state: "auth-needed", label: "Auth needed", className: "warn" },
  "not-configured": { state: "not-configured", label: "Not configured", className: "muted" },
  unknown: { state: "unknown", label: "Unknown/unsupported", className: "unknown" },
}

function badge(state: IntegrationBadgeState, guidance?: string): IntegrationBadge {
  return { ...BADGE[state], ...(guidance ? { guidance } : {}) }
}

export function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

export function isEmptyOptionValue(value: unknown): boolean {
  return value === undefined || value === null
    || (typeof value === "string" && value.trim() === "")
    || (Array.isArray(value) && value.length === 0)
}

function cloneJson<T>(value: T): T {
  return value === undefined ? value : JSON.parse(JSON.stringify(value)) as T
}

type JsonEditValue = Extract<ConfigPropertyEdit, { kind: "set" }>["value"]

/** Builds a project-layer set edit with the JSON value type the transport contract expects. */
export function setEdit(path: string, value: unknown): ConfigPropertyEdit {
  return { kind: "set", layer: "project", path, value: value as JsonEditValue }
}

function isIndexSegment(segment: string): boolean {
  return /^(0|[1-9]\d*)$/.test(segment)
}

function setAtPath(root: unknown, segments: readonly string[], value: unknown): unknown {
  if (segments.length === 0) return cloneJson(value)
  const [head, ...rest] = segments
  if (Array.isArray(root)) {
    if (!isIndexSegment(head!)) return root
    const copy = [...root]
    const index = Number(head)
    copy[index] = rest.length === 0 ? cloneJson(value) : setAtPath(copy[index], rest, value)
    return copy
  }
  const base: Record<string, unknown> = isPlainRecord(root) ? { ...root } : {}
  base[head!] = rest.length === 0 ? cloneJson(value) : setAtPath(base[head!], rest, value)
  return base
}

function deleteAtPath(root: unknown, segments: readonly string[]): unknown {
  if (segments.length === 0) return root
  const [head, ...rest] = segments
  if (Array.isArray(root)) {
    if (!isIndexSegment(head!)) return root
    const copy = [...root]
    const index = Number(head)
    if (rest.length === 0) copy.splice(index, 1)
    else copy[index] = deleteAtPath(copy[index], rest)
    return copy
  }
  if (!isPlainRecord(root)) return root
  const copy = { ...root }
  if (rest.length === 0) delete copy[head!]
  else if (Object.hasOwn(copy, head!)) copy[head!] = deleteAtPath(copy[head!], rest)
  return copy
}

function applyNestedOptionEdit(result: Record<string, unknown>, segments: readonly string[], edit: ConfigPropertyEdit): void {
  const updated = edit.kind === "set" ? setAtPath(result, segments, edit.value) : deleteAtPath(result, segments)
  if (!isPlainRecord(updated)) return
  clearOptions(result)
  Object.assign(result, updated)
}

function clearOptions(result: Record<string, unknown>): void {
  for (const key of Object.keys(result)) delete result[key]
}

function applyOptionsEdit(result: Record<string, unknown>, prefix: string, edit: ConfigPropertyEdit): void {
  if (edit.path === prefix) {
    if (edit.kind === "set" && isPlainRecord(edit.value)) {
      clearOptions(result)
      Object.assign(result, cloneJson(edit.value))
    } else if (edit.kind === "remove") {
      clearOptions(result)
    }
    return
  }
  if (!edit.path.startsWith(`${prefix}.`)) return
  applyNestedOptionEdit(result, edit.path.slice(prefix.length + 1).split("."), edit)
}

/** Applies the project-layer options edits in order to a redacted base options object. */
export function applyOptionEdits(port: IntegrationPort, base: unknown, edits: readonly ConfigPropertyEdit[]): Record<string, unknown> {
  const result: Record<string, unknown> = isPlainRecord(base) ? cloneJson(base) : {}
  const prefix = `${port}.options`
  for (const edit of edits) {
    if (edit.layer === "project") applyOptionsEdit(result, prefix, edit)
  }
  return result
}

function adapterValueFromEdits(port: IntegrationPort, base: ConfigProperty | undefined, edits: readonly ConfigPropertyEdit[]): string | undefined {
  let value = typeof base?.value === "string" && base.value.length > 0 ? base.value : undefined
  const path = `${port}.adapter`
  for (const edit of edits) {
    if (edit.layer !== "project" || edit.path !== path) continue
    if (edit.kind === "set" && typeof edit.value === "string") value = edit.value
    else if (edit.kind === "remove") value = undefined
  }
  return value
}

export interface IntegrationFieldState {
  readonly field: IntegrationField
  readonly path: string
  readonly value: unknown
  readonly baseValue: unknown
  readonly defaultValue: unknown
  readonly hasDefault: boolean
  readonly source: string
  readonly explicit: boolean
  readonly projectConfigured: boolean
  /** Whether the base value comes from an explicit project entry, so nested project edits target materialised containers. */
  readonly projectBase: boolean
  readonly overridden: boolean
  readonly overrideExplanation?: string
  readonly visible: boolean
  readonly hiddenReason?: string
  readonly pending: boolean
  readonly pendingRemoved: boolean
}

export interface PortResolvedState {
  readonly adapterName: string | undefined
  readonly adapter: IntegrationAdapter | undefined
  readonly options: Record<string, unknown>
  readonly values: Record<string, unknown>
  readonly properties: Map<string, ConfigProperty>
  readonly adapterProperty: ConfigProperty | undefined
  readonly optionsProperty: ConfigProperty | undefined
  readonly optionsOverrideSource: string | undefined
  readonly fields: IntegrationFieldState[]
}

export interface ResolvePortInput {
  readonly port: IntegrationPort
  readonly catalogPort: IntegrationPortView | undefined
  readonly baseProperties: readonly ConfigProperty[] | undefined
  readonly previewProperties: readonly ConfigProperty[] | undefined
  readonly previewCurrent: boolean
  readonly edits: readonly ConfigPropertyEdit[]
}

function fieldDefault(field: IntegrationField): unknown {
  return field.hasDefault ? cloneJson(field.defaultValue) : undefined
}

function fieldMatchesPath(edit: ConfigPropertyEdit, path: string): boolean {
  return edit.layer === "project" && (edit.path === path || edit.path.startsWith(`${path}.`))
}

function fieldBaseValue(property: ConfigProperty | undefined, field: IntegrationField): unknown {
  return property?.valuePresent ? property.value : fieldDefault(field)
}

function applyFieldEdits(field: IntegrationField, path: string, base: unknown, edits: readonly ConfigPropertyEdit[]): unknown {
  let value = cloneJson(base)
  for (const edit of edits) {
    if (edit.path === path) {
      value = edit.kind === "set" ? cloneJson(edit.value) : fieldDefault(field)
      continue
    }
    const segments = edit.path.slice(path.length + 1).split(".")
    value = edit.kind === "set" ? setAtPath(value, segments, edit.value) : deleteAtPath(value, segments)
  }
  return value
}

function fieldEffectiveValue(
  property: ConfigProperty | undefined,
  field: IntegrationField,
  path: string,
  base: unknown,
  edits: readonly ConfigPropertyEdit[],
): unknown {
  if (edits.length === 0) return property?.valuePresent ? property.value : fieldDefault(field)
  return applyFieldEdits(field, path, base, edits)
}

function fieldSource(property: ConfigProperty | undefined, hasDefault: boolean): string {
  if (property?.explicitlyConfigured) return property.source
  if (!hasDefault) return "unset"
  if (property?.source && property.source !== "default") return property.source
  return "adapter/preset default"
}

function fieldStateFor(
  port: IntegrationPort,
  field: IntegrationField,
  properties: ReadonlyMap<string, ConfigProperty>,
  baseProperties: ReadonlyMap<string, ConfigProperty>,
  edits: readonly ConfigPropertyEdit[],
  values: Record<string, unknown>,
): IntegrationFieldState {
  const path = `${port}.options.${field.key}`
  const property = properties.get(path)
  const baseProperty = baseProperties.get(path)
  const base = fieldBaseValue(baseProperty, field)
  const matching = edits.filter((edit) => fieldMatchesPath(edit, path))
  const last = matching.at(-1)
  const visible = field.conditional ? integrationConditionVisible(field.conditional, values) : true
  const defaultValue = property?.hasDefault ? property.defaultValue : field.defaultValue
  const hasDefault = property?.hasDefault ?? field.hasDefault
  const projectConfigured = property?.provenance.some((entry) => entry.layer === "project") ?? false
  const projectBase = baseProperty?.provenance.some((entry) => entry.layer === "project" && !entry.removed) ?? false
  return {
    field,
    path,
    value: fieldEffectiveValue(property, field, path, base, matching),
    baseValue: cloneJson(base),
    defaultValue,
    hasDefault,
    source: fieldSource(property, hasDefault),
    explicit: property?.explicitlyConfigured ?? false,
    projectConfigured,
    projectBase,
    overridden: property?.overridden ?? false,
    ...(property?.overrideExplanation ? { overrideExplanation: property.overrideExplanation } : {}),
    visible,
    ...(field.conditional && !visible ? { hiddenReason: field.conditional.reason } : {}),
    pending: last !== undefined,
    pendingRemoved: last?.kind === "remove" && last.path === path,
  }
}

function valuesWithDefaults(adapter: IntegrationAdapter | undefined, options: Record<string, unknown>): Record<string, unknown> {
  const values: Record<string, unknown> = {}
  for (const field of adapter?.fields ?? []) {
    if (field.hasDefault && field.defaultValue !== undefined) values[field.key] = cloneJson(field.defaultValue)
  }
  Object.assign(values, options)
  return values
}

function resolvedAdapterName(port: IntegrationPort, adapterProperty: ConfigProperty | undefined, previewCurrent: boolean, edits: readonly ConfigPropertyEdit[]): string | undefined {
  if (previewCurrent && typeof adapterProperty?.value === "string" && adapterProperty.value.length > 0) return adapterProperty.value
  return adapterValueFromEdits(port, adapterProperty, edits)
}

function resolvedOptions(port: IntegrationPort, optionsProperty: ConfigProperty | undefined, previewCurrent: boolean, edits: readonly ConfigPropertyEdit[]): Record<string, unknown> {
  if (previewCurrent && isPlainRecord(optionsProperty?.value)) return cloneJson(optionsProperty.value)
  return applyOptionEdits(port, optionsProperty?.value, edits)
}

function optionsOverrideSourceFor(port: IntegrationPort, properties: ReadonlyMap<string, ConfigProperty>): string | undefined {
  const prefix = `${port}.options`
  for (const property of properties.values()) {
    if (property.path !== prefix && !property.path.startsWith(`${prefix}.`)) continue
    for (const entry of property.provenance ?? []) {
      if (entry.layer !== "project" && entry.layer !== "detected") return entry.source
    }
  }
  return undefined
}

export function resolvePortState(input: ResolvePortInput): PortResolvedState {
  const { port, catalogPort, previewCurrent, edits } = input
  const baseProperties = new Map<string, ConfigProperty>()
  for (const property of input.baseProperties ?? []) baseProperties.set(property.path, property)
  const properties = new Map<string, ConfigProperty>()
  const sourceProperties = previewCurrent && input.previewProperties ? input.previewProperties : (input.baseProperties ?? [])
  for (const property of sourceProperties) properties.set(property.path, property)
  const adapterProperty = properties.get(`${port}.adapter`)
  const optionsProperty = properties.get(`${port}.options`)
  const adapterName = resolvedAdapterName(port, adapterProperty, previewCurrent, edits)
  const adapter = catalogPort?.adapters.find((entry) => entry.name === adapterName)
  const options = resolvedOptions(port, optionsProperty, previewCurrent, edits)
  const values = valuesWithDefaults(adapter, options)
  const fields = (adapter?.fields ?? []).map((field) => fieldStateFor(port, field, properties, baseProperties, edits, values))
  return {
    adapterName,
    adapter,
    options,
    values,
    properties,
    adapterProperty,
    optionsProperty,
    optionsOverrideSource: optionsOverrideSourceFor(port, properties),
    fields,
  }
}

export function parseRawOptions(text: string): { ok: true; value: Record<string, unknown> } | { ok: false; error: string } {
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    return { ok: false, error: "Enter valid JSON: the raw options must be a JSON object." }
  }
  if (!isPlainRecord(parsed)) return { ok: false, error: "Raw options must be a JSON object." }
  return { ok: true, value: parsed }
}

export function sameJson(left: unknown, right: unknown): boolean {
  return JSON.stringify(left) === JSON.stringify(right)
}

function containsRedacted(value: unknown): boolean {
  if (value === REDACTED) return true
  if (Array.isArray(value)) return value.some(containsRedacted)
  if (isPlainRecord(value)) return Object.values(value).some(containsRedacted)
  return false
}

export interface EditDiffOptions {
  /** Emit one whole-field set instead of nested paths when the field's base is an unconfigured default. */
  readonly wholeField?: boolean
  /** Receives an actionable message when the edit cannot be represented safely and no edit is emitted. */
  readonly onError?: (message: string) => void
}

interface DiffState {
  readonly edits: ConfigPropertyEdit[]
  readonly errors: string[]
  readonly onError?: (message: string) => void
}

function reportDiffError(state: DiffState, message: string): void {
  if (!state.errors.includes(message)) state.errors.push(message)
  state.onError?.(message)
}

function compareStrings(left: string, right: string): number {
  return left.localeCompare(right)
}

function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`
  if (isPlainRecord(value)) {
    const entries = Object.keys(value)
      .sort(compareStrings)
      .map((key) => JSON.stringify(key) + ":" + canonicalJson(value[key]))
    return "{" + entries.join(",") + "}"
  }
  return JSON.stringify(value) ?? "undefined"
}

function arrayStructureChanged(base: readonly unknown[], next: readonly unknown[]): boolean {
  if (base.length !== next.length) return true
  const baseItems = base.map(canonicalJson)
  const nextItems = next.map(canonicalJson)
  if (baseItems.every((item, index) => item === nextItems[index])) return false
  const sortedBase = [...baseItems].sort(compareStrings)
  const sortedNext = [...nextItems].sort(compareStrings)
  if (sortedBase.every((item, index) => item === sortedNext[index])) return true
  return nextItems.some((item, index) => baseItems.some((baseItem, baseIndex) => baseIndex !== index && item === baseItem))
}

function diffObject(base: Record<string, unknown>, next: Record<string, unknown>, at: string, state: DiffState): void {
  const keys = new Set([...Object.keys(base), ...Object.keys(next)])
  for (const key of keys) {
    const path = `${at}.${key}`
    if (!Object.hasOwn(next, key)) state.edits.push({ kind: "remove", layer: "project", path })
    else if (!Object.hasOwn(base, key)) {
      if (!containsRedacted(next[key])) state.edits.push(setEdit(path, next[key]))
    } else diffRawValue(base[key], next[key], path, state)
  }
}

function diffArray(base: readonly unknown[], next: readonly unknown[], at: string, state: DiffState): void {
  if ((containsRedacted(base) || containsRedacted(next)) && arrayStructureChanged(base, next)) {
    reportDiffError(
      state,
      `Cannot add, remove or reorder items in ${at} because it contains redacted credentials; each credential must stay attached to its original item. Edit item values in place, or replace the credential value explicitly.`,
    )
    return
  }
  const shared = Math.min(base.length, next.length)
  for (let index = 0; index < shared; index++) diffRawValue(base[index], next[index], `${at}.${index}`, state)
  for (let index = shared; index < next.length; index++) {
    if (!containsRedacted(next[index])) state.edits.push(setEdit(`${at}.${index}`, next[index]))
  }
  for (let index = base.length - 1; index >= next.length; index--) {
    state.edits.push({ kind: "remove", layer: "project", path: `${at}.${index}` })
  }
}

function diffRawValue(base: unknown, next: unknown, at: string, state: DiffState): void {
  if (base === REDACTED && next === REDACTED) return
  if (isPlainRecord(base) && isPlainRecord(next)) {
    diffObject(base, next, at, state)
    return
  }
  if (Array.isArray(base) && Array.isArray(next)) {
    diffArray(base, next, at, state)
    return
  }
  if (sameJson(base, next) || containsRedacted(next)) return
  state.edits.push(setEdit(at, next))
}

function safeDiff(base: unknown, next: unknown, at: string, options?: EditDiffOptions): ConfigPropertyEdit[] {
  const state: DiffState = { edits: [], errors: [], ...(options?.onError ? { onError: options.onError } : {}) }
  diffRawValue(base, next, at, state)
  return state.errors.length > 0 ? [] : state.edits
}

/**
 * Diffs the raw options object shown in the editor (redacted) against the edited object. Untouched
 * `[redacted]` leaves emit no edit, so existing credential values and references are preserved.
 * Adding, removing or reordering entries of an array containing redacted leaves emits no edit and
 * reports an error instead, because index paths cannot move a redacted reference with its entry.
 */
export function rawOptionsEdits(
  port: IntegrationPort,
  base: Record<string, unknown>,
  next: Record<string, unknown>,
  options?: EditDiffOptions,
): ConfigPropertyEdit[] {
  return safeDiff(base, next, `${port}.options`, options)
}

/**
 * Diffs an edited JSON/map/list field against its redacted base value: untouched `[redacted]` leaves
 * emit no edit, and changed leaves emit project-layer set edits at their nested paths so existing
 * credential values and references survive the edit. A field whose base is only an unconfigured
 * default emits one whole-field set instead, because its containers are absent from the project file.
 */
export function fieldValueEdits(path: string, base: unknown, next: unknown, options?: EditDiffOptions): ConfigPropertyEdit[] {
  if (options?.wholeField) {
    if (sameJson(base, next)) return []
    if (containsRedacted(next)) {
      options.onError?.(`Cannot emit ${path} as a whole value because it still shows redacted credential placeholders. Replace the credential value explicitly or edit the stored option directly.`)
      return []
    }
    return [setEdit(path, next)]
  }
  const composite = (isPlainRecord(base) && isPlainRecord(next)) || (Array.isArray(base) && Array.isArray(next))
  if (composite) return safeDiff(base, next, path, options)
  if (sameJson(base, next) || containsRedacted(next)) return []
  return [setEdit(path, next)]
}

export function adapterSwitchEdits(port: IntegrationPort, nextAdapter: string): ConfigPropertyEdit[] {
  return [
    { kind: "remove", layer: "project", path: `${port}.options` },
    setEdit(`${port}.adapter`, nextAdapter),
  ]
}

export function collectRequiredTools(adapter: IntegrationAdapter | undefined, values: Record<string, unknown>): string[] {
  const tools = new Set(adapter?.mcp?.requiredTools ?? [])
  const walk = (value: unknown) => {
    if (Array.isArray(value)) value.forEach(walk)
    else if (isPlainRecord(value)) {
      if (typeof value.tool === "string" && value.tool.length > 0) tools.add(value.tool)
      Object.values(value).forEach(walk)
    }
  }
  walk(values.operations)
  return [...tools]
}

export interface BadgeInput {
  readonly adapter: IntegrationAdapter | undefined
  readonly adapterName: string | undefined
  readonly values: Record<string, unknown>
  readonly discovery: DiscoverySnapshot | undefined
}

function missingRequiredGuidance(adapter: IntegrationAdapter, values: Record<string, unknown>): string | undefined {
  const missing = adapter.fields.filter((field) => {
    if (!field.required) return false
    if (field.conditional && !integrationConditionVisible(field.conditional, values)) return false
    return isEmptyOptionValue(values[field.key])
  })
  if (missing.length === 0) return undefined
  return `Required options missing: ${missing.map((field) => field.label).join(", ")}.`
}

function mcpBadge(adapter: IntegrationAdapter, values: Record<string, unknown>, discovery: DiscoverySnapshot | undefined): IntegrationBadge {
  const configured = typeof values.server === "string" ? values.server.trim() : ""
  const server = configured.length > 0 ? configured : adapter.mcp?.serverDefault
  if (!server) return badge("needs-setup", "Set the MCP server option.")
  if (!discovery) return badge("unknown", "Environment discovery is unavailable, so the MCP server state cannot be verified.")
  const section = discovery.sections.mcp
  if (section.status !== "ok") return badge("unknown", section.detail ?? "MCP server discovery is unavailable in this host.")
  const item = section.items.find((entry) => entry.name === server)
  if (!item) return badge("mcp-unavailable", `MCP server "${server}" is not configured in OpenCode.`)
  if (item.status === "auth_required") return badge("auth-needed", `Sign in to MCP server "${server}" in OpenCode (/mcps).`)
  if (item.status !== "connected") {
    const suffix = item.error ? `: ${item.error}` : "."
    return badge("mcp-unavailable", `MCP server "${server}" is ${item.status}${suffix}`)
  }
  const missingTools = collectRequiredTools(adapter, values).filter((tool) => !item.tools.includes(tool))
  if (missingTools.length > 0) return badge("missing-tools", `MCP server "${server}" is missing tools: ${missingTools.join(", ")}.`)
  return badge("ready")
}

function releaseSkillBadge(values: Record<string, unknown>, discovery: DiscoverySnapshot | undefined): IntegrationBadge {
  const skill = typeof values.skill === "string" ? values.skill.trim() : ""
  if (!skill) return badge("needs-setup", "Set the release skill name.")
  if (!discovery) return badge("unknown", "Environment discovery is unavailable, so the release skill cannot be verified.")
  const section = discovery.sections.skills
  if (section.status !== "ok") return badge("unknown", section.detail ?? "Skill discovery is unavailable in this host.")
  const installed = section.items.some((entry) => entry.id === skill && entry.installed)
  if (installed) return badge("ready")
  return badge("needs-setup", `Missing skill "${skill}". Install it in OpenCode, then Refresh.`)
}

export function computeIntegrationBadge(input: BadgeInput): IntegrationBadge {
  const { adapter, adapterName, values, discovery } = input
  if (!adapterName) return badge("not-configured", "Choose an adapter to configure this integration.")
  if (!adapter) return badge("unknown", `Adapter "${adapterName}" is not described by the shared integration catalog.`)
  if (adapter.base === "none" || adapterName === "none") return badge("not-configured", "This integration is disabled; choose another adapter to enable it.")
  const missing = missingRequiredGuidance(adapter, values)
  if (missing) return badge("needs-setup", missing)
  if (adapter.mcp) return mcpBadge(adapter, values, discovery)
  if (adapter.test.kind === "release-skill") return releaseSkillBadge(values, discovery)
  if (adapter.test.kind === "none") {
    return badge("unknown", "No safe discovery signal exists for this adapter; configuration validation is still available.")
  }
  if (!discovery) {
    return badge("unknown", "Environment discovery is unavailable, so this integration's readiness cannot be confirmed.")
  }
  return badge("ready")
}

export function issuesForPath(
  issues: ReadonlyArray<{ readonly path?: string; readonly message: string; readonly source: string }>,
  path: string,
): string[] {
  return issues
    .filter((issue) => issue.path === path || (issue.path?.startsWith(`${path}.`) ?? false))
    .map((issue) => issue.message)
}
