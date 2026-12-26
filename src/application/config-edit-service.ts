import { randomBytes } from "node:crypto"
import { existsSync, realpathSync, statSync } from "node:fs"
import { chmod, mkdir, open, rename, rm } from "node:fs/promises"
import path from "node:path"
import { isDeepStrictEqual } from "node:util"
import { applyEdits, createScanner, findNodeAtLocation, modify, parse, parseTree, type Node, type ParseError } from "jsonc-parser"
import { defaultUserConfigPath, hubRepoFile } from "../config/load.ts"
import { defaults } from "../config/defaults.ts"
import { mergeLayer } from "../config/merge.ts"
import { isPlainObject } from "../config/jsonc.ts"
import { pinRepoSettings } from "../config/pin.ts"
import { isCredentialPath, redactConfiguredValue, redactSubstitutions } from "../config/redact.ts"
import type { ConfigIssue, DiscoveryConfig } from "../config/index.ts"
import { CONFIG_SCHEMA, ignoreLocalConfig, projectConfigText, projectScaffold } from "../plugin/init.ts"
import { workflowProblems } from "../config/workflow.ts"
import type { DevRoverConfig } from "../config/types.ts"
import { augmentWorkflowProperties, buildWorkflowModel } from "./workflow-model.ts"
import { buildRehearsalCatalog, buildRehearsalSimulation } from "./rehearsal/catalog.ts"
import { buildIntegrationCatalog, configuredAdapterPackages } from "./integrations/catalog.ts"
import { validateIntegrationConfiguration } from "./integrations/validate.ts"
import { buildWorkItemsLifecycle, type LifecycleBuildInput } from "./work-items-lifecycle.ts"
import {
  buildTemplateInventory,
  builtinOriginOf,
  candidateTemplateIssues,
  canonicalTemplateRef,
  isCanonicalTemplateRef,
  isSafeTemplateRef,
  previewTemplateContent,
  projectTemplateRefs,
  referencesFor,
  resolveTemplatePath,
  templateReferences,
  type TemplateFileStateLike,
} from "./work-items-templates.ts"
import { builtinTemplateContent } from "../template/index.ts"
import type {
  ConfigContext,
  ConfigFileChange,
  ConfigFileId,
  ConfigPreviewRequest,
  ConfigPreviewResponse,
  ConfigProperty,
  ConfigPropertyEdit,
  ConfigRevisions,
  ConfigSaveFileResult,
  ConfigSaveRequest,
  ConfigSaveResponse,
  ConfigSensitiveChange,
  ConfigStatus,
  ConfigValidationIssue,
  CreationShapeId,
  RehearsalCatalogRequest,
  RehearsalCatalogResponse,
  RehearsalDraftIssue,
  RehearsalSimulateRequest,
  RehearsalSimulateResponse,
  TemplateFileEdit,
  TemplateInventory,
  TemplateOverrideRequest,
  TemplateOverrideResponse,
  TemplatePreview,
  TemplatePreviewRequest,
  TemplateRemoveRequest,
  TemplateRemoveResponse,
  TemplateResetRequest,
  TemplateResetResponse,
  TemplateUsage,
  WorkflowResponse,
  WorkItemsLifecycleResponse,
} from "../ui/contracts/index.ts"
import { ProjectsRegistryStore } from "../ui/server/registry.ts"
import { PRESENTATION } from "./config-catalog.ts"
import { readConfigProvenance, type ConfigReadInput, type ConfigReadResolution, type ConfigReadSuccess } from "./config-provenance.ts"
import { buildConfigProperties, unconfiguredGuidance } from "./config-service.ts"
import { runConfigDoctor, type ConfigDoctorContext } from "./config-doctor.ts"
import { readTextIfExists, revisionOfFile, revisionOfText, textDiff } from "./config-files.ts"
import { discoverRepositories, resolveRepositorySelector, safeRepositorySelector, SAFE_REPOSITORY_NAME, type ResolvedRepository } from "./project-context.ts"
import { repositoryTargets, resolveRepositoryTarget } from "./repository-targets.ts"

export interface ConfigEditServiceOptions {
  readonly registryPath: string
  readonly env?: Record<string, string | undefined>
  readonly home?: string
  readonly userConfigPath?: string
  /** Test seam for failure injection: replaces the temporary file rename. */
  readonly replaceFile?: (temp: string, target: string) => Promise<void>
  /** Test seam: runs after candidate validation and before the immediate pre-write revision recheck. */
  readonly beforeRevisionRecheck?: () => void | Promise<void>
  readonly doctor?: ConfigDoctorContext
}

export type ConfigScopeError =
  | { kind: "unknown-project" }
  | { kind: "project-unavailable" }
  | { kind: "unsafe-repository"; message: string }
  | { kind: "unknown-repository" }

export type ConfigPreviewOutcome =
  | { kind: "response"; response: ConfigPreviewResponse }
  | ConfigScopeError
  | { kind: "request-invalid"; message: string; path: string }

export type WorkflowOutcome =
  | { kind: "response"; response: WorkflowResponse }
  | ConfigScopeError
  | { kind: "request-invalid"; message: string; path: string }

export type RehearsalCatalogOutcome =
  | { kind: "response"; response: RehearsalCatalogResponse }
  | ConfigScopeError
  | { kind: "request-invalid"; message: string; path: string }

export type RehearsalSimulationOutcome =
  | { kind: "response"; response: RehearsalSimulateResponse }
  | ConfigScopeError
  | { kind: "request-invalid"; message: string; path: string }

export type WorkItemsLifecycleOutcome =
  | { kind: "response"; response: WorkItemsLifecycleResponse }
  | ConfigScopeError
  | { kind: "request-invalid"; message: string; path: string }

export type TemplateInventoryOutcome =
  | { kind: "response"; response: TemplateInventory }
  | ConfigScopeError
  | { kind: "request-invalid"; message: string; path: string }

export type TemplatePreviewOutcome =
  | { kind: "response"; response: TemplatePreview }
  | ConfigScopeError
  | { kind: "request-invalid"; message: string; path: string }

export type TemplateActionOutcome =
  | { kind: "response"; response: TemplateOverrideResponse | TemplateResetResponse | TemplateRemoveResponse }
  | ConfigScopeError
  | { kind: "conflict"; files: string[]; message: string }
  | { kind: "request-invalid"; message: string; path: string }

export type ConfigSaveOutcome =
  | { kind: "response"; response: ConfigSaveResponse }
  | ConfigScopeError
  | { kind: "conflict"; files: string[]; message: string }
  | { kind: "invalid"; issues: ConfigIssue[] }
  | { kind: "unchanged" }
  | { kind: "request-invalid"; message: string; path: string }

export type ConfigCandidateOutcome =
  | {
    kind: "candidate"
    projectDir: string
    projectKind: "single" | "hub"
    repoDir?: string
    repoName?: string
    fileContents: ReadonlyMap<string, string>
    revisions: ConfigRevisions
  }
  | ConfigScopeError
  | { kind: "request-invalid"; message: string; path: string }

interface ProjectEntryLike {
  id: string
  name: string
  path: string
  kind: "single" | "hub"
}

interface EditScope {
  readonly projectDir: string
  readonly kind: "single" | "hub"
  readonly context: ConfigContext
  readonly repoDir?: string
  readonly repoName?: string
}

type ScopeOutcome = { kind: "scope"; scope: EditScope } | ConfigScopeError

interface FileState {
  readonly id: ConfigFileId
  readonly path: string
  readonly source: string
  readonly editable: boolean
  readonly original: string | undefined
  candidate: string | undefined
  readonly baseRevision: string | null
  /** Template path relative to `.dev-rover/` for template Markdown file states. */
  readonly templateRef?: string
}

interface CandidateChange {
  readonly file: FileState
  readonly operation: "create" | "update" | "delete"
  readonly previousRevision: string | null
  readonly revision: string | null
}

interface CandidateBuild {
  readonly files: FileState[]
  readonly changes: CandidateChange[]
  readonly fileContents: Map<string, string>
}

class EditRequestError extends Error {
  readonly path: string
  readonly code: string | undefined
  readonly file: string | undefined

  constructor(message: string, field: string, code?: string, file?: string) {
    super(message)
    this.name = "EditRequestError"
    this.path = field
    this.code = code
    this.file = file
  }
}

const PARTIAL_FAILURE_GUIDANCE =
  "Some files were written and others were not. Nothing was rolled back: reload the latest files, review the remaining changes and save again after confirming. Already-written edits become no-ops on reload."

/**
 * Configuration preview and save service for the embedded UI. Clients submit property edits
 * targeting logical layers only; the server resolves the selected project, repository and file
 * paths, validates all candidates together through the real loader, and atomically writes only
 * after every revision check passes.
 */
export class ConfigEditService {
  private readonly store: ProjectsRegistryStore
  private readonly env: Record<string, string | undefined>
  private readonly home: string | undefined
  private readonly userConfigPath: string | undefined
  private readonly replaceFile: (temp: string, target: string) => Promise<void>
  private readonly beforeRevisionRecheck: (() => void | Promise<void>) | undefined
  private readonly doctorContext: ConfigDoctorContext | undefined
  private tail: Promise<void> = Promise.resolve()

  constructor(options: ConfigEditServiceOptions) {
    this.store = new ProjectsRegistryStore({ filePath: options.registryPath })
    this.env = options.env ?? process.env
    this.home = options.home
    this.userConfigPath = options.userConfigPath
    this.replaceFile = options.replaceFile ?? ((temp, target) => rename(temp, target))
    this.beforeRevisionRecheck = options.beforeRevisionRecheck
    this.doctorContext = options.doctor
  }

  /** Builds a candidate preview; never writes, never executes commands, hooks or adapters. */
  async preview(projectId: string, selector: string | undefined, request: ConfigPreviewRequest): Promise<ConfigPreviewOutcome> {
    const scopeOutcome = await this.resolveScope(projectId, selector)
    if (scopeOutcome.kind !== "scope") return scopeOutcome
    const scope = scopeOutcome.scope
    try {
      const files = this.readFiles(scope)
      const built = this.buildCandidate(scope, files, request.edits, request.createInitial === true, request.creationShape, request.templateFiles)
      const resolution = this.resolveCandidate(scope, built.fileContents)
      return { kind: "response", response: this.previewResponse(scope, built, resolution, request.edits) }
    } catch (error) {
      if (error instanceof EditRequestError) return { kind: "request-invalid", message: error.message, path: error.path }
      throw error
    }
  }

