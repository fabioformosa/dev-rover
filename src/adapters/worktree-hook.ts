import { createHash } from "node:crypto"
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs"
import path from "node:path"
import { formatDuration, positiveDuration, type WorktreeConfig } from "../config/index.ts"
import type {
  TaskWorktreeHook,
  WorktreeHookContext,
  WorktreeHookEvent,
  WorktreeHookFailure,
  WorktreeHookPort,
  WorktreeHookResult,
} from "../engine/types.ts"
import { DEFAULT_CHECK_LOG_DIR } from "./checks.ts"
import { shell, tail } from "./exec.ts"

/** The timeout used when a hook does not declare one. */
export const DEFAULT_WORKTREE_HOOK_TIMEOUT_MS = 30 * 60_000

/** The tool a shell call is rerouted to when the worktree hook blocks it. */
export const WORKTREE_HOOK_FAILURE_TOOL = "dev_rover_hook_failure"

export interface WorktreeHookRunOptions {
  logDir?: string
  signal?: AbortSignal
}

let logSequence = 0

/**
 * Runs one worktree hook event: the configured command runs as written with the worktree as cwd and
 * the documented JSON context on stdin. Its full output is written to the temporary check-log
 * directory; a non-zero exit or timeout is a failure carrying the tail and the log path.
 */
export async function runWorktreeHook(
  event: WorktreeHookEvent,
  context: WorktreeHookContext,
  config: WorktreeConfig,
  options: WorktreeHookRunOptions = {},
): Promise<WorktreeHookResult> {
  const timeout = config.timeout ? positiveDuration(config.timeout) : DEFAULT_WORKTREE_HOOK_TIMEOUT_MS
  const started = Date.now()
  const input = JSON.stringify({ event, ...context })
  let stdout = ""
  let stderr = ""
  let code = 1
  let timedOut = false
  let aborted = false
  let cleanupDiagnostic: string | undefined
  try {
    const result = await shell(config.run, {
      cwd: context.worktree,
      input,
      timeout,
      ...(options.signal ? { signal: options.signal } : {}),
    })
    stdout = result.stdout
    stderr = result.stderr
    code = result.code
    timedOut = result.killed === "timeout"
    aborted = result.killed === "aborted"
    if (result.cleanupFailed) cleanupDiagnostic = result.cleanupDiagnostic ?? "containment cleanup failed"
  } catch (error) {
    stderr = `could not start the worktree hook: ${error instanceof Error ? error.message : String(error)}`
    code = 1
  }
  const durationMs = Date.now() - started
  let ending = `exit ${code}`
  if (timedOut) ending = `timed out after ${formatDuration(timeout)} and was killed`
  else if (aborted) ending = "killed: the run was stopped"
  const diagnostic = cleanupDiagnostic ? `\n${cleanupDiagnostic}` : ""
  const output = `$ ${config.run}\n${stdout}${stderr}${diagnostic}\n(${ending}, ${durationMs} ms, ceiling ${formatDuration(timeout)})\n`
  const logDir = options.logDir ?? DEFAULT_CHECK_LOG_DIR
  const dir = path.join(logDir, safeSegment(context.branch || "worktree"))
  mkdirSync(dir, { recursive: true })
  const logPath = path.join(dir, `${event}-${started}-${++logSequence}.log`)
  writeFileSync(logPath, output)
  if (code === 0 && !timedOut && !aborted && !cleanupDiagnostic) return { ok: true, logPath, durationMs }
  const combined = `${stdout}\n${stderr}${diagnostic}`
  const failure: WorktreeHookFailure = {
    ok: false,
    exitCode: code,
    tail: tail(combined),
    logPath,
    durationMs,
    ...(timedOut ? { timedOut: true as const, timeoutMs: timeout } : {}),
    ...(cleanupDiagnostic ? { cleanupFailed: true as const, cleanupDiagnostic } : {}),
  }
  return failure
}

/** A hook failure as the check, stop reason, warning and agent read it: output tail, reason and log path. */
export function formatWorktreeHookFailure(event: WorktreeHookEvent, failure: WorktreeHookFailure): string {
  const ending = failure.timedOut
    ? `timed out after ${formatDuration(failure.timeoutMs ?? 0)} and was killed (exit code ${failure.exitCode})`
    : `exit code ${failure.exitCode}`
  const cleanup = failure.cleanupFailed && failure.cleanupDiagnostic ? ` (cleanup failed: ${failure.cleanupDiagnostic})` : ""
  const reason = `worktree hook "${event}" failed: ${ending}${cleanup}; full log: ${failure.logPath}`
  const output = failure.tail.trim()
  return output ? `${output}\n${reason}` : reason
}

/** The glob as a regular expression: `*` stays in a segment, `**` crosses segments, `?` is one character. */
export function globToRegExp(glob: string): RegExp {
  const normalized = normalizeGlob(glob)
  let source = "^"
  for (let index = 0; index < normalized.length; index++) {
    const char = normalized[index]!
    if (char === "*") {
      if (normalized[index + 1] === "*") {
        index++
        if (normalized[index + 1] === "/") {
          index++
          source += "(?:.*/)?"
        } else {
          source += ".*"
        }
      } else {
        source += "[^/]*"
      }
    } else if (char === "?") {
      source += "[^/]"
    } else {
      source += escapeRegExp(char)
    }
  }
  return new RegExp(`${source}$`)
}

