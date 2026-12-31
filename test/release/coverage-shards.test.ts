import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { cpSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { describe, test } from "node:test"
import { coverageFileForShard, shardEnvironment } from "../../scripts/test-shard.ts"
import { SHARDS } from "../../scripts/test-shards.ts"
import { acquireSuiteLock, SUITE_TOKEN_ENV } from "../../scripts/suite-lock.ts"
import { gitFixture } from "../support/git.ts"
import { tempDir } from "../support/temp.ts"

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..")
const TEST_SUITE = fileURLToPath(new URL("../../scripts/test-suite.ts", import.meta.url))

interface RunResult {
  readonly code: number | null
  readonly stdout: string
  readonly stderr: string
}

function cleanEnv(overrides: Record<string, string> = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env }
  delete env.DEV_ROVER_SUITE_TOKEN
  delete env.DEV_ROVER_TESTS_ALLOW_RUN
  delete env.DEV_ROVER_COVERAGE_FILE
  for (const key of Object.keys(env)) if (key.startsWith("NODE_TEST_") || key.startsWith("NODE_CHANNEL_")) delete env[key]
  return { ...env, ...overrides }
}

function runNode(cwd: string, args: string[], env: NodeJS.ProcessEnv): Promise<RunResult> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, args, { cwd, env, stdio: ["ignore", "pipe", "pipe"], windowsHide: true })
    let stdout = ""
    let stderr = ""
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => (stdout += chunk))
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => (stderr += chunk))
    child.on("close", (code) => resolve({ code, stdout, stderr }))
  })
}

function writeFixtureTest(dir: string, relative = "fixture.test.ts"): void {
  writeFileSync(path.join(dir, relative), [
    'import assert from "node:assert/strict"',
    'import { test } from "node:test"',
    'test("fixture passes", () => assert.equal(1, 1))',
    "",
  ].join("\n"))
}

/** Copies the real shard runtime so the fixture's own `test/` directory defines the shards. */
function installShardRuntime(project: string): void {
  for (const file of [
    "scripts/test-shard.ts",
    "scripts/test-shards.ts",
    "scripts/test-shard-timings.ts",
    "scripts/test-suite.ts",
    "scripts/suite-lock.ts",
    "scripts/contained-path.ts",
    "scripts/check-cache.ts",
    "scripts/check-inputs.ts",
    "scripts/test-changed.ts",
    "scripts/slot-pool.ts",
    "scripts/private-temp.ts",
    "src/adapters/containment.ts",
    "src/adapters/containment-launcher.ts",
    "src/adapters/containment-windows-job.ts",
    "src/adapters/exec.ts",
    "test/support/temp.ts",
  ]) {
    const target = path.join(project, file)
    mkdirSync(path.dirname(target), { recursive: true })
    cpSync(path.join(ROOT, file), target)
  }
  mkdirSync(path.join(project, "src", "adapters"), { recursive: true })
  writeFileSync(path.join(project, "src", "adapters", "checks.ts"), [
    'import path from "node:path"',
    'import { tmpdir } from "node:os"',
    'export const DEFAULT_CHECK_LOG_DIR = path.join(tmpdir(), "dev-rover", "logs")',
    "",
  ].join("\n"))
  writeFileSync(path.join(project, "package.json"), JSON.stringify({ name: "coverage-fixture", private: true, type: "module" }))
}

