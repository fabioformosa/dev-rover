import { randomUUID } from "node:crypto"
import { existsSync, linkSync, lstatSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs"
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
  /** Test seam: called after a stale slot record is inspected and before it is reclaimed. */
  onStaleSlotInspected?: (file: string) => void
  /** Test seam: called after a stale slot record is renamed aside and before it is verified. */
  onStaleSlotRenamed?: (file: string) => void
  /** Test seam: overrides the per-lock contender token so a race test can control the tie-break order. */
  lockToken?: string
  /** Test seam: called after each per-lock directory listing and before its entries are read. */
  onSlotLockScan?: (snapshot: SlotLockScanSnapshot) => void
}

export interface SlotLockScanSnapshot {
  directory: string
  prefix: string
  phase: "initial" | "verify"
  token: string
  ticket?: number
  attempt: number
  names: string[]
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
/** A corrupt slot file younger than this may still be mid-publish by another process: treat it as busy. */
export const SLOT_CORRUPT_GRACE_MS = 5_000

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

function corruptFileIsOld(file: string, now: number): boolean {
  try {
    return now - lstatSync(file).mtimeMs >= SLOT_CORRUPT_GRACE_MS
  } catch {
    return false
  }
}

function sameSlotContent(before: SlotRead, after: SlotRead): boolean {
  if (before.status === "ok") return after.status === "ok" && after.record.token === before.record.token
  if (before.status === "corrupt") return after.status === "corrupt"
  return false
}

const LOCK_WAIT_MS = 10_000
const LOCK_STALE_MS = 60_000
const LOCK_TICK = new Int32Array(new SharedArrayBuffer(4))

interface SlotLockRecord {
  pid: number
  startedAt: string
  token: string
  ticket?: number
}

interface SlotLock {
  release(): void
}

interface SlotLockOptions {
  token?: string
  onScan?: (snapshot: SlotLockScanSnapshot) => void
}

interface LockScanContext {
  token: string
  phase: "initial" | "verify"
  ticket?: number
  onScan?: (snapshot: SlotLockScanSnapshot) => void
}

function lockTick(): void {
  Atomics.wait(LOCK_TICK, 0, 0, 1)
}

function removeFileQuietly(file: string): void {
  try {
    rmSync(file, { force: true })
  } catch {
    // Best effort: the caller treats a vanished or unremovable file by its next inspection.
  }
}

function writeLockFile(target: string, content: string): boolean {
  const temp = `${target}.tmp-${process.pid}-${randomUUID()}`
  try {
    writeFileSync(temp, content, { flag: "wx", mode: 0o600 })
    renameSync(temp, target)
    return true
  } catch {
    try {
      rmSync(temp, { force: true })
    } catch {
      // Best effort: the unique temp file is not a lock entry.
    }
    return false
  }
}

function readLockRecord(file: string): SlotLockRecord | undefined {
  try {
    const parsed = JSON.parse(readFileSync(file, "utf8")) as Partial<SlotLockRecord>
    if (typeof parsed.pid !== "number" || typeof parsed.startedAt !== "string" || typeof parsed.token !== "string") return undefined
    if (parsed.ticket !== undefined && typeof parsed.ticket !== "number") return undefined
    return parsed as SlotLockRecord
  } catch {
    return undefined
  }
}

type LockEntryState =
  | { status: "live"; record: SlotLockRecord }
  | { status: "missing" }
  | { status: "stale" }
  | { status: "unresolved" }

function inspectLockEntry(file: string, now: number): LockEntryState {
  const record = readLockRecord(file)
  if (record) {
    if (!alive(record.pid)) return { status: "stale" }
    const started = Date.parse(record.startedAt)
    if (!Number.isFinite(started) || now - started > LOCK_STALE_MS) return { status: "stale" }
    return { status: "live", record }
  }
  try {
    if (now - lstatSync(file).mtimeMs >= SLOT_CORRUPT_GRACE_MS) return { status: "stale" }
    return { status: "unresolved" }
  } catch {
    return { status: "missing" }
  }
}

interface LockScan {
  choosing: SlotLockRecord[]
  waiting: Array<{ record: SlotLockRecord; ticket: number }>
  /** A fresh entry could not be read, so its ticket and token are unknown: contenders must wait. */
  unresolved: boolean
}

function lockEntryKind(name: string, prefix: string): "choose" | "wait" | undefined {
  if (!name.endsWith(".json")) return undefined
  if (name.startsWith(`${prefix}-choose-`)) return "choose"
  if (name.startsWith(`${prefix}-wait-`)) return "wait"
  return undefined
}

const LOCK_SCAN_ATTEMPTS = 16

type LockEntryReading =
  | { status: "retry" }
  | { status: "skip" }
  | { status: "unresolved" }
  | { status: "choosing"; record: SlotLockRecord }
  | { status: "waiting"; record: SlotLockRecord; ticket: number }

function readLockEntry(directory: string, name: string, kind: "choose" | "wait", now: number): LockEntryReading {
  const file = path.join(directory, name)
  const state = inspectLockEntry(file, now)
  if (state.status === "missing") {
    // The listing is stale: a chooser may have replaced its marker with a waiting file after
    // readdirSync. Re-list instead of silently skipping the vanished entry.
    return { status: "retry" }
  }
  if (state.status === "stale") {
    // Every contender owns a unique file name, so removing a stale entry never deletes a live holder's lock.
    removeFileQuietly(file)
    return { status: "skip" }
  }
  if (state.status === "unresolved") {
    // A fresh unreadable entry may still be choosing or waiting: block instead of ignoring it.
    return { status: "unresolved" }
  }
  const record = state.record
  if (kind === "choose" || record.ticket === undefined) return { status: "choosing", record }
  return { status: "waiting", record, ticket: record.ticket }
}

function listLockDirectory(directory: string, prefix: string, attempt: number, context: LockScanContext): string[] | undefined {
  try {
    const names = readdirSync(directory)
    context.onScan?.({
      directory,
      prefix,
      phase: context.phase,
      token: context.token,
      ...(context.ticket === undefined ? {} : { ticket: context.ticket }),
      attempt,
      names,
    })
    return names
  } catch {
    return undefined
  }
}

/** Returns true when the entry vanished during the listing and the directory must be re-read. */
function applyLockEntry(scan: LockScan, directory: string, prefix: string, name: string, now: number): boolean {
  const kind = lockEntryKind(name, prefix)
  if (!kind) return false
  const reading = readLockEntry(directory, name, kind, now)
  if (reading.status === "retry") return true
  if (reading.status === "unresolved") scan.unresolved = true
  else if (reading.status === "choosing") scan.choosing.push(reading.record)
  else if (reading.status === "waiting") scan.waiting.push({ record: reading.record, ticket: reading.ticket })
  return false
}

function scanSlotLocks(directory: string, prefix: string, now: number, context: LockScanContext): LockScan {
  for (let attempt = 0; attempt < LOCK_SCAN_ATTEMPTS; attempt++) {
    const scan: LockScan = { choosing: [], waiting: [], unresolved: false }
    const names = listLockDirectory(directory, prefix, attempt, context)
    if (names === undefined) return scan
    if (!names.some((name) => applyLockEntry(scan, directory, prefix, name, now))) return scan
  }
  // The directory kept changing during the listing: never trust a partial snapshot.
  return { choosing: [], waiting: [], unresolved: true }
}

/**
 * Per-slot mutex built from uniquely named contender files (a Lamport bakery lock).
 *
 * A contender publishes a choosing marker, waits for other choosers, picks a ticket above every live
 * ticket and replaces the marker with a waiting file. It holds the lock once no live chooser and no
 * live lower (ticket, token) contender remains. Files are never renamed over or restored, so a dead
 * process's lock can be removed without any risk of deleting a live holder's lock.
 */
function acquireSlotLock(file: string, options: SlotLockOptions = {}): SlotLock | undefined {
  const directory = path.dirname(file)
  const prefix = `${path.basename(file)}.lock`
  const token = options.token ?? randomUUID()
  const startedAt = new Date().toISOString()
  const choosePath = path.join(directory, `${prefix}-choose-${token}.json`)
  const waitPath = path.join(directory, `${prefix}-wait-${token}.json`)
  const cleanup = (): void => {
    try {
      rmSync(choosePath, { force: true })
    } catch {
      // Best effort.
    }
    try {
      rmSync(waitPath, { force: true })
    } catch {
      // Best effort.
    }
  }
  if (!writeLockFile(choosePath, JSON.stringify({ pid: process.pid, startedAt, token }))) return undefined
  const deadline = Date.now() + LOCK_WAIT_MS
  try {
    const initial = scanSlotLocks(directory, prefix, Date.now(), {
      token,
      phase: "initial",
      onScan: options.onScan,
    })
    const ticket = initial.waiting.reduce((max, entry) => Math.max(max, entry.ticket), 0) + 1
    if (!writeLockFile(waitPath, JSON.stringify({ pid: process.pid, startedAt, token, ticket }))) {
      cleanup()
      return undefined
    }
    try {
      rmSync(choosePath, { force: true })
    } catch {
      // The chooser marker is an optimization; a leftover marker becomes stale with its pid.
    }
    for (;;) {
      const now = Date.now()
      const scan = scanSlotLocks(directory, prefix, now, {
        token,
        phase: "verify",
        ticket,
        onScan: options.onScan,
      })
      const otherChoosing = scan.choosing.some((entry) => entry.token !== token)
      const blocked = scan.unresolved || scan.waiting.some(
        (entry) =>
          entry.record.token !== token && (entry.ticket < ticket || (entry.ticket === ticket && entry.record.token < token)),
      )
      if (!otherChoosing && !blocked) {
        let released = false
        return {
          release(): void {
            if (released) return
            released = true
            cleanup()
          },
        }
      }
      if (now > deadline) {
        cleanup()
        return undefined
      }
      lockTick()
    }
  } catch {
    cleanup()
    return undefined
  }
}

/** Put a slot record back after an ownership-safe rename found it belonged to a live holder. Caller holds the locks. */
function restoreReclaimedSlot(aside: string, file: string): void {
  try {
    linkSync(aside, file)
  } catch {
    // Another process already took the slot index or the file system cannot link: keep the new holder's record.
  }
}

function canReclaimSlot(read: SlotRead, file: string, now: number): boolean {
  if (read.status === "untrusted" || read.status === "missing") return false
  if (read.status === "ok") return isStale(read.record, now)
  return corruptFileIsOld(file, now)
}

function reclaimSlotRecord(file: string, current: SlotRead, onRenamed?: (file: string) => void): boolean {
  const aside = `${file}.reclaim-${process.pid}-${randomUUID()}`
  try {
    renameSync(file, aside)
  } catch {
    return false
  }
  try {
    onRenamed?.(file)
    const moved = readSlot(aside)
    if (!sameSlotContent(current, moved)) {
      restoreReclaimedSlot(aside, file)
      return false
    }
    return true
  } finally {
    // An aside file never matches a slot name and is never read as a slot.
    removeFileQuietly(aside)
  }
}

/**
 * Reclaim a stale or abandoned-corrupt slot without ever unlinking a path whose record changed.
 *
 * The preliminary inspection and optional pause run before the per-slot lock. Under the lock the slot
 * is inspected again, so a record another process published while the reclaimer paused is left alone.
 * Only the winner of the lock renames the stale record aside, verifies the moved content and removes
 * it; a fresh corrupt file is never reclaimed.
 */
function cleanupStaleFile(
  file: string,
  now: number,
  onInspected?: (file: string) => void,
  onRenamed?: (file: string) => void,
  lockOptions?: SlotLockOptions,
): boolean {
  const read = readSlot(file)
  // Untrusted files are never read or reclaimed. Missing vanished already: nothing to remove.
  if (read.status === "missing") return true
  if (!canReclaimSlot(read, file, now)) return false
  onInspected?.(file)
  const lock = acquireSlotLock(file, lockOptions)
  if (!lock) return false
  try {
    const current = readSlot(file)
    if (current.status === "missing") return true
    if (!canReclaimSlot(current, file, now)) return false
    return reclaimSlotRecord(file, current, onRenamed)
  } finally {
    lock.release()
  }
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

/** Remove our slot only while the file still holds our token, serialized with every slot mutation. */
function removeOwnedSlot(file: string, token: string): void {
  const lock = acquireSlotLock(file)
  if (!lock) return
  try {
    const held = readSlot(file)
    if (held.status !== "ok" || held.record.token !== token) return
    const aside = `${file}.release-${process.pid}-${randomUUID()}`
    try {
      renameSync(file, aside)
    } catch {
      return
    }
    try {
      const moved = readSlot(aside)
      if (moved.status === "ok" && moved.record.token === token) return
      restoreReclaimedSlot(aside, file)
    } finally {
      try {
        rmSync(aside, { force: true })
      } catch {
        // Best effort: an aside file is not a slot and a dead pid is reclaimed by the next waiter.
      }
    }
  } finally {
    lock.release()
  }
}

function acquired(file: string, index: number, record: SlotRecord, inherited: boolean): AcquiredSlot {
  let released = inherited
  const release = (): void => {
    if (released) return
    released = true
    try {
      // Only remove the file when it is still ours: a reclaimed slot may already belong to another process.
      if (file !== "") removeOwnedSlot(file, record.token)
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

/**
 * Publish a complete slot record atomically: write it to a unique temp file, then hard-link it into
 * the slot name. linkSync fails with EEXIST when the slot is taken and the winner's link is complete
 * the moment it appears, so no reader can ever observe an empty or partial live slot file.
 */
function writeSlotFile(file: string, record: SlotRecord, lockOptions?: SlotLockOptions): "acquired" | "exists" | "unwritable" {
  const temp = `${file}.tmp-${process.pid}-${randomUUID()}`
  try {
    writeFileSync(temp, JSON.stringify(record), { flag: "wx", mode: 0o600 })
  } catch {
    return "unwritable"
  }
  const lock = acquireSlotLock(file, lockOptions)
  if (!lock) {
    try {
      rmSync(temp, { force: true })
    } catch {
      // Best effort.
    }
    return "exists"
  }
  try {
    try {
      linkSync(temp, file)
      return "acquired"
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if (code === "EEXIST") return "exists"
      // A link failure while the slot path exists is contention, never a free slot to run unslotted on.
      try {
        if (existsSync(file)) return "exists"
      } catch {
        // Fall through: the target cannot be inspected, treat the directory as unwritable.
      }
      return "unwritable"
    }
  } finally {
    try {
      rmSync(temp, { force: true })
    } catch {
      // Best effort: temp files never match a slot name and are never read as slots.
    }
    lock.release()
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
  const lockOptions: SlotLockOptions = { token: options.lockToken, onScan: options.onSlotLockScan }
  let busy = 0
  for (let index = 0; index < budget; index++) {
    const file = slotFile(directory, index)
    for (let attempt = 0; attempt < 2; attempt++) {
      const record = slotRecord(options, timestamp)
      const written = writeSlotFile(file, record, lockOptions)
      if (written === "acquired") return acquired(file, index, record, false)
      if (written === "unwritable") return acquired("", -1, record, true)
      if (!cleanupStaleFile(file, timestamp, options.onStaleSlotInspected, options.onStaleSlotRenamed, lockOptions)) break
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
