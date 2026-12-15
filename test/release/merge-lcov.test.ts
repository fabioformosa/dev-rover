import assert from "node:assert/strict"
import { test } from "node:test"
import { mergeLcov } from "../../scripts/merge-lcov.ts"

/**
 * A shard report as node's lcov reporter writes it: `TN` and `SF` open the block, then the function
 * records, the branch records, the line records and the summary node recomputes.
 */
const block = (sf: string, records: string[]) => [`TN:`, `SF:${sf}`, ...records, "end_of_record"].join("\n")

test("merges two lcov reports that share a file by summing the DA hits and recomputing LF and LH", () => {
  const first = block("src/export.ts", ["DA:1,2", "DA:2,0", "LH:1", "LF:2"])
  const second = block("src/export.ts", ["DA:1,3", "DA:3,1", "LH:2", "LF:2"])

  const merged = mergeLcov([first, second])

  assert.match(merged, /^SF:src\/export\.ts$/m)
  assert.match(merged, /^DA:1,5$/m, "the hits of a line both shards ran are summed")
  assert.match(merged, /^DA:2,0$/m, "a line only the first shard ran keeps its hits")
  assert.match(merged, /^DA:3,1$/m, "a line only the second shard ran is added")
  assert.match(merged, /^LF:3$/m, "the lines found are the union of both reports")
  assert.match(merged, /^LH:2$/m, "the lines hit are those with a non-zero sum")
})

test("keeps the function and branch coverage of a file two shards share", () => {
  const first = block("src/export.ts", [
    "FN:1,exportRows", "FN:8,format", "FNDA:2,exportRows", "FNDA:0,format", "FNF:2", "FNH:1",
    "BRDA:1,0,0,2", "BRDA:1,1,0,0", "BRF:2", "BRH:1", "DA:1,2", "DA:2,0", "LH:1", "LF:2",
  ])
  const second = block("src/export.ts", [
    "FN:1,exportRows", "FN:8,format", "FN:14,extra", "FNDA:3,exportRows", "FNDA:1,format", "FNDA:0,extra", "FNF:3", "FNH:2",
    "BRDA:1,0,0,3", "BRDA:1,1,0,1", "BRDA:9,0,0,-", "BRF:3", "BRH:3", "DA:1,3", "DA:3,1", "LH:2", "LF:2",
  ])

  const merged = mergeLcov([first, second])

  assert.match(merged, /^FN:1,exportRows$/m, "a function both shards loaded is listed once")
  assert.match(merged, /^FN:14,extra$/m, "a function only the second shard loaded is listed")
  assert.match(merged, /^FNDA:5,exportRows$/m, "the function calls of both shards are summed")
  assert.match(merged, /^FNDA:1,format$/m)
  assert.match(merged, /^FNDA:0,extra$/m)
  assert.match(merged, /^FNF:3$/m, "the functions found are the union of both reports")
  assert.match(merged, /^FNH:2$/m, "a function is hit when its summed calls are not zero")
  assert.match(merged, /^BRDA:1,0,0,5$/m, "a branch both shards took sums its taken count")
  assert.match(merged, /^BRDA:1,1,0,1$/m)
  assert.match(merged, /^BRDA:9,0,0,0$/m, "a branch node marked '-' counts as taken zero times")
  assert.match(merged, /^BRF:3$/m, "the branches found are the union of both reports")
  assert.match(merged, /^BRH:2$/m, "a branch is hit when its summed taken count is not zero")
})

test("passes through a file seen by a single shard unchanged", () => {
  const only = block("src/plugin/worker.ts", [
    "FN:3,work", "FNDA:4,work", "FNF:1", "FNH:1", "BRDA:3,0,0,4", "BRF:1", "BRH:1", "DA:7,4", "DA:8,0", "LH:1", "LF:2",
  ])
  const shared = block("src/export.ts", ["DA:1,1", "LH:1", "LF:1"])

  const merged = mergeLcov([shared, only])

  assert.ok(merged.includes(only), `the single-shard block is untouched:\n${merged}`)
  assert.match(merged, /^DA:1,1$/m)
})

test("throws on a record it cannot merge instead of dropping it from the report", () => {
  const report = block("src/export.ts", ["DA:1,1", "LH:1", "LF:1", "FNL:9,generated"])

  assert.throws(() => mergeLcov([report, report]), /unknown lcov record "FNL:9,generated" in src\/export\.ts/)
})

test("rejects a DA line number that is not a number instead of writing DA:NaN", () => {
  const report = block("src/export.ts", ["DA:one,2", "LH:1", "LF:1"])

  assert.throws(() => mergeLcov([report, report]), /invalid DA record "DA:one,2" in src\/export\.ts/)
})
