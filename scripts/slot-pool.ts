import { randomUUID } from "node:crypto"
import { existsSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { availableParallelism, tmpdir } from "node:os"
import path from "node:path"
import { ensurePrivateDirectory, isTrustedPrivateFile, userTempTag, type DirectoryState } from "./private-temp.ts"

/**
 * Machine-wide check slot pool shared by every checkout on this machine.
 *
 * A checkout lock prevents two suites in one tree; this pool prevents many worktrees from starting
 * every check at once and starving each other. Slots live in the OS temp folder, the budget is derived
 * from the CPU count (or `DEV_ROVER_SLOT_BUDGET`, minimum 1), stale slots of dead processes are
 * reclaimed, and a command that finds no slot waits with a status line instead of failing. Children
 * inherit `DEV_ROVER_SLOT_TOKEN` so nested check processes do not hold a second slot.
 */

export const SLOT_DIR_ENV = "DEV_ROVER_SLOT_DIR"
export const SLOT_BUDGET_ENV = "DEV_ROVER_SLOT_BUDGET"
export const SLOT_TOKEN_ENV = "DEV_ROVER_SLOT_TOKEN"
export const SLOT_TTL_MS = 6 * 60 * 60_000

export interface SlotOptions {
  root?: string
  checkId?: string
  env?: NodeJS.ProcessEnv
  log?: (line: string) => void
  pollMs?: number
  now?: () => number
}

export interface AcquiredSlot {
  ok: true
  token: string
  slotFile: string
  slotIndex: number
  inherited: boolean
  release(): void
}

export interface BusySlot {
  ok: false
  busy: number
  budget: number
}

export interface UntrustedSlotDirectory {
  ok: false
  untrusted: true
  directory: string
}

export type SlotAttempt = AcquiredSlot | BusySlot | UntrustedSlotDirectory

interface SlotRecord {
  pid: number
  startedAt: string
  root: string
  checkId?: string
  token: string
}

export function defaultSlotBudget(cpus: number = availableParallelism()): number {
  return Math.max(1, cpus)
}

/** The configured slot budget: a positive integer override, clamped to at least 1. */
export function slotBudget(env: NodeJS.ProcessEnv = process.env, cpus: number = availableParallelism()): number {
  const raw = env[SLOT_BUDGET_ENV] ?? env.DEV_ROVER_SLOTS ?? env.DEV_ROVER_CHECK_SLOTS
  if (raw === undefined || raw.trim() === "") return defaultSlotBudget(cpus)
  const parsed = Number(raw)
  if (!Number.isFinite(parsed)) return defaultSlotBudget(cpus)
  return Math.max(1, Math.floor(parsed))
}

export function slotDirectory(env: NodeJS.ProcessEnv = process.env): string {
  return env[SLOT_DIR_ENV] || env.DEV_ROVER_SLOT_ROOT || path.join(tmpdir(), `dev-rover-check-slots-${userTempTag(env)}`)
}

const MAX_SLOT_FILE_BYTES = 4096

function slotFile(directory: string, index: number): string {
  return path.join(directory, `slot-${index}.json`)
}

function alive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM"
  }
}

type SlotRead = { status: "ok"; record: SlotRecord } | { status: "corrupt" } | { status: "untrusted" } | { status: "missing" }

function readSlot(file: string): SlotRead {
  let trusted = false
  try {
    trusted = isTrustedPrivateFile(file, { maxBytes: MAX_SLOT_FILE_BYTES })
  } catch {
    trusted = false
  }
  if (!trusted) {
    try {
      const exists = existsSync(file)
      if (!exists) return { status: "missing" }
    } catch {
      // Fall through to untrusted: never trust a file we cannot inspect.
    }
    return { status: "untrusted" }
  }
  try {
    const parsed = JSON.parse(readFileSync(file, "utf8")) as Partial<SlotRecord>
    if (typeof parsed.pid !== "number" || typeof parsed.token !== "string" || typeof parsed.startedAt !== "string") return { status: "corrupt" }
    return { status: "ok", record: parsed as SlotRecord }
  } catch {
    return { status: "corrupt" }
  }
}

function isStale(record: SlotRecord | undefined, now: number): boolean {
  if (!record) return true
  if (!alive(record.pid)) return true
  const started = Date.parse(record.startedAt)
  return !Number.isFinite(started) || now - started > SLOT_TTL_MS
}

function cleanupStaleFile(file: string, now: number): boolean {
  if (!existsSync(file)) return false
  const read = readSlot(file)
  // Missing vanished already; unlinking it costs nothing. Untrusted files are never read or reclaimed.
  if (read.status === "untrusted") return false
  if (read.status === "missing") return true
  if (read.status === "corrupt" || isStale(read.record, now)) {
    try {
      rmSync(file, { force: true })
    } catch {
      return false
    }
    return true
  }
  return false
}

function findInheritedSlot(directory: string, token: string | undefined, now: number): { file: string; index: number; record: SlotRecord } | undefined {
  if (!token) return undefined
  try {
    for (const name of readdirSync(directory)) {
      const match = /^slot-(\d+)\.json$/.exec(name)
      if (!match) continue
      const file = path.join(directory, name)
      const read = readSlot(file)
      if (read.status !== "ok" || isStale(read.record, now)) continue
      if (read.record.token === token) return { file, index: Number(match[1]), record: read.record }
    }
  } catch {
    return undefined
  }
  return undefined
}