  /**
   * Builds the unsaved candidate file contents in memory for read-only consumers such as the
   * repositories scan and connection-test service. It never writes and never executes commands,
   * modules or hooks.
   */
  async candidate(projectId: string, selector: string | undefined, request: ConfigPreviewRequest): Promise<ConfigCandidateOutcome> {
    const scopeOutcome = await this.resolveScope(projectId, selector)
    if (scopeOutcome.kind !== "scope") return scopeOutcome
    const scope = scopeOutcome.scope
    try {
      const files = this.readFiles(scope)
      const built = this.buildCandidate(scope, files, request.edits, request.createInitial === true, request.creationShape, request.templateFiles)
      return {
        kind: "candidate",
        projectDir: scope.projectDir,
        projectKind: scope.kind,
        ...(scope.repoDir ? { repoDir: scope.repoDir } : {}),
        ...(scope.repoName ? { repoName: scope.repoName } : {}),
        fileContents: built.fileContents,
        revisions: revisionsOfFiles(files),
      }
    } catch (error) {
      if (error instanceof EditRequestError) return { kind: "request-invalid", message: error.message, path: error.path }
      throw error
    }
  }

  /** Builds the five-tab workflow model and its preview from the draft without writing anything. */
  async workflow(projectId: string, selector: string | undefined, request?: ConfigPreviewRequest): Promise<WorkflowOutcome> {
    const scopeOutcome = await this.resolveScope(projectId, selector)
    if (scopeOutcome.kind !== "scope") return scopeOutcome
    const scope = scopeOutcome.scope
    try {
      const files = this.readFiles(scope)
      const edits = request?.edits ?? []
      const built = this.buildCandidate(scope, files, edits, request?.createInitial === true, request?.creationShape, request?.templateFiles)
      const resolution = this.resolveCandidate(scope, built.fileContents)
      const preview = this.previewResponse(scope, built, resolution, edits)
      const effective = resolution.kind === "invalid" ? undefined : resolution.effective
      const substitutions = resolution.kind === "invalid" ? [] : resolution.substitutions
      const properties = resolution.kind === "invalid" ? [] : augmentWorkflowProperties(preview.properties, effective!, substitutions)
      const augmented: ConfigPreviewResponse = { ...preview, properties }
      const model = buildWorkflowModel({
        status: augmented.status,
        context: augmented.context,
        effective,
        properties,
        valid: augmented.valid,
        issues: augmented.issues,
        substitutions,
      })
      return { kind: "response", response: { model, preview: augmented } }
    } catch (error) {
      if (error instanceof EditRequestError) return { kind: "request-invalid", message: error.message, path: error.path }
      throw error
    }
  }

  /** Builds the rehearsal catalog from the candidate draft; never writes and never falls back. */
  async rehearsalCatalog(projectId: string, selector: string | undefined, request?: RehearsalCatalogRequest): Promise<RehearsalCatalogOutcome> {
    const scopeOutcome = await this.resolveScope(projectId, selector)
    if (scopeOutcome.kind !== "scope") return scopeOutcome
    const scope = scopeOutcome.scope
    try {
      const draft = this.resolveRehearsalDraft(scope, request)
      const response = buildRehearsalCatalog({
        effective: draft.effective,
        valid: draft.valid,
        issues: draft.issues,
        ...(request?.fixtureId ? { selectedFixtureId: request.fixtureId } : {}),
      })
      return { kind: "response", response }
    } catch (error) {
      if (error instanceof EditRequestError) return { kind: "request-invalid", message: error.message, path: error.path }
      throw error
    }
  }

  /** Simulates one fixture/scenario from the candidate draft; pure simulation, no writes or fallback. */
  async rehearsalSimulate(projectId: string, selector: string | undefined, request: RehearsalSimulateRequest): Promise<RehearsalSimulationOutcome> {
    const scopeOutcome = await this.resolveScope(projectId, selector)
    if (scopeOutcome.kind !== "scope") return scopeOutcome
    const scope = scopeOutcome.scope
    try {
      const draft = this.resolveRehearsalDraft(scope, request)
      const response = buildRehearsalSimulation({
        effective: draft.effective,
        valid: draft.valid,
        issues: draft.issues,
        request,
      })
      return { kind: "response", response }
    } catch (error) {
      if (error instanceof EditRequestError) return { kind: "request-invalid", message: error.message, path: error.path }
      throw error
    }
  }

  private resolveRehearsalDraft(
    scope: EditScope,
    request: { edits: readonly ConfigPropertyEdit[]; createInitial?: boolean; creationShape?: CreationShapeId; templateFiles?: readonly TemplateFileEdit[] } | undefined,
  ): { effective: Record<string, unknown> | undefined; valid: boolean; issues: RehearsalDraftIssue[] } {
    const files = this.readFiles(scope)
    const edits = request?.edits ?? []
    const built = this.buildCandidate(scope, files, edits, request?.createInitial === true, request?.creationShape, request?.templateFiles)
    const resolution = this.resolveCandidate(scope, built.fileContents)
    const preview = this.previewResponse(scope, built, resolution, edits)
    const issues: RehearsalDraftIssue[] = preview.issues.map((issue) => ({
      source: issue.source,
      path: issue.path ?? "config",
      message: issue.message,
    }))
    return {
      effective: resolution.kind === "invalid" ? undefined : resolution.effective,
      valid: preview.valid && resolution.kind !== "invalid",
      issues,
    }
  }

  /** Builds the Work items lifecycle model and its configuration preview from the draft without writing. */
  async workItemsLifecycle(projectId: string, selector: string | undefined, request?: ConfigPreviewRequest): Promise<WorkItemsLifecycleOutcome> {
    const scopeOutcome = await this.resolveScope(projectId, selector)
    if (scopeOutcome.kind !== "scope") return scopeOutcome
    const scope = scopeOutcome.scope
    try {
      const files = this.readFiles(scope)
      const edits = request?.edits ?? []
      const built = this.buildCandidate(scope, files, edits, request?.createInitial === true, request?.creationShape, request?.templateFiles)
      const resolution = this.resolveCandidate(scope, built.fileContents)
      const preview = this.previewResponse(scope, built, resolution, edits)
      const lifecycle = buildWorkItemsLifecycle(this.lifecycleInput(scope, files, resolution))
      return { kind: "response", response: { lifecycle, preview } }
    } catch (error) {
      if (error instanceof EditRequestError) return { kind: "request-invalid", message: error.message, path: error.path }
      throw error
    }
  }

  /** Lists built-in and project templates with usage and real assignment state for the draft; never writes. */
  async templatesInventory(projectId: string, selector: string | undefined, request?: ConfigPreviewRequest): Promise<TemplateInventoryOutcome> {
    const scopeOutcome = await this.resolveScope(projectId, selector)
    if (scopeOutcome.kind !== "scope") return scopeOutcome
    const scope = scopeOutcome.scope
    try {
      const files = this.readFiles(scope)
      const built = this.buildCandidate(scope, files, request?.edits ?? [], request?.createInitial === true, request?.creationShape, request?.templateFiles)
      const raw = this.rawConfigFor(scope, files)
      const projectFile = files.find((file) => file.id === "project")
      const projectLayer = parseConfigLayerText(projectFile?.candidate) ?? {}
      const response = buildTemplateInventory({
        projectDir: scope.projectDir,
        effective: raw.effective,
        sources: raw.sources,
        defaults: defaults(),
        projectLayer,
        draftTemplateFiles: templateFileStatesOf(built.files),
      })
      return { kind: "response", response }
    } catch (error) {
      if (error instanceof EditRequestError) return { kind: "request-invalid", message: error.message, path: error.path }
      throw error
    }
  }

  /** Parses draft template Markdown with the real parser and the loader acceptance-criteria rule; never writes. */
  async templatePreview(projectId: string, selector: string | undefined, request: TemplatePreviewRequest): Promise<TemplatePreviewOutcome> {
    const scopeOutcome = await this.resolveScope(projectId, selector)
    if (scopeOutcome.kind !== "scope") return scopeOutcome
    const scope = scopeOutcome.scope
    try {
      if (!/^builtin:[a-z0-9-]+$/.test(request.ref) && !isSafeTemplateRef(request.ref)) {
        throw new EditRequestError("Invalid template reference.", "ref")
      }
      const files = this.readFiles(scope)
      const draft = request.draft
      const built = this.buildCandidate(scope, files, draft?.edits ?? [], draft?.createInitial === true, draft?.creationShape, draft?.templateFiles)
      const resolution = this.resolveCandidate(scope, built.fileContents)
      const effective = resolution.kind === "invalid" ? this.rawConfigFor(scope, files).effective : resolution.effective
      const tracker = ownValue(effective, "tracker")
      const requireAcceptanceCriteria = ownValue(tracker, "require_acceptance_criteria") !== false
      const planReferenced = templateReferences(effective).some((reference) => reference.scope === "plan" && reference.value === request.ref)
      const response = previewTemplateContent({ ref: request.ref, content: request.content, requireAcceptanceCriteria, planReferenced })
      return { kind: "response", response }
    } catch (error) {
      if (error instanceof EditRequestError) return { kind: "request-invalid", message: error.message, path: error.path }
      throw error
    }
  }

