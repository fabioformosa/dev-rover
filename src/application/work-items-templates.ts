import path from "node:path"
import { sourceOf, type Sources } from "../config/index.ts"
import { isPlainObject } from "../config/jsonc.ts"
import { contentHash, readTextIfExists, revisionOfText } from "./config-files.ts"
import {
  builtinTemplateContent,
  builtinTemplates,
  missingAcceptanceCriteria,
  parseTemplate,
  projectTemplates,
  TemplateError,
  type Template,
} from "../template/index.ts"
import type { ConfigValidationIssue } from "../ui/contracts/config.ts"
import type {
  ExploreTemplateAssignment,
  PlanTemplateAssignment,
  TemplateAssignments,
  TemplateInventory,
  TemplateInventoryEntry,
  TemplatePreview,
  TemplateUsage,
} from "../ui/contracts/work-items.ts"

export const SAFE_TEMPLATE_SLUG = /^[a-z0-9][a-z0-9-]*$/
const CANONICAL_TEMPLATE_REF = /^templates\/([a-z0-9][a-z0-9-]*)\.md$/
const BUILTIN_REF = /^builtin:([a-z0-9-]+)$/
const MARKDOWN = /\.md$/i

/** Canonical project-relative template path for a safe lowercase slug. */
export function canonicalTemplateRef(name: string): string {
  return `templates/${name}.md`
}

/** The safe lowercase slug of a canonical template path (`templates/<name>.md`), or undefined. */
export function canonicalTemplateName(ref: string): string | undefined {
  return CANONICAL_TEMPLATE_REF.exec(ref)?.[1]
}

/** Whether a template reference is a safe relative Markdown path under `.dev-rover/`. */
export function isSafeTemplateRef(ref: string): boolean {
  if (ref.length === 0 || ref.length > 512) return false
  if (ref.includes("\0") || ref.includes("\\") || ref.startsWith("/") || /^[A-Za-z]:/.test(ref)) return false
  if (!MARKDOWN.test(ref)) return false
  return ref.split("/").every((segment) => segment.length > 0 && segment !== "." && segment !== "..")
}

/** Absolute path of a safe template reference relative to `.dev-rover/`, or undefined when unsafe. */
export function resolveTemplatePath(projectDir: string, ref: string): string | undefined {
  if (!isSafeTemplateRef(ref)) return undefined
  return path.resolve(projectDir, ".dev-rover", ref)
}

/** Whether a new project template must live at the canonical safe path `.dev-rover/templates/<name>.md`. */
export function isCanonicalTemplateRef(ref: string): boolean {
  return CANONICAL_TEMPLATE_REF.test(ref)
}

/** The built-in origin (`builtin:<name>`) of a canonical override path, when that built-in exists. */
export function builtinOriginOf(ref: string): string | undefined {
  const name = canonicalTemplateName(ref)
  if (!name) return undefined
  const builtin = `builtin:${name}`
  return builtinTemplates().includes(builtin) ? builtin : undefined
}

export interface TemplateFileStateLike {
  readonly ref: string
  readonly source: string
  readonly original: string | undefined
  readonly candidate: string | undefined
}

/** Every template reference in an effective configuration, in plan then explore order. */
export function templateReferences(effective: Record<string, unknown>): TemplateUsage[] {
  const usage: TemplateUsage[] = []
  const plan = own(effective, "plan")
  const templates = own(plan, "templates")
  if (isPlainObject(templates)) {
    for (const [type, value] of Object.entries(templates)) {
      if (typeof value === "string") usage.push({ key: `plan.templates.${type}`, scope: "plan", type, value })
    }
  }
  const explore = own(effective, "explore")
  const exploreTemplates = own(explore, "templates")
  for (const key of ["container", "item"] as const) {
    const value = own(exploreTemplates, key)
    if (typeof value === "string") usage.push({ key: `explore.templates.${key}`, scope: "explore", value })
  }
  return usage
}

/** References in an effective configuration that point exactly at one template ref. */
export function referencesFor(effective: Record<string, unknown>, ref: string): TemplateUsage[] {
  return templateReferences(effective).filter((usage) => usage.value === ref)
}

function own(target: unknown, key: string): unknown {
  return isPlainObject(target) && Object.hasOwn(target, key) ? target[key] : undefined
}

function projectConfigLabel(projectDir: string): string {
  return ".dev-rover/config.jsonc"
}

function requireAcceptanceCriteriaOf(effective: Record<string, unknown>): boolean {
  const tracker = own(effective, "tracker")
  const value = own(tracker, "require_acceptance_criteria")
  return typeof value === "boolean" ? value : true
}

