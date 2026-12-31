import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { chmodSync, existsSync, readdirSync, readFileSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs"
import path from "node:path"
import { describe, test } from "node:test"
import {
  CACHE_TTL_MS,
  cacheBaseDirectory,
  cacheDirectoryFor,
  cacheKey,
  coverageRequested,
  formatReuseLine,
  lookupFacet,
  MAX_CACHE_ENTRIES,
  MAX_ENTRY_BYTES,
  OUTPUT_TAIL_LIMIT,
  prune,
  readOutputTail,
  recordFacet,
  safeFingerprint,
  safeSnapshot,
  snapshotTree,
  type CacheIdentity,
} from "../../scripts/check-cache.ts"
import { isTrustedPrivateDirectory } from "../../scripts/private-temp.ts"
import { gitFixture } from "../support/git.ts"
import { tempDir } from "../support/temp.ts"

function cleanEnv(overrides: Record<string, string> = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env }
  for (const key of [
    "DEV_ROVER_SUITE_TOKEN",
    "DEV_ROVER_COVERAGE",
    "DEV_ROVER_COVERAGE_FILE",
    "DEV_ROVER_TESTS_ALLOW_RUN",
    "DEV_ROVER_FACET",
    "DEV_ROVER_SLOT_TOKEN",
    "DEV_ROVER_SLOT_BUDGET",
    "DEV_ROVER_CACHE_DIR",
    "DEV_ROVER_CACHE_FLAGS",
    "DEV_ROVER_SLOT_DIR",
  ]) delete env[key]
  for (const key of Object.keys(env)) if (key.startsWith("NODE_TEST_") || key.startsWith("NODE_CHANNEL_")) delete env[key]
  return { ...env, ...overrides }
}

function digest(value: string): string {
  return createHash("sha256").update(value).digest("hex")
}

function identity(overrides: Partial<CacheIdentity> = {}): CacheIdentity {
  return {
    task: "typecheck",
    command: "tsc --noEmit",
    scope: "task",
    inputs: digest("inputs"),
    configuration: digest("configuration"),
    toolchain: digest("toolchain"),
    locks: digest("locks"),
    environment: digest("environment"),
    ...overrides,
  }
}

function cacheFiles(project: string, env: NodeJS.ProcessEnv): string[] {
  const directory = cacheDirectoryFor(project, env)
  if (!existsSync(directory)) return []
  return readdirSync(directory).filter((name) => name.endsWith(".json"))
}