  /** Adds a project override of a built-in template and re-points every referencing key in one action. */
  async overrideTemplate(projectId: string, selector: string | undefined, request: TemplateOverrideRequest): Promise<TemplateActionOutcome> {
    const scopeOutcome = await this.resolveScope(projectId, selector)
    if (scopeOutcome.kind !== "scope") return scopeOutcome
    const scope = scopeOutcome.scope
    try {
      if (!/^builtin:[a-z0-9-]+$/.test(request.ref)) throw new EditRequestError("Only a built-in template can be overridden.", "ref")
      const content = builtinTemplateContent(request.ref)
      if (content === undefined) throw new EditRequestError(`Unknown built-in template "${request.ref}".`, "ref")
      const name = request.ref.slice("builtin:".length)
      const targetRef = canonicalTemplateRef(name)
      const targetPath = resolveTemplatePath(scope.projectDir, targetRef)!
      const draftOps = request.draft?.templateFiles ?? []
      const draftTouchesTarget = draftOps.some((operation) => operation.path === targetRef && operation.content !== null)
      if (existsSync(targetPath) || draftTouchesTarget) {
        return { kind: "conflict", files: [`.dev-rover/${targetRef}`], message: `Template .dev-rover/${targetRef} already exists. Choose another name.` }
      }
      const files = this.readFiles(scope)
      const draft = request.draft
      this.buildCandidate(scope, files, draft?.edits ?? [], draft?.createInitial === true, draft?.creationShape, draft?.templateFiles)
      const raw = this.rawConfigFor(scope, files)
      const references = referencesFor(raw.effective, request.ref)
      const edits: ConfigPropertyEdit[] = references.map((reference) => ({
        kind: "set",
        layer: "project",
        path: reference.key,
        value: targetRef,
      }))
      const response: TemplateOverrideResponse = {
        edits,
        templateFile: { path: targetRef, content, create: true },
      }
      return { kind: "response", response }
    } catch (error) {
      if (error instanceof EditRequestError) return { kind: "request-invalid", message: error.message, path: error.path }
      throw error
    }
  }

  /** Re-points keys referencing a built-in override back to the built-in and deletes only unreferenced files. */
  async resetTemplate(projectId: string, selector: string | undefined, request: TemplateResetRequest): Promise<TemplateActionOutcome> {
    const scopeOutcome = await this.resolveScope(projectId, selector)
    if (scopeOutcome.kind !== "scope") return scopeOutcome
    const scope = scopeOutcome.scope
    try {
      const builtinRef = builtinOriginOf(request.path)
      if (!isCanonicalTemplateRef(request.path) || builtinRef === undefined) {
        throw new EditRequestError("Only a canonical project override of a built-in template can be reset.", "path")
      }
      const draft = request.draft
      const targetPath = resolveTemplatePath(scope.projectDir, request.path)!
      const draftCreatesTarget = (draft?.templateFiles ?? []).some((operation) => operation.path === request.path && operation.content !== null)
      if (!existsSync(targetPath) && !draftCreatesTarget) {
        throw new EditRequestError(`Template .dev-rover/${request.path} does not exist.`, "path")
      }
      const files = this.readFiles(scope)
      this.buildCandidate(scope, files, draft?.edits ?? [], draft?.createInitial === true, draft?.creationShape, draft?.templateFiles)
      const raw = this.rawConfigFor(scope, files)
      const references = referencesFor(raw.effective, request.path)
      const edits: ConfigPropertyEdit[] = references.map((reference) => ({
        kind: "set",
        layer: "project",
        path: reference.key,
        value: builtinRef,
      }))
      const combinedEdits = [...(draft?.edits ?? []), ...edits]
      const afterFiles = this.readFiles(scope)
      this.buildCandidate(scope, afterFiles, combinedEdits, draft?.createInitial === true, draft?.creationShape, draft?.templateFiles)
      const afterRaw = this.rawConfigFor(scope, afterFiles)
      const remaining = referencesFor(afterRaw.effective, request.path) as TemplateUsage[]
      const response: TemplateResetResponse = remaining.length > 0
        ? { edits, templateFile: null, kept: true, remainingReferences: remaining }
        : { edits, templateFile: { path: request.path, content: null }, kept: false, remainingReferences: [] }
      return { kind: "response", response }
    } catch (error) {
      if (error instanceof EditRequestError) return { kind: "request-invalid", message: error.message, path: error.path }
      throw error
    }
  }

  /** Removes an unreferenced custom project template, reporting remaining references instead of deleting. */
  async removeTemplate(projectId: string, selector: string | undefined, request: TemplateRemoveRequest): Promise<TemplateActionOutcome> {
    const scopeOutcome = await this.resolveScope(projectId, selector)
    if (scopeOutcome.kind !== "scope") return scopeOutcome
    const scope = scopeOutcome.scope
    try {
      if (!isSafeTemplateRef(request.path)) throw new EditRequestError("Invalid template path.", "path")
      if (builtinOriginOf(request.path) !== undefined) {
        throw new EditRequestError("A built-in override is reset back to its built-in template, not removed directly.", "path")
      }
      const draft = request.draft
      const targetPath = resolveTemplatePath(scope.projectDir, request.path)!
      const draftCreatesTarget = (draft?.templateFiles ?? []).some((operation) => operation.path === request.path && operation.content !== null)
      if (!existsSync(targetPath) && !draftCreatesTarget) {
        throw new EditRequestError(`Template .dev-rover/${request.path} does not exist.`, "path")
      }
      const files = this.readFiles(scope)
      this.buildCandidate(scope, files, draft?.edits ?? [], draft?.createInitial === true, draft?.creationShape, draft?.templateFiles)
      const raw = this.rawConfigFor(scope, files)
      const remaining = referencesFor(raw.effective, request.path) as TemplateUsage[]
      const response: TemplateRemoveResponse = remaining.length > 0
        ? { templateFile: null, kept: true, remainingReferences: remaining }
        : { templateFile: { path: request.path, content: null }, kept: false, remainingReferences: [] }
      return { kind: "response", response }
    } catch (error) {
      if (error instanceof EditRequestError) return { kind: "request-invalid", message: error.message, path: error.path }
      throw error
    }
  }

  private lifecycleInput(scope: EditScope, files: FileState[], resolution: ConfigReadResolution): LifecycleBuildInput {
    if (resolution.kind !== "invalid") {
      const redacted = redactConfiguredValue(resolution.effective, "", resolution.substitutions)
      return {
        effective: isPlainObject(redacted) ? redacted : resolution.effective,
        defaults: resolution.defaults,
        provenance: resolution.provenance,
        sources: resolution.sources,
        projectDir: scope.projectDir,
      }
    }
    const raw = this.rawConfigFor(scope, files)
    return {
      effective: raw.effective,
      defaults: defaults(),
      provenance: {},
      sources: raw.sources,
      projectDir: scope.projectDir,
    }
  }

  private rawConfigFor(scope: EditScope, files: readonly FileState[]): { effective: Record<string, unknown>; sources: Record<string, string> } {
    const userPath = this.userConfigPath ?? defaultUserConfigPath(this.env, this.home)
    const candidateText = (id: ConfigFileId): string | undefined => files.find((file) => file.id === id)?.candidate
    return mergeRawConfigLayers([
      readTextIfExists(userPath),
      candidateText("project"),
      readTextIfExists(path.join(scope.projectDir, ".dev-rover", "config.local.jsonc")),
      candidateText("hub"),
      candidateText("repo"),
    ])
  }

  /** Saves through one serial queue: validates every candidate before any write and rechecks revisions twice. */
  save(projectId: string, selector: string | undefined, request: ConfigSaveRequest): Promise<ConfigSaveOutcome> {
    const run = this.tail.then(
      () => this.saveNow(projectId, selector, request),
      () => this.saveNow(projectId, selector, request),
    )
    this.tail = run.then(() => undefined, () => undefined)
    return run
  }

  private async saveNow(projectId: string, selector: string | undefined, request: ConfigSaveRequest): Promise<ConfigSaveOutcome> {
    const scopeOutcome = await this.resolveScope(projectId, selector)
    if (scopeOutcome.kind !== "scope") return scopeOutcome
    const scope = scopeOutcome.scope
    const prepared = this.prepareSave(scope, request)
    if (prepared.kind === "outcome") return prepared.outcome
    const resolution = this.resolveCandidate(scope, prepared.fileContents)
    if (resolution.kind === "invalid") return { kind: "invalid", issues: resolution.issues }
    const workflowIssues = workflowIssuesFor(resolution)
    if (workflowIssues.length > 0) return { kind: "invalid", issues: workflowIssues }
    const integrationIssues = validateIntegrationConfiguration(
      resolution.effective as unknown as DevRoverConfig,
      scope.projectDir,
      configSourceLabel(path.join(scope.projectDir, ".dev-rover", "config.jsonc"), scope.projectDir),
      resolution.substitutions,
      this.env,
    )
    if (integrationIssues.length > 0) return { kind: "invalid", issues: integrationIssues }
    const templateIssues = this.templateIssuesFor(scope, resolution, prepared.files)
    if (templateIssues.length > 0) return { kind: "invalid", issues: templateIssues }
    if (this.beforeRevisionRecheck) await this.beforeRevisionRecheck()
    const changedSinceRead = prepared.changes.filter((change) => revisionOfFile(change.file.path) !== change.previousRevision)
    if (changedSinceRead.length > 0) return this.conflictOutcome(changedSinceRead.map((change) => change.file.source))
    const written = await this.writeChanges(prepared.changes)
    const after = this.revisionsAfter(scope, prepared.changes)
    if (written.firstFailure !== undefined) {
      const response: ConfigSaveResponse = {
        status: "partial",
        files: written.results,
        revisions: after,
        guidance: PARTIAL_FAILURE_GUIDANCE,
      }
      return { kind: "response", response }
    }
    const doctor = await runConfigDoctor({
      projectDir: scope.projectDir,
      env: this.env,
      userConfigPath: this.userConfigPath ?? defaultUserConfigPath(this.env, this.home),
      ...(this.doctorContext ? { context: this.doctorContext } : {}),
    })
    const response: ConfigSaveResponse = {
      status: "saved",
      files: written.results,
      revisions: after,
      doctor,
    }
    return { kind: "response", response }
  }

  private prepareSaveErrorOutcome(files: readonly FileState[], request: ConfigSaveRequest, error: EditRequestError): ConfigSaveOutcome {
    if (error.code === "initial-exists") {
      const project = files.find((file) => file.id === "project")
      const source = project?.source ?? ".dev-rover/config.jsonc"
      if (!project || request.expectedRevisions.project !== project.baseRevision) {
        return this.conflictOutcome([source], "Project configuration already exists.")
      }
    }
    if (error.code === "template-exists" && error.file !== undefined) {
      return this.conflictOutcome([error.file], `Template file ${error.file} already exists.`)
    }
    if (error.code === "template-missing" && error.file !== undefined) {
      const expected = request.expectedRevisions.templates?.[error.file]
      if (typeof expected === "string") {
        return this.conflictOutcome([error.file], `Template file ${error.file} changed on disk.`)
      }
    }
    return { kind: "request-invalid", message: error.message, path: error.path }
  }

