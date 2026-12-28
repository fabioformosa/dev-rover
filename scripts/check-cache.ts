import { execFileSync } from "node:child_process"
import { createHash, randomUUID } from "node:crypto"
import { existsSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { resolveExecutable } from "../src/adapters/exec.ts"
import { ensurePrivateDirectory, isTrustedPrivateDirectory, isTrustedPrivateFile, userTempTag } from "./private-temp.ts"

/**
 * Content-keyed reuse of green repository checks.
 *
 * A documented full script (`npm run typecheck`, `npm run lint`, `npm test`, `npm run check`) and the
 * check orchestrator often run the same facet twice on an unchanged tree. This module stores only
 * green results in the OS temp folder, keyed by a content fingerprint of tracked and untracked
 * non-ignored files plus the facet/scope, and reuses them only when the fingerprint is identical.
 * Red and timed-out runs, runs that modified the tree, and coverage runs are never stored or reused.
 * Anything wrong with the cache (missing, corrupt, unwritable) is a miss, never a failed check.
 */

export const FACETS = [
  "typecheck",
  "lint",
  "test-plugin",
  "test-contract",
  "test-rest",
  "test-node",
  "test-web",
  "test-e2e-web",
] as const

export type Facet = (typeof FACETS)[number]

/** The full Node test suite satisfies every shard; a shard entry does not satisfy the full suite. */
export const NODE_ALL_FACET: Facet = "test-node"
export const NODE_SHARD_FACETS: readonly Facet[] = ["test-plugin", "test-contract", "test-rest"]

export const CACHE_TTL_MS = 7 * 24 * 60 * 60_000
export const MAX_CACHE_ENTRIES = 64
export const OUTPUT_TAIL_LIMIT = 4096
/** Largest entry file ever read from (or written to) the shared cache. */
export const MAX_ENTRY_BYTES = 64 * 1024

export const CACHE_DIR_ENV = "DEV_ROVER_CACHE_DIR"
export const CACHE_FLAGS_ENV = "DEV_ROVER_CACHE_FLAGS"

export interface CheckCacheEntry {
  readonly version: 1
  readonly key: string
  readonly facet: Facet
  readonly fingerprint: string
  readonly scope: string
  readonly flags: string
  readonly createdAt: string
  readonly durationMs: number
  readonly outputTail: string
}

export interface CheckCacheHit {
  readonly entry: CheckCacheEntry
  readonly satisfiedBy: Facet
}

/** Filesystem seam for the atomic write, injectable so a test can fail a temp write or rename. */
export interface CacheWriteFs {
  writeFileSync: typeof writeFileSync
  renameSync: typeof renameSync
  rmSync: typeof rmSync
}

export interface RecordFacetOptions {
  root: string
  facet: Facet
  fingerprint: string
  durationMs: number
  outputTail?: string
  scope?: string
  flags?: string
  env?: NodeJS.ProcessEnv
  now?: number
  fs?: CacheWriteFs
  /** Override for tests: expected owner uid of the private cache directory. */
  expectedUid?: number | null
}

export interface LookupFacetOptions {
  root: string
  facet: Facet
  fingerprint: string
  scope?: string
  flags?: string
  env?: NodeJS.ProcessEnv
  now?: number
  /** Override for tests: expected owner uid of the private cache directory. */
  expectedUid?: number | null
}

const MAX_FINGERPRINT_ATTEMPTS = 2

/**
 * The user-private root folder holding one cache directory per checkout; overrideable for isolated
 * tests. The default is uid-scoped (username-scoped on Windows) under the OS temp folder and is
 * created 0700.
 */
export function cacheBaseDirectory(env: NodeJS.ProcessEnv = process.env): string {
  return env[CACHE_DIR_ENV] || env.DEV_ROVER_CACHE_ROOT || path.join(tmpdir(), `dev-rover-check-cache-${userTempTag(env)}`)
}

export function cacheDirectoryFor(root: string, env: NodeJS.ProcessEnv = process.env): string {
  const checkout = createHash("sha256").update(path.resolve(root)).digest("hex")
  return path.join(cacheBaseDirectory(env), checkout)
}

/** Facets whose command always produces a coverage artifact that must exist for a hit to count. */
export function requiredCoverageArtifact(facet: Facet): string | undefined {
  return facet === "test-web" ? path.join("coverage", "web", "lcov.info") : undefined
}

function hasRequiredCoverageArtifact(root: string, facet: Facet): boolean {
  const artifact = requiredCoverageArtifact(facet)
  return artifact === undefined || existsSync(path.join(root, artifact))
}

/** Facets that may be consulted by each canonical repository check id. */
export const CHECK_FACET: Readonly<Record<string, Facet>> = {
  typecheck: "typecheck",
  lint: "lint",
  "test-plugin": "test-plugin",
  "test-contract": "test-contract",
  "test-rest": "test-rest",
  "test-web": "test-web",
  "test-e2e-web": "test-e2e-web",
}

export function isFacet(value: string | undefined): value is Facet {
  return value !== undefined && (FACETS as readonly string[]).includes(value)
}

export interface TreeSnapshot {
  /** Content fingerprint: the cache key component. */
  readonly content: string
  /** Content plus modification times: detects a run that rewrote a file without changing its bytes. */
  readonly modified: string
}

function trackedFileList(root: string, gitExecutable: string): string[] | undefined {
  let output: string
  try {
    output = execFileSync(gitExecutable, ["ls-files", "-z", "--cached", "--others", "--exclude-standard"], {
      cwd: root,
      encoding: "utf8",
      maxBuffer: 64 * 1024 * 1024,
      stdio: ["ignore", "pipe", "ignore"],
    })
  } catch {
    return undefined
  }
  return [...new Set(output.split("\0").filter(Boolean))].sort((left, right) => left.localeCompare(right))
}

/** A snapshot of every tracked and untracked non-ignored file in the checkout. */
export function snapshotTree(root: string, gitExecutable = resolveExecutable("git")): TreeSnapshot | undefined {
  const files = trackedFileList(root, gitExecutable)
  if (files === undefined) return undefined
  const content = createHash("sha256")
  const modified = createHash("sha256")
  for (const file of files) {
    const absolute = path.join(root, file)
    content.update(file)
    content.update("\0")
    modified.update(file)
    modified.update("\0")
    try {
      const bytes = readFileSync(absolute)
      const stat = statSync(absolute)
      content.update("f")
      content.update(bytes)
      modified.update(`f:${stat.mtimeMs}:${bytes.length}`)
    } catch {
      // The tracked file is deleted in the working tree: its absence is part of the content.
      content.update("m")
      modified.update("m")
    }
    content.update("\0")
    modified.update("\0")
  }
  return { content: content.digest("hex"), modified: modified.digest("hex") }
}

/**
 * A content fingerprint of every tracked and untracked non-ignored file in the checkout, including a
 * marker for a tracked file that was deleted. Ignored build output and node_modules do not take
 * part. Returns undefined when git cannot list the tree, so the caller treats it as a miss.
 */
export function fingerprintTree(root: string, gitExecutable = resolveExecutable("git")): string | undefined {
  return snapshotTree(root, gitExecutable)?.content
}

export function cacheKey(fingerprint: string, facet: Facet, scope = "repository", flags = ""): string {
  return createHash("sha256").update(JSON.stringify({ version: 1, fingerprint, facet, scope, flags })).digest("hex")
}

export function cacheFlags(env: NodeJS.ProcessEnv = process.env): string {
  return env[CACHE_FLAGS_ENV] ?? env.DEV_ROVER_FLAGS ?? ""
}

function entryPath(root: string, key: string, env: NodeJS.ProcessEnv): string {
  return path.join(cacheDirectoryFor(root, env), `${key}.json`)
}

function trustedCacheDirectory(root: string, env: NodeJS.ProcessEnv, expectedUid?: number | null): string | undefined {
  const base = cacheBaseDirectory(env)
  if (!isTrustedPrivateDirectory(base, { expectedUid })) return undefined
  const directory = cacheDirectoryFor(root, env)
  if (!isTrustedPrivateDirectory(directory, { expectedUid })) return undefined
  return directory
}

function expectedEntry(
  root: string,
  facet: Facet,
  fingerprint: string,
  scope: string,
  flags: string,
): { key: string; facet: Facet; fingerprint: string; scope: string; flags: string } {
  return { key: cacheKey(fingerprint, facet, scope, flags), facet, fingerprint, scope, flags }
}

function parseEntry(
  raw: string,
  expected: ReturnType<typeof expectedEntry>,
  root: string,
  env: NodeJS.ProcessEnv,
  now: number,
): CheckCacheEntry | undefined {
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return undefined
  }
  if (typeof parsed !== "object" || parsed === null) return undefined
  const candidate = parsed as Partial<CheckCacheEntry>
  if (candidate.version !== 1) return undefined
  if (candidate.key !== expected.key || candidate.fingerprint !== expected.fingerprint) return undefined
  if (candidate.facet !== expected.facet || !isFacet(candidate.facet)) return undefined
  if (candidate.scope !== expected.scope) return undefined
  if (candidate.flags !== expected.flags) return undefined
  if (typeof candidate.createdAt !== "string" || !Number.isFinite(Date.parse(candidate.createdAt))) return undefined
  if (typeof candidate.durationMs !== "number" || !Number.isFinite(candidate.durationMs) || candidate.durationMs < 0) return undefined
  if (typeof candidate.outputTail !== "string" || candidate.outputTail.length > OUTPUT_TAIL_LIMIT) return undefined
  if (now - Date.parse(candidate.createdAt) > CACHE_TTL_MS) {
    removeQuietly(entryPath(root, expected.key, env))
    return undefined
  }
  return candidate as CheckCacheEntry
}

