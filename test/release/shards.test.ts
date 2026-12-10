import assert from "node:assert/strict"
import { test } from "node:test"
import { SHARDS, type ShardName, shardsOf, testFiles } from "../../scripts/test-shards.ts"

test("the three shards partition every test file exactly once", () => {
  const files = testFiles()
  assert.ok(files.length > 0, "test/ holds at least one test file")
  for (const file of files) {
    const shards = shardsOf(file)
    assert.equal(shards.length, 1, `${file} belongs to ${shards.join(", ") || "no shard"}`)
  }
  // The union is the whole of test/, and every shard carries a part of it.
  for (const name of Object.keys(SHARDS) as ShardName[]) {
    assert.ok(files.some((file) => shardsOf(file).includes(name)), `shard ${name} matches no test file`)
  }
})
