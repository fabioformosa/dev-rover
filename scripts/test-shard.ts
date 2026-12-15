import { spawnSync } from "node:child_process"
import { SHARDS, type ShardName } from "./test-shards.ts"

/**
 * Runs one shard of `test/**\/*.test.ts` through the one way a suite starts.
 *
 * `node scripts/test-shard.ts plugin --reporter=tap`: any other argument is passed to
 * `scripts/test-suite.ts` as it is.
 */
const args = process.argv.slice(2)
const name = args[0] as ShardName | undefined
if (!name || !Object.hasOwn(SHARDS, name)) {
  console.error(`unknown shard "${name ?? ""}": one of ${Object.keys(SHARDS).join(", ")}`)
  process.exit(2)
}
const result = spawnSync(process.execPath, ["scripts/test-suite.ts", ...args.slice(1), ...SHARDS[name]], { stdio: "inherit" })
process.exit(result.status ?? 1)
