import assert from "node:assert/strict"
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs"
import path from "node:path"
import { test } from "node:test"
import {
  CACHE_TTL_MS,
  cacheDirectoryFor,
  cacheKey,
  coverageRequested,
  formatReuseLine,
  lookupFacet,
  MAX_CACHE_ENTRIES,
  OUTPUT_TAIL_LIMIT,
  recordFacet,
  type Facet,
} from "../../scripts/check-cache.ts"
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

function cacheFiles(project: string, env: NodeJS.ProcessEnv): string[] {
  const directory = cacheDirectoryFor(project, env)
  if (!existsSync(directory)) return []
  return readdirSync(directory).filter((name) => name.endsWith(".json"))
}

test("cache entries are keyed by content/facet/flags, bounded, atomic, tail-only and outside the worktree", () => {
  const project = tempDir("dev-rover-cache-project-")
  const env = cleanEnv({ DEV_ROVER_CACHE_DIR: tempDir("dev-rover-cache-") })
  const now = Date.now()
  assert.ok(recordFacet({ root: project, facet: "typecheck", fingerprint: "fp-a", durationMs: 12, outputTail: "x".repeat(10_000), env, now }))
  const hit = lookupFacet({ root: project, facet: "typecheck", fingerprint: "fp-a", env, now })
  assert.ok(hit)
  assert.equal(hit.entry.outputTail.length, OUTPUT_TAIL_LIMIT)
  assert.equal(lookupFacet({ root: project, facet: "typecheck", fingerprint: "fp-b", env, now }), undefined)
  assert.equal(lookupFacet({ root: project, facet: "lint", fingerprint: "fp-a", env, now }), undefined)
  recordFacet({ root: project, facet: "typecheck", fingerprint: "fp-flags", flags: "a", durationMs: 1, env, now })
  assert.equal(lookupFacet({ root: project, facet: "typecheck", fingerprint: "fp-flags", flags: "b", env, now }), undefined)
  assert.ok(lookupFacet({ root: project, facet: "typecheck", fingerprint: "fp-flags", flags: "a", env, now }))

  const directory = cacheDirectoryFor(project, env)
  assert.ok(path.relative(project, directory).startsWith(".."), "cache lives in the OS temp folder, never the worktree")
  assert.deepEqual(readdirSync(directory).filter((name) => name.endsWith(".tmp")), [], "writes leave no temporary files")
  assert.match(formatReuseLine("typecheck", hit), /reused typecheck/)

  // A full Node suite result satisfies every shard; all three shard results satisfy the full suite.
  recordFacet({ root: project, facet: "test-node", fingerprint: "fp-node", durationMs: 30, env, now })
  const shardHit = lookupFacet({ root: project, facet: "test-plugin", fingerprint: "fp-node", env, now })
  assert.equal(shardHit?.satisfiedBy, "test-node")
  const shards: Facet[] = ["test-plugin", "test-contract", "test-rest"]
  for (const facet of shards) recordFacet({ root: project, facet, fingerprint: "fp-shards", durationMs: 10, env, now })
  assert.equal(lookupFacet({ root: project, facet: "test-node", fingerprint: "fp-shards", env, now })?.satisfiedBy, "test-node")

  // Corrupt entries are a miss and are removed, not a failure.
  const corruptFile = path.join(directory, `${cacheKey("fp-corrupt", "lint")}.json`)
  writeFileSync(corruptFile, "{ not json")
  assert.equal(lookupFacet({ root: project, facet: "lint", fingerprint: "fp-corrupt", env, now }), undefined)
  assert.equal(existsSync(corruptFile), false)

  // Expired entries are a miss.
  recordFacet({ root: project, facet: "lint", fingerprint: "fp-old", durationMs: 5, env, now: now - CACHE_TTL_MS - 10 })
  assert.equal(lookupFacet({ root: project, facet: "lint", fingerprint: "fp-old", env, now }), undefined)

  // Entries are bounded, keeping the newest.
  const boundedEnv = cleanEnv({ DEV_ROVER_CACHE_DIR: tempDir("dev-rover-cache-bounded-") })
  for (let index = 0; index < MAX_CACHE_ENTRIES + 5; index++) {
    recordFacet({ root: project, facet: "lint", fingerprint: `fp-${index}`, durationMs: index, env: boundedEnv, now: now + index })
  }
  const boundedFiles = cacheFiles(project, boundedEnv)
  assert.ok(boundedFiles.length <= MAX_CACHE_ENTRIES, `cache kept ${boundedFiles.length} entries`)
  assert.equal(lookupFacet({ root: project, facet: "lint", fingerprint: `fp-${MAX_CACHE_ENTRIES + 4}`, env: boundedEnv, now: now + MAX_CACHE_ENTRIES + 5 }) !== undefined, true)
  assert.equal(lookupFacet({ root: project, facet: "lint", fingerprint: "fp-0", env: boundedEnv, now: now + MAX_CACHE_ENTRIES + 5 }), undefined)

  // An unwritable cache directory is a miss, never a thrown error.
  const blocker = path.join(tempDir("dev-rover-cache-blocked-"), "not-a-directory")
  writeFileSync(blocker, "file")
  const brokenEnv = cleanEnv({ DEV_ROVER_CACHE_DIR: blocker })
  assert.equal(lookupFacet({ root: project, facet: "typecheck", fingerprint: "fp-a", env: brokenEnv, now }), undefined)
  assert.equal(recordFacet({ root: project, facet: "typecheck", fingerprint: "fp-a", durationMs: 1, env: brokenEnv, now }), false)
  assert.ok(readFileSync(new URL("../../package.json", import.meta.url), "utf8").length > 0)

  assert.equal(coverageRequested({}, []), false)
  assert.equal(coverageRequested({ DEV_ROVER_COVERAGE: "1" }, []), true)
  assert.equal(coverageRequested({ DEV_ROVER_COVERAGE_FILE: "coverage/x.info" }, []), true)
  assert.equal(coverageRequested({}, ["--coverage-file=coverage/x.info"]), true)
  assert.equal(coverageRequested({}, ["--experimental-test-coverage"]), true)
})
