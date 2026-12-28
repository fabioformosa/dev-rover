import assert from "node:assert/strict"
import { test } from "node:test"
import {
  parseDurationOutput,
  parseNdjsonDurations,
  parseTapDurations,
  renderTimingTable,
  updateTimingTableSource,
} from "../../scripts/refresh-shard-timings.ts"
import { defaultShardConcurrency } from "../../scripts/test-shard.ts"

test("shard test concurrency is derived from CPUs with an environment override", () => {
  assert.equal(defaultShardConcurrency(1, {}), 1)
  assert.equal(defaultShardConcurrency(2, {}), 2)
  assert.equal(defaultShardConcurrency(16, {}), 4)
  assert.equal(defaultShardConcurrency(4, { DEV_ROVER_TEST_CONCURRENCY: "7" }), 7)
  assert.equal(defaultShardConcurrency(4, { DEV_ROVER_TEST_CONCURRENCY: "0" }), 1)
})

test("TAP per-file durations are parsed and rendered deterministically", () => {
  const tap = [
    "TAP version 13",
    "# Subtest: test/engine/b.test.ts",
    "ok 1 - test/engine/b.test.ts",
    "  ---",
    "  duration_ms: 120.6",
    "  ...",
    "# Subtest: test/engine/a.test.ts",
    "not ok 2 - test/engine/a.test.ts",
    "  ---",
    "  duration_ms: 89.2",
    "  ...",
    "# file: test/release/c.test.ts",
    "# duration_ms 42.4",
    "",
  ].join("\n")
  const weights = parseTapDurations(tap)
  assert.equal(weights.get("test/engine/b.test.ts"), 120.6)
  assert.equal(weights.get("test/engine/a.test.ts"), 89.2)
  assert.equal(weights.get("test/release/c.test.ts"), 42.4)
  const parsed = parseDurationOutput(tap)
  assert.deepEqual(Object.keys(parsed), ["test/engine/a.test.ts", "test/engine/b.test.ts", "test/release/c.test.ts"])

  const first = renderTimingTable(parsed)
  const second = renderTimingTable({ ...parsed })
  assert.equal(first, second)
  const order = ["test/engine/a.test.ts", "test/engine/b.test.ts", "test/release/c.test.ts"].map((file) => first.indexOf(file))
  assert.deepEqual(order, [...order].sort((left, right) => left - right), "keys are sorted deterministically")
  assert.match(first, /"test\/engine\/b\.test\.ts": 121,/)
})

test("NDJSON file-duration lines and updateTimingTableSource rewrite the table deterministically", () => {
  const ndjson = [
    '{"type":"file-duration","file":"test/adapters/z.test.ts","duration_ms":700.2}',
    '{"type":"file-duration","file":"test/command/a.test.ts","duration_ms":3.4}',
    "not json",
    "",
  ].join("\n")
  const parsed = parseNdjsonDurations(ndjson)
  assert.equal(parsed.get("test/adapters/z.test.ts"), 700.2)
  const source = [
    "/** old header */",
    "export const TEST_DURATION_MS: Readonly<Record<string, number>> = {",
    '  "test/old.test.ts": 1,',
    "}",
    "",
    "export const OTHER = 1",
    "",
  ].join("\n")
  const updated = updateTimingTableSource(source, parseDurationOutput(ndjson))
  assert.match(updated, /"test\/adapters\/z\.test\.ts": 700,/)
  assert.match(updated, /"test\/command\/a\.test\.ts": 3,/)
  assert.doesNotMatch(updated, /test\/old\.test\.ts/)
  assert.match(updated, /export const OTHER = 1/)
  assert.equal(updateTimingTableSource(updated, parseDurationOutput(ndjson)), updated, "rewriting is idempotent")
})

test("parsers ignore malformed, non-file and non-positive entries while keeping the largest duration", () => {
  const ndjson = [
    "",
    "   ",
    "not json at all",
    "{broken json",
    "null",
    "42",
    '{"foo":1}',
    '{"file":"scripts/tool.test.ts","duration_ms":50}',
    '{"file":"test/command/zero.test.ts","duration_ms":0}',
    '{"file":"test/command/negative.test.ts","duration_ms":-5}',
    '{"file":"test/command/slow.test.ts","duration_ms":"12"}',
    '{"data":{"file":"test/command/from-data.test.ts","duration_ms":75}}',
    '{"file":"test/command/slow.test.ts","duration_ms":900}',
    '{"file":"test/command/slow.test.ts","duration_ms":300}',
  ].join("\n")
  const parsed = parseDurationOutput(ndjson)
  assert.deepEqual(parsed, {
    "test/command/from-data.test.ts": 75,
    "test/command/slow.test.ts": 900,
  })

  const tap = [
    "ok 1 - test/orphan.test.ts",
    "  duration_ms: 10",
    "# Subtest: test/release/interrupted.test.ts",
    "ok 2 - test/release/interrupted.test.ts",
    "# Subtest: test/release/next.test.ts",
    "ok 3 - test/release/next.test.ts",
    "  ---",
    "  duration_ms: 40",
    "# Subtest: test/release/never-finished.test.ts",
    "ok 4 - test/release/other.test.ts",
    "  duration_ms: 99",
    "# file: test/release/header-only.test.ts",
    "# duration_ms 30",
  ].join("\n")
  const fromTap = parseTapDurations(tap)
  assert.equal(fromTap.get("test/release/interrupted.test.ts"), undefined)
  assert.equal(fromTap.get("test/release/next.test.ts"), 40)
  assert.equal(fromTap.get("test/release/never-finished.test.ts"), undefined)
  assert.equal(fromTap.get("test/orphan.test.ts"), undefined)
  assert.equal(fromTap.get("test/release/header-only.test.ts"), 30)
})

test("updateTimingTableSource handles sources without a marker, closing brace or header comment", () => {
  const rendered = updateTimingTableSource("no timing table here", { "test/a.test.ts": 5 })
  assert.match(rendered, /"test\/a\.test\.ts": 5/)

  const noBrace = [
    "export const TEST_DURATION_MS: Readonly<Record<string, number>> = {",
    '  "test/old.test.ts": 1,',
  ].join("\n")
  const updatedNoBrace = updateTimingTableSource(noBrace, { "test/a.test.ts": 5 })
  assert.match(updatedNoBrace, /"test\/a\.test\.ts": 5/)
  assert.doesNotMatch(updatedNoBrace, /test\/old\.test\.ts/)

  const noComment = [
    "const BEFORE = 1",
    "",
    "export const TEST_DURATION_MS: Readonly<Record<string, number>> = {",
    '  "test/old.test.ts": 1,',
    "}",
    "",
    "export const AFTER = 2",
  ].join("\n")
  const updatedNoComment = updateTimingTableSource(noComment, { "test/a.test.ts": 5 })
  assert.match(updatedNoComment, /^const BEFORE = 1\s+export const TEST_DURATION_MS/)
  assert.match(updatedNoComment, /export const AFTER = 2/)
})