function readEntry(
  root: string,
  facet: Facet,
  fingerprint: string,
  scope: string,
  flags: string,
  env: NodeJS.ProcessEnv,
  now: number,
  expectedUid?: number | null,
): CheckCacheEntry | undefined {
  const expected = expectedEntry(root, facet, fingerprint, scope, flags)
  const directory = trustedCacheDirectory(root, env, expectedUid)
  if (directory === undefined) return undefined
  const file = path.join(directory, `${expected.key}.json`)
  if (!isTrustedPrivateFile(file, { maxBytes: MAX_ENTRY_BYTES, expectedUid })) {
    // A symlinked, foreign or oversized file is never trusted or removed: it is simply a miss.
    return undefined
  }
  try {
    const raw = readFileSync(file, "utf8")
    if (Buffer.byteLength(raw) > MAX_ENTRY_BYTES) return undefined
    const entry = parseEntry(raw, expected, root, env, now)
    if (entry === undefined) removeQuietly(file)
    return entry
  } catch {
    removeQuietly(file)
    return undefined
  }
}

/**
 * Finds a green entry satisfying the facet. A shard facet is also satisfied by a full Node suite
 * entry; the full Node suite is satisfied by all three shard entries. Corrupt or missing entries miss.
 */
export function lookupFacet(options: LookupFacetOptions): CheckCacheHit | undefined {
  const env = options.env ?? process.env
  const now = options.now ?? Date.now()
  const scope = options.scope ?? "repository"
  const flags = options.flags ?? cacheFlags(env)
  const expectedUid = options.expectedUid
  try {
    if (options.facet === NODE_ALL_FACET) {
      const all = readEntry(options.root, NODE_ALL_FACET, options.fingerprint, scope, flags, env, now, expectedUid)
      if (all) return { entry: all, satisfiedBy: NODE_ALL_FACET }
      const shards = NODE_SHARD_FACETS.map((facet) => readEntry(options.root, facet, options.fingerprint, scope, flags, env, now, expectedUid))
      if (shards.every((entry) => entry !== undefined) && hasRequiredCoverageArtifact(options.root, NODE_ALL_FACET)) {
        const entries = shards as CheckCacheEntry[]
        const durationMs = entries.reduce((sum, entry) => sum + entry.durationMs, 0)
        const createdAt = entries.map((entry) => entry.createdAt).sort((left, right) => left.localeCompare(right))[0]!
        return {
          entry: {
            version: 1,
            key: cacheKey(options.fingerprint, NODE_ALL_FACET, scope, flags),
            facet: NODE_ALL_FACET,
            fingerprint: options.fingerprint,
            scope,
            flags,
            createdAt,
            durationMs,
            outputTail: entries.map((entry) => entry.outputTail).join("\n").slice(-OUTPUT_TAIL_LIMIT),
          },
          satisfiedBy: NODE_ALL_FACET,
        }
      }
      return undefined
    }
    if (!hasRequiredCoverageArtifact(options.root, options.facet)) return undefined
    const direct = readEntry(options.root, options.facet, options.fingerprint, scope, flags, env, now, expectedUid)
    if (direct) return { entry: direct, satisfiedBy: options.facet }
    if ((NODE_SHARD_FACETS as readonly string[]).includes(options.facet)) {
      const all = readEntry(options.root, NODE_ALL_FACET, options.fingerprint, scope, flags, env, now, expectedUid)
      if (all) return { entry: all, satisfiedBy: NODE_ALL_FACET }
    }
    return undefined
  } catch {
    return undefined
  }
}

