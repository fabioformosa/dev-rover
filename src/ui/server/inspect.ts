import { existsSync, readdirSync, realpathSync, statSync } from "node:fs"
import { homedir } from "node:os"
import path from "node:path"
import { isMainThread, parentPort, Worker, workerData } from "node:worker_threads"
import { DEFAULT_SKIP } from "../../repos/scan.ts"
import type { ProjectInspection, StaleReason } from "../contracts/index.ts"

export type FolderFailureReason =
  | "invalid-path"
  | "missing"
  | "not-a-directory"
  | "unreadable"
  | "not-a-repository"
  | "too-large"
  | "cancelled"
  | "failed"

const FAILURE_MESSAGES: Record<FolderFailureReason, string> = {
  "invalid-path": "Invalid folder path.",
  missing: "Folder not found.",
  "not-a-directory": "Path is not a directory.",
  unreadable: "Folder cannot be read.",
  "not-a-repository": "No Git repository was found in this folder or its subfolders.",
  "too-large": "Folder is too large to inspect safely.",
  cancelled: "Folder inspection was cancelled.",
  failed: "Folder inspection failed.",
}

/** Bounds one folder scan so a huge tree can neither hang nor exhaust the plugin. */
export interface InspectionLimits {
  readonly maxEntries: number
  readonly maxDurationMs: number
}

export const DEFAULT_INSPECTION_LIMITS: InspectionLimits = {
  maxEntries: 20_000,
  maxDurationMs: 5_000,
}

export interface AsyncInspectFolderOptions extends InspectFolderOptions {
  readonly limits?: Partial<InspectionLimits>
  readonly signal?: AbortSignal
}

/** A folder that cannot be inspected as a project, with a stable machine reason and safe message. */
export class FolderInspectionError extends Error {
  readonly reason: FolderFailureReason

  constructor(reason: FolderFailureReason) {
    super(FAILURE_MESSAGES[reason])
    this.name = "FolderInspectionError"
    this.reason = reason
  }
}

export interface InspectFolderOptions {
  readonly home?: string
}

/**
 * Validates and expands a typed folder path: `~` and `~/…` use the host home, relative paths and
 * traversal segments (`..`) are rejected, and the result is absolute. Symlinks stay resolvable here;
 * the caller canonicalises with `realpath`.
 */
export function expandUserPath(raw: string, home: string = homedir()): string {
  if (typeof raw !== "string") throw new FolderInspectionError("invalid-path")
  const value = raw.trim()
  if (value.length === 0 || value.includes("\0")) throw new FolderInspectionError("invalid-path")
  const segments = value.split(/[\\/]+/)
  if (segments.includes("..")) throw new FolderInspectionError("invalid-path")
  let expanded = value
  if (value === "~") expanded = home
  else if (value.startsWith("~/") || value.startsWith("~\\")) expanded = path.join(home, value.slice(2))
  if (!path.isAbsolute(expanded)) throw new FolderInspectionError("invalid-path")
  return path.resolve(expanded)
}

/** Inspects a typed folder path, resolving symlinks to a canonical path before classification. */
export function inspectFolderPath(raw: string, options: InspectFolderOptions = {}): ProjectInspection {
  const resolved = expandUserPath(raw, options.home ?? homedir())
  return inspectCanonicalFolder(resolved)
}

/** Inspects an already resolved folder, canonicalising it once more with `realpath`. */
export function inspectCanonicalFolder(folder: string): ProjectInspection {
  if (!folder || folder.includes("\0")) throw new FolderInspectionError("invalid-path")
  const canonical = canonicalDirectory(folder)
  return inspectDirectoryWithLimits(canonical, DEFAULT_INSPECTION_LIMITS)
}

/** Inspects a typed folder path off the plugin event loop, bounded by `limits`. */
export async function inspectFolderPathAsync(raw: string, options: AsyncInspectFolderOptions = {}): Promise<ProjectInspection> {
  const resolved = expandUserPath(raw, options.home ?? homedir())
  return inspectCanonicalFolderAsync(resolved, options)
}

/** Inspects an already resolved folder in a worker thread, bounded by `limits` and honouring `signal`. */
export async function inspectCanonicalFolderAsync(folder: string, options: AsyncInspectFolderOptions = {}): Promise<ProjectInspection> {
  if (!folder || folder.includes("\0")) throw new FolderInspectionError("invalid-path")
  const limits = resolveLimits(options.limits)
  return runInspectionWorker<ProjectInspection>(
    { kind: "inspect", canonical: folder, limits },
    limits,
    options.signal,
  )
}

