import type {
  ConfigPreviewRequest,
  ConfigPropertyEdit,
  ExploreTemplateAssignment,
  PlanTemplateAssignment,
  TemplateFileEdit,
  TemplateInventory,
  TemplateInventoryEntry,
  TemplatePreviewRequest,
  TemplateUsage,
} from "../../../../src/ui/contracts/index.ts"
import { lastEditFor } from "./model.ts"

export const SAFE_TEMPLATE_SLUG = /^[a-z0-9][a-z0-9-]*$/
export const SAFE_WORK_ITEM_TYPE = /^[A-Za-z0-9_-]+$/

export function lastTemplateOperation(templateFiles: readonly TemplateFileEdit[], ref: string): TemplateFileEdit | undefined {
  let found: TemplateFileEdit | undefined
  for (const file of templateFiles) if (file.path === ref) found = file
  return found
}

export function templateStem(ref: string): string {
  const base = ref.includes("/") ? ref.slice(ref.lastIndexOf("/") + 1) : ref.replace(/^builtin:/, "")
  return base.replace(/\.md$/i, "")
}

export function syntheticDraftEntry(
  ref: string,
  op: TemplateFileEdit,
  inventory: TemplateInventory,
): TemplateInventoryEntry | undefined {
  if (op.content === null) return undefined
  const builtinRef = `builtin:${templateStem(ref)}`
  const builtinOrigin = ref.startsWith("templates/") && inventory.templates.some((entry) => entry.ref === builtinRef) ? builtinRef : null
  return {
    ref,
    name: templateStem(ref),
    kind: "project",
    source: `.dev-rover/${ref}`,
    editable: true,
    exists: false,
    canonical: /^templates\/[a-z0-9][a-z0-9-]*\.md$/.test(ref),
    builtinOrigin,
    active: false,
    usage: [],
    content: op.content,
    revision: null,
    draftOperation: "create",
  }
}

export function withDraftEntries(inventory: TemplateInventory, templateFiles: readonly TemplateFileEdit[]): TemplateInventoryEntry[] {
  const entries = [...inventory.templates]
  const lastByPath = new Map<string, TemplateFileEdit>()
  for (const op of templateFiles) lastByPath.set(op.path, op)
  for (const op of lastByPath.values()) {
    if (op.content === null) continue
    if (entries.some((entry) => entry.ref === op.path)) continue
    const synthetic = syntheticDraftEntry(op.path, op, inventory)
    if (synthetic) entries.push(synthetic)
  }
  return entries
}

export function usageLabel(usage: readonly TemplateUsage[]): string {
  return usage.length === 0 ? "Unused" : `Used by ${usage.map((item) => item.key).join(", ")}`
}

export function draftOf(edits: readonly ConfigPropertyEdit[], templateFiles: readonly TemplateFileEdit[]): ConfigPreviewRequest | undefined {
  if (edits.length === 0 && templateFiles.length === 0) return undefined
  return {
    edits: [...edits],
    ...(templateFiles.length > 0 ? { templateFiles: [...templateFiles] } : {}),
  }
}

export function editorContentFor(entry: TemplateInventoryEntry | undefined, lastOp: TemplateFileEdit | undefined): string {
  if (!entry) return ""
  if (entry.kind === "builtin") return entry.content
  if (lastOp?.content !== null && lastOp?.content !== undefined) return lastOp.content
  return entry.content
}

export function previewRequestFor(
  selected: TemplateInventoryEntry | undefined,
  content: string,
  draft: ConfigPreviewRequest | undefined,
): TemplatePreviewRequest | null {
  if (!selected) return null
  return { ref: selected.ref, content, ...(draft ? { draft } : {}) }
}

export function templateOptionsFor(entries: readonly TemplateInventoryEntry[], current: string | null): string[] {
  const options = entries.map((entry) => entry.ref)
  if (current !== null && current !== "" && !options.includes(current)) options.push(current)
  return options
}

export interface PlanAssignmentDisplay {
  readonly value: string
  readonly options: string[]
  readonly explicit: boolean
  readonly note: string
}

export function planAssignmentDisplay(
  assignment: PlanTemplateAssignment,
  edits: readonly ConfigPropertyEdit[],
  entries: readonly TemplateInventoryEntry[],
): PlanAssignmentDisplay {
  const last = lastEditFor(edits, assignment.path)
  let value = assignment.effective ?? ""
  if (assignment.explicitInProject && assignment.explicitValue === null) value = "__null__"
  if (last?.kind === "remove") value = assignment.effective ?? ""
  if (last?.kind === "set") value = last.value === null ? "__null__" : String(last.value)
  const explicit = assignment.explicitInProject || last?.kind === "set"
  let note = `Inherited (${assignment.source})`
  if (explicit) note = `Explicit · ${assignment.source}`
  if (assignment.explicitInProject && assignment.explicitValue === null) note = "Explicit null removes the inherited entry"
  return {
    value,
    options: templateOptionsFor(entries, value === "__null__" ? null : value),
    explicit,
    note,
  }
}

export interface ExploreAssignmentDisplay {
  readonly value: string
  readonly options: string[]
  readonly explicit: boolean
}

export function exploreAssignmentDisplay(
  assignment: ExploreTemplateAssignment,
  edits: readonly ConfigPropertyEdit[],
  entries: readonly TemplateInventoryEntry[],
): ExploreAssignmentDisplay {
  const last = lastEditFor(edits, assignment.path)
  let value = assignment.effective
  if (last?.kind === "set" && typeof last.value === "string") value = last.value
  return {
    value,
    options: templateOptionsFor(entries, value),
    explicit: assignment.explicitInProject || last?.kind === "set",
  }
}

export function resetNotice(entry: TemplateInventoryEntry, result: {
  readonly kept: boolean
  readonly templateFile: TemplateFileEdit | null
  readonly remainingReferences: readonly TemplateUsage[]
}): string {
  if (result.kept) {
    const references = result.remainingReferences.map((reference) => reference.key).join(", ")
    return `Kept ${entry.source}: it is still referenced by ${references}.`
  }
  const origin = entry.builtinOrigin ?? "its built-in"
  if (result.templateFile) return `Reset ${entry.ref} to ${origin} and scheduled deleting ${entry.source}.`
  return `Re-pointed keys back to ${origin}.`
}

export function removeNotice(entry: TemplateInventoryEntry, result: {
  readonly kept: boolean
  readonly remainingReferences: readonly TemplateUsage[]
}): string {
  if (result.kept) {
    const references = result.remainingReferences.map((reference) => reference.key).join(", ")
    return `Kept ${entry.source}: it is still referenced by ${references}.`
  }
  return `Scheduled deleting ${entry.source} in the draft.`
}
