import { randomBytes } from "node:crypto"
import { mkdir, open, readFile, rename, rm } from "node:fs/promises"
import { homedir } from "node:os"
import path from "node:path"
import { z } from "zod"
import { defaultUserConfigDir } from "../../config/load.ts"
import { ProjectEntrySchema } from "../contracts/index.ts"
import { RegistryCorruptError } from "./errors.ts"

export const PROJECTS_REGISTRY_VERSION = 1

const ProjectsRegistrySchema = z.object({
  version: z.literal(PROJECTS_REGISTRY_VERSION),
  activeProjectId: z.string().min(1).nullable(),
  projects: z.array(ProjectEntrySchema),
}).strict()

export type ProjectsRegistry = z.infer<typeof ProjectsRegistrySchema>

/** `$XDG_CONFIG_HOME/dev-rover/projects.json` or `~/.config/dev-rover/projects.json`. */
export function defaultProjectsRegistryPath(
  env: Record<string, string | undefined> = process.env,
  home: string = homedir(),
): string {
  return path.join(defaultUserConfigDir(env, home), "projects.json")
}

export function emptyRegistry(): ProjectsRegistry {
  return { version: PROJECTS_REGISTRY_VERSION, activeProjectId: null, projects: [] }
}

/** Parses a registry text strictly; malformed JSON, wrong shape or dangling references are corrupt. */
export function parseRegistry(text: string): ProjectsRegistry {
  let raw: unknown
  try {
    raw = JSON.parse(text)
  } catch {
    throw new RegistryCorruptError()
  }
  const parsed = ProjectsRegistrySchema.safeParse(raw)
  if (!parsed.success) throw new RegistryCorruptError()
  const registry = parsed.data
  const ids = new Set<string>()
  for (const project of registry.projects) {
    if (ids.has(project.id)) throw new RegistryCorruptError()
    ids.add(project.id)
  }
  if (registry.activeProjectId !== null && !ids.has(registry.activeProjectId)) {
    throw new RegistryCorruptError()
  }
  return registry
}

export interface ProjectsRegistryStoreOptions {
  readonly filePath: string
  readonly generateId?: () => string
}

/**
 * Read/write owner of `projects.json`. Every read and update runs through one serial queue, and every
 * write replaces the file atomically through a sibling temporary file and rename. A malformed file
 * raises `RegistryCorruptError` before any write, so it is never silently overwritten.
 */
export class ProjectsRegistryStore {
  readonly filePath: string
  private readonly generateId: () => string
  private tail: Promise<void> = Promise.resolve()

  constructor(options: ProjectsRegistryStoreOptions) {
    this.filePath = options.filePath
    this.generateId = options.generateId ?? (() => `p_${randomBytes(8).toString("hex")}`)
  }

  newProjectId(): string {
    return this.generateId()
  }

  read(): Promise<ProjectsRegistry> {
    return this.enqueue(() => this.readFile())
  }

  /** Applies one read-modify-write mutation under the queue, then writes the registry atomically. */
  update<T>(mutate: (registry: ProjectsRegistry) => T | Promise<T>): Promise<T> {
    return this.enqueue(async () => {
      const registry = await this.readFile()
      const result = await mutate(registry)
      await this.writeAtomic(registry)
      return result
    })
  }

  private enqueue<T>(task: () => Promise<T>): Promise<T> {
    const run = this.tail.then(task, task)
    this.tail = run.then(() => undefined, () => undefined)
    return run
  }

  private async readFile(): Promise<ProjectsRegistry> {
    let text: string
    try {
      text = await readFile(this.filePath, "utf8")
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return emptyRegistry()
      throw error
    }
    return parseRegistry(text)
  }

  private async writeAtomic(registry: ProjectsRegistry): Promise<void> {
    const directory = path.dirname(this.filePath)
    await mkdir(directory, { recursive: true })
    const temp = path.join(directory, `.${path.basename(this.filePath)}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`)
    const payload = `${JSON.stringify(registry, null, 2)}\n`
    let handle: Awaited<ReturnType<typeof open>> | undefined
    try {
      handle = await open(temp, "w", 0o600)
      await handle.writeFile(payload, "utf8")
      await handle.sync()
      await handle.close()
      handle = undefined
      await rename(temp, this.filePath)
    } catch (error) {
      if (handle) await handle.close().catch(() => undefined)
      await rm(temp, { force: true }).catch(() => undefined)
      throw error
    }
  }
}