/** A template viewing/editing inventory entry for one built-in or project file. */
export interface InventoryBuildInput {
  readonly projectDir: string
  readonly effective: Record<string, unknown>
  readonly sources: Sources
  readonly defaults: Record<string, unknown>
  readonly projectLayer: Record<string, unknown> | undefined
  readonly draftTemplateFiles?: readonly TemplateFileStateLike[]
  readonly draftLastOperations?: ReadonlyMap<string, { content: string | null; create?: boolean }>
}

function templateStem(ref: string): string {
  const base = path.posix.basename(ref)
  return base.replace(/\.md$/i, "")
}

function sourceLabelForRef(ref: string): string {
  return `.dev-rover/${ref}`
}

function usageFor(usage: readonly TemplateUsage[], ref: string): TemplateUsage[] {
  return usage.filter((entry) => entry.value === ref).map((entry) => ({ ...entry }))
}

function builtinInventoryEntry(ref: string, usage: readonly TemplateUsage[]): TemplateInventoryEntry {
  const content = builtinTemplateContent(ref) ?? ""
  const entryUsage = usageFor(usage, ref)
  return {
    ref,
    name: ref.slice("builtin:".length),
    kind: "builtin",
    source: ref,
    editable: false,
    exists: true,
    canonical: true,
    builtinOrigin: null,
    active: entryUsage.length > 0,
    usage: entryUsage,
    content,
    revision: contentHash(content),
    draftOperation: null,
  }
}

function draftOperationOf(
  state: TemplateFileStateLike | undefined,
  lastOp: { content: string | null; create?: boolean } | undefined,
  onDisk: boolean,
): TemplateInventoryEntry["draftOperation"] {
  if (state && state.candidate !== state.original) {
    if (state.candidate === undefined && state.original !== undefined) return "delete"
    if (state.original === undefined && state.candidate !== undefined) return "create"
    if (state.candidate !== undefined) return "update"
    return null
  }
  if (!lastOp) return null
  if (lastOp.content === null) return onDisk ? "delete" : null
  return onDisk ? "update" : "create"
}

function projectInventoryEntry(
  projectDir: string,
  ref: string,
  usage: readonly TemplateUsage[],
  draftStates: ReadonlyMap<string, TemplateFileStateLike>,
  draftLastOperations: InventoryBuildInput["draftLastOperations"],
  onDisk: boolean,
): TemplateInventoryEntry | undefined {
  const diskContent = onDisk ? readTextIfExists(resolveTemplatePath(projectDir, ref)!) : undefined
  const state = draftStates.get(ref)
  const lastOp = draftLastOperations?.get(ref)
  const draftOperation = draftOperationOf(state, lastOp, onDisk)
  if (!onDisk && state === undefined && lastOp?.content === null) return undefined
  let content = state?.candidate ?? diskContent ?? ""
  if (draftOperation === "delete") content = state?.original ?? diskContent ?? content
  const entryUsage = usageFor(usage, ref)
  return {
    ref,
    name: templateStem(ref),
    kind: "project",
    source: sourceLabelForRef(ref),
    editable: true,
    exists: onDisk,
    canonical: isCanonicalTemplateRef(ref),
    builtinOrigin: builtinOriginOf(ref) ?? null,
    active: entryUsage.length > 0,
    usage: entryUsage,
    content,
    revision: revisionOfText(diskContent),
    draftOperation,
  }
}

/** Builds the template inventory, available template refs and real assignment state from configuration and disk. */
export function buildTemplateInventory(input: InventoryBuildInput): TemplateInventory {
  const { projectDir, effective, sources, defaults, projectLayer, draftLastOperations } = input
  const draftStates = new Map((input.draftTemplateFiles ?? []).map((state) => [state.ref, state]))
  const usage = templateReferences(effective)
  const entries: TemplateInventoryEntry[] = builtinTemplates().map((ref) => builtinInventoryEntry(ref, usage))
  const diskRefs = new Set(projectTemplateRefs(projectDir))
  const draftRefs = new Set<string>([...diskRefs, ...draftStates.keys()])
  for (const ref of [...draftRefs].sort((left, right) => left.localeCompare(right))) {
    const entry = projectInventoryEntry(projectDir, ref, usage, draftStates, draftLastOperations, diskRefs.has(ref))
    if (entry) entries.push(entry)
  }
  return {
    templates: entries,
    availableTemplates: entries.map((entry) => entry.ref),
    assignments: buildAssignments(effective, defaults, projectLayer, sources),
    requireAcceptanceCriteria: requireAcceptanceCriteriaOf(effective),
  }
}

/** Project template refs discovered under `.dev-rover/` by the real loader. */
export function projectTemplateRefs(projectDir: string): string[] {
  return projectTemplates(projectDir)
}

