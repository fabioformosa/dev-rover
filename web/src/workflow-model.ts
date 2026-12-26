import type {
  ConfigPreviewRequest,
  ConfigProperty,
  ConfigPropertyEdit,
  ConfigSetEdit,
  TemplateFileEdit,
  WorkflowOrigin,
  WorkflowProvenance,
  WorkflowResponse,
} from "../../src/ui/contracts/index.ts"

export type WorkflowLens = WorkflowOrigin | "all"

export interface WorkflowDraftRequest {
  readonly edits: readonly ConfigPropertyEdit[]
  readonly createInitial: boolean
  readonly creationShape: WorkflowResponse["model"]["creation"]["shapes"][number]["id"] | undefined
  readonly templateFiles?: readonly TemplateFileEdit[]
}

/** Builds the preview request sent to the workflow endpoint from the shared draft state. */
export function workflowPreviewRequest(draft: WorkflowDraftRequest): ConfigPreviewRequest | null {
  const templateFiles = draft.templateFiles ?? []
  if (draft.edits.length === 0 && !draft.createInitial && templateFiles.length === 0) return null
  return {
    edits: [...draft.edits],
    ...(draft.createInitial ? { createInitial: true } : {}),
    ...(draft.createInitial && draft.creationShape ? { creationShape: draft.creationShape } : {}),
    ...(templateFiles.length > 0 ? { templateFiles: [...templateFiles] } : {}),
  }
}

export function propertyMapOf(properties: readonly ConfigProperty[]): Map<string, ConfigProperty> {
  return new Map(properties.map((property) => [property.path, property]))
}

export function provenanceMapOf(provenance: readonly WorkflowProvenance[]): Map<string, WorkflowProvenance> {
  return new Map(provenance.map((entry) => [entry.path, entry]))
}

export function originLabel(origin: WorkflowOrigin | undefined): string {
  switch (origin) {
    case "explicit": return "Explicit"
    case "inherited": return "Inherited"
    case "detected": return "Detected"
    case "default": return "Default"
    default: return "Default"
  }
}

export function displayValue(value: unknown, present: boolean): string {
  if (!present) return "(unset)"
  if (value === null) return "null"
  if (typeof value === "string") return value
  if (typeof value === "number" || typeof value === "boolean") return String(value)
  return JSON.stringify(value)
}

export function labelForOption(value: unknown): string {
  return typeof value === "string" ? value : JSON.stringify(value) ?? String(value)
}

interface PendingEdit {
  readonly kind: "set" | "remove"
  readonly value?: unknown
}

export function lastEditFor(edits: readonly ConfigPropertyEdit[], layer: string, path: string): PendingEdit | undefined {
  let last: PendingEdit | undefined
  for (const edit of edits) {
    if (edit.layer !== layer || edit.path !== path) continue
    last = edit.kind === "set" ? { kind: "set", value: edit.value } : { kind: "remove" }
  }
  return last
}

export interface EditorState {
  readonly value: unknown
  readonly hasPendingSet: boolean
  readonly pendingRemoved: boolean
  readonly explicitInTarget: boolean
}

/** Computes the editor value for one property from the server metadata and pending draft edits. */
export function editorStateFor(property: ConfigProperty, layer: string, edits: readonly ConfigPropertyEdit[]): EditorState {
  const pending = lastEditFor(edits, layer, property.path)
  const hasPendingSet = pending?.kind === "set"
  const pendingRemoved = pending?.kind === "remove"
  let value: unknown
  if (hasPendingSet) {
    value = pending!.value
  } else if (pendingRemoved) {
    value = undefined
  } else {
    const entries = property.provenance.filter((entry) => entry.layer === layer)
    const leafLike = !["object", "map", "list"].includes(property.control)
    const lastEntry = entries.at(-1)
    if (leafLike && lastEntry) value = lastEntry.removed ? undefined : lastEntry.value
    else if (property.valuePresent) value = property.value
    else value = property.defaultValue
  }
  return {
    value,
    hasPendingSet,
    pendingRemoved,
    explicitInTarget: property.provenance.some((entry) => entry.layer === layer),
  }
}

export function setEdit(path: string, layer: "project" | "hub" | "repo", value: unknown): ConfigPropertyEdit {
  return { kind: "set", layer, path, value: value as ConfigSetEdit["value"] }
}

export function removeEdit(path: string, layer: "project" | "hub" | "repo"): ConfigPropertyEdit {
  return { kind: "remove", layer, path }
}

export function countOrigins(entries: readonly WorkflowProvenance[]): Record<WorkflowOrigin, number> {
  const counts: Record<WorkflowOrigin, number> = { explicit: 0, inherited: 0, detected: 0, default: 0 }
  for (const entry of entries) counts[entry.origin] += 1
  return counts
}