/** Keeps only the tail of a run's output in the metadata entry. */
export function tailOf(text: string | undefined, limit = OUTPUT_TAIL_LIMIT): string {
  if (!text) return ""
  return text.length <= limit ? text : text.slice(text.length - limit)
}

export function readOutputTail(file: string): string {
  try {
    return tailOf(readFileSync(file, "utf8"))
  } catch {
    return ""
  }
}

/** Stores a green result atomically; returns false when the cache is untrusted or unwritable (never throws). */
export function recordFacet(options: RecordFacetOptions): boolean {
  const env = options.env ?? process.env
  const now = options.now ?? Date.now()
  const scope = options.scope ?? "repository"
  const flags = options.flags ?? cacheFlags(env)
  const expectedUid = options.expectedUid
  const key = cacheKey(options.fingerprint, options.facet, scope, flags)
  const entry: CheckCacheEntry = {
    version: 1,
    key,
    facet: options.facet,
    fingerprint: options.fingerprint,
    scope,
    flags,
    createdAt: new Date(now).toISOString(),
    durationMs: Math.max(0, Math.round(options.durationMs)),
    outputTail: tailOf(options.outputTail),
  }
  const base = cacheBaseDirectory(env)
  const baseState = ensurePrivateDirectory(base, { expectedUid })
  if (baseState !== "trusted") return false
  const directory = cacheDirectoryFor(options.root, env)
  const directoryState = ensurePrivateDirectory(directory, { expectedUid })
  if (directoryState !== "trusted") return false
  if (!hasRequiredCoverageArtifact(options.root, options.facet)) return false
  const destination = path.join(directory, `${key}.json`)
  const temporary = path.join(directory, `.${key}.${process.pid}.${randomUUID()}.tmp`)
  const fs = options.fs ?? { writeFileSync, renameSync, rmSync }
  try {
    fs.writeFileSync(temporary, JSON.stringify(entry), { encoding: "utf8", mode: 0o600 })
    // rename replaces the destination atomically on every supported platform; if it fails the old
    // entry stays intact and the temporary file is removed, so the destination is never partial JSON.
    fs.renameSync(temporary, destination)
    prune(directory, now, { expectedUid })
    return true
  } catch {
    try {
      fs.rmSync(temporary, { force: true })
    } catch {
      // The temporary file is already gone or cannot be removed; the next prune is not needed.
    }
    return false
  }
}

