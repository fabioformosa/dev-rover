import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { mkdirSync, readFileSync, writeFileSync } from "node:fs"
import path from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import { test } from "node:test"
import fileDurationReporter from "../../scripts/file-duration-reporter.ts"
import { parseDurationOutput } from "../../scripts/refresh-shard-timings.ts"
import { tempDir } from "../support/temp.ts"

const CLI = fileURLToPath(new URL("../../scripts/refresh-shard-timings.ts", import.meta.url))
const REPORTER = pathToFileURL(fileURLToPath(new URL("../../scripts/file-duration-reporter.ts", import.meta.url))).href

function cleanEnv(): NodeJS.ProcessEnv {
  const env = { ...process.env }
  for (const key of Object.keys(env)) if (key.startsWith("NODE_TEST_") || key.startsWith("NODE_CHANNEL_")) delete env[key]
  return env
}

test("the refresh CLI rewrites a timing table from saved output, and the reporter emits real per-file NDJSON", () => {
  const dir = tempDir("dev-rover-timings-")
  const table = path.join(dir, "timings.ts")
  writeFileSync(table, [
    "/** header */",
    "export const TEST_DURATION_MS: Readonly<Record<string, number>> = {",
    '  "test/old.test.ts": 99,',
    "}",
    "",
  ].join("\n"))
  const tap = path.join(dir, "saved.tap")
  writeFileSync(tap, [
    "# Subtest: test/command/parse.test.ts",
    "ok 1 - test/command/parse.test.ts",
    "  ---",
    "  duration_ms: 310.7",
    "  ...",
    "",
  ].join("\n"))
  const refresh = spawnSync(process.execPath, [CLI, "--table", table, tap], { encoding: "utf8", timeout: 60_000 })
  assert.equal(refresh.status, 0, refresh.stdout + refresh.stderr)
  const after = readFileSync(table, "utf8")
  assert.match(after, /"test\/command\/parse\.test\.ts": 311,/)
  assert.doesNotMatch(after, /test\/old\.test\.ts/)
  const repeat = spawnSync(process.execPath, [CLI, "--table", table, tap], { encoding: "utf8", timeout: 60_000 })
  assert.equal(repeat.status, 0, repeat.stdout + repeat.stderr)
  assert.equal(readFileSync(table, "utf8"), after, "refresh is deterministic")

  const fixture = path.join(dir, "fixture")
  mkdirSync(path.join(fixture, "test"), { recursive: true })
  writeFileSync(path.join(fixture, "test", "real.test.ts"), [
    'import assert from "node:assert/strict"',
    'import { test } from "node:test"',
    'test("real", () => assert.equal(1, 1))',
    "",
  ].join("\n"))
  const reporter = spawnSync(process.execPath, ["--test", "--no-warnings", `--test-reporter=${REPORTER}`, "test/real.test.ts"], {
    cwd: fixture,
    env: cleanEnv(),
    encoding: "utf8",
    timeout: 60_000,
  })
  assert.equal(reporter.status, 0, reporter.stdout + reporter.stderr)
  const parsed = parseDurationOutput(reporter.stdout)
  assert.ok(parsed["test/real.test.ts"] !== undefined && parsed["test/real.test.ts"]! > 0, `reporter output: ${reporter.stdout}`)
})

test("the duration reporter filters unrelated events and normalizes, rounds and sorts file durations", async () => {
  // The last completion event for a file wins; one file yields one line.
  const root = process.cwd()
  const events: unknown[] = [
    "not-an-event",
    { type: "test:start", data: { file: path.join(root, "test", "ignored.test.ts") } },
    { type: "test:complete", data: { file: path.join(root, "test", "ignored.test.ts"), name: "test/ignored.test.ts", nesting: 1, details: { duration_ms: 5 } } },
    { type: "test:complete", data: { file: path.join(root, "test", "zz.test.ts"), name: "suite name", nesting: 0, details: { duration_ms: 5 } } },
    { type: "test:complete", data: { file: path.join(root, "test", "zz.test.ts"), name: "test/zz.test.ts", nesting: 0, details: { duration_ms: Number.NaN } } },
    { type: "test:complete", data: { file: path.join(root, "scripts", "tool.test.ts"), name: "scripts/tool.test.ts", nesting: 0, details: { duration_ms: 5 } } },
    { type: "test:complete", data: { file: path.join(root, "test", "b.test.ts"), name: "test/b.test.ts", nesting: 0, details: { duration_ms: 12.6 } } },
    { type: "test:complete", data: { file: "test\\a.test.ts", name: "test/a.test.ts", nesting: 0, details: { duration_ms: 0.2 } } },
  ]
  async function* source(): AsyncGenerator<unknown> {
    for (const event of events) yield event
  }
  const lines: string[] = []
  for await (const line of fileDurationReporter(source())) lines.push(line)
  assert.deepEqual(lines, [
    `${JSON.stringify({ type: "file-duration", file: "test/a.test.ts", duration_ms: 1 })}\n`,
    `${JSON.stringify({ type: "file-duration", file: "test/b.test.ts", duration_ms: 13 })}\n`,
  ])
})

test("the refresh CLI explains usage and empty input, and --stdout previews without rewriting", () => {
  const usage = spawnSync(process.execPath, [CLI], { encoding: "utf8", timeout: 60_000 })
  assert.equal(usage.status, 2)
  assert.match(usage.stderr, /usage: node scripts\/refresh-shard-timings\.ts/)

  const dir = tempDir("dev-rover-timings-cli-")
  const empty = path.join(dir, "empty.tap")
  writeFileSync(empty, "TAP version 13\n# tests 1\n# pass 1\n")
  const emptyRun = spawnSync(process.execPath, [CLI, empty], { encoding: "utf8", timeout: 60_000 })
  assert.equal(emptyRun.status, 1)
  assert.match(emptyRun.stderr, /no per-file durations found/)

  const table = path.join(dir, "timings.ts")
  const original = [
    "/** header */",
    "export const TEST_DURATION_MS: Readonly<Record<string, number>> = {",
    '  "test/old.test.ts": 99,',
    "}",
    "",
  ].join("\n")
  writeFileSync(table, original)
  const tap = path.join(dir, "saved.tap")
  writeFileSync(tap, "# file: test/command/preview.test.ts\n# duration_ms 55\n")
  const preview = spawnSync(process.execPath, [CLI, "--write", `--table=${table}`, "--stdout", tap], { encoding: "utf8", timeout: 60_000 })
  assert.equal(preview.status, 0, preview.stdout + preview.stderr)
  assert.match(preview.stdout, /"test\/command\/preview\.test\.ts": 55,/)
  assert.equal(readFileSync(table, "utf8"), original, "--stdout does not rewrite the table")
})
