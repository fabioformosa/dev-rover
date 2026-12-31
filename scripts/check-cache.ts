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
 * check orchestrator often run the same facet twice. This module stores only green results in the OS
 * temp folder, keyed by a verified identity of the task: its command, scoped input files (or the
 * whole checkout when the scoped closure is uncertain), configuration, toolchain, lock inputs and
 * declared environment. Red, cancelled, timed-out and incomplete runs, runs that modified the tree
 * and coverage runs are never stored or reused. Anything wrong with the cache (missing, corrupt,
 * unwritable) is a miss, never a failed check.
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

export type CacheScope = "task" | "repository"

/**
 * The verified identity of a green task result. Only digests of inputs, configuration, toolchain,
 * lock inputs and declared environment are stored: raw environment values and secrets never reach
 * the cache entry.
 */
export interface CacheIdentity {
  readonly task: string
  readonly command: string
  readonly scope: CacheScope
  /** SHA-256 of the relevant transitive source inputs, or of the checkout when scope is repository. */
  readonly inputs: string
  /** SHA-256 of the task configuration files (tool configuration, manifests, runner scripts). */
  readonly configuration: string
  /** SHA-256 of the Node runtime and resolved tool versions. */
  readonly toolchain: string
  /** SHA-256 of the lock files that pin the toolchain. */
  readonly locks: string
  /** SHA-256 of the allow-listed environment values; the values themselves are never stored. */
  readonly environment: string
}

export interface CheckCacheEntry {
  readonly version: 2
  readonly key: string
  readonly facet: Facet
  readonly identity: CacheIdentity
  readonly outcome: "passed"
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
  identity: CacheIdentity
  durationMs: number
  outputTail?: string
  env?: NodeJS.ProcessEnv
  now?: number
  fs?: CacheWriteFs
  /** Override for tests: expected owner uid of the private cache directory. */
  expectedUid?: number | null
}

export interface LookupFacetOptions {
  root: string
  facet: Facet
  identity: CacheIdentity
  env?: NodeJS.ProcessEnv
  now?: number
  /** Override for tests: expected owner uid of the private cache directory. */
  expectedUid?: number | null
}

const MAX_FINGERPRINT_ATTEMPTS = 2
const HASH_PATTERN = /^[0-9a-f]{64}$/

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
  /** Content fingerprint: the cache key component for repository-scoped entries. */
  readonly content: string
  /** Content plus modification times: detects a run that rewrote a file without changing its bytes. */
  readonly modified: string
}

/** Tracked and untracked non-ignored files of the checkout, `/`-separated and sorted. */
export function listWorkingFiles(root: string, gitExecutable = resolveExecutable("git")): string[] | undefined {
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
  return [...new Set(output.split("\0").filter(Boolean).map((file) => file.replaceAll("\\", "/")))].sort((left, right) => left.localeCompare(right))
}

/** A snapshot of every tracked and untracked non-ignored file in the checkout. */
export function snapshotTree(root: string, gitExecutable = resolveExecutable("git")): TreeSnapshot | undefined {
  const files = listWorkingFiles(root, gitExecutable)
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

function canonicalIdentity(identity: CacheIdentity): CacheIdentity {
  return {
    task: identity.task,
    command: identity.command,
    scope: identity.scope,
    inputs: identity.inputs,
    configuration: identity.configuration,
    toolchain: identity.toolchain,
    locks: identity.locks,
    environment: identity.environment,
  }
}

function isStoredIdentity(value: unknown): value is CacheIdentity {
  if (typeof value !== "object" || value === null) return false
  const candidate = value as Partial<CacheIdentity>
  if (candidate.scope !== "task" && candidate.scope !== "repository") return false
  if (typeof candidate.task !== "string" || candidate.task.length === 0) return false
  if (typeof candidate.command !== "string" || candidate.command.length === 0) return false
  for (const field of ["inputs", "configuration", "toolchain", "locks", "environment"] as const) {
    if (typeof candidate[field] !== "string" || !HASH_PATTERN.test(candidate[field])) return false
  }
  return true
}

function identityMatches(value: unknown, expected: CacheIdentity): value is CacheIdentity {
  if (!isStoredIdentity(value)) return false
  return value.task === expected.task &&
    value.command === expected.command &&
    value.scope === expected.scope &&
    value.inputs === expected.inputs &&
    value.configuration === expected.configuration &&
    value.toolchain === expected.toolchain &&
    value.locks === expected.locks &&
    value.environment === expected.environment
}

export function cacheKey(identity: CacheIdentity, facet: Facet): string {
  return createHash("sha256").update(JSON.stringify({ version: 2, facet, identity: canonicalIdentity(identity) })).digest("hex")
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
  facet: Facet,
  identity: CacheIdentity,
): { key: string; facet: Facet; identity: CacheIdentity } {
  return { key: cacheKey(identity, facet), facet, identity: canonicalIdentity(identity) }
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
  if (candidate.version !== 2) return undefined
  if (candidate.outcome !== "passed") return undefined
  if (candidate.key !== expected.key) return undefined
  if (candidate.facet !== expected.facet || !isFacet(candidate.facet)) return undefined
  if (!identityMatches(candidate.identity, expected.identity)) return undefined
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
  identity: CacheIdentity,
  env: NodeJS.ProcessEnv,
  now: number,
  expectedUid?: number | null,
): CheckCacheEntry | undefined {
  const expected = expectedEntry(facet, identity)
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

/** Finds a green entry whose verified identity exactly matches the requested facet and identity. */
export function lookupFacet(options: LookupFacetOptions): CheckCacheHit | undefined {
  const env = options.env ?? process.env
  const now = options.now ?? Date.now()
  const expectedUid = options.expectedUid
  try {
    if (!hasRequiredCoverageArtifact(options.root, options.facet)) return undefined
    const entry = readEntry(options.root, options.facet, options.identity, env, now, expectedUid)
    return entry === undefined ? undefined : { entry, satisfiedBy: options.facet }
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
  const expectedUid = options.expectedUid
  const identity = canonicalIdentity(options.identity)
  if (!isStoredIdentity(identity)) return false
  const key = cacheKey(identity, options.facet)
  const entry: CheckCacheEntry = {
    version: 2,
    key,
    facet: options.facet,
    identity,
    outcome: "passed",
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
    const entries: Array<{ file: string; createdAt: number }> = []
    for (const name of names) {
      const file = path.join(directory, name)
      if (!isTrustedPrivateFile(file, { maxBytes: MAX_ENTRY_BYTES, expectedUid: options.expectedUid })) continue
      try {
        const parsed = JSON.parse(readFileSync(file, "utf8")) as Partial<CheckCacheEntry>
        const createdAt = typeof parsed.createdAt === "string" ? Date.parse(parsed.createdAt) : Number.NaN
        if (parsed.version !== 2 || parsed.outcome !== "passed" || !isStoredIdentity(parsed.identity) || !Number.isFinite(createdAt) || now - createdAt > CACHE_TTL_MS) {
          removeQuietly(file)
          continue
        }
        entries.push({ file, createdAt })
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
  return `reused ${facet}: green result from ${entry.createdAt} (${Math.round(entry.durationMs)}ms recorded, satisfied by ${hit.satisfiedBy}, ${entry.identity.scope} scope)`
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
