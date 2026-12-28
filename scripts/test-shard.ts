import { spawnSync } from "node:child_process"
import { availableParallelism } from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { ensureContainedEntry } from "../src/adapters/containment.ts"
import { SHARDS, type ShardName } from "./test-shards.ts"

/**
 * Runs one shard of `test/**\/*.test.ts` through the one way a suite starts.
 *
 * `node scripts/test-shard.ts plugin --reporter=tap`: any other argument is passed to
 * `scripts/test-suite.ts` as it is.
 *
 * With `DEV_ROVER_COVERAGE=1` every shard writes its own coverage file (`coverage/lcov-<shard>.info`)
 * unless the caller named one, so parallel shards in one checkout never overwrite each other and CI
 * can still merge the shard reports.
 *
 * The shard's test-file concurrency is derived from the available CPUs (`DEV_ROVER_TEST_CONCURRENCY`
 * overrides it) instead of being fixed at 2, so a larger machine uses its cores while small CI runners
 * stay bounded.
 */
export function coverageFileForShard(name: string, env: NodeJS.ProcessEnv = process.env, args: readonly string[] = []): string | undefined {
  if (env.DEV_ROVER_COVERAGE !== "1") return undefined
  if (env.DEV_ROVER_COVERAGE_FILE) return env.DEV_ROVER_COVERAGE_FILE
  if (args.some((argument) => argument.startsWith("--coverage-file="))) return undefined
  return `coverage/lcov-${name}.info`
}

export function shardEnvironment(name: string, env: NodeJS.ProcessEnv = process.env, args: readonly string[] = []): NodeJS.ProcessEnv {
  const result: NodeJS.ProcessEnv = { ...env, DEV_ROVER_FACET: `test-${name}` }
  const coverageFile = coverageFileForShard(name, env, args)
  if (coverageFile && !result.DEV_ROVER_COVERAGE_FILE) result.DEV_ROVER_COVERAGE_FILE = coverageFile
  return result
}

export function defaultShardConcurrency(cpus: number = availableParallelism(), env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.DEV_ROVER_TEST_CONCURRENCY
  if (raw !== undefined && raw.trim() !== "") {
    const parsed = Number(raw)
    if (Number.isFinite(parsed)) return Math.max(1, Math.floor(parsed))
  }
  return Math.max(1, Math.min(4, Math.floor(cpus)))
}

function main(): never {
  const args = process.argv.slice(2)
  const name = args[0] as ShardName | undefined
  if (!name || !Object.hasOwn(SHARDS, name)) {
    console.error(`unknown shard "${name ?? ""}": one of ${Object.keys(SHARDS).join(", ")}`)
    process.exit(2)
  }
  // The orchestrator runs several shards and web/E2E checks side by side; the machine-wide slot
  // pool bounds the check commands, while each shard uses the CPU-derived concurrency it is given.
  const concurrencyArgs = args.some((argument) => argument.startsWith("--test-concurrency=")) ? [] : [`--test-concurrency=${defaultShardConcurrency()}`]
  const result = spawnSync(process.execPath, ["scripts/test-suite.ts", ...concurrencyArgs, ...args.slice(1), ...SHARDS[name]], {
    stdio: "inherit",
    env: shardEnvironment(name, process.env, args),
  })
  process.exit(result.status ?? 1)
}

if (process.argv[1] !== undefined && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await ensureContainedEntry(import.meta.url, process.argv.slice(2))
  main()
}