describe("check cache", { concurrency: true }, () => {
test("cache entries are keyed by the verified identity/facet, bounded, atomic, tail-only and outside the worktree", () => {
  const project = tempDir("dev-rover-cache-project-")
  const env = cleanEnv({ DEV_ROVER_CACHE_DIR: tempDir("dev-rover-cache-") })
  const now = Date.now()
  const base = identity()
  assert.ok(recordFacet({ root: project, facet: "typecheck", identity: base, durationMs: 12, outputTail: "x".repeat(10_000), env, now }))
  const hit = lookupFacet({ root: project, facet: "typecheck", identity: base, env, now })
  assert.ok(hit)
  assert.equal(hit.entry.version, 2)
  assert.equal(hit.entry.outcome, "passed")
  assert.deepEqual(hit.entry.identity, base)
  assert.equal(hit.entry.outputTail.length, OUTPUT_TAIL_LIMIT)
  assert.equal(lookupFacet({ root: project, facet: "typecheck", identity: identity({ inputs: digest("other") }), env, now }), undefined)
  assert.equal(lookupFacet({ root: project, facet: "lint", identity: base, env, now }), undefined)
  // Every component of the identity participates in the key: task, command, scope, inputs,
  // configuration, toolchain, lock inputs and declared environment.
  const components: Array<Partial<CacheIdentity>> = [
    { task: "other-task" },
    { command: "tsc --version" },
    { scope: "repository" },
    { inputs: digest("changed-inputs") },
    { configuration: digest("changed-configuration") },
    { toolchain: digest("changed-toolchain") },
    { locks: digest("changed-locks") },
    { environment: digest("changed-environment") },
  ]
  for (const component of components) {
    const changed = identity(component)
    assert.notEqual(cacheKey(changed, "typecheck"), cacheKey(base, "typecheck"))
    recordFacet({ root: project, facet: "typecheck", identity: changed, durationMs: 1, env, now })
    assert.ok(lookupFacet({ root: project, facet: "typecheck", identity: changed, env, now }), `identity component ${Object.keys(component)[0]} is part of the key`)
    assert.equal(lookupFacet({ root: project, facet: "typecheck", identity: base, env, now })?.entry.durationMs, 12, `existing base entry is not overwritten by ${Object.keys(component)[0]}`)
    const changedKey = cacheKey(changed, "typecheck")
    rmSync(path.join(cacheDirectoryFor(project, env), `${changedKey}.json`), { force: true })
  }

  const directory = cacheDirectoryFor(project, env)
  assert.ok(path.relative(project, directory).startsWith(".."), "cache lives in the OS temp folder, never the worktree")
  assert.deepEqual(readdirSync(directory).filter((name) => name.endsWith(".tmp")), [], "writes leave no temporary files")
  assert.match(formatReuseLine("typecheck", hit), /reused typecheck/)
  assert.match(formatReuseLine("typecheck", hit), /task scope/)

  // Corrupt entries are a miss and are removed, not a failure.
  const corruptFile = path.join(directory, `${cacheKey(identity({ inputs: digest("fp-corrupt") }), "lint")}.json`)
  writeFileSync(corruptFile, "{ not json", { mode: 0o600 })
  assert.equal(lookupFacet({ root: project, facet: "lint", identity: identity({ inputs: digest("fp-corrupt") }), env, now }), undefined)
  assert.equal(existsSync(corruptFile), false)

  // Expired entries are a miss.
  const old = identity({ inputs: digest("fp-old") })
  recordFacet({ root: project, facet: "lint", identity: old, durationMs: 5, env, now: now - CACHE_TTL_MS - 10 })
  assert.equal(lookupFacet({ root: project, facet: "lint", identity: old, env, now }), undefined)

  // Entries are bounded, keeping the newest.
  const boundedEnv = cleanEnv({ DEV_ROVER_CACHE_DIR: tempDir("dev-rover-cache-bounded-") })
  const boundedIdentities = Array.from({ length: MAX_CACHE_ENTRIES + 5 }, (_, index) => identity({ inputs: digest(`fp-${index}`) }))
  for (let index = 0; index < boundedIdentities.length; index++) {
    recordFacet({ root: project, facet: "lint", identity: boundedIdentities[index]!, durationMs: index, env: boundedEnv, now: now + index })
  }
  const boundedFiles = cacheFiles(project, boundedEnv)
  assert.ok(boundedFiles.length <= MAX_CACHE_ENTRIES, `cache kept ${boundedFiles.length} entries`)
  assert.equal(lookupFacet({ root: project, facet: "lint", identity: boundedIdentities[MAX_CACHE_ENTRIES + 4]!, env: boundedEnv, now: now + MAX_CACHE_ENTRIES + 5 }) !== undefined, true)
  assert.equal(lookupFacet({ root: project, facet: "lint", identity: boundedIdentities[0]!, env: boundedEnv, now: now + MAX_CACHE_ENTRIES + 5 }), undefined)

  // An unwritable cache directory is a miss, never a thrown error.
  const blocker = path.join(tempDir("dev-rover-cache-blocked-"), "not-a-directory")
  writeFileSync(blocker, "file")
  const brokenEnv = cleanEnv({ DEV_ROVER_CACHE_DIR: blocker })
  const brokenIdentity = identity({ inputs: digest("fp-a") })
  assert.equal(lookupFacet({ root: project, facet: "typecheck", identity: brokenIdentity, env: brokenEnv, now }), undefined)
  assert.equal(recordFacet({ root: project, facet: "typecheck", identity: brokenIdentity, durationMs: 1, env: brokenEnv, now }), false)
  assert.ok(readFileSync(new URL("../../package.json", import.meta.url), "utf8").length > 0)

  // The default cache root is user-scoped and outside every checkout.
  const defaultRoot = cacheBaseDirectory(cleanEnv())
  assert.notEqual(path.relative(project, defaultRoot), "")
  assert.ok(path.relative(project, defaultRoot).startsWith(".."), "default cache root lives outside the worktree")
  assert.equal(defaultRoot, cacheBaseDirectory(cleanEnv()), "the default root is content-independent and stable")
  if (process.platform !== "win32") {
    assert.equal(statSync(directory).mode & 0o777, 0o700, "the per-checkout cache directory is user-private")
    for (const name of readdirSync(directory).filter((entry) => entry.endsWith(".json"))) {
      assert.equal(statSync(path.join(directory, name)).mode & 0o777, 0o600, "cache entries are user-private")
    }
  }

  // Entries are sized and output-tail bounded; a planted or oversized file is a miss.
  const oversizedIdentity = identity({ inputs: digest("fp-oversized") })
  const oversized = path.join(directory, `${cacheKey(oversizedIdentity, "lint")}.json`)
  const hugeEntry = {
    version: 2,
    key: cacheKey(oversizedIdentity, "lint"),
    facet: "lint",
    identity: oversizedIdentity,
    outcome: "passed",
    createdAt: new Date(now).toISOString(),
    durationMs: 1,
    outputTail: "x".repeat(MAX_ENTRY_BYTES + 100),
  }
  writeFileSync(oversized, JSON.stringify(hugeEntry), { mode: 0o600 })
  assert.equal(lookupFacet({ root: project, facet: "lint", identity: oversizedIdentity, env, now }), undefined)
  const longTailIdentity = identity({ inputs: digest("fp-long") })
  const longTail = path.join(directory, `${cacheKey(longTailIdentity, "lint")}.json`)
  writeFileSync(longTail, JSON.stringify({ ...hugeEntry, key: cacheKey(longTailIdentity, "lint"), identity: longTailIdentity, outputTail: "y".repeat(OUTPUT_TAIL_LIMIT + 1) }), { mode: 0o600 })
  assert.equal(lookupFacet({ root: project, facet: "lint", identity: longTailIdentity, env, now }), undefined)

  // Writes are atomic: a failing temp write or rename leaves the previous complete entry readable.
  const atomicEnv = cleanEnv({ DEV_ROVER_CACHE_DIR: tempDir("dev-rover-cache-atomic-") })
  const atomicIdentity = identity({ inputs: digest("fp-atomic") })
  assert.equal(recordFacet({ root: project, facet: "typecheck", identity: atomicIdentity, durationMs: 5, env: atomicEnv, now }), true)
  const failTempWrite = {
    writeFileSync: ((file: Parameters<typeof writeFileSync>[0], data: Parameters<typeof writeFileSync>[1], options?: Parameters<typeof writeFileSync>[2]) => {
      if (String(file).endsWith(".tmp")) throw new Error("simulated temp write failure")
      return writeFileSync(file, data, options)
    }) as typeof writeFileSync,
    renameSync,
    rmSync,
  }
  assert.equal(recordFacet({ root: project, facet: "typecheck", identity: atomicIdentity, durationMs: 99, env: atomicEnv, now, fs: failTempWrite }), false)
  assert.equal(lookupFacet({ root: project, facet: "typecheck", identity: atomicIdentity, env: atomicEnv, now })?.entry.durationMs, 5)
  let renameAttempts = 0
  const failRename = {
    writeFileSync,
    renameSync: (() => {
      renameAttempts++
      throw new Error("simulated rename failure")
    }) as typeof renameSync,
    rmSync,
  }
  assert.equal(recordFacet({ root: project, facet: "typecheck", identity: atomicIdentity, durationMs: 100, env: atomicEnv, now, fs: failRename }), false)
  assert.ok(renameAttempts >= 1, "the atomic path renames the temp file into place")
  assert.equal(lookupFacet({ root: project, facet: "typecheck", identity: atomicIdentity, env: atomicEnv, now })?.entry.durationMs, 5)
  const atomicDir = cacheDirectoryFor(project, atomicEnv)
  assert.deepEqual(readdirSync(atomicDir).filter((name) => name.endsWith(".tmp")), [], "a failed rename leaves no temporary file")

  // A symlinked cache root and a foreign owner are untrusted: miss, never write through them.
  const symlinkTarget = tempDir("dev-rover-cache-symlink-target-")
  const symlinkRoot = path.join(tempDir("dev-rover-cache-symlink-parent-"), "linked")
  symlinkSync(symlinkTarget, symlinkRoot, process.platform === "win32" ? "junction" : "dir")
  const symlinkEnv = cleanEnv({ DEV_ROVER_CACHE_DIR: symlinkRoot })
  const symlinkIdentity = identity({ inputs: digest("fp-symlink") })
  assert.equal(recordFacet({ root: project, facet: "typecheck", identity: symlinkIdentity, durationMs: 1, env: symlinkEnv, now }), false)
  assert.equal(lookupFacet({ root: project, facet: "typecheck", identity: symlinkIdentity, env: symlinkEnv, now }), undefined)
  assert.deepEqual(readdirSync(symlinkTarget), [], "nothing is written through an untrusted symlinked root")
  const openRoot = tempDir("dev-rover-cache-open-")
  if (process.platform !== "win32") {
    chmodSync(openRoot, 0o755)
    assert.equal(isTrustedPrivateDirectory(openRoot), false, "a directory open to other users is untrusted")
    chmodSync(openRoot, 0o700)
  }
  const foreignUid = typeof process.getuid === "function" ? process.getuid() + 1 : 1
  assert.equal(isTrustedPrivateDirectory(openRoot, { expectedUid: foreignUid, platform: "linux" }), false, "a foreign owner is untrusted")
  const ownerEnv = cleanEnv({ DEV_ROVER_CACHE_DIR: tempDir("dev-rover-cache-owner-") })
  const ownerIdentity = identity({ inputs: digest("fp-owner") })
  assert.equal(recordFacet({ root: project, facet: "typecheck", identity: ownerIdentity, durationMs: 1, env: ownerEnv, now, expectedUid: foreignUid }), false)
  assert.equal(lookupFacet({ root: project, facet: "typecheck", identity: ownerIdentity, env: ownerEnv, now, expectedUid: foreignUid }), undefined)

  assert.equal(coverageRequested({}, []), false)
  assert.equal(coverageRequested({ DEV_ROVER_COVERAGE: "1" }, []), true)
  assert.equal(coverageRequested({ DEV_ROVER_COVERAGE_FILE: "coverage/x.info" }, []), true)
  assert.equal(coverageRequested({}, ["--coverage-file=coverage/x.info"]), true)
  assert.equal(coverageRequested({}, ["--experimental-test-coverage"]), true)
})

test("tree snapshots include deleted tracked files and helpers miss non-git trees and missing outputs", () => {
  const fixture = gitFixture("cache-snapshot-deleted")
  const before = snapshotTree(fixture.project)
  assert.ok(before)
  const fingerprintBefore = safeFingerprint(fixture.project)
  assert.ok(fingerprintBefore)
  rmSync(path.join(fixture.project, "README.md"))
  const after = snapshotTree(fixture.project)
  assert.ok(after)
  assert.notEqual(after.content, before.content, "deleting a tracked file changes the content fingerprint")
  assert.notEqual(safeFingerprint(fixture.project), fingerprintBefore)

  assert.equal(snapshotTree(fixture.project, "git-binary-that-does-not-exist-124"), undefined)
  const plain = tempDir("dev-rover-cache-plain-")
  assert.equal(snapshotTree(plain), undefined)
  assert.equal(safeSnapshot(plain), undefined)
  assert.equal(readOutputTail(path.join(plain, "missing.log")), "")
})

test("pruning the bounded cache removes expired, corrupt and old-format entries and keeps the newest", () => {
  const project = tempDir("dev-rover-cache-prune-project-")
  const env = cleanEnv({ DEV_ROVER_CACHE_DIR: tempDir("dev-rover-cache-prune-") })
  const now = Date.now()
  const baseIdentity = identity({ inputs: digest("base") })
  assert.equal(recordFacet({ root: project, facet: "lint", identity: baseIdentity, durationMs: 1, env, now }), true)
  const directory = cacheDirectoryFor(project, env)
  const expiredIdentity = identity({ inputs: digest("expired") })
  const expiredKey = cacheKey(expiredIdentity, "lint")
  const expired = path.join(directory, `${expiredKey}.json`)
  writeFileSync(expired, JSON.stringify({
    version: 2, key: expiredKey, facet: "lint", identity: expiredIdentity, outcome: "passed",
    createdAt: new Date(now - CACHE_TTL_MS - 1_000).toISOString(), durationMs: 1, outputTail: "",
  }), { mode: 0o600 })
  const corrupt = path.join(directory, "corrupt.json")
  writeFileSync(corrupt, "{not json", { mode: 0o600 })
  const oldFormat = path.join(directory, "old-format.json")
  writeFileSync(oldFormat, JSON.stringify({
    version: 1, key: "old", facet: "lint", fingerprint: "old", scope: "repository", flags: "",
    createdAt: new Date(now).toISOString(), durationMs: 1, outputTail: "",
  }), { mode: 0o600 })
  for (let index = 0; index < MAX_CACHE_ENTRIES + 2; index++) {
    const entryIdentity = identity({ inputs: digest(`fp-${index}`) })
    writeFileSync(path.join(directory, `entry-${index}.json`), JSON.stringify({
      version: 2, key: cacheKey(entryIdentity, "lint"), facet: "lint", identity: entryIdentity, outcome: "passed",
      createdAt: new Date(now + index).toISOString(), durationMs: 1, outputTail: "",
    }), { mode: 0o600 })
  }
  prune(directory, now + 100)
  assert.equal(existsSync(expired), false, "expired entries are removed")
  assert.equal(existsSync(corrupt), false, "corrupt entries are removed")
  assert.equal(existsSync(oldFormat), false, "old-format entries are removed")
  const remaining = readdirSync(directory).filter((name) => name.endsWith(".json"))
  assert.equal(remaining.length, MAX_CACHE_ENTRIES)
  assert.equal(remaining.includes("entry-0.json"), false, "the oldest valid entries are trimmed")
  assert.equal(remaining.includes(`entry-${MAX_CACHE_ENTRIES + 1}.json`), true, "the newest entries stay")
})

test("lookup rejects malformed, incomplete and non-green entries and an untrusted per-checkout cache directory", () => {
  const project = tempDir("dev-rover-cache-invalid-project-")
  const env = cleanEnv({ DEV_ROVER_CACHE_DIR: tempDir("dev-rover-cache-invalid-") })
  const now = Date.now()
  const validIdentity = identity({ inputs: digest("fp-valid") })
  assert.equal(recordFacet({ root: project, facet: "lint", identity: validIdentity, durationMs: 1, env, now }), true)
  const directory = cacheDirectoryFor(project, env)
  const invalidIdentity = identity({ inputs: digest("fp-invalid") })
  const key = cacheKey(invalidIdentity, "lint")
  const file = path.join(directory, `${key}.json`)
  const base = {
    version: 2, key, facet: "lint", identity: invalidIdentity, outcome: "passed",
    createdAt: new Date(now).toISOString(), durationMs: 1, outputTail: "",
  }
  const mutations: unknown[] = [
    null,
    42,
    { ...base, version: 3 },
    { ...base, outcome: "failed" },
    { ...base, outcome: "cancelled" },
    { ...base, outcome: "incomplete" },
    { ...base, outcome: "running" },
    { ...base, outcome: undefined },
    { ...base, key: "other-key" },
    { ...base, facet: "unknown" },
    { ...base, identity: { ...invalidIdentity, inputs: digest("other") } },
    { ...base, identity: { ...invalidIdentity, task: "" } },
    { ...base, identity: { ...invalidIdentity, command: "" } },
    { ...base, identity: { ...invalidIdentity, scope: "other" } },
    { ...base, identity: { ...invalidIdentity, inputs: "not-a-digest" } },
    { ...base, identity: { ...invalidIdentity, configuration: undefined } },
    { ...base, identity: undefined },
    { ...base, createdAt: "not-a-date" },
    { ...base, durationMs: -1 },
    { ...base, durationMs: "1" },
    { ...base, outputTail: 12 },
  ]
  for (const mutation of mutations) {
    writeFileSync(file, JSON.stringify(mutation), { mode: 0o600 })
    assert.equal(lookupFacet({ root: project, facet: "lint", identity: invalidIdentity, env, now }), undefined)
    assert.equal(existsSync(file), false, "a malformed entry is removed")
  }

  const otherProject = tempDir("dev-rover-cache-invalid-other-")
  const cacheRoot = tempDir("dev-rover-cache-invalid-root-")
  const linkedEnv = cleanEnv({ DEV_ROVER_CACHE_DIR: cacheRoot })
  assert.equal(recordFacet({ root: otherProject, facet: "lint", identity: identity({ inputs: digest("fp-other") }), durationMs: 1, env: linkedEnv, now }), true)
  const linkedProject = tempDir("dev-rover-cache-invalid-linked-")
  const linkedIdentity = identity({ inputs: digest("fp-linked") })
  symlinkSync(tempDir("dev-rover-cache-invalid-target-"), cacheDirectoryFor(linkedProject, linkedEnv), process.platform === "win32" ? "junction" : "dir")
  assert.equal(recordFacet({ root: linkedProject, facet: "lint", identity: linkedIdentity, durationMs: 1, env: linkedEnv, now }), false)
  assert.equal(lookupFacet({ root: linkedProject, facet: "lint", identity: linkedIdentity, env: linkedEnv, now }), undefined)
})
})
