import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { mkdirSync, readFileSync, writeFileSync } from "node:fs"
import path from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import { test } from "node:test"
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