function buildAssignments(
  effective: Record<string, unknown>,
  defaults: Record<string, unknown>,
  projectLayer: Record<string, unknown> | undefined,
  sources: Sources,
): TemplateAssignments {
  const defaultPlan = asStringMap(own(own(defaults, "plan"), "templates"))
  const effectivePlan = asStringMap(own(own(effective, "plan"), "templates"))
  const projectPlan = asNullableStringMap(own(own(projectLayer, "plan"), "templates"))
  const types = new Set<string>([...Object.keys(defaultPlan), ...Object.keys(effectivePlan), ...Object.keys(projectPlan)])
  const ordered = [...types].sort((left, right) => {
    if (left === "*") return -1
    if (right === "*") return 1
    return left.localeCompare(right)
  })
  const plan: PlanTemplateAssignment[] = ordered.map((type) => {
    const pathName = `plan.templates.${type}`
    const explicitInProject = Object.hasOwn(projectPlan, type)
    const explicitValue = explicitInProject ? projectPlan[type]! : undefined
    const effectiveValue = effectivePlan[type]
    return {
      type,
      path: pathName,
      effective: effectiveValue ?? null,
      explicitInProject,
      ...(explicitInProject ? { explicitValue: explicitValue ?? null } : {}),
      source: sources[pathName] ?? sourceOf(sources, pathName),
      required: type === "*",
    }
  })
  const effectiveExplore = own(own(effective, "explore"), "templates")
  const projectExplore = own(own(projectLayer, "explore"), "templates")
  const exploreAssignment = (key: "container" | "item"): ExploreTemplateAssignment => {
    const pathName = `explore.templates.${key}`
    const projectValue = own(projectExplore, key)
    const explicitInProject = typeof projectValue === "string"
    const effectiveValue = own(effectiveExplore, key)
    return {
      path: pathName,
      effective: typeof effectiveValue === "string" ? effectiveValue : "",
      explicitInProject,
      ...(explicitInProject ? { explicitValue: projectValue as string } : {}),
      source: sources[pathName] ?? sourceOf(sources, pathName),
    }
  }
  return {
    plan,
    explore: {
      container: exploreAssignment("container"),
      item: exploreAssignment("item"),
    },
  }
}

function asStringMap(value: unknown): Record<string, string> {
  if (!isPlainObject(value)) return {}
  const map: Record<string, string> = {}
  for (const [key, item] of Object.entries(value)) if (typeof item === "string") map[key] = item
  return map
}

function asNullableStringMap(value: unknown): Record<string, string | null> {
  if (!isPlainObject(value)) return {}
  const map: Record<string, string | null> = {}
  for (const [key, item] of Object.entries(value)) {
    if (typeof item === "string" || item === null) map[key] = item
  }
  return map
}

export interface TemplatePreviewInput {
  readonly ref: string
  readonly content: string
  readonly requireAcceptanceCriteria: boolean
  /** Whether the candidate configuration references this template from plan.templates. */
  readonly planReferenced?: boolean
}

function templatePreviewErrorMessage(ref: string, error: unknown): string {
  if (error instanceof TemplateError) return error.message
  const detail = error instanceof Error ? error.message : String(error)
  return `${ref}: ${detail}`
}

/** Server-side live preview: parses the draft Markdown with the real parser and applies the loader rules. */
export function previewTemplateContent(input: TemplatePreviewInput): TemplatePreview {
  const { ref, content } = input
  const requireAcceptanceCriteria = input.requireAcceptanceCriteria && input.planReferenced !== false
  let template: Template
  try {
    template = parseTemplate(content, ref)
  } catch (error) {
    return { ref, valid: false, acceptanceCriteriaRequired: requireAcceptanceCriteria, template: null, errors: [templatePreviewErrorMessage(ref, error)] }
  }
  const errors: string[] = []
  if (requireAcceptanceCriteria) {
    const missing = missingAcceptanceCriteria(template)
    if (missing) errors.push(`${ref}: ${missing}`)
  }
  return {
    ref,
    valid: errors.length === 0,
    acceptanceCriteriaRequired: requireAcceptanceCriteria,
    template: {
      name: template.name,
      guidance: template.guidance,
      sections: template.sections.map((section) => ({
        title: section.title,
        required: section.required,
        acceptanceCriteria: section.acceptanceCriteria,
        route: section.route,
        guidance: section.guidance,
      })),
    },
    errors,
  }
}

export interface CandidateTemplateValidationInput {
  readonly projectDir: string
  readonly effective: Record<string, unknown>
  readonly sources: Sources
  readonly templateFiles: readonly TemplateFileStateLike[]
  /** Absolute path -> candidate content, or undefined when the draft deletes the file. */
  readonly overlay: ReadonlyMap<string, string | undefined>
}

