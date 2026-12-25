import { spawnSync } from "node:child_process"
import { availableParallelism } from "node:os"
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
// Plugin tests spend their time waiting on OpenCode hosts, so starting every heavy file together
// keeps the shard well under its check ceiling on a machine with enough cores.
const extra = name === "plugin" && availableParallelism() >= 8 ? ["--test-concurrency=20"] : []
const result = spawnSync(process.execPath, ["scripts/test-suite.ts", ...args.slice(1), ...extra, ...SHARDS[name]], { stdio: "inherit" })
process.exit(result.status ?? 1)
