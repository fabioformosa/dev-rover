import type {
  CheckDefinition,
  ConfigPreviewRequest,
  ConfigProperty,
  ConfigProvenanceEntry,
  Repository,
  RepositoryCheck,
  WritableConfigLayer,
} from "../../src/ui/contracts/index.ts"

export type DraftEdit = ConfigPreviewRequest["edits"][number]

export interface EditorState {
  readonly value: unknown
  readonly hasPendingSet: boolean
  readonly pendingRemoved: boolean
  readonly explicitInTarget: boolean
  readonly lastEdit: DraftEdit | undefined
}

function lastEditFor(property: ConfigProperty | undefined, target: WritableConfigLayer, edits: readonly DraftEdit[]): DraftEdit | undefined {
  if (!property) return undefined
  let lastEdit: DraftEdit | undefined
  for (const edit of edits) {
    if (edit.layer === target && edit.path === property.path) lastEdit = edit
  }
  return lastEdit
}

function storedPropertyValue(property: ConfigProperty, target: WritableConfigLayer): unknown {
  const entries = property.provenance.filter((entry) => entry.layer === target)
  const leafLike = !["object", "map", "list"].includes(property.control)
  const lastEntry = entries.at(-1)
  if (leafLike && lastEntry) return lastEntry.removed ? undefined : lastEntry.value
  return property.valuePresent ? property.value : property.defaultValue
}

function pendingValue(lastEdit: DraftEdit | undefined, property: ConfigProperty, target: WritableConfigLayer): unknown {
  if (lastEdit?.kind === "set") return lastEdit.value
  if (lastEdit?.kind === "remove") return undefined
  return storedPropertyValue(property, target)
}

/** Effective editor value for one property target, including unsaved draft edits. */
export function editorValues(property: ConfigProperty | undefined, target: WritableConfigLayer, edits: readonly DraftEdit[]): EditorState {
  const lastEdit = lastEditFor(property, target, edits)
  const hasPendingSet = lastEdit?.kind === "set"
  const pendingRemoved = lastEdit?.kind === "remove"
  const entries = property ? property.provenance.filter((entry) => entry.layer === target) : []
  const explicitInTarget = entries.length > 0 || hasPendingSet
  const value = property ? pendingValue(lastEdit, property, target) : undefined
  return { value, hasPendingSet, pendingRemoved, explicitInTarget, lastEdit }
}

/** The effective value/source that remains once the target layer entry is removed. */
export function lowerSourceAfterReset(property: ConfigProperty | undefined, target: WritableConfigLayer): string {
  if (!property) return "No inherited value remains after reset."
  const remaining = property.provenance.filter((entry) => entry.layer !== target)
  const last = remaining.at(-1)
  if (last && !last.removed) {
    return `Remaining lower-layer source: ${last.source} (${last.layer}) supplies ${formatValue(last.value)}.`
  }
  if (last?.removed) return `Remaining lower-layer source: ${last.source} (${last.layer}) removes the value.`
  if (property.hasDefault) return `Remaining lower-layer source: the default supplies ${formatValue(property.defaultValue)}.`
  return "No lower-layer value remains after reset."
}

export function formatValue(value: unknown, present = true): string {
  if (!present) return "(unset)"
  if (value === null) return "null"
  if (typeof value === "string") return value
  if (typeof value === "boolean" || typeof value === "number") return String(value)
  return JSON.stringify(value)
}

export function provenanceOfTarget(property: ConfigProperty | undefined, target: WritableConfigLayer): ConfigProvenanceEntry | undefined {
  if (!property) return undefined
  return [...property.provenance].reverse().find((entry) => entry.layer === target)
}

function checkDefinition(check: RepositoryCheck | CheckDefinition): CheckDefinition {
  return {
    id: check.id,
    run: check.run,
    ...(check.targeted !== undefined ? { targeted: check.targeted } : {}),
    ...(check.when !== undefined ? { when: check.when } : {}),
    ...(check.blocking !== undefined ? { blocking: check.blocking } : {}),
    ...(check.timeout !== undefined ? { timeout: check.timeout } : {}),
  }
}

/** Upserts one explicit check in a layer array; other explicit entries keep their order. */
export function upsertCheck(checks: readonly CheckDefinition[] | undefined, check: CheckDefinition): CheckDefinition[] {
  const next = checks ? checks.map((item) => ({ ...item })) : []
  const index = next.findIndex((item) => item.id === check.id)
  if (index === -1) next.push({ ...check })
  else next[index] = { ...check }
  return next
}

/** Removes one explicit check entry; undefined means the checks key itself should be removed. */
export function removeCheck(checks: readonly CheckDefinition[] | undefined, id: string): CheckDefinition[] | undefined {
  if (!checks) return undefined
  const remaining = checks.filter((check) => check.id !== id).map((check) => ({ ...check }))
  return remaining.length === 0 ? undefined : remaining
}

export interface DraftChecks {
  /** Effective merged checks with provenance flags computed from the read model plus pending edits. */
  readonly effective: RepositoryCheck[]
  /** Current explicit checks array in the layer being edited, or undefined when the key is absent. */
  readonly explicitTarget: CheckDefinition[] | undefined
  readonly cleared: boolean
  readonly targetIsExplicit: boolean
  /** Effective repository checks mode, including a pending repository checks_mode edit. */
  readonly mode: "replace" | "merge"
}