function candidateTextFor(projectDir: string, ref: string, overlay: ReadonlyMap<string, string | undefined>): string | undefined {
  const target = resolveTemplatePath(projectDir, ref)
  if (target && overlay.has(target)) return overlay.get(target)
  if (target) return readTextIfExists(target)
  return readTextIfExists(path.resolve(projectDir, ".dev-rover", ref))
}

function templateReasonFromError(ref: string, error: unknown): string {
  const message = error instanceof Error ? error.message : String(error)
  return message.startsWith(`${ref}: `) ? message.slice(ref.length + 2) : message
}

/**
 * Validates every template reference of the candidate effective configuration through the real parser
 * and the loader's acceptance-criteria rule, using in-memory template file drafts over disk content.
 */
export function candidateTemplateIssues(input: CandidateTemplateValidationInput): ConfigValidationIssue[] {
  const { projectDir, effective, sources, templateFiles, overlay } = input
  const requireAcceptanceCriteria = requireAcceptanceCriteriaOf(effective)
  const issues: ConfigValidationIssue[] = []
  const add = issueCollector(issues)
  for (const file of templateFiles) {
    collectDraftTemplateFileIssues(file, effective, requireAcceptanceCriteria, add)
  }
  for (const reference of templateReferences(effective)) {
    const problem = candidateTemplateProblem(reference.value, reference.scope === "plan", projectDir, overlay, requireAcceptanceCriteria)
    if (!problem) continue
    add({
      source: sources[reference.key] ?? projectConfigLabel(projectDir),
      path: reference.key,
      message: `${reference.value}: ${problem}`,
    })
  }
  return issues
}

type IssueCollector = (issue: ConfigValidationIssue) => void

function issueCollector(issues: ConfigValidationIssue[]): IssueCollector {
  const seen = new Set<string>()
  return (issue) => {
    const key = `${issue.source}\u0000${issue.path ?? ""}\u0000${issue.message}`
    if (seen.has(key)) return
    seen.add(key)
    issues.push(issue)
  }
}

function collectDraftTemplateFileIssues(
  file: TemplateFileStateLike,
  effective: Record<string, unknown>,
  requireAcceptanceCriteria: boolean,
  add: IssueCollector,
): void {
  if (file.original === file.candidate) return
  if (file.candidate === undefined) {
    const references = referencesFor(effective, file.ref)
    if (references.length > 0) {
      add({
        source: file.source,
        path: file.source,
        message: `Cannot delete ${file.source}: it is still referenced by ${references.map((reference) => reference.key).join(", ")}.`,
      })
    }
    return
  }
  let template: Template
  try {
    template = parseTemplate(file.candidate, file.ref)
  } catch (error) {
    add({ source: file.source, path: file.source, message: draftTemplateErrorMessage(file.ref, error) })
    return
  }
  if (!requireAcceptanceCriteria) return
  if (!referencesFor(effective, file.ref).some((reference) => reference.scope === "plan")) return
  const missing = missingAcceptanceCriteria(template)
  if (missing) add({ source: file.source, path: file.source, message: `${file.ref}: ${missing}` })
}

function draftTemplateErrorMessage(ref: string, error: unknown): string {
  if (error instanceof TemplateError) return error.message
  return templateReasonFromError(ref, error)
}

function candidateTemplateProblem(
  ref: string,
  plan: boolean,
  projectDir: string,
  overlay: ReadonlyMap<string, string | undefined>,
  requireAcceptanceCriteria: boolean,
): string | undefined {
  const builtin = BUILTIN_REF.exec(ref)
  if (builtin) {
    const content = builtinTemplateContent(ref)
    if (content === undefined) return `no built-in template "${builtin[1]}"`
    return parsedTemplateProblem(content, ref, plan && requireAcceptanceCriteria)
  }
  const content = candidateTextFor(projectDir, ref, overlay)
  if (content === undefined) {
    const target = resolveTemplatePath(projectDir, ref) ?? path.resolve(projectDir, ".dev-rover", ref)
    return `file not found: ${target}`
  }
  return parsedTemplateProblem(content, ref, plan && requireAcceptanceCriteria)
}

function parsedTemplateProblem(content: string, ref: string, requireAcceptanceCriteria: boolean): string | undefined {
  let template: Template
  try {
    template = parseTemplate(content, ref)
  } catch (error) {
    return templateReasonFromError(ref, error)
  }
  if (!requireAcceptanceCriteria) return undefined
  return missingAcceptanceCriteria(template)
}
