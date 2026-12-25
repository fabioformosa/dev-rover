import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { existsSync, readFileSync, writeFileSync } from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { test } from "node:test"
import { coverageFileForShard, shardEnvironment } from "../../scripts/test-shard.ts"
import { SHARDS } from "../../scripts/test-shards.ts"
import { acquireSuiteLock, SUITE_TOKEN_ENV } from "../../scripts/suite-lock.ts"
import { gitFixture } from "../support/git.ts"

const TEST_SUITE = fileURLToPath(new URL("../../scripts/test-suite.ts", import.meta.url))

function runSuite(cwd: string, env: NodeJS.ProcessEnv): Promise<number | null> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [TEST_SUITE, "--reporter=tap", "fixture.test.ts"], { cwd, env, stdio: "ignore", windowsHide: true })
    child.on("close", (code) => resolve(code))
  })
}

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

test("parallel shards in one checkout write distinct coverage files without overwriting each other", async () => {
  const project = gitFixture("coverage-parallel").project
  writeFileSync(path.join(project, "subject.ts"), "export function add(left: number, right: number): number { return left + right }\n")
  writeFileSync(path.join(project, "fixture.test.ts"), [
    'import assert from "node:assert/strict"',
    'import { test } from "node:test"',
    'import { add } from "./subject.ts"',
    'test("coverage fixture", () => { assert.equal(add(1, 1), 2) })',
    "",
  ].join("\n"))
  const lock = acquireSuiteLock({ root: project })
  assert.equal(lock.ok, true)
  try {
    const base: NodeJS.ProcessEnv = { ...process.env, DEV_ROVER_COVERAGE: "1", [SUITE_TOKEN_ENV]: lock.token }
    delete base.DEV_ROVER_COVERAGE_FILE
    for (const key of Object.keys(base)) if (key.startsWith("NODE_TEST_") || key.startsWith("NODE_CHANNEL_")) delete base[key]
    const first = shardEnvironment("plugin", base)
    const second = shardEnvironment("contract", base)
    const [firstCode, secondCode] = await Promise.all([
      runSuite(project, first),
      runSuite(project, second),
    ])
    assert.equal(firstCode, 0)
    assert.equal(secondCode, 0)
    const firstFile = path.join(project, "coverage", "lcov-plugin.info")
    const secondFile = path.join(project, "coverage", "lcov-contract.info")
    assert.equal(existsSync(firstFile), true, "the plugin shard wrote its coverage file")
    assert.equal(existsSync(secondFile), true, "the contract shard wrote its coverage file")
    assert.match(readFileSync(firstFile, "utf8"), /SF:.*subject\.ts/)
    assert.match(readFileSync(secondFile, "utf8"), /SF:.*subject\.ts/)
  } finally {
    if (lock.ok) lock.release()
  }
})