function overlayChecksOf(model: Repository, layer: "hub" | "repo"): { present: boolean; value: CheckDefinition[] } {
  const entries = model.overrides.filter((entry) => entry.path === "checks" && entry.layer === layer)
  const entry = entries.at(-1)
  if (!entry) return { present: false, value: [] }
  const value = Array.isArray(entry.value) ? entry.value : []
  return { present: true, value: value.filter(isCheckLike).map(checkDefinition) }
}

function isCheckLike(value: unknown): value is CheckDefinition {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false
  const record = value as Record<string, unknown>
  return typeof record.id === "string" && typeof record.run === "string"
}

function applyChecksEdit(present: boolean, value: CheckDefinition[] | undefined, edit: DraftEdit): { present: boolean; value: CheckDefinition[] | undefined } {
  if (edit.kind === "remove") return { present: false, value: undefined }
  const next = Array.isArray(edit.value) ? edit.value.filter(isCheckLike).map(checkDefinition) : []
  return { present: true, value: next }
}

function checksModeFromDraft(model: Repository, edits: readonly DraftEdit[]): "replace" | "merge" {
  let mode: "replace" | "merge" = model.checksMode ?? "replace"
  for (const edit of edits) {
    if (edit.layer !== "repo" || edit.path !== "checks_mode") continue
    mode = edit.kind === "set" && edit.value === "merge" ? "merge" : "replace"
  }
  return mode
}

interface LayerChecksState {
  readonly present: boolean
  readonly value: CheckDefinition[] | undefined
}

function baseEffectiveChecks(model: Repository): Map<string, RepositoryCheck> {
  const detectedSource = model.detectedChecks[0]?.source ?? "detected"
  const effective = new Map<string, RepositoryCheck>()
  for (const check of model.detectedChecks) {
    effective.set(check.id, { ...checkDefinition(check), detected: true, configured: false, source: detectedSource, layer: "detected", owningFile: null, overridden: false })
  }
  return effective
}

function checkDtoOf(check: CheckDefinition, layer: "hub" | "repo", source: string, detectedIds: ReadonlySet<string>): RepositoryCheck {
  const detected = detectedIds.has(check.id)
  return {
    ...checkDefinition(check),
    detected,
    configured: true,
    source,
    layer,
    owningFile: source,
    overridden: detected,
  }
}

function applyLayerChecks(
  effective: Map<string, RepositoryCheck>,
  layerState: LayerChecksState,
  layer: "hub" | "repo",
  source: string,
  detectedIds: ReadonlySet<string>,
): boolean {
  if (!layerState.present || !layerState.value) return false
  if (layerState.value.length === 0) {
    effective.clear()
    return true
  }
  for (const check of layerState.value) effective.set(check.id, checkDtoOf(check, layer, source, detectedIds))
  return false
}

function draftChecksOf(
  effective: Map<string, RepositoryCheck>,
  targetState: LayerChecksState,
  clearedByLayer: boolean,
  mode: "replace" | "merge",
): DraftChecks {
  return {
    effective: [...effective.values()],
    explicitTarget: targetState.present ? (targetState.value ?? []) : undefined,
    cleared: effective.size === 0 && clearedByLayer,
    targetIsExplicit: targetState.present,
    mode,
  }
}

function overlayStatesFromDraft(model: Repository, edits: readonly DraftEdit[]): { hub: LayerChecksState; repo: LayerChecksState } {
  const hubBase = overlayChecksOf(model, "hub")
  const repoBase = overlayChecksOf(model, "repo")
  let hub: LayerChecksState = { present: hubBase.present, value: hubBase.value as CheckDefinition[] | undefined }
  let repo: LayerChecksState = { present: repoBase.present, value: repoBase.value as CheckDefinition[] | undefined }
  for (const edit of edits) {
    if (edit.path !== "checks") continue
    if (edit.layer === "hub") hub = applyChecksEdit(hub.present, hub.value, edit)
    else if (edit.layer === "repo") repo = applyChecksEdit(repo.present, repo.value, edit)
  }
  return { hub, repo }
}

/**
 * Effective checks and provenance computed immediately from the read model and the shared draft:
 * detected checks, then hub always merged by id, then repository checks either replacing the whole
 * list (replace mode, default) or merging by id (merge mode), with `[]` clearing all checks.
 */
export function checksFromDraft(model: Repository, edits: readonly DraftEdit[], targetLayer: "hub" | "repo"): DraftChecks {
  const { hub, repo } = overlayStatesFromDraft(model, edits)
  const mode = checksModeFromDraft(model, edits)
  const hubSource = model.files.hub ?? ".dev-rover/repos/<repository>.jsonc"
  const repoSource = model.files.repo
  const detectedIds = new Set(model.detectedChecks.map((check) => check.id))
  const effective = baseEffectiveChecks(model)
  let clearedByLayer = applyLayerChecks(effective, hub, "hub", hubSource, detectedIds)
  if (repo.present && repo.value) {
    if (mode === "merge") {
      clearedByLayer = applyLayerChecks(effective, repo, "repo", repoSource, detectedIds)
    } else if (repo.value.length === 0) {
      effective.clear()
      clearedByLayer = true
    } else {
      effective.clear()
      clearedByLayer = false
      for (const check of repo.value) effective.set(check.id, checkDtoOf(check, "repo", repoSource, detectedIds))
    }
  }
  return draftChecksOf(effective, targetLayer === "hub" ? hub : repo, clearedByLayer, mode)
}