/** Re-resolves and re-validates a stored canonical path for the active project. */
export type ActivePathValidation =
  | { readonly ok: true; readonly inspection: ProjectInspection }
  | { readonly ok: false; readonly reason: StaleReason }

export function revalidateActivePath(canonicalPath: string): ActivePathValidation {
  return revalidateActivePathWithLimits(canonicalPath, DEFAULT_INSPECTION_LIMITS)
}

/** Re-resolves and re-validates a stored canonical path in a worker thread, bounded by `limits`. */
export async function revalidateActivePathAsync(
  canonicalPath: string,
  options: AsyncInspectFolderOptions = {},
): Promise<ActivePathValidation> {
  const limits = resolveLimits(options.limits)
  try {
    return await runInspectionWorker<ActivePathValidation>(
      { kind: "revalidate", canonicalPath, limits },
      limits,
      options.signal,
    )
  } catch {
    return { ok: false, reason: "unreadable" }
  }
}

function resolveLimits(limits: Partial<InspectionLimits> | undefined): InspectionLimits {
  return {
    maxEntries: limits?.maxEntries ?? DEFAULT_INSPECTION_LIMITS.maxEntries,
    maxDurationMs: limits?.maxDurationMs ?? DEFAULT_INSPECTION_LIMITS.maxDurationMs,
  }
}

function canonicalDirectory(folder: string): string {
  let real: string
  try {
    real = realpathSync(folder)
  } catch (error) {
    throw new FolderInspectionError(fsFailureReason(error))
  }
  let stats
  try {
    stats = statSync(real)
  } catch (error) {
    throw new FolderInspectionError(fsFailureReason(error))
  }
  if (!stats.isDirectory()) throw new FolderInspectionError("not-a-directory")
  try {
    readdirSync(real)
  } catch {
    throw new FolderInspectionError("unreadable")
  }
  return real
}

function inspectDirectoryWithLimits(canonical: string, limits: InspectionLimits): ProjectInspection {
  const hits = scanReposBoundedSync(canonical, limits)
  const rootHit = hits.some((hit) => hit.root === true || samePath(hit.path, canonical))
  let kind: ProjectInspection["kind"]
  let repositoryCount: number
  let maxDepth: number
  if (rootHit) {
    kind = "single"
    repositoryCount = 1
    maxDepth = 0
  } else if (hits.length > 0) {
    kind = "hub"
    repositoryCount = hits.length
    maxDepth = hits.reduce((deepest, hit) => Math.max(deepest, depthOf(canonical, hit.path)), 0)
  } else {
    throw new FolderInspectionError("not-a-repository")
  }
  return {
    canonicalPath: canonical,
    name: path.basename(canonical) || path.parse(canonical).root || canonical,
    kind,
    repositoryCount,
    maxDepth,
    hasConfig: existsSync(path.join(canonical, ".dev-rover", "config.jsonc")),
  }
}

function revalidateActivePathWithLimits(canonicalPath: string, limits: InspectionLimits): ActivePathValidation {
  let real: string
  try {
    real = realpathSync(canonicalPath)
  } catch (error) {
    return { ok: false, reason: fsStaleReason(error) }
  }
  if (!samePath(real, canonicalPath)) return { ok: false, reason: "path-changed" }
  try {
    if (!statSync(real).isDirectory()) return { ok: false, reason: "not-a-directory" }
    return { ok: true, inspection: inspectDirectoryWithLimits(real, limits) }
  } catch (error) {
    if (error instanceof FolderInspectionError) return { ok: false, reason: inspectionToStale(error.reason) }
    return { ok: false, reason: "unreadable" }
  }
}

interface BoundedHit {
  readonly path: string
  readonly root?: boolean
}

/**
 * Bounded counterpart of `scanRepos` using its defaults: depth 8, default skipped names, no descent
 * into repositories. It fails with `too-large` once the entry budget or deadline is exceeded.
 */
