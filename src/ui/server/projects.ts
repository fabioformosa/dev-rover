import { homedir } from "node:os"
import type {
  ActiveProjectState,
  AddProjectResponse,
  FolderTargetRequest,
  ProjectEntry,
  ProjectInspection,
  ProjectMetadata,
  ProjectsResponse,
  RemoveProjectResponse,
  StaleReason,
} from "../contracts/index.ts"
import { notFoundError, RegistryCorruptError, UiServiceError, validationError } from "./errors.ts"
import {
  FolderInspectionError,
  inspectCanonicalFolderAsync,
  inspectFolderPathAsync,
  revalidateActivePathAsync,
  type ActivePathValidation,
  type AsyncInspectFolderOptions,
  type InspectionLimits,
} from "./inspect.ts"
import { ProjectsRegistryStore, type ProjectsRegistry } from "./registry.ts"

const PROJECT_ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/

export interface ProjectServiceOptions {
  readonly registryPath: string
  readonly home?: string
  readonly generateId?: () => string
  readonly inspectionLimits?: Partial<InspectionLimits>
  readonly signal?: AbortSignal
}

const STALE_MESSAGES: Record<StaleReason, string> = {
  missing: "The project folder no longer exists.",
  "not-a-directory": "The project path is no longer a directory.",
  "not-a-repository": "The folder no longer contains a Git repository.",
  unreadable: "The project folder cannot be read.",
  "path-changed": "The project folder changed on disk.",
}

/**
 * Project registry and inspection service. Every operation reads or mutates `projects.json` through
 * the serialised store; active projects are re-resolved and re-validated on every read or switch,
 * and a stale active entry is reported as stale rather than silently replaced. Filesystem inspection
 * runs asynchronously and bounded so no request can block the plugin event loop.
 */
export class ProjectService {
  private readonly store: ProjectsRegistryStore
  private readonly home: string
  private readonly limits: Partial<InspectionLimits> | undefined
  private readonly signal: AbortSignal | undefined

  constructor(options: ProjectServiceOptions) {
    this.store = new ProjectsRegistryStore({
      filePath: options.registryPath,
      ...(options.generateId ? { generateId: options.generateId } : {}),
    })
    this.home = options.home ?? homedir()
    this.limits = options.inspectionLimits
    this.signal = options.signal
  }

  async list(): Promise<ProjectsResponse> {
    const registry = await this.store.read()
    return {
      projects: registry.projects.map(cloneEntry),
      active: await this.activeState(registry),
    }
  }

  async active(): Promise<ActiveProjectState> {
    const registry = await this.store.read()
    return this.activeState(registry)
  }

  async inspect(target: FolderTargetRequest): Promise<ProjectInspection> {
    return this.inspectTarget(target)
  }

  async add(target: FolderTargetRequest): Promise<AddProjectResponse> {
    const inspection = await this.inspectTarget(target)
    return this.store.update(async (registry) => {
      const key = canonicalKey(inspection.canonicalPath)
      const existing = registry.projects.find((project) => canonicalKey(project.path) === key)
      if (existing) return this.refreshExisting(registry, existing)
      const id = this.uniqueId(registry)
      const project: ProjectEntry = {
        id,
        name: inspection.name,
        path: inspection.canonicalPath,
        kind: inspection.kind,
        metadata: metadataOf(inspection),
      }
      registry.projects.push(project)
      registry.activeProjectId = id
      return { project: cloneEntry(project), created: true }
    })
  }

  async select(id: string): Promise<ActiveProjectState> {
    assertProjectId(id)
    return this.store.update(async (registry) => {
      const project = registry.projects.find((entry) => entry.id === id)
      if (!project) throw notFoundError("Project not found.")
      const outcome = await revalidateActivePathAsync(project.path, this.inspectOptions())
      if (!outcome.ok) throw validationError(STALE_MESSAGES[outcome.reason], "id")
      project.name = outcome.inspection.name
      project.kind = outcome.inspection.kind
      project.metadata = metadataOf(outcome.inspection)
      registry.activeProjectId = id
      return { state: "usable", project: cloneEntry(project) }
    })
  }

