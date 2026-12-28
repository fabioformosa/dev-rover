import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { existsSync, rmSync, writeFileSync } from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { describe, test } from "node:test"
import { acquireSuiteLock, hash, lockFileFor, SUITE_TOKEN_ENV } from "../../scripts/suite-lock.ts"
import { git, gitFixture } from "../support/git.ts"

const TEST_SUITE = fileURLToPath(new URL("../../scripts/test-suite.ts", import.meta.url))

function cleanEnv(overrides: Record<string, string> = {}): NodeJS.ProcessEnv {
  const env = { ...process.env }
  delete env.DEV_ROVER_SUITE_TOKEN
  delete env.DEV_ROVER_COVERAGE
  delete env.DEV_ROVER_COVERAGE_FILE
  delete env.DEV_ROVER_TESTS_ALLOW_RUN
  // Node's test runner marks its own workers; an inherited marker makes a nested `node --test`
  // exit without running its files.
  for (const key of Object.keys(env)) if (key.startsWith("NODE_TEST_") || key.startsWith("NODE_CHANNEL_")) delete env[key]
  return { ...env, ...overrides }
}

function writeFixtureTest(dir: string): void {
  writeFileSync(path.join(dir, "fixture.test.ts"), [
    'import assert from "node:assert/strict"',
    'import { test } from "node:test"',
    'test("fixture passes", () => assert.equal(1, 1))',
    "",
  ].join("\n"))
}

function runSuite(cwd: string, env: NodeJS.ProcessEnv = cleanEnv(), args: string[] = ["--reporter=tap", "fixture.test.ts"]): Promise<{ status: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [TEST_SUITE, ...args], { cwd, env, stdio: ["ignore", "pipe", "pipe"], windowsHide: true })
    let stdout = ""
    let stderr = ""
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => (stdout += chunk))
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => (stderr += chunk))
    const timer = setTimeout(() => {
      child.kill()
      resolve({ status: null, stdout, stderr })
    }, 60_000)
    timer.unref()
    child.on("close", (status) => {
      clearTimeout(timer)
      resolve({ status, stdout, stderr })
    })
  })
}

describe("suite lock", { concurrency: true }, () => {
test("suite lock hashes distinguish supplementary Unicode characters", () => {
  assert.notEqual(hash("repo-😀"), hash("repo-😁"))
  assert.equal(hash("abc"), "17862")
})

test("refuses a concurrent external suite while the orchestrator owns the checkout lock", async () => {
  const project = gitFixture("suite-owner").project
  writeFixtureTest(project)
  const lock = acquireSuiteLock({ root: project })
  assert.equal(lock.ok, true)
  try {
    const external = await runSuite(project)
    assert.equal(external.status, 2, external.stdout + external.stderr)
    assert.match(external.stderr, /another suite is running in this checkout/)
    assert.match(external.stderr, new RegExp(`pid ${process.pid}`))
  } finally {
    if (lock.ok) lock.release()
  }
})

test("allows an orchestrator child carrying the live lock token to run beside its siblings", async () => {
  const project = gitFixture("suite-child").project
  writeFixtureTest(project)
  const lock = acquireSuiteLock({ root: project })
  assert.equal(lock.ok, true)
  try {
    const child = await runSuite(project, cleanEnv({ [SUITE_TOKEN_ENV]: lock.token }))
    assert.equal(child.status, 0, child.stdout + child.stderr)
    assert.doesNotMatch(child.stdout + child.stderr, /tests refused/)

    const wrongToken = await runSuite(project, cleanEnv({ [SUITE_TOKEN_ENV]: "not-the-lock-token" }))
    assert.equal(wrongToken.status, 2)
    assert.match(wrongToken.stderr, /another suite is running in this checkout/)
  } finally {
    if (lock.ok) lock.release()
  }
})

test("a stale lock file from a dead process is taken over", () => {
  const project = gitFixture("suite-stale").project
  const lockFile = lockFileFor(project)
  writeFileSync(lockFile, JSON.stringify({ pid: 999_999, startedAt: new Date().toISOString(), root: project }))
  try {
    assert.equal(existsSync(lockFile), true)
    const lock = acquireSuiteLock({ root: project })
    assert.equal(lock.ok, true)
    if (lock.ok) lock.release()
  } finally {
    rmSync(lockFile, { force: true })
  }
})

test("rejects a dirty dev-rover worktree in the main checkout but lets the linked worktree run", async () => {
  const fixture = gitFixture("suite-worktree")
  const project = fixture.project
  writeFixtureTest(project)
  const linked = path.join(fixture.root, "run-worktree")
  git(project, "worktree", "add", "--quiet", "-b", "dev-rover/dirty-run-check", linked)
  writeFixtureTest(linked)
  writeFileSync(path.join(linked, "uncommitted.txt"), "the run is editing this file\n")

  const fromMain = await runSuite(project)
  assert.equal(fromMain.status, 2, fromMain.stdout + fromMain.stderr)
  assert.match(fromMain.stderr, /has uncommitted changes: a dev-rover run is working there/)

  const fromLinked = await runSuite(linked)
  assert.equal(fromLinked.status, 0, fromLinked.stdout + fromLinked.stderr)
  assert.match(fromLinked.stdout + fromLinked.stderr, /linked worktree: the run guard does not apply here/)
})
})