  private prepareSave(scope: EditScope, request: ConfigSaveRequest):
    | { kind: "ready"; changes: CandidateChange[]; fileContents: ReadonlyMap<string, string>; files: FileState[] }
    | { kind: "outcome"; outcome: ConfigSaveOutcome } {
    let files: FileState[] = []
    let built: CandidateBuild
    try {
      files = this.readFiles(scope)
      built = this.buildCandidate(scope, files, request.edits, request.createInitial === true, request.creationShape, request.templateFiles)
    } catch (error) {
      if (!(error instanceof EditRequestError)) throw error
      const outcome = this.prepareSaveErrorOutcome(files, request, error)
      return { kind: "outcome", outcome }
    }
    if (built.changes.length === 0) return { kind: "outcome", outcome: { kind: "unchanged" } }
    const stale = built.changes.filter((change) => {
      const expected = change.file.id === "template"
        ? request.expectedRevisions.templates?.[change.file.source]
        : request.expectedRevisions[change.file.id]
      return expected === undefined || expected !== change.previousRevision
    })
    const conflictFiles = stale.map((change) => change.file.source)
    if (request.createInitial === true && !built.changes.some((change) => change.file.id === "project")) {
      const project = built.files.find((file) => file.id === "project")
      if (project && project.original !== undefined && request.expectedRevisions.project !== project.baseRevision) {
        conflictFiles.push(project.source)
      }
    }
    if (conflictFiles.length > 0) {
      return { kind: "outcome", outcome: this.conflictOutcome(conflictFiles) }
    }
    return { kind: "ready", changes: built.changes, fileContents: built.fileContents, files: built.files }
  }

  private async writeChanges(changes: readonly CandidateChange[]): Promise<{ results: ConfigSaveFileResult[]; firstFailure: string | undefined }> {
    const results: ConfigSaveFileResult[] = []
    let firstFailure: string | undefined
    for (const change of changes) {
      if (firstFailure !== undefined) {
        results.push(this.fileResult(change.file, "untouched", revisionOfFile(change.file.path), "Not attempted because an earlier replacement failed."))
        continue
      }
      try {
        if (change.file.candidate === undefined) {
          await rm(change.file.path, { force: true })
          results.push(this.fileResult(change.file, "deleted", revisionOfFile(change.file.path), undefined))
        } else {
          await this.replaceAtomic(change.file, change.file.candidate)
          results.push(this.fileResult(change.file, "replaced", revisionOfText(change.file.candidate), undefined))
        }
      } catch (error) {
        firstFailure = errorMessage(error)
        results.push(this.fileResult(change.file, "untouched", revisionOfFile(change.file.path), firstFailure))
      }
    }
    return { results, firstFailure }
  }

  private async resolveScope(projectId: string, selector?: string): Promise<ScopeOutcome> {
    const registry = await this.store.read()
    const project = registry.projects.find((entry) => entry.id === projectId) as ProjectEntryLike | undefined
    if (!project) return { kind: "unknown-project" }
    if (!this.usableDirectory(project.path)) return { kind: "project-unavailable" }
    if (selector !== undefined && selector !== "" && !safeRepositorySelector(selector)) {
      return { kind: "unsafe-repository", message: "Invalid repository selector. Use a repository name, never a path." }
    }
    const projectDir = project.path
    const discovery = this.discoveryFor(projectDir)
    if (project.kind === "single") return singleScope(projectDir, selector, discovery)
    return hubScope(projectDir, selector, discovery)
  }

  private usableDirectory(dir: string): boolean {
    try {
      return existsSync(dir) && statSync(dir).isDirectory()
    } catch {
      return false
    }
  }

  private discoveryFor(projectDir: string): DiscoveryConfig {
    const base: ConfigReadInput = {
      projectDir,
      env: this.env,
      userConfigPath: this.userConfigPath ?? defaultUserConfigPath(this.env, this.home),
    }
    const preliminary = readConfigProvenance(base)
    if (preliminary.kind !== "invalid") {
      const repos = propertyValue(preliminary.effective, "repos")
      const discovery = isPlainObject(repos) ? repos.discovery : undefined
      return isPlainObject(discovery) ? discovery as DiscoveryConfig : {}
    }
    const text = readTextIfExists(path.join(projectDir, ".dev-rover", "config.jsonc"))
    if (text === undefined) return {}
    const parsed = parse(text, [], { allowTrailingComma: true, disallowComments: false })
    if (!isPlainObject(parsed) || !isPlainObject(parsed.repos) || !isPlainObject(parsed.repos.discovery)) return {}
    return parsed.repos.discovery as DiscoveryConfig
  }

  private readFiles(scope: EditScope): FileState[] {
    const projectRoot = path.resolve(scope.projectDir)
    const states: FileState[] = []
    states.push(this.fileState("project", projectRoot, [".dev-rover", "config.jsonc"], projectRoot, true, "project"))
    if (scope.repoName) {
      if (!SAFE_REPOSITORY_NAME.test(scope.repoName) || !safeRepositorySelector(scope.repoName)) {
        throw new EditRequestError("Invalid repository selector. Use a repository name, never a path.", "repo")
      }
      states.push(this.fileState("hub", projectRoot, [".dev-rover", "repos", `${scope.repoName}.jsonc`], projectRoot, true, "hub", hubRepoFile(projectRoot, scope.repoName)))
    }
    if (scope.repoDir) {
      const repoRoot = path.resolve(scope.repoDir)
      states.push(this.fileState("repo", repoRoot, [".dev-rover", "repo.jsonc"], projectRoot, true, "repo"))
    }
    states.push(this.fileState("gitignore", projectRoot, [".gitignore"], projectRoot, false, "gitignore"))
    return states
  }

  private fileState(
    id: ConfigFileId,
    rootDir: string,
    segments: string[],
    projectRoot: string,
    editable: boolean,
    field: string,
    explicitPath?: string,
  ): FileState {
    const logical = explicitPath ?? path.join(rootDir, ...segments)
    assertContained(projectRoot, logical, field)
    const original = readTextIfExists(logical)
    return {
      id,
      path: logical,
      source: configSourceLabel(logical, projectRoot),
      editable,
      original,
      candidate: original,
      baseRevision: revisionOfText(original),
    }
  }

  private buildCandidate(
    scope: EditScope,
    files: FileState[],
    edits: readonly ConfigPropertyEdit[],
    createInitial: boolean,
    creationShape?: CreationShapeId,
    templateFiles?: readonly TemplateFileEdit[],
  ): CandidateBuild {
    const project = files.find((file) => file.id === "project")!
    const gitignore = files.find((file) => file.id === "gitignore")!
    if (createInitial) this.applyInitialCandidate(scope, files, project, gitignore, edits, creationShape)
    for (const edit of edits) this.applyEditToFiles(scope, files, edit)
    for (const edit of templateFiles ?? []) this.applyTemplateFileEdit(scope, files, edit)
    const changes = collectChanges(files)
    const fileContents = new Map<string, string>()
    for (const change of changes) {
      if (change.file.candidate !== undefined) fileContents.set(change.file.path, change.file.candidate)
    }
    return { files, changes, fileContents }
  }

  private applyTemplateFileEdit(scope: EditScope, files: FileState[], edit: TemplateFileEdit): void {
    if (!isSafeTemplateRef(edit.path)) {
      throw new EditRequestError("Invalid template path. Use a relative Markdown path under .dev-rover/ with no traversal.", "template")
    }
    const ref = edit.path
    const absolute = resolveTemplatePath(scope.projectDir, ref)!
    assertContained(scope.projectDir, absolute, "template")
    const existing = files.find((file) => file.id === "template" && file.path === absolute)
    if (existing) {
      this.applyExistingTemplateState(scope, files, existing, edit)
      return
    }
    const original = readTextIfExists(absolute)
    this.assertTemplateEditTarget(scope, ref, edit, original, existsSync(absolute))
    files.push(templateFileState(ref, absolute, original, edit.content === null ? undefined : edit.content))
  }

  private assertTemplateEditTarget(scope: EditScope, ref: string, edit: TemplateFileEdit, original: string | undefined, existingOnDisk: boolean): void {
    if (original !== undefined) {
      if (!projectTemplateRefs(scope.projectDir).includes(ref)) {
        throw new EditRequestError("Only project template Markdown files discovered under .dev-rover/ can be edited.", "template")
      }
      if (edit.create === true) throw templateExistsError(ref)
      return
    }
    if (edit.content === null) throw templateMissingError(ref)
    if (!isCanonicalTemplateRef(ref)) {
      const message = "New templates can only be created at .dev-rover/templates/<safe-name>.md with a lowercase slug name."
      throw edit.create === true
        ? new EditRequestError(message, "template")
        : new EditRequestError(message, "template", "template-missing", `.dev-rover/${ref}`)
    }
    if (existingOnDisk) throw templateExistsError(ref)
  }

  private applyExistingTemplateState(scope: EditScope, files: FileState[], existing: FileState, edit: TemplateFileEdit): void {
    const ref = edit.path
    if (edit.create === true && existing.original !== undefined) throw templateExistsError(ref)
    if (edit.content === null) {
      if (existing.original === undefined) files.splice(files.indexOf(existing), 1)
      else existing.candidate = undefined
      return
    }
    if (existing.original !== undefined && !projectTemplateRefs(scope.projectDir).includes(ref)) {
      throw new EditRequestError("Only project template Markdown files discovered under .dev-rover/ can be edited.", "template")
    }
    existing.candidate = edit.content
  }

  private applyInitialCandidate(scope: EditScope, files: readonly FileState[], project: FileState, gitignore: FileState, edits: readonly ConfigPropertyEdit[], creationShape?: CreationShapeId): void {
    const scaffold = creationShape !== undefined
      ? creationBaseText(creationShape)
      : projectConfigText(projectScaffold(scope.projectDir))
    const ignored = gitignore.original ?? ""
    const updated = ignoreLocalConfig(ignored)
    if (project.original !== undefined) {
      // A partial initial save may already have written the scaffold plus draft edits: replay
      // leaves it as a no-op and completes only the still-missing .gitignore line.
      if (updated === ignored) {
        throw new EditRequestError("Project configuration already exists.", "project", "initial-exists")
      }
      const expected = initialProjectText(scaffold, edits, (projectText) => this.editContext(scope, files, { id: "project", text: projectText }))
      if (project.original !== expected) {
        throw new EditRequestError("Project configuration already exists.", "project", "initial-exists")
      }
      gitignore.candidate = updated
      return
    }
    project.candidate = scaffold
    if (updated !== ignored) gitignore.candidate = updated
  }