  async remove(id: string): Promise<RemoveProjectResponse> {
    assertProjectId(id)
    return this.store.update(async (registry) => {
      const index = registry.projects.findIndex((entry) => entry.id === id)
      if (index === -1) throw notFoundError("Project not found.")
      registry.projects.splice(index, 1)
      if (registry.activeProjectId === id) registry.activeProjectId = null
      return { removedId: id, active: await this.activeState(registry) }
    })
  }

  private async inspectTarget(target: FolderTargetRequest): Promise<ProjectInspection> {
    try {
      return await inspectFolderPathAsync(target.path, this.inspectOptions())
    } catch (error) {
      if (error instanceof FolderInspectionError) throw validationError(error.message, "path")
      throw error
    }
  }

  private async refreshExisting(registry: ProjectsRegistry, existing: ProjectEntry): Promise<AddProjectResponse> {
    const fresh = await this.revalidateExisting(existing)
    existing.name = fresh.name
    existing.path = fresh.canonicalPath
    existing.kind = fresh.kind
    existing.metadata = metadataOf(fresh)
    registry.activeProjectId = existing.id
    return { project: cloneEntry(existing), created: false }
  }

  private async revalidateExisting(existing: ProjectEntry): Promise<ProjectInspection> {
    try {
      return await inspectCanonicalFolderAsync(existing.path, this.inspectOptions())
    } catch (error) {
      if (error instanceof FolderInspectionError) throw validationError(error.message, "path")
      throw error
    }
  }

  private inspectOptions(): AsyncInspectFolderOptions {
    return {
      home: this.home,
      ...(this.limits ? { limits: this.limits } : {}),
      ...(this.signal ? { signal: this.signal } : {}),
    }
  }

  private uniqueId(registry: ProjectsRegistry): string {
    for (let attempt = 0; attempt < 10; attempt++) {
      const id = this.store.newProjectId()
      if (!registry.projects.some((project) => project.id === id)) return id
    }
    throw new UiServiceError(500, "INTERNAL_ERROR", "Internal server error.")
  }

  private async activeState(registry: ProjectsRegistry): Promise<ActiveProjectState> {
    if (registry.activeProjectId === null) return { state: "none" }
    const project = registry.projects.find((entry) => entry.id === registry.activeProjectId)
    if (!project) throw new RegistryCorruptError()
    const outcome: ActivePathValidation = await revalidateActivePathAsync(project.path, this.inspectOptions())
    if (outcome.ok) return { state: "usable", project: cloneEntry(project) }
    return { state: "stale", project: cloneEntry(project), reason: outcome.reason }
  }
}

function assertProjectId(id: string): void {
  if (typeof id !== "string" || !PROJECT_ID_PATTERN.test(id)) throw validationError("Invalid project identifier.", "id")
}

function metadataOf(inspection: ProjectInspection): ProjectMetadata {
  return {
    repositoryCount: inspection.repositoryCount,
    maxDepth: inspection.maxDepth,
    hasConfig: inspection.hasConfig,
  }
}

function cloneEntry(entry: ProjectEntry): ProjectEntry {
  return {
    id: entry.id,
    name: entry.name,
    path: entry.path,
    kind: entry.kind,
    ...(entry.metadata ? { metadata: { ...entry.metadata } } : {}),
  }
}

function canonicalKey(value: string): string {
  const normalized = pathNormalize(value)
  return process.platform === "win32" ? normalized.toLowerCase() : normalized
}

function pathNormalize(value: string): string {
  let end = value.length
  while (end > 0 && (value[end - 1] === "/" || value[end - 1] === "\\")) end--
  return value.slice(0, end) || value
}