describe("coverage shards", { concurrency: true }, () => {
test("every shard gets a distinct coverage file when DEV_ROVER_COVERAGE=1", () => {
  const names = Object.keys(SHARDS)
  assert.ok(names.length >= 2)
  const files = names.map((name) => coverageFileForShard(name, { DEV_ROVER_COVERAGE: "1" })!)
  assert.deepEqual(files, names.map((name) => `coverage/lcov-${name}.info`))
  assert.equal(new Set(files).size, files.length, "no shard shares a coverage output file")
  assert.equal(coverageFileForShard("plugin", {}), undefined)
  assert.equal(coverageFileForShard("plugin", { DEV_ROVER_COVERAGE: "1", DEV_ROVER_COVERAGE_FILE: "coverage/custom.info" }), "coverage/custom.info")
  assert.equal(coverageFileForShard("plugin", { DEV_ROVER_COVERAGE: "1" }, ["--coverage-file=coverage/cli.info"]), undefined)
  const env = shardEnvironment("plugin", { DEV_ROVER_COVERAGE: "1" }, [])
  assert.equal(env.DEV_ROVER_COVERAGE_FILE, "coverage/lcov-plugin.info")
})

test("parallel shards started through the real shard command write distinct coverage files", async () => {
  const project = gitFixture("coverage-parallel").project
  installShardRuntime(project)
  writeFileSync(path.join(project, "subject.ts"), "export function add(left: number, right: number): number { return left + right }\n")
  for (const file of ["test/a.test.ts", "test/b.test.ts"]) {
    mkdirSync(path.join(project, "test"), { recursive: true })
    writeFileSync(path.join(project, file), [
      'import assert from "node:assert/strict"',
      'import { test } from "node:test"',
      'import { add } from "../subject.ts"',
      'test("coverage fixture", () => { assert.equal(add(1, 1), 2) })',
      "",
    ].join("\n"))
  }
  const lock = acquireSuiteLock({ root: project })
  assert.equal(lock.ok, true)
  try {
    const env = cleanEnv({
      DEV_ROVER_COVERAGE: "1",
      [SUITE_TOKEN_ENV]: lock.token,
    })
    const [plugin, contract] = await Promise.all([
      runNode(project, ["scripts/test-shard.ts", "plugin", "--reporter=tap"], env),
      runNode(project, ["scripts/test-shard.ts", "contract", "--reporter=tap"], env),
    ])
    assert.equal(plugin.code, 0, plugin.stdout + plugin.stderr)
    assert.equal(contract.code, 0, contract.stdout + contract.stderr)
    const firstFile = path.join(project, "coverage", "lcov-plugin.info")
    const secondFile = path.join(project, "coverage", "lcov-contract.info")
    assert.equal(existsSync(firstFile), true, "the plugin shard wrote its coverage file")
    assert.equal(existsSync(secondFile), true, "the contract shard wrote its coverage file")
    assert.match(readFileSync(firstFile, "utf8"), /SF:.*subject\.ts/)
    assert.match(readFileSync(secondFile, "utf8"), /SF:.*subject\.ts/)
    assert.equal(existsSync(path.join(project, "coverage", "lcov.info")), false, "shards do not overwrite the merged coverage path")
  } finally {
    if (lock.ok) lock.release()
  }
})

test("escaping coverage destinations are refused without creating or overwriting files", async () => {
  const project = gitFixture("coverage-escape").project
  writeFixtureTest(project)
  mkdirSync(path.join(project, "src"), { recursive: true })
  writeFileSync(path.join(project, "src", "index.ts"), "export const kept = true\n")
  const outsideDir = tempDir("dev-rover-coverage-outside-")
  const outsideFile = path.join(outsideDir, "outside.info")

  const cases: Array<{ name: string; env: Record<string, string>; arg?: string }> = [
    { name: "a source file through the environment", env: { DEV_ROVER_COVERAGE_FILE: "src/index.ts" } },
    { name: "a traversal through the environment", env: { DEV_ROVER_COVERAGE_FILE: "../outside.info" } },
    { name: "an absolute path through the environment", env: { DEV_ROVER_COVERAGE_FILE: outsideFile } },
    { name: "a traversal through the CLI", env: {}, arg: "--coverage-file=../outside.info" },
    { name: "an absolute path through the CLI", env: {}, arg: `--coverage-file=${outsideFile}` },
  ]
  for (const entry of cases) {
    const env = cleanEnv({ DEV_ROVER_COVERAGE: "1", ...entry.env })
    const args = [TEST_SUITE, "--reporter=tap", ...(entry.arg ? [entry.arg] : []), "fixture.test.ts"]
    const result = await runNode(project, args, env)
    assert.equal(result.code, 2, `${entry.name} was not refused:\n${result.stdout}\n${result.stderr}`)
    assert.match(result.stderr, /tests refused/i, entry.name)
    assert.match(result.stderr, /coverage/i, entry.name)
  }
  assert.equal(readFileSync(path.join(project, "src", "index.ts"), "utf8"), "export const kept = true\n")
  assert.equal(existsSync(path.join(project, "coverage")), false)
  assert.equal(existsSync(outsideFile), false)
  assert.equal(existsSync(path.join(path.dirname(project), "outside.info")), false)
})
})