  private applyEditToFiles(scope: EditScope, files: readonly FileState[], edit: ConfigPropertyEdit): void {
    const target = files.find((file) => file.id === edit.layer)
    if (!target || !target.editable) throw new EditRequestError(`Layer ${edit.layer} is not writable.`, edit.layer)
    if (edit.layer === "project" && target.candidate === undefined) {
      throw new EditRequestError("Project configuration does not exist yet; create the initial configuration first.", "project")
    }
    if (edit.kind === "remove" && target.candidate === undefined) return
    const text = target.candidate ?? starterText(edit.layer)
    target.candidate = applyPropertyEdit(text, edit, this.editContext(scope, files, { id: edit.layer, text }))
  }

  /** Raw effective layers for shape resolution, never resolving environment or file substitutions. */
  private editContext(scope: EditScope, files: readonly FileState[], target: { id: ConfigFileId; text: string | undefined }): PropertyEditContext {
    const candidateText = (id: ConfigFileId): string | undefined => {
      if (id === target.id) return target.text
      return files.find((file) => file.id === id)?.candidate
    }
    const userPath = this.userConfigPath ?? defaultUserConfigPath(this.env, this.home)
    return {
      projectDir: scope.projectDir,
      effective: mergeRawConfigLayers([
        readTextIfExists(userPath),
        candidateText("project"),
        readTextIfExists(path.join(scope.projectDir, ".dev-rover", "config.local.jsonc")),
        candidateText("hub"),
        candidateText("repo"),
      ]).effective,
    }
  }

  private resolveCandidate(scope: EditScope, fileContents: ReadonlyMap<string, string>): ConfigReadResolution {
    const input: ConfigReadInput = {
      projectDir: scope.projectDir,
      ...(scope.repoDir ? { repoDir: scope.repoDir } : {}),
      ...(scope.repoName ? { repoName: scope.repoName } : {}),
      env: this.env,
      userConfigPath: this.userConfigPath ?? defaultUserConfigPath(this.env, this.home),
      fileContents,
    }
    return readConfigProvenance(input)
  }

  private previewResponse(scope: EditScope, built: CandidateBuild, resolution: ConfigReadResolution, edits: readonly ConfigPropertyEdit[]): ConfigPreviewResponse {
    const integrationIssues = resolution.kind === "invalid"
      ? []
      : validateIntegrationConfiguration(
        resolution.effective as unknown as DevRoverConfig,
        scope.projectDir,
        configSourceLabel(path.join(scope.projectDir, ".dev-rover", "config.jsonc"), scope.projectDir),
        resolution.substitutions,
        this.env,
      )
    const workflowIssues = resolution.kind === "invalid" ? [] : workflowIssuesFor(resolution).map((issue) => ({ source: issue.source, ...(issue.path !== undefined ? { path: issue.path } : {}), message: issue.message }))
    const templateIssues = resolution.kind === "invalid" ? [] : this.templateIssuesFor(scope, resolution, built.files)
    const valid = resolution.kind !== "invalid" && integrationIssues.length === 0 && workflowIssues.length === 0 && templateIssues.length === 0
    const issues = [...validationIssuesOf(resolution), ...integrationIssues, ...workflowIssues, ...templateIssues]
    const properties = resolution.kind === "invalid" ? [] : buildConfigProperties(resolution)
    const status = previewStatus(scope, resolution)
    const affectedFiles = built.changes.map((change) => previewFileChange(change))
    return {
      status,
      context: scope.context,
      layers: resolution.layers.map((layer) => ({ ...layer })),
      properties,
      warnings: [...resolution.warnings],
      valid,
      issues,
      revisions: revisionsOfFiles(built.files),
      affectedFiles,
      sensitiveChanges: sensitiveChangesFor(edits, properties),
      ...(status === "unconfigured" ? { guidance: unconfiguredGuidance() } : {}),
    }
  }

  private templateIssuesFor(scope: EditScope, resolution: ConfigReadSuccess, files: readonly FileState[]): ConfigValidationIssue[] {
    const templateFiles = templateFileStatesOf(files)
    const overlay = new Map<string, string | undefined>()
    for (const file of files) {
      if (file.id === "template") overlay.set(file.path, file.candidate)
    }
    return candidateTemplateIssues({
      projectDir: scope.projectDir,
      effective: resolution.effective,
      sources: resolution.sources,
      templateFiles,
      overlay,
    }).map((issue) => ({
      ...issue,
      message: redactSubstitutions(issue.message, resolution.substitutions),
    }))
  }

  private revisionsAfter(scope: EditScope, changes: readonly CandidateChange[]): ConfigRevisions {
    const revisions = this.revisionsOf(scope)
    const templateChanges = changes.filter((change) => change.file.id === "template")
    if (templateChanges.length === 0) return revisions
    const templates: Record<string, string | null> = { ...(revisions.templates ?? {}) }
    for (const change of templateChanges) templates[change.file.source] = revisionOfFile(change.file.path)
    return { ...revisions, templates }
  }

  private revisionsOf(scope: EditScope): ConfigRevisions {
    try {
      const files = this.readFiles(scope)
      return revisionsOfFiles(files)
    } catch {
      return { project: revisionOfFile(path.join(scope.projectDir, ".dev-rover", "config.jsonc")), hub: null, repo: null, gitignore: revisionOfFile(path.join(scope.projectDir, ".gitignore")) }
    }
  }

  private fileResult(file: FileState, status: "replaced" | "deleted" | "untouched", revision: string | null, error: string | undefined): ConfigSaveFileResult {
    return {
      layer: file.id,
      source: file.source,
      status,
      editable: file.editable,
      previousRevision: file.baseRevision,
      revision,
      ...(error !== undefined ? { error } : {}),
    }
  }

  private conflictOutcome(files: string[], detail?: string): ConfigSaveOutcome {
    const unique = [...new Set(files)]
    const named = unique.join(", ")
    const message = detail
      ? `${detail} Reload the latest files, review the updated changes and confirm saving again: ${named}.`
      : `Configuration changed on disk for ${named}. Reload the latest files, review the updated changes and confirm saving again.`
    return { kind: "conflict", files: unique, message }
  }

  private async replaceAtomic(file: FileState, content: string): Promise<void> {
    const directory = path.dirname(file.path)
    await mkdir(directory, { recursive: true })
    const temp = path.join(directory, `.${path.basename(file.path)}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`)
    let mode: number | undefined
    if (file.original !== undefined) {
      try {
        mode = statSync(file.path).mode & 0o777
      } catch {
        mode = undefined
      }
    }
    let handle: Awaited<ReturnType<typeof open>> | undefined
    try {
      handle = await open(temp, "w", mode ?? 0o644)
      await handle.writeFile(content, "utf8")
      await handle.sync()
      await handle.close()
      handle = undefined
      if (mode !== undefined) await chmod(temp, mode).catch(() => undefined)
      await this.replaceFile(temp, file.path)
    } catch (error) {
      if (handle) await handle.close().catch(() => undefined)
      await rm(temp, { force: true }).catch(() => undefined)
      throw error
    }
  }
}

function templateExistsError(ref: string): EditRequestError {
  return new EditRequestError(`Template file .dev-rover/${ref} already exists. Choose another name.`, "template", "template-exists", `.dev-rover/${ref}`)
}

function templateMissingError(ref: string): EditRequestError {
  return new EditRequestError(`Template file .dev-rover/${ref} does not exist.`, "template", "template-missing", `.dev-rover/${ref}`)
}

function templateFileState(ref: string, absolute: string, original: string | undefined, candidate: string | undefined): FileState {
  return {
    id: "template",
    path: absolute,
    source: `.dev-rover/${ref}`,
    editable: true,
    original,
    candidate,
    baseRevision: revisionOfText(original),
    templateRef: ref,
  }
}

function collectChanges(files: readonly FileState[]): CandidateChange[] {
  const changes: CandidateChange[] = []
  for (const file of files) {
    if (file.candidate === file.original) continue
    if (file.candidate === undefined && file.original === undefined) continue
    let operation: CandidateChange["operation"]
    if (file.original === undefined) operation = "create"
    else if (file.candidate === undefined) operation = "delete"
    else operation = "update"
    changes.push({
      file,
      operation,
      previousRevision: file.baseRevision,
      revision: revisionOfText(file.candidate),
    })
  }
  return changes
}

function templateFileStatesOf(files: readonly FileState[]): TemplateFileStateLike[] {
  return files
    .filter((file) => file.id === "template" && file.templateRef !== undefined)
    .map((file) => ({
      ref: file.templateRef!,
      source: file.source,
      original: file.original,
      candidate: file.candidate,
    }))
}

function validationIssuesOf(resolution: ConfigReadResolution): ConfigValidationIssue[] {
  if (resolution.kind !== "invalid") return []
  return resolution.issues.map((issue) => ({
    source: issue.source,
    ...(issue.path !== undefined ? { path: issue.path } : {}),
    message: issue.message,
  }))
}

function previewStatus(scope: EditScope, resolution: ConfigReadResolution): ConfigStatus {
  if (resolution.kind === "unconfigured") return "unconfigured"
  if (scope.context.repositoryPending) return "repository-pending"
  return "ok"
}

function previewFileChange(change: CandidateChange): ConfigFileChange {
  const redact = (text: string | undefined): string | undefined => {
    if (text === undefined) return undefined
    return change.file.id === "gitignore" || change.file.id === "template" ? text : redactJsoncCredentials(text)
  }
  const before = redact(change.file.original)
  const after = redact(change.file.candidate)
  return {
    layer: change.file.id,
    source: change.file.source,
    operation: change.operation,
    editable: change.file.editable,
    previousRevision: change.previousRevision,
    revision: change.revision,
    diff: textDiff(change.file.source, before, after),
  }
}

