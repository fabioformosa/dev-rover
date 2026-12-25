import { readdirSync } from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { TEST_DURATION_MS } from "./test-shard-timings.ts"

/**
 * The three Node test shards. Every `test/**\/*.test.ts` file belongs to exactly one of them;
 * `test/release/shards.test.ts` proves the partition and the balance, so a new test directory fails
 * that test instead of quietly leaving the CI run.
 *
 * Shards are assigned by longest-processing-time first from `test-shard-timings.ts`, so each shard
 * carries roughly the same measured wall time instead of a whole directory. The three names stay
 * stable so the existing `node scripts/test-shard.ts <name>` commands and CI matrix keep working.
 */
export const SHARD_NAMES = ["plugin", "contract", "rest"] as const

export type ShardName = (typeof SHARD_NAMES)[number]

/** Weight used for a test file no timing entry names yet: it still lands in exactly one shard. */
export const DEFAULT_WEIGHT_MS = 5000

const REPOSITORY_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")

/** Every test file under `dir`, `/`-separated. Defaults to `test` relative to the working directory. */
export function testFiles(dir = "test"): string[] {
  const found: string[] = []
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const entryPath = path.join(dir, entry.name)
    if (entry.isDirectory()) found.push(...testFiles(entryPath))
    else if (entry.name.endsWith(".test.ts")) found.push(entryPath.replaceAll(path.sep, "/"))
  }
  return found
}

function repositoryTestFiles(): string[] {
  return testFiles(path.join(REPOSITORY_ROOT, "test"))
    .map((file) => path.relative(REPOSITORY_ROOT, file).replaceAll(path.sep, "/"))
    .sort((left, right) => left.localeCompare(right))
}

export function weightOf(file: string, weights: Readonly<Record<string, number>> = TEST_DURATION_MS): number {
  return weights[file] ?? DEFAULT_WEIGHT_MS
}

/** Longest-processing-time-first assignment of every file to one shard. Deterministic and balanced. */
export function balanceShards(
  files: readonly string[],
  weights: Readonly<Record<string, number>> = TEST_DURATION_MS,
  names: readonly ShardName[] = SHARD_NAMES,
): Record<ShardName, string[]> {
  if (names.length === 0) throw new Error("at least one shard is required")
  const buckets = {} as Record<ShardName, string[]>
  const loads = {} as Record<ShardName, number>
  for (const name of names) {
    buckets[name] = []
    loads[name] = 0
  }
  const ordered = [...files].sort((left, right) => weightOf(right, weights) - weightOf(left, weights) || left.localeCompare(right))
  for (const file of ordered) {
    let target = names[0]!
    for (const name of names) {
      if (loads[name] < loads[target]) target = name
    }
    buckets[target].push(file)
    loads[target] += weightOf(file, weights)
  }
  for (const name of names) buckets[name].sort((left, right) => left.localeCompare(right))
  return buckets
}

export const SHARDS: Readonly<Record<ShardName, readonly string[]>> = balanceShards(repositoryTestFiles())

export function shardLoads(
  shards: Readonly<Record<ShardName, readonly string[]>> = SHARDS,
  weights: Readonly<Record<string, number>> = TEST_DURATION_MS,
): Record<ShardName, number> {
  return Object.fromEntries(SHARD_NAMES.map((name) => [
    name,
    (shards[name] ?? []).reduce((sum, file) => sum + weightOf(file, weights), 0),
  ])) as Record<ShardName, number>
}

/** The shards whose files include a test file, by the same matching the old globs used. */
export function shardsOf(file: string): ShardName[] {
  return SHARD_NAMES.filter((name) => SHARDS[name].some((entry) => matches(file, entry)))
}

/** A single `*` stays inside one path segment, `**` crosses them, everything else is literal. */
function matches(file: string, glob: string): boolean {
  const pattern = glob
    .replace(/[.+^${}()|[\]\\]/g, "\\$&")
    .replace(/\*\*/g, "\0")
    .replace(/\*/g, "[^/]*")
    .replace(/\0/g, ".*")
  return new RegExp(`^${pattern}$`).test(file)
}
