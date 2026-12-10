import assert from "node:assert/strict"
import { test } from "node:test"
import { mergeLcov } from "../../scripts/merge-lcov.ts"

test("merges two lcov reports that share a file by summing the DA hits and recomputing LF and LH", () => {
  const first = "SF:src/export.ts\nDA:1,2\nDA:2,0\nLF:2\nLH:1\nend_of_record"
  const second = "SF:src/export.ts\nDA:1,3\nDA:3,1\nLF:2\nLH:2\nend_of_record"

  const merged = mergeLcov([first, second])

  assert.match(merged, /^SF:src\/export\.ts$/m)
  assert.match(merged, /^DA:1,5$/m, "the hits of a line both shards ran are summed")
  assert.match(merged, /^DA:2,0$/m, "a line only the first shard ran keeps its hits")
  assert.match(merged, /^DA:3,1$/m, "a line only the second shard ran is added")
  assert.match(merged, /^LF:3$/m, "the lines found are the union of both reports")
  assert.match(merged, /^LH:2$/m, "the lines hit are those with a non-zero sum")
})

test("passes through a file seen by a single shard unchanged", () => {
  const only = "SF:src/plugin/worker.ts\nDA:7,4\nDA:8,0\nLF:2\nLH:1\nend_of_record"
  const shared = "SF:src/export.ts\nDA:1,1\nLF:1\nLH:1\nend_of_record"

  const merged = mergeLcov([shared, only])

  assert.ok(merged.includes(only), `the single-shard block is untouched:\n${merged}`)
  assert.match(merged, /^SF:src\/export\.ts$/m)
})