function listenersFor(release: () => void): void {
  const onExit = (): void => release()
  const onSignal = (): void => {
    release()
    process.exit(130)
  }
  process.once("exit", onExit)
  process.once("SIGINT", onSignal)
  process.once("SIGTERM", onSignal)
  const remove = (): void => {
    process.off("exit", onExit)
    process.off("SIGINT", onSignal)
    process.off("SIGTERM", onSignal)
  }
  ;(release as unknown as { removeListeners?: () => void }).removeListeners = remove
}

function acquired(file: string, index: number, record: SlotRecord, inherited: boolean): AcquiredSlot {
  let released = inherited
  const release = (): void => {
    if (released) return
    released = true
    try {
      // Only remove the file when it is still ours: a reclaimed slot may already belong to another process.
      if (existsSync(file)) {
        const held = readSlot(file)
        if (held.status === "ok" && held.record.token === record.token) rmSync(file, { force: true })
      }
    } catch {
      // Best effort; a dead pid is reclaimed by the next waiter.
    }
    const remove = (release as unknown as { removeListeners?: () => void }).removeListeners
    remove?.()
  }
  if (!inherited) listenersFor(release)
  return { ok: true, token: record.token, slotFile: file, slotIndex: index, inherited, release }
}

function slotRecord(options: SlotOptions, timestamp: number): SlotRecord {
  return {
    pid: process.pid,
    startedAt: new Date(timestamp).toISOString(),
    root: options.root ?? process.cwd(),
    ...(options.checkId ? { checkId: options.checkId } : {}),
    token: randomUUID(),
  }
}

function writeSlotFile(file: string, record: SlotRecord): "acquired" | "exists" | "unwritable" {
  try {
    writeFileSync(file, JSON.stringify(record), { flag: "wx", mode: 0o600 })
    return "acquired"
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EEXIST" ? "exists" : "unwritable"
  }
}

function ensureSlotDirectory(directory: string): DirectoryState {
  return ensurePrivateDirectory(directory)
}

function slotDirectoryError(directory: string): Error {
  return new Error(`refusing to use check slot directory ${directory}: it is not a private directory owned by the current user inside the OS temp folder`)
}

/** One non-blocking attempt: acquire an inherited slot, a free slot, or report all slots busy. */
export function tryAcquireSlot(options: SlotOptions = {}): SlotAttempt {
  const env = options.env ?? process.env
  const now = options.now ?? Date.now
  const directory = slotDirectory(env)
  const budget = slotBudget(env)
  const timestamp = now()
  const state = ensureSlotDirectory(directory)
  if (state === "untrusted") return { ok: false, untrusted: true, directory }
  if (state === "unwritable") {
    // An unusable temp root must not fail a check: run without a slot.
    return acquired("", -1, slotRecord(options, timestamp), true)
  }
  const inherited = findInheritedSlot(directory, env[SLOT_TOKEN_ENV], timestamp)
  if (inherited) return acquired(inherited.file, inherited.index, inherited.record, true)
  let busy = 0
  for (let index = 0; index < budget; index++) {
    const file = slotFile(directory, index)
    for (let attempt = 0; attempt < 2; attempt++) {
      const record = slotRecord(options, timestamp)
      const written = writeSlotFile(file, record)
      if (written === "acquired") return acquired(file, index, record, false)
      if (written === "unwritable") return acquired("", -1, record, true)
      if (!cleanupStaleFile(file, timestamp)) break
    }
    busy++
  }
  return { ok: false, busy: Math.min(busy, budget), budget }
}

function waitLine(options: SlotOptions, budget: number): string {
  const root = options.root ?? process.cwd()
  const check = options.checkId ? ` for check ${options.checkId}` : ""
  return `waiting for a check slot${check}: all ${budget} slots are busy on this machine (${root})`
}

/** Asynchronous acquire: waiting happens before the caller starts a per-check timeout. */
export async function acquireSlot(options: SlotOptions = {}): Promise<AcquiredSlot> {
  const pollMs = Math.max(10, options.pollMs ?? 100)
  const budget = slotBudget(options.env ?? process.env)
  let waited = false
  for (;;) {
    const attempt = tryAcquireSlot(options)
    if (attempt.ok) return attempt
    if ("untrusted" in attempt) throw slotDirectoryError(attempt.directory)
    if (!waited) {
      waited = true
      options.log?.(waitLine(options, budget))
    }
    await new Promise<void>((resolve) => setTimeout(resolve, pollMs))
  }
}

/** Synchronous acquire for direct check scripts; waits without blocking other processes. */
export function acquireSlotSync(options: SlotOptions = {}): AcquiredSlot {
  const pollMs = Math.max(10, options.pollMs ?? 100)
  const budget = slotBudget(options.env ?? process.env)
  let waited = false
  for (;;) {
    const attempt = tryAcquireSlot(options)
    if (attempt.ok) return attempt
    if ("untrusted" in attempt) throw slotDirectoryError(attempt.directory)
    if (!waited) {
      waited = true
      options.log?.(waitLine(options, budget))
    }
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, pollMs)
  }
}

export function childSlotEnvironment(env: NodeJS.ProcessEnv, slot: AcquiredSlot): NodeJS.ProcessEnv {
  return { ...env, [SLOT_TOKEN_ENV]: slot.token }
}