function scanReposBoundedSync(canonical: string, limits: InspectionLimits): BoundedHit[] {
  const hits: BoundedHit[] = []
  const skip = new Set<string>(DEFAULT_SKIP)
  const depth = 8
  const deadline = Date.now() + limits.maxDurationMs
  let visited = 0
  const check = () => {
    if (Date.now() > deadline) throw new FolderInspectionError("too-large")
  }
  const tick = () => {
    check()
    visited++
    if (visited > limits.maxEntries) throw new FolderInspectionError("too-large")
  }
  const walk = (dir: string, level: number): void => {
    if (level > depth) return
    check()
    if (existsSync(path.join(dir, ".git"))) {
      hits.push(level === 0 ? { path: dir, root: true } : { path: dir })
      return
    }
    let entries
    try {
      entries = readdirSync(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      tick()
      if (!entry.isDirectory() || skip.has(entry.name)) continue
      walk(path.join(dir, entry.name), level + 1)
    }
  }
  walk(canonical, 0)
  return hits
}

type InspectionWorkerJob =
  | { readonly kind: "inspect"; readonly canonical: string; readonly limits: InspectionLimits }
  | { readonly kind: "revalidate"; readonly canonicalPath: string; readonly limits: InspectionLimits }

type InspectionWorkerReply =
  | { readonly ok: true; readonly value: ProjectInspection | ActivePathValidation }
  | { readonly ok: false; readonly reason: FolderFailureReason }

function runInspectionWorker<T>(
  job: InspectionWorkerJob,
  limits: InspectionLimits,
  signal: AbortSignal | undefined,
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    if (signal?.aborted) {
      reject(new FolderInspectionError("cancelled"))
      return
    }
    let worker: Worker
    try {
      worker = new Worker(new URL(import.meta.url), { workerData: job })
    } catch {
      reject(new FolderInspectionError("failed"))
      return
    }
    let settled = false
    let timer: NodeJS.Timeout | undefined
    const cleanup = () => {
      if (timer) clearTimeout(timer)
      signal?.removeEventListener("abort", onAbort)
      worker.removeAllListeners()
      void worker.terminate().catch(() => undefined)
    }
    const finish = (action: () => void) => {
      if (settled) return
      settled = true
      cleanup()
      action()
    }
    const onAbort = () => finish(() => reject(new FolderInspectionError("cancelled")))
    timer = setTimeout(
      () => finish(() => reject(new FolderInspectionError("too-large"))),
      Math.max(1_000, limits.maxDurationMs + 2_000),
    )
    signal?.addEventListener("abort", onAbort, { once: true })
    worker.once("message", (message: InspectionWorkerReply) => {
      finish(() => {
        if (message.ok) resolve(message.value as T)
        else reject(new FolderInspectionError(message.reason))
      })
    })
    worker.once("error", () => finish(() => reject(new FolderInspectionError("failed"))))
    worker.once("exit", () => {
      if (!settled) finish(() => reject(new FolderInspectionError("failed")))
    })
  })
}

function workerMain(): void {
  if (isMainThread || !parentPort) return
  const job = workerData as InspectionWorkerJob
  let reply: InspectionWorkerReply
  try {
    if (job.kind === "inspect") {
      if (!job.canonical || job.canonical.includes("\0")) throw new FolderInspectionError("invalid-path")
      const canonical = canonicalDirectory(job.canonical)
      reply = { ok: true, value: inspectDirectoryWithLimits(canonical, job.limits) }
    } else {
      reply = { ok: true, value: revalidateActivePathWithLimits(job.canonicalPath, job.limits) }
    }
  } catch (error) {
    reply = { ok: false, reason: error instanceof FolderInspectionError ? error.reason : "failed" }
  }
  parentPort.postMessage(reply)
}

if (!isMainThread && parentPort) workerMain()

function depthOf(root: string, hitPath: string): number {
  const relative = path.relative(root, hitPath)
  if (!relative) return 0
  return relative.split(path.sep).filter((segment) => segment.length > 0).length
}

function fsFailureReason(error: unknown): FolderFailureReason {
  const code = (error as NodeJS.ErrnoException | undefined)?.code
  if (code === "ENOENT") return "missing"
  if (code === "ENOTDIR") return "not-a-directory"
  if (code === "EACCES" || code === "EPERM") return "unreadable"
  if (code === "ELOOP" || code === "ENAMETOOLONG" || code === "EINVAL") return "invalid-path"
  return "unreadable"
}

function fsStaleReason(error: unknown): StaleReason {
  const code = (error as NodeJS.ErrnoException | undefined)?.code
  if (code === "ENOENT") return "missing"
  if (code === "ENOTDIR") return "not-a-directory"
  if (code === "EACCES" || code === "EPERM") return "unreadable"
  return "missing"
}

function inspectionToStale(reason: FolderFailureReason): StaleReason {
  if (reason === "missing") return "missing"
  if (reason === "not-a-directory") return "not-a-directory"
  if (reason === "not-a-repository") return "not-a-repository"
  if (reason === "unreadable" || reason === "too-large" || reason === "cancelled" || reason === "failed") return "unreadable"
  return "path-changed"
}

function samePath(left: string, right: string): boolean {
  const a = path.normalize(left)
  const b = path.normalize(right)
  return process.platform === "win32" ? a.toLowerCase() === b.toLowerCase() : a === b
}
