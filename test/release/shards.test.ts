import assert from "node:assert/strict"
import { test } from "node:test"
import { balanceShards, SHARD_NAMES, shardLoads, type ShardName, shardsOf, testFiles, weightOf } from "../../scripts/test-shards.ts"
import { TEST_DURATION_MS } from "../../scripts/test-shard-timings.ts"

test("the three shards partition every test file exactly once", () => {
  const files = testFiles()
  assert.ok(files.length > 0, "test/ holds at least one test file")
  for (const file of files) {
    const shards = shardsOf(file)
    assert.equal(shards.length, 1, `${file} belongs to ${shards.join(", ") || "no shard"}`)
  }
  // The union is the whole of test/, and every shard carries a part of it.
  for (const name of SHARD_NAMES) {
    assert.ok(files.some((file) => shardsOf(file).includes(name)), `shard ${name} matches no test file`)
  }
})

test("shards are balanced by measured duration", () => {
  const loads = shardLoads()
  const values = SHARD_NAMES.map((name) => loads[name])
  const total = values.reduce((sum, value) => sum + value, 0)
  const average = total / values.length
  const largest = Math.max(...values)
  assert.ok(average > 0)
  const loadsSummary = SHARD_NAMES.map((name) => `${name}=${Math.round(loads[name] / 1000)}s`).join(", ")
  assert.ok(largest <= average * 1.1, `shards are unbalanced: ${loadsSummary}`)
  for (const file of testFiles()) {
    assert.ok(weightOf(file) > 0, `${file} has a positive timing weight`)
  }
  assert.ok(Object.keys(TEST_DURATION_MS).length >= testFiles().length, "every current test file has a timing entry")
})

test("the longest-processing-time assignment balances arbitrary weights deterministically", () => {
  const files = ["a.test.ts", "b.test.ts", "c.test.ts", "d.test.ts", "e.test.ts"]
  const weights = { "a.test.ts": 800, "b.test.ts": 700, "c.test.ts": 600, "d.test.ts": 500, "e.test.ts": 400 }
  const shards = balanceShards(files, weights, SHARD_NAMES)
  const totals = SHARD_NAMES.map((name: ShardName) => shards[name].reduce((sum, file) => sum + weights[file as keyof typeof weights], 0))
  assert.ok(Math.max(...totals) - Math.min(...totals) <= 800)
  assert.deepEqual(balanceShards(files, weights, SHARD_NAMES), shards)
  for (const file of files) {
    assert.equal(SHARD_NAMES.filter((name) => shards[name].includes(file)).length, 1, `${file} is in exactly one shard`)
  }
})