/** Whether a repository-relative path matches the glob. */
export function matchesGlob(relativePath: string, glob: string): boolean {
  return globToRegExp(glob).test(normalizeGlob(relativePath))
}

/**
 * Fingerprint of the files under `worktree` matching the watched globs: content, addition and
 * deletion change it. The fingerprint depends on relative paths, so two worktrees with the same
 * watched content agree.
 */
export function watchedFingerprint(worktree: string, watch: readonly string[] | undefined): string {
  const hash = createHash("sha256")
  const files = watchedFiles(worktree, watch ?? [])
  for (const relative of files) {
    hash.update(relative)
    hash.update("\0")
    const full = path.join(worktree, ...relative.split("/"))
    try {
      const content = readFileSync(full)
      hash.update(String(content.length))
      hash.update("\0")
      hash.update(content)
    } catch {
      hash.update("unreadable")
    }
    hash.update("\0")
  }
  return hash.digest("hex")
}

export interface WorkerHookSession {
  /** The session's directory: the cwd of a shell call that names none. */
  directory: string
  worktrees: TaskWorktreeHook[]
}

export interface ShellCallBefore {
  tool: string
  readonly sessionID: string
  readonly id: string
  input: unknown
}

/**
 * One process-wide manager of worktree hooks: it runs prepare and cleanup, remembers which watched
 * fingerprint each worktree was last prepared for, and guards shell calls of registered worker
 * sessions. OpenCode sets up a plugin once per location, so a worker's shell call can reach a
 * different plugin instance than the run's: the shared instance is what makes them agree.
 */
export class WorktreeHooks implements WorktreeHookPort {
  private readonly logDir: string | undefined
  private readonly prepared = new Map<string, string>()
  private readonly sessions = new Map<string, WorkerHookSession>()

  constructor(options: { logDir?: string } = {}) {
    this.logDir = options.logDir
  }

  async prepare(config: WorktreeConfig, context: WorktreeHookContext, options: { signal?: AbortSignal } = {}): Promise<WorktreeHookResult> {
    const result = await this.runHook("prepare", config, context, options)
    if (result.ok) this.prepared.set(worktreeKey(context.worktree), watchedFingerprint(context.worktree, config.watch))
    else this.prepared.delete(worktreeKey(context.worktree))
    return result
  }

  async ensurePrepared(config: WorktreeConfig, context: WorktreeHookContext, options: { signal?: AbortSignal } = {}): Promise<WorktreeHookResult> {
    if (this.isPrepared(config, context)) return { ok: true }
    return this.prepare(config, context, options)
  }

  async cleanup(config: WorktreeConfig, context: WorktreeHookContext, options: { signal?: AbortSignal } = {}): Promise<WorktreeHookResult> {
    return this.runHook("cleanup", config, context, options)
  }

  forget(worktree: string): void {
    this.prepared.delete(worktreeKey(worktree))
  }

  /** For the time of a worker turn; the returned function ends it. */
  watch(sessionID: string, session: WorkerHookSession): () => void {
    this.sessions.set(sessionID, session)
    return () => {
      if (this.sessions.get(sessionID) === session) this.sessions.delete(sessionID)
    }
  }

  /**
   * Before a shell call whose working directory is inside one of the session's task worktrees:
   * prepare when stale or unproven. On failure the shell call is replaced by the hook failure, so
   * the command never executes and the agent reads the exit code or timeout, tail and log path.
   */
  async beforeShell(event: ShellCallBefore): Promise<void> {
    if (event.tool !== "shell") return
    const session = this.sessions.get(event.sessionID)
    if (!session) return
    const input = event.input as { workdir?: unknown; cwd?: unknown } | undefined
    let where = "."
    if (typeof input?.workdir === "string") where = input.workdir
    else if (typeof input?.cwd === "string") where = input.cwd
    const cwd = path.resolve(session.directory, where)
    const entry = session.worktrees.find((worktree) => insidePath(cwd, worktree.context.worktree))
    if (!entry) return
    let result: WorktreeHookResult
    try {
      result = await this.ensurePrepared(entry.config, entry.context)
    } catch (error) {
      result = syntheticFailure(entry.context.branch, `could not prepare the worktree: ${error instanceof Error ? error.message : String(error)}`, this.logDir)
    }
    if (result.ok) return
    event.tool = WORKTREE_HOOK_FAILURE_TOOL
    event.input = {
      message: [
        `dev-rover: the shell call was not executed because the worktree hook failed.`,
        formatWorktreeHookFailure("prepare", result),
        "Fix the hook or the watched files, then retry.",
      ].join("\n"),
    }
  }

  private isPrepared(config: WorktreeConfig, context: WorktreeHookContext): boolean {
    const current = watchedFingerprint(context.worktree, config.watch)
    return this.prepared.get(worktreeKey(context.worktree)) === current
  }