/** Bounds entries and drops entries past their TTL; failures while pruning are ignored. */
export function prune(directory: string, now = Date.now(), options: { expectedUid?: number | null } = {}): void {
  try {
    if (!isTrustedPrivateDirectory(directory, { expectedUid: options.expectedUid })) return
    const names = readdirSync(directory).filter((name) => name.endsWith(".json"))
    // Within the bound there is nothing to trim: expiry is enforced when an entry is read, and the
    // directory is only scanned when a new entry would exceed MAX_CACHE_ENTRIES.
    if (names.length <= MAX_CACHE_ENTRIES) return
    const entries: Array<{ file: string; createdAt: number; valid: boolean }> = []
    for (const name of names) {
      const file = path.join(directory, name)
      if (!isTrustedPrivateFile(file, { maxBytes: MAX_ENTRY_BYTES, expectedUid: options.expectedUid })) continue
      try {
        const parsed = JSON.parse(readFileSync(file, "utf8")) as Partial<CheckCacheEntry>
        const createdAt = typeof parsed.createdAt === "string" ? Date.parse(parsed.createdAt) : Number.NaN
        if (!Number.isFinite(createdAt) || now - createdAt > CACHE_TTL_MS) {
          removeQuietly(file)
          continue
        }
        entries.push({ file, createdAt, valid: parsed.version === 1 })
      } catch {
        removeQuietly(file)
      }
    }
    entries.sort((left, right) => left.createdAt - right.createdAt || left.file.localeCompare(right.file))
    while (entries.length > MAX_CACHE_ENTRIES) {
      const oldest = entries.shift()!
      removeQuietly(oldest.file)
    }
  } catch {
    // Pruning is maintenance only.
  }
}

function removeQuietly(file: string): void {
  try {
    rmSync(file, { force: true })
  } catch {
    // Another process may hold or remove it; it will be pruned later.
  }
}

/** True when the environment or arguments ask for coverage, so artifacts must always be produced. */
export function coverageRequested(env: NodeJS.ProcessEnv = process.env, args: readonly string[] = []): boolean {
  if (env.DEV_ROVER_COVERAGE === "1" || Boolean(env.DEV_ROVER_COVERAGE_FILE)) return true
  return args.some((argument) => argument === "--experimental-test-coverage" || argument.startsWith("--coverage-file") || argument === "--coverage")
}

export function formatReuseLine(facet: Facet, hit: CheckCacheHit): string {
  const entry = hit.entry
  return `reused ${facet}: green result from ${entry.createdAt} (${Math.round(entry.durationMs)}ms recorded, satisfied by ${hit.satisfiedBy})`
}

export function safeFingerprint(root: string): string | undefined {
  return safeSnapshot(root)?.content
}

export function safeSnapshot(root: string): TreeSnapshot | undefined {
  for (let attempt = 0; attempt < MAX_FINGERPRINT_ATTEMPTS; attempt++) {
    const snapshot = snapshotTree(root)
    if (snapshot !== undefined) return snapshot
  }
  return undefined
}

/** True when the tree still has the same content and the same files were untouched. */
export function snapshotUnchanged(root: string, before: TreeSnapshot): boolean {
  const after = snapshotTree(root)
  return after !== undefined && after.content === before.content && after.modified === before.modified
}