function initialProjectText(scaffold: string, edits: readonly ConfigPropertyEdit[], contextFor: (text: string) => PropertyEditContext): string {
  let text = scaffold
  for (const edit of edits) {
    if (edit.layer !== "project") continue
    text = applyPropertyEdit(text, edit, contextFor(text))
  }
  return text
}

function creationBaseText(shape: CreationShapeId): string {
  if (shape === "blank" || shape === "defaults") {
    return `${JSON.stringify({ $schema: CONFIG_SCHEMA }, null, 2)}\n`
  }
  return `${JSON.stringify({ $schema: CONFIG_SCHEMA, tracker: { adapter: "local-md" } }, null, 2)}\n`
}

function workflowIssuePath(problem: string): string {
  if (problem.includes("vcs.push_branch")) return "vcs.push_branch"
  if (problem.includes("forge.adapter")) return "forge.adapter"
  return "workflow"
}

function workflowIssuesFor(resolution: ConfigReadSuccess): ConfigIssue[] {
  return workflowProblems(resolution.effective as unknown as DevRoverConfig).map((problem) => {
    const workflowPath = workflowIssuePath(problem)
    return {
      source: resolution.sources[workflowPath] ?? ".dev-rover/config.jsonc",
      path: workflowPath,
      message: problem,
    }
  })
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function singleScope(projectDir: string, selector: string | undefined, discovery: DiscoveryConfig): ScopeOutcome {
  const repository = singleRepository(projectDir, discovery)
  if (selector !== undefined && selector !== "") {
    const chosen = resolveRepositorySelector([{ name: repository.name, names: repository.names, path: repository.path }], selector, discovery.aliases)
    if (!chosen) return { kind: "unknown-repository" }
  }
  const context: ConfigContext = {
    kind: "single",
    repository: { name: repository.name, selected: true },
    repositories: [{ name: repository.name }],
    repositoryPending: false,
  }
  return { kind: "scope", scope: { projectDir, kind: "single", context, repoDir: projectDir } }
}

function hubScope(projectDir: string, selector: string | undefined, discovery: DiscoveryConfig): ScopeOutcome {
  const targets = repositoryTargets(projectDir, "hub", discovery)
  const repositories = targets.filter((target) => target.kind === "child").map((target) => ({ name: target.name })).sort((left, right) => left.name.localeCompare(right.name))
  if (!selector) {
    const context: ConfigContext = {
      kind: "hub",
      repository: null,
      repositories,
      repositoryPending: true,
      repositoryPrompt: "Select a repository to inspect its configuration and repository-scoped layers. dev-rover never guesses a repository in a hub.",
    }
    return { kind: "scope", scope: { projectDir, kind: "hub", context } }
  }
  const selectedTarget = resolveRepositoryTarget(targets, selector, discovery.aliases)
  if (!selectedTarget) return { kind: "unknown-repository" }
  return selectedTargetScope(projectDir, selectedTarget, repositories)
}

function selectedTargetScope(projectDir: string, target: ReturnType<typeof repositoryTargets>[number], repositories: ConfigContext["repositories"]): ScopeOutcome {
  if (target.kind === "root") return hubContextScope(projectDir, target.name, projectDir, undefined, repositories)
  if (!safeRepositorySelector(target.name)) return { kind: "unsafe-repository", message: "Invalid repository selector. Use a repository name, never a path." }
  return hubContextScope(projectDir, target.name, target.path, target.name, repositories)
}

function hubContextScope(projectDir: string, name: string, repoDir: string, repoName: string | undefined, repositories: ConfigContext["repositories"]): ScopeOutcome {
  const context: ConfigContext = {
    kind: "hub",
    repository: { name, selected: true },
    repositories,
    repositoryPending: false,
  }
  return { kind: "scope", scope: { projectDir, kind: "hub", context, repoDir, ...(repoName ? { repoName } : {}) } }
}

function singleRepository(projectDir: string, discovery: DiscoveryConfig): ResolvedRepository {
  const resolvedDir = path.resolve(projectDir)
  const hits = discoverRepositories(projectDir, discovery)
  const root = hits.find((hit) => path.resolve(hit.path) === resolvedDir)
  if (root) return { name: root.name, path: resolvedDir, names: root.names }
  const name = path.basename(resolvedDir) || "repository"
  return { name, path: resolvedDir, names: [name] }
}

function ownValue(target: unknown, key: string): unknown {
  return isPlainObject(target) && Object.hasOwn(target, key) ? target[key] : undefined
}

function propertyValue(target: Record<string, unknown>, dotted: string): unknown {
  let current: unknown = target
  for (const part of dotted.split(".")) current = ownValue(current, part)
  return current
}

function configSourceLabel(file: string, projectDir: string): string {
  const relative = path.relative(projectDir, file)
  if (!relative.startsWith("..") && !path.isAbsolute(relative)) return relative.split(path.sep).join("/")
  return file
}

function isInside(root: string, candidate: string): boolean {
  const normalize = (value: string) => process.platform === "win32" ? value.toLowerCase() : value
  const relative = path.relative(normalize(root), normalize(candidate))
  return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative))
}

function assertContained(rootDir: string, target: string, field: string): void {
  let rootReal: string
  try {
    rootReal = realpathSync(rootDir)
  } catch {
    throw new EditRequestError("Project or repository directory is not accessible.", field)
  }
  let existing = target
  while (!existsSync(existing)) {
    const parent = path.dirname(existing)
    if (parent === existing) throw new EditRequestError("Target path is not accessible.", field)
    existing = parent
  }
  let realExisting: string
  try {
    realExisting = realpathSync(existing)
  } catch {
    throw new EditRequestError("Target path is not accessible.", field)
  }
  if (!isInside(rootReal, realExisting)) {
    throw new EditRequestError("Path escapes the allowed project directory.", field)
  }
  if (existsSync(target)) {
    let realTarget: string
    try {
      realTarget = realpathSync(target)
    } catch {
      throw new EditRequestError("Target path is not accessible.", field)
    }
    if (!isInside(rootReal, realTarget)) {
      throw new EditRequestError("Path escapes the allowed project directory.", field)
    }
    if (!statSync(realTarget).isFile()) throw new EditRequestError("Target is not a file.", field)
  } else if (!statSync(realExisting).isDirectory()) {
    throw new EditRequestError("Parent path is not a directory.", field)
  }
}

function starterText(layer: "project" | "hub" | "repo"): string {
  return layer === "project" ? projectConfigText(projectScaffold("")) : pinRepoSettings(undefined, {})
}

function formattingOptionsOf(text: string): { insertSpaces: boolean; tabSize: number; eol: string } {
  const eol = text.includes("\r\n") ? "\r\n" : "\n"
  for (const line of text.split(/\r\n|\n|\r/)) {
    const match = /^([ \t]+)\S/.exec(line)
    if (!match) continue
    const indent = match[1]!
    return indent.startsWith("\t")
      ? { insertSpaces: false, tabSize: 1, eol }
      : { insertSpaces: true, tabSize: indent.length, eol }
  }
  return { insertSpaces: true, tabSize: 2, eol }
}

type PropertyPathSegment = string | number

function isArrayIndexSegment(segment: string): boolean {
  return /^(?:0|[1-9]\d*)$/.test(segment)
}

const INTEGRATION_PORT_NAMES: readonly string[] = ["tracker", "forge", "ci", "release"]

interface EditOptionShape {
  readonly shape: Record<string, unknown>
  readonly defaults: Record<string, unknown>
  readonly actual: Record<string, unknown>
}

interface PropertyEditContext {
  readonly projectDir: string
  readonly effective: Record<string, unknown>
}

function parseConfigLayerText(text: string | undefined): Record<string, unknown> | undefined {
  if (text === undefined) return undefined
  const errors: ParseError[] = []
  const parsed: unknown = parse(text, errors, { allowTrailingComma: true, disallowComments: false })
  if (errors.length > 0 || !isPlainObject(parsed)) return undefined
  return parsed
}

/** Raw layer merge with the loader's precedence and adapter-reset rules, without resolving substitutions. */
function mergeRawConfigLayers(layerTexts: ReadonlyArray<string | undefined>): { effective: Record<string, unknown>; sources: Record<string, string> } {
  const merged = structuredClone(defaults())
  const sources: Record<string, string> = {}
  for (const text of layerTexts) {
    const layer = parseConfigLayerText(text)
    if (layer) mergeLayer(merged, layer, "layer", sources)
  }
  return { effective: merged, sources }
}

/**
 * Curated/preset defaults and effective option values for the integration adapter resolved from all
 * configuration layers, shaped like the configuration document so numeric edit-path segments can
 * resolve to array indices inside defaults and effective arrays.
 */
function defaultShapeForEdit(projectDir: string, effective: Record<string, unknown>, editPath: string): EditOptionShape | undefined {
  const parts = editPath.split(".")
  const port = parts[0]
  if (!port || !INTEGRATION_PORT_NAMES.includes(port) || parts[1] !== "options") return undefined
  if (!parts.slice(3).some(isArrayIndexSegment)) return undefined
  const portConfig = ownValue(effective, port)
  const adapterRaw = ownValue(portConfig, "adapter")
  const adapterName = typeof adapterRaw === "string" ? adapterRaw : undefined
  const defaults: Record<string, unknown> = {}
  if (adapterName !== undefined) {
    const adaptersRaw = ownValue(effective, "adapters")
    const packages = Array.isArray(adaptersRaw)
      ? adaptersRaw.filter((entry): entry is string => typeof entry === "string")
      : configuredAdapterPackages(projectDir)
    const catalog = buildIntegrationCatalog(projectDir, packages)
    const adapter = catalog.ports.find((entry) => entry.port === port)?.adapters.find((entry) => entry.name === adapterName)
    for (const field of adapter?.fields ?? []) {
      if (field.hasDefault && field.defaultValue !== undefined) defaults[field.key] = field.defaultValue
    }
  }
  const options = ownValue(portConfig, "options")
  const actual = isPlainObject(options) ? options : {}
  const merged = mergeDefaultValue(defaults, actual)
  return {
    shape: { [port]: { options: isPlainObject(merged) ? merged : {} } },
    defaults,
    actual,
  }
}

function nextPathPointer(value: unknown, pointer: PropertyPathSegment): unknown {
  if (typeof pointer === "number") return Array.isArray(value) ? value[pointer] : undefined
  return ownValue(value, pointer)
}