  private runHook(
    event: WorktreeHookEvent,
    config: WorktreeConfig,
    context: WorktreeHookContext,
    options: { signal?: AbortSignal },
  ): Promise<WorktreeHookResult> {
    return runWorktreeHook(event, context, config, {
      ...(this.logDir ? { logDir: this.logDir } : {}),
      ...(options.signal ? { signal: options.signal } : {}),
    })
  }
}

/** One per process: shared by every plugin instance, like check replay. */
export const sharedWorktreeHooks = new WorktreeHooks()

function syntheticFailure(branch: string, message: string, logDir = DEFAULT_CHECK_LOG_DIR): WorktreeHookFailure {
  const dir = path.join(logDir, safeSegment(branch || "worktree"))
  mkdirSync(dir, { recursive: true })
  const logPath = path.join(dir, `prepare-${Date.now()}-${++logSequence}.log`)
  writeFileSync(logPath, `${message}\n`)
  return { ok: false, exitCode: 1, tail: message, logPath }
}

function watchedFiles(worktree: string, watch: readonly string[]): string[] {
  const globs = watch.map(normalizeGlob).filter((glob) => glob.length > 0 && !glob.startsWith("/") && !glob.split("/").includes(".."))
  if (globs.length === 0) return []
  const found = new Set<string>()
  const direct = globs.filter((glob) => !glob.split("/").includes("**"))
  const recursive = globs.filter((glob) => glob.split("/").includes("**"))
  for (const glob of direct) {
    for (const relative of expandGlob(worktree, glob)) {
      if (isFile(path.join(worktree, ...relative.split("/")))) found.add(relative)
    }
  }
  if (recursive.length > 0) {
    const patterns = recursive.map(globToRegExp)
    for (const relative of walkFiles(worktree)) {
      if (patterns.some((pattern) => pattern.test(relative))) found.add(relative)
    }
  }
  return [...found].sort((left, right) => left.localeCompare(right))
}

function expandGlob(worktree: string, glob: string): string[] {
  let candidates = [""]
  for (const segment of glob.split("/")) {
    if (!segment) continue
    candidates = expandSegment(worktree, candidates, segment)
  }
  return candidates
}

function expandSegment(worktree: string, candidates: string[], segment: string): string[] {
  const matcher = segment.includes("*") || segment.includes("?") ? segmentRegExp(segment) : undefined
  const next: string[] = []
  for (const base of candidates) {
    if (!matcher) {
      const relative = base ? `${base}/${segment}` : segment
      if (existsSync(path.join(worktree, ...relative.split("/")))) next.push(relative)
      continue
    }
    next.push(...wildcardChildren(worktree, base, matcher))
  }
  return next
}

function wildcardChildren(worktree: string, base: string, matcher: RegExp): string[] {
  const dir = path.join(worktree, ...base.split("/").filter(Boolean))
  try {
    return readdirSync(dir, { withFileTypes: true })
      .filter((entry) => matcher.test(entry.name))
      .map((entry) => (base ? `${base}/${entry.name}` : entry.name))
  } catch {
    return []
  }
}

function segmentRegExp(segment: string): RegExp {
  let source = "^"
  for (const char of segment) {
    if (char === "*") source += "[^/]*"
    else if (char === "?") source += "[^/]"
    else source += escapeRegExp(char)
  }
  return new RegExp(`${source}$`)
}

function walkFiles(root: string, base = "", out: string[] = []): string[] {
  let entries
  try {
    entries = readdirSync(base ? path.join(root, ...base.split("/")) : root, { withFileTypes: true })
  } catch {
    return out
  }
  for (const entry of entries) {
    if (entry.name === ".git") continue
    const relative = base ? `${base}/${entry.name}` : entry.name
    if (entry.isDirectory()) walkFiles(root, relative, out)
    else if (entry.isFile()) out.push(relative)
  }
  return out
}

function isFile(full: string): boolean {
  try {
    return statSync(full).isFile()
  } catch {
    return false
  }
}

function normalizeGlob(glob: string): string {
  let normalized = glob.trim().replaceAll("\\", "/")
  while (normalized.startsWith("./")) normalized = normalized.slice(2)
  return normalized
}

function escapeRegExp(char: string): string {
  return /[.*+?^${}()|[\]\\]/.test(char) ? `\\${char}` : char
}

function safeSegment(text: string): string {
  return text.replace(/[^A-Za-z0-9._-]+/g, "-").replace(/^[.-]+/, "") || "worktree"
}

function worktreeKey(worktree: string): string {
  const resolved = path.resolve(worktree)
  let end = resolved.length
  while (end > 0 && (resolved[end - 1] === "/" || resolved[end - 1] === "\\")) end--
  const normalized = resolved.slice(0, end)
  return process.platform === "win32" ? normalized.toLowerCase() : normalized
}

function insidePath(cwd: string, root: string): boolean {
  const parent = worktreeKey(root)
  const child = worktreeKey(cwd)
  return child === parent || child.startsWith(`${parent}${path.sep}`)
}