function isArrayPathStep(current: unknown, shape: unknown, part: string): boolean {
  if (!isArrayIndexSegment(part)) return false
  if (Array.isArray(current)) return true
  return current === undefined && Array.isArray(shape)
}

/**
 * Resolves dotted edit paths against parsed JSON, turning numeric segments into array indices inside
 * arrays. When the project file does not have an intermediate container yet, the adapter/preset
 * default shape tells whether the next container is an array, so inserted values stay arrays.
 */
function editPathSegments(root: unknown, dotted: string, shapeRoot?: unknown): PropertyPathSegment[] {
  const segments: PropertyPathSegment[] = []
  let current: unknown = root
  let shape: unknown = shapeRoot
  for (const part of dotted.split(".")) {
    const pointer: PropertyPathSegment = isArrayPathStep(current, shape, part) ? Number(part) : part
    segments.push(pointer)
    current = nextPathPointer(current, pointer)
    shape = nextPathPointer(shape, pointer)
  }
  return segments
}

function valueAtSegments(root: unknown, segments: readonly PropertyPathSegment[]): unknown {
  let current = root
  for (const segment of segments) {
    if (typeof segment === "number") {
      if (!Array.isArray(current)) return undefined
      current = current[segment]
    } else {
      current = ownValue(current, segment)
    }
  }
  return current
}

function parentContainersPresent(root: unknown, segments: readonly PropertyPathSegment[]): boolean {
  let current = root
  for (let index = 0; index < segments.length - 1; index++) {
    const segment = segments[index]!
    if (typeof segment === "number") {
      if (!Array.isArray(current)) return false
      // The array itself lives in the project file, so extending it at its next index needs no
      // materialisation from defaults (which would copy inherited credential-bearing siblings).
      if (segment >= current.length) return true
      current = current[segment]
    } else {
      if (!isPlainObject(current) || !Object.hasOwn(current, segment)) return false
      current = current[segment]
    }
  }
  return true
}

function mergeDefaultValue(base: unknown, override: unknown): unknown {
  if (override === undefined) return structuredClone(base)
  if (isPlainObject(base) && isPlainObject(override)) {
    const merged: Record<string, unknown> = structuredClone(base)
    for (const [key, value] of Object.entries(override)) {
      merged[key] = mergeDefaultValue(ownValue(base, key), value)
    }
    return merged
  }
  return structuredClone(override)
}

function setValueAtSegments(root: unknown, segments: readonly PropertyPathSegment[], value: unknown): unknown {
  if (segments.length === 0) return structuredClone(value)
  const head = segments[0]!
  const rest = segments.slice(1)
  if (typeof head === "number") {
    const copy: unknown[] = Array.isArray(root) ? [...root] : []
    copy[head] = rest.length === 0 ? structuredClone(value) : setValueAtSegments(copy[head], rest, value)
    return copy
  }
  const copy: Record<string, unknown> = isPlainObject(root) ? { ...root } : {}
  copy[head] = rest.length === 0 ? structuredClone(value) : setValueAtSegments(ownValue(copy, head), rest, value)
  return copy
}

function containsRedactedPlaceholder(value: unknown): boolean {
  if (value === "[redacted]") return true
  if (Array.isArray(value)) return value.some(containsRedactedPlaceholder)
  if (isPlainObject(value)) return Object.values(value).some(containsRedactedPlaceholder)
  return false
}

/** Whether any key in the value names a credential, such as `targets.0.token`. */
function containsCredentialPath(value: unknown, at: string): boolean {
  if (isCredentialPath(at)) return true
  if (Array.isArray(value)) return value.some((item, index) => containsCredentialPath(item, `${at}.${index}`))
  if (isPlainObject(value)) {
    return Object.entries(value).some(([key, item]) => containsCredentialPath(item, at ? `${at}.${key}` : key))
  }
  return false
}

/**
 * A nested edit below an option key whose parent containers are absent from the project file must
 * start from the adapter/preset default value: arrays replace on merge, so writing only the edited
 * element would drop the default siblings. Returns the whole-field value to store, or undefined
 * when normal path modification already applies.
 */
function materialisedDefaultEdit(
  parsed: Record<string, unknown>,
  edit: ConfigPropertyEdit,
  optionShape: EditOptionShape | undefined,
  segments: readonly PropertyPathSegment[],
): { edit: ConfigPropertyEdit; segments: readonly string[] } | undefined {
  if (edit.kind !== "set") return undefined
  const parts = edit.path.split(".")
  const [port, section, key] = parts
  if (!port || section !== "options" || !key || parts.length <= 3) return undefined
  if (parentContainersPresent(parsed, segments)) return undefined
  if (!optionShape) return undefined
  const defaultValue = ownValue(optionShape.defaults, key)
  const actualValue = ownValue(optionShape.actual, key)
  if (defaultValue === undefined && actualValue === undefined) return undefined
  if (containsRedactedPlaceholder(defaultValue)) {
    throw new EditRequestError(`Cannot edit ${edit.path} because its default value contains redacted credentials; replace the credential explicitly instead.`, edit.path)
  }
  const effectiveBase = mergeDefaultValue(defaultValue, actualValue)
  const wholePath = `${port}.options.${key}`
  if (containsCredentialPath(effectiveBase, key)) {
    throw new EditRequestError(`Cannot edit ${edit.path} because the inherited ${wholePath} value contains credentials; set ${wholePath} explicitly to replace it.`, edit.path)
  }
  const relativeSegments = editPathSegments(effectiveBase, parts.slice(3).join("."), defaultValue)
  const wholeValue = setValueAtSegments(effectiveBase, relativeSegments, edit.value)
  return {
    edit: { kind: "set", layer: edit.layer, path: wholePath, value: wholeValue as Extract<ConfigPropertyEdit, { kind: "set" }>["value"] },
    segments: [port, section, key],
  }
}

interface PreparedPropertyEdit {
  readonly parsed: unknown
  readonly edit: ConfigPropertyEdit
  readonly segments: PropertyPathSegment[]
}

function preparePropertyEdit(text: string, edit: ConfigPropertyEdit, context?: PropertyEditContext): PreparedPropertyEdit {
  const parsed = parse(text, [], { allowTrailingComma: true, disallowComments: false })
  if (!isPlainObject(parsed)) return { parsed, edit, segments: edit.path.split(".") }
  const optionShape = context === undefined ? undefined : defaultShapeForEdit(context.projectDir, context.effective, edit.path)
  const segments = editPathSegments(parsed, edit.path, optionShape?.shape)
  if (context === undefined) return { parsed, edit, segments }
  const materialised = materialisedDefaultEdit(parsed, edit, optionShape, segments)
  if (!materialised) return { parsed, edit, segments }
  return { parsed, edit: materialised.edit, segments: [...materialised.segments] }
}

function applyPropertyEdit(text: string, edit: ConfigPropertyEdit, context?: PropertyEditContext): string {
  const prepared = preparePropertyEdit(text, edit, context)
  const current = isPlainObject(prepared.parsed) ? valueAtSegments(prepared.parsed, prepared.segments) : undefined
  if (prepared.edit.kind === "set" && isDeepStrictEqual(current, prepared.edit.value)) return text
  if (prepared.edit.kind === "remove" && current === undefined) return text
  const formattingOptions = formattingOptionsOf(text)
  if (prepared.edit.kind === "set" && current === undefined && prepared.segments.every((segment) => typeof segment === "string")) {
    const inserted = insertProperty(text, prepared.segments, prepared.edit.value, formattingOptions)
    if (inserted !== undefined) return inserted
  }
  const edits = modify(text, prepared.segments, prepared.edit.kind === "set" ? prepared.edit.value : undefined, {
    formattingOptions,
  })
  const result = applyEdits(text, edits)
  if (prepared.edit.kind === "set" && result === text) {
    throw new EditRequestError(`Could not apply the edit to ${edit.path}.`, edit.path)
  }
  return result
}

interface Formatting {
  readonly insertSpaces: boolean
  readonly tabSize: number
  readonly eol: string
}

interface InsertLocation {
  readonly parent: Node
  readonly remaining: string[]
}

function insertionLocation(tree: Node, segments: readonly string[]): InsertLocation | undefined {
  let prefixLength = segments.length - 1
  let parent: Node | undefined = prefixLength === 0 ? tree : findNodeAtLocation(tree, segments.slice(0, prefixLength))
  while ((!parent || parent.type !== "object") && prefixLength > 0) {
    prefixLength--
    parent = prefixLength === 0 ? tree : findNodeAtLocation(tree, segments.slice(0, prefixLength))
  }
  if (!parent || parent.type !== "object") return undefined
  const remaining = segments.slice(prefixLength)
  if (remaining.length === 0) return undefined
  return { parent, remaining }
}

function nestedValue(value: unknown, segments: readonly string[]): unknown {
  let nested: unknown = value
  for (let index = segments.length - 1; index >= 1; index--) nested = { [segments[index]!]: nested }
  return nested
}

function insertProperty(text: string, segments: readonly string[], value: unknown, formatting: Formatting): string | undefined {
  if (value === undefined) return undefined
  const errors: ParseError[] = []
  const tree = parseTree(text, errors, { allowTrailingComma: true })
  if (!tree || errors.length > 0) return undefined
  const location = insertionLocation(tree, segments)
  if (!location) return undefined
  const key = location.remaining[0]!
  const nested = nestedValue(value, location.remaining)
  const unit = formatting.insertSpaces ? " ".repeat(formatting.tabSize) : "\t"
  const parentIndent = leadingIndent(text, location.parent.offset)
  const indent = `${parentIndent}${unit}`
  const rendered = renderJsonLikeFile(nested, indent, unit, formatting.eol)
  if (rendered === undefined) return undefined
  const children = location.parent.children ?? []
  if (children.length > 0) return insertAfterLastChild(text, children.at(-1)!, key, rendered, formatting)
  const close = location.parent.offset + location.parent.length - 1
  const interior = text.slice(location.parent.offset + 1, close)
  if (interior.trim().length > 0) return undefined
  return applyEdits(text, [{
    offset: location.parent.offset + 1,
    length: interior.length,
    content: `${formatting.eol}${indent}${JSON.stringify(key)}: ${rendered}${formatting.eol}${parentIndent}`,
  }])
}

function insertAfterLastChild(text: string, last: Node, key: string, rendered: string, formatting: Formatting): string | undefined {
  const memberIndent = ownLineIndent(text, last.offset)
  if (memberIndent === undefined) return undefined
  const propertyEnd = last.offset + last.length
  const lineEnd = text.indexOf("\n", propertyEnd)
  const between = text.slice(propertyEnd, lineEnd === -1 ? text.length : lineEnd).replace(/\r$/, "")
  if (/\/\/|\/\*/.test(between)) return undefined
  const trimmed = between.trim()
  if (trimmed === "") {
    return applyEdits(text, [{
      offset: propertyEnd,
      length: 0,
      content: `,${formatting.eol}${memberIndent}${JSON.stringify(key)}: ${rendered}`,
    }])
  }
  if (trimmed.startsWith(",")) {
    const commaOffset = propertyEnd + between.indexOf(",")
    return applyEdits(text, [{
      offset: commaOffset + 1,
      length: 0,
      content: `${formatting.eol}${memberIndent}${JSON.stringify(key)}: ${rendered},`,
    }])
  }
  return undefined
}

function renderJsonLikeFile(value: unknown, indent: string, unit: string, eol: string): string | undefined {
  let json: unknown
  try {
    json = JSON.stringify(value, null, unit)
  } catch {
    return undefined
  }
  if (typeof json !== "string") return undefined
  return json.replace(/\n/g, `${eol}${indent}`)
}

function leadingIndent(text: string, offset: number): string {
  const lineStart = text.lastIndexOf("\n", offset - 1) + 1
  const lineEnd = text.indexOf("\n", lineStart)
  const line = text.slice(lineStart, lineEnd === -1 ? text.length : lineEnd)
  return /^[ \t]*/.exec(line)?.[0] ?? ""
}

/** Indentation when the token starts on a line that holds nothing else before it. */
function ownLineIndent(text: string, offset: number): string | undefined {
  const lineStart = text.lastIndexOf("\n", offset - 1) + 1
  const before = text.slice(lineStart, offset)
  return /^[ \t]*$/.test(before) ? before : undefined
}

function revisionsOfFiles(files: readonly FileState[]): ConfigRevisions {
  const byId = new Map(files.map((file) => [file.id, file.baseRevision]))
  const templateFiles = files.filter((file) => file.id === "template")
  return {
    project: byId.get("project") ?? null,
    hub: byId.get("hub") ?? null,
    repo: byId.get("repo") ?? null,
    gitignore: byId.get("gitignore") ?? null,
    ...(templateFiles.length > 0
      ? { templates: Object.fromEntries(templateFiles.map((file) => [file.source, file.baseRevision])) }
      : {}),
  }
}

function pathsOverlap(left: string, right: string): boolean {
  return left === right || left.startsWith(`${right}.`) || right.startsWith(`${left}.`)
}

function sensitiveChangesFor(edits: readonly ConfigPropertyEdit[], properties: readonly ConfigProperty[]): ConfigSensitiveChange[] {
  const changes: ConfigSensitiveChange[] = []
  const seen = new Set<string>()
  for (const edit of edits) {
    const key = `${edit.layer}|${edit.path}|${edit.kind}`
    if (seen.has(key)) continue
    const row = properties.find((property) => property.commandInfluencing && pathsOverlap(edit.path, property.path))
    const metadata = row ? { label: row.label, consequences: row.consequences } : fallbackMetadata(edit.path)
    if (!metadata) continue
    seen.add(key)
    changes.push({
      layer: edit.layer,
      path: edit.path,
      label: metadata.label,
      operation: edit.kind,
      warning: `${metadata.label} (${edit.path}) influences commands dev-rover runs: ${metadata.consequences}`,
    })
  }
  return changes
}

function fallbackMetadata(editPath: string): { label: string; consequences: string } | undefined {
  const candidates = Object.keys(PRESENTATION)
    .filter((key) => PRESENTATION[key]?.commandInfluencing === true)
    .filter((key) => pathsOverlap(editPath, key))
    .sort((left, right) => right.length - left.length)
  const key = candidates[0]
  if (!key) return undefined
  const metadata = PRESENTATION[key]!
  return { label: metadata.label, consequences: metadata.consequences }
}

interface CredentialRange {
  readonly offset: number
  readonly length: number
  readonly content: string
}

const WITHHELD_MALFORMED_DIFF = "[redacted] (diff withheld: file has JSONC syntax errors)"

/**
 * Replaces every credential value in JSONC text with "[redacted]" using the parsed tree, so whole
 * objects and arrays are covered and comments between a key and its value cannot hide it. Malformed
 * text fails closed: its diff content is withheld entirely rather than risking a raw credential.
 * Comments are redacted separately because the tree does not contain them.
 */
function redactJsoncCredentials(text: string): string {
  const errors: ParseError[] = []
  const tree = parseTree(text, errors, { allowTrailingComma: true, disallowComments: false })
  if (!tree || errors.length > 0) return WITHHELD_MALFORMED_DIFF
  const ranges: CredentialRange[] = []
  collectCredentialRanges(tree, "", ranges)
  const redacted = ranges.length === 0 ? text : applyEdits(text, ranges.map((range) => ({ ...range })))
  return redactCommentCredentials(redacted)
}

/** jsonc-parser SyntaxKind values for the scanner tokens used below. */
const SCANNER_LINE_COMMENT: number = 12
const SCANNER_BLOCK_COMMENT: number = 13
const SCANNER_EOF: number = 17

function redactCommentCredentials(text: string): string {
  const scanner = createScanner(text, false)
  const ranges: CredentialRange[] = []
  let token = scanner.scan()
  while (token !== SCANNER_EOF) {
    if (token === SCANNER_LINE_COMMENT || token === SCANNER_BLOCK_COMMENT) {
      const range = credentialRangeInComment(
        text,
        scanner.getTokenOffset(),
        scanner.getTokenLength(),
        token === SCANNER_BLOCK_COMMENT,
      )
      if (range) ranges.push(range)
    }
    token = scanner.scan()
  }
  if (ranges.length === 0) return text
  return applyEdits(text, ranges.map((range) => ({ ...range })))
}

function credentialRangeInComment(text: string, offset: number, length: number, block: boolean): CredentialRange | undefined {
  const raw = text.slice(offset, offset + length)
  if (!raw.startsWith("//") && !raw.startsWith("/*")) return undefined
  const suffix = block && raw.endsWith("*/") ? 2 : 0
  const contentStart = offset + 2
  const contentLength = Math.max(0, length - 2 - suffix)
  const content = text.slice(contentStart, contentStart + contentLength)
  const valueOffset = credentialCommentValueOffset(content)
  if (valueOffset === undefined) return undefined
  const start = contentStart + valueOffset
  let end = contentStart + contentLength
  while (end > start && /\s/.test(text[end - 1]!)) end--
  if (end <= start) return undefined
  return { offset: start, length: end - start, content: "[redacted]" }
}

/** Offset where the value after a credential-like key inside a comment starts, if any. */
function credentialCommentValueOffset(content: string): number | undefined {
  let cursor = 0
  while (cursor < content.length) {
    const keyText = commentKeyAt(content, cursor)
    if (keyText === undefined) {
      cursor += 1
      continue
    }
    const separatorEnd = commentSeparatorEnd(content, cursor + keyText.length)
    if (separatorEnd === undefined) {
      cursor += 1
      continue
    }
    if (!isCredentialPath(parseCommentKey(keyText))) {
      cursor = separatorEnd
      continue
    }
    if (content.slice(separatorEnd).trim().length === 0) return undefined
    return separatorEnd
  }
  return undefined
}

function parseCommentKey(keyText: string): string {
  if (keyText.startsWith("\"")) {
    try {
      return JSON.parse(keyText) as string
    } catch {
      return keyText.slice(1, -1)
    }
  }
  return keyText.startsWith("'") ? keyText.slice(1, -1) : keyText
}

function commentKeyAt(content: string, offset: number): string | undefined {
  const first = content[offset]
  if (first === "\"" || first === "'") return quotedCommentKey(content, offset, first)
  return unquotedCommentKey(content, offset)
}

function quotedCommentKey(content: string, offset: number, quote: "\"" | "'"): string | undefined {
  let cursor = offset + 1
  while (cursor < content.length) {
    const char = content[cursor]!
    if (char === quote) return content.slice(offset, cursor + 1)
    if (char === "\n" || char === "\r") return undefined
    if (quote === "\"" && char === "\\") {
      const escaped = content[cursor + 1]
      if (escaped === undefined || escaped === "\n" || escaped === "\r" || escaped === "\u2028" || escaped === "\u2029") {
        return undefined
      }
      cursor += 2
      continue
    }
    cursor += 1
  }
  return undefined
}

function unquotedCommentKey(content: string, offset: number): string | undefined {
  let cursor = offset
  while (cursor < content.length && /[A-Za-z0-9_.$-]/.test(content[cursor]!)) cursor += 1
  return cursor > offset ? content.slice(offset, cursor) : undefined
}

function commentSeparatorEnd(content: string, offset: number): number | undefined {
  let cursor = offset
  while (cursor < content.length && /\s/.test(content[cursor]!)) cursor += 1
  const separator = content[cursor]
  if (separator !== ":" && separator !== "=") return undefined
  cursor += 1
  while (cursor < content.length && /\s/.test(content[cursor]!)) cursor += 1
  return cursor
}

function collectCredentialRanges(node: Node, at: string, ranges: CredentialRange[]): void {
  if (node.type === "array") {
    for (const [index, item] of (node.children ?? []).entries()) {
      collectCredentialRanges(item, `${at}.${index}`, ranges)
    }
    return
  }
  if (node.type !== "object") return
  for (const property of node.children ?? []) {
    collectCredentialProperty(property, at, ranges)
  }
}

function collectCredentialProperty(property: Node, at: string, ranges: CredentialRange[]): void {
  const [keyNode, valueNode] = property.children ?? []
  if (!keyNode || !valueNode) return
  const key = String(keyNode.value)
  const propertyPath = at ? `${at}.${key}` : key
  if (isCredentialPath(propertyPath)) {
    ranges.push({ offset: valueNode.offset, length: valueNode.length, content: "\"[redacted]\"" })
    return
  }
  collectCredentialRanges(valueNode, propertyPath, ranges)
}
