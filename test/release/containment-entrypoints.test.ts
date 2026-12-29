import assert from "node:assert/strict"
import { spawn, spawnSync, type ChildProcess } from "node:child_process"
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { describe, test } from "node:test"
import { gitFixture } from "../support/git.ts"
import { tempDir } from "../support/temp.ts"

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..")
const TEST_SUITE = fileURLToPath(new URL("../../scripts/test-suite.ts", import.meta.url))
const RUN_CONTAINED = fileURLToPath(new URL("../../scripts/run-contained.ts", import.meta.url))
const TEST_SHARD = fileURLToPath(new URL("../../scripts/test-shard.ts", import.meta.url))
const TEST_CHANGED = fileURLToPath(new URL("../../scripts/test-changed.ts", import.meta.url))
const TEST_BUDGET = fileURLToPath(new URL("../../scripts/test-budget.ts", import.meta.url))
const CHECK_FACET = fileURLToPath(new URL("../../scripts/check-facet.ts", import.meta.url))
const LINGER_DELAY_MS = 1500
const SURVIVOR_WAIT_MS = 2000

function read(relative: string): string {
  return readFileSync(path.join(ROOT, relative), "utf8")
}

function wait(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

async function waitForFile(file: string, timeoutMs = 20_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!existsSync(file)) {
    if (Date.now() >= deadline) throw new Error(`timed out waiting for ${file}`)
    await wait(50)
  }
}

function cleanEnv(): NodeJS.ProcessEnv {
  const env = { ...process.env }
  delete env.DEV_ROVER_SUITE_TOKEN
  delete env.DEV_ROVER_COVERAGE
  delete env.DEV_ROVER_COVERAGE_FILE
  delete env.DEV_ROVER_TESTS_ALLOW_RUN
  delete env.DEV_ROVER_CONTAINED_ENTRY
  delete env.DEV_ROVER_CONTAINMENT_TEST_CLEANUP_FAILURE
  delete env.DEV_ROVER_CONTAINMENT_TEST_LAUNCHER_CRASH
  for (const key of Object.keys(env)) if (key.startsWith("NODE_TEST_") || key.startsWith("NODE_CHANNEL_")) delete env[key]
  return env
}

function writeLinger(dir: string): string {
  const file = path.join(dir, "linger.mjs")
  writeFileSync(file, [
    'import { existsSync, writeFileSync } from "node:fs"',
    "const [marker, delay, started, pidFile, armFile] = process.argv.slice(2)",
    "if (pidFile) writeFileSync(pidFile, String(process.pid))",
    "if (started) writeFileSync(started, 'started')",
    "const schedule = () => setTimeout(() => writeFileSync(marker, 'survived'), Number(delay))",
    "if (armFile) {",
    "  const watcher = setInterval(() => { if (existsSync(armFile)) { clearInterval(watcher); schedule() } }, 20)",
    "} else schedule()",
    "setTimeout(() => {}, 60_000)",
    "",
  ].join("\n"))
  return file
}

function arm(armFile: string): void {
  writeFileSync(armFile, "armed")
}

function writeFileAt(dir: string, relative: string, content: string): string {
  const file = path.join(dir, relative)
  mkdirSync(path.dirname(file), { recursive: true })
  writeFileSync(file, content)
  return file
}

/** A script that starts a lingering child in its own tree and stays alive until killed. */
function spawnerSource(linger: string, marker: string, started: string, pidFile: string, armFile: string, esm = false): string {
  const args = [linger, marker, String(LINGER_DELAY_MS), started, pidFile, armFile].map((value) => JSON.stringify(value)).join(", ")
  if (esm) {
    return [
      'import { spawn } from "node:child_process"',
      `spawn(process.execPath, [${args}], { stdio: "ignore" })`,
      "setTimeout(() => {}, 60_000)",
      "",
    ].join("\n")
  }
  return [
    'const { spawn } = require("node:child_process")',
    `spawn(process.execPath, [${args}], { stdio: "ignore" })`,
    "setTimeout(() => {}, 60_000)",
    "",
  ].join("\n")
}

function spawnEntry(script: string, args: readonly string[], cwd: string, env: NodeJS.ProcessEnv = cleanEnv()): ChildProcess {
  return spawn(process.execPath, [script, ...args], {
    cwd,
    env,
    stdio: "ignore",
    windowsHide: true,
  })
}

async function killHard(child: ChildProcess): Promise<void> {
  child.kill("SIGKILL")
  await new Promise<void>((resolve) => child.once("exit", () => resolve()))
}

function killFromPidFile(pidFile: string): void {
  if (!existsSync(pidFile)) return
  const pid = Number(readFileSync(pidFile, "utf8"))
  if (!Number.isFinite(pid) || pid <= 0) return
  try {
    process.kill(pid, "SIGKILL")
  } catch {
    // Already gone.
  }
}

/** Kills the directly invoked entry hard and proves no child tree descendant survived to write a marker. */
async function killEntryAndAssertClean(child: ChildProcess, marker: string, started: string, pidFile: string, armFile: string, message: string): Promise<void> {
  try {
    await waitForFile(started)
    arm(armFile)
    await killHard(child)
    await wait(SURVIVOR_WAIT_MS)
    assert.equal(existsSync(marker), false, message)
  } finally {
    killFromPidFile(pidFile)
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL")
  }
}

describe("contained test entry points", { concurrency: 3 }, () => {
test("every named test entry point contains itself at the entry boundary", () => {
  for (const file of [
    "scripts/test-suite.ts",
    "scripts/test-shard.ts",
    "scripts/test-changed.ts",
    "scripts/test-budget.ts",
    "scripts/e2e-build.ts",
    "scripts/check-facet.ts",
  ]) {
    assert.match(read(file), /ensureContainedEntry\(import\.meta\.url/, `${file} contains itself at its entry`)
  }
  const pkg = JSON.parse(read("package.json")) as { scripts: Record<string, string> }
  assert.match(pkg.scripts["test:web"] ?? "", /scripts\/check-facet\.ts test-web/)
  assert.match(pkg.scripts["test:e2e:web"] ?? "", /scripts\/run-contained\.ts/)
  const orchestrator = read("scripts/check-orchestrator.ts")
  assert.match(orchestrator, /runContainedCommand/)
  assert.doesNotMatch(orchestrator, /taskkill|process\.kill\(-|killTree/)
})

test("a directly invoked test-suite is contained: killing it hard leaves no child descendant", async () => {
  const project = gitFixture("entry-suite").project
  const dir = tempDir("dev-rover-entry-suite-")
  const linger = writeLinger(dir)
  const marker = path.join(dir, "survivor.marker")
  const started = path.join(dir, "started.marker")
  const pidFile = path.join(dir, "linger.pid")
  const armFile = path.join(dir, "arm.marker")
  const fixture = path.join(project, "containment-fixture.test.ts")
  writeFileSync(fixture, [
    'import { spawn } from "node:child_process"',
    'import { test } from "node:test"',
    `test("spawns a lingering child", async () => {`,
    `  spawn(process.execPath, [${JSON.stringify(linger)}, ${JSON.stringify(marker)}, "${LINGER_DELAY_MS}", ${JSON.stringify(started)}, ${JSON.stringify(pidFile)}, ${JSON.stringify(armFile)}], { stdio: "ignore" })`,
    "  await new Promise(() => setTimeout(() => {}, 60_000))",
    "})",
    "",
  ].join("\n"))
  const child = spawnEntry(TEST_SUITE, ["--force", "containment-fixture.test.ts"], project)
  try {
    await waitForFile(started)
    arm(armFile)
    await killHard(child)
    await wait(SURVIVOR_WAIT_MS + 200)
    assert.equal(existsSync(marker), false, "the test tree did not survive the directly invoked suite's death")
  } finally {
    killFromPidFile(pidFile)
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL")
  }
})

test("a direct run-contained invocation kills its child tree when killed hard", async () => {
  const dir = tempDir("dev-rover-entry-contained-")
  const linger = writeLinger(dir)
  const marker = path.join(dir, "survivor.marker")
  const started = path.join(dir, "started.marker")
  const pidFile = path.join(dir, "linger.pid")
  const armFile = path.join(dir, "arm.marker")
  const command = `node ${JSON.stringify(linger)} ${JSON.stringify(marker)} ${LINGER_DELAY_MS} ${JSON.stringify(started)} ${JSON.stringify(pidFile)} ${JSON.stringify(armFile)}`
  const child = spawn(process.execPath, [RUN_CONTAINED, "--shell", command], {
    cwd: ROOT,
    env: cleanEnv(),
    stdio: "ignore",
    windowsHide: true,
  })
  try {
    await waitForFile(started)
    arm(armFile)
    await killHard(child)
    await wait(SURVIVOR_WAIT_MS + 200)
    assert.equal(existsSync(marker), false, "the child tree did not survive the wrapper's death")
  } finally {
    killFromPidFile(pidFile)
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL")
  }
})

test("a directly invoked test-shard is contained: killing it hard leaves no child descendant", async () => {
  const dir = tempDir("dev-rover-entry-shard-")
  const linger = writeLinger(dir)
  const marker = path.join(dir, "survivor.marker")
  const started = path.join(dir, "started.marker")
  const pidFile = path.join(dir, "linger.pid")
  const armFile = path.join(dir, "arm.marker")
  writeFileAt(dir, "scripts/test-suite.ts", spawnerSource(linger, marker, started, pidFile, armFile))
  const child = spawnEntry(TEST_SHARD, ["rest"], dir)
  await killEntryAndAssertClean(child, marker, started, pidFile, armFile, "the shard tree did not survive the directly invoked script's death")
})

test("a directly invoked test-changed is contained: killing it hard leaves no child descendant", async () => {
  const dir = tempDir("dev-rover-entry-changed-")
  const linger = writeLinger(dir)
  const marker = path.join(dir, "survivor.marker")
  const started = path.join(dir, "started.marker")
  const pidFile = path.join(dir, "linger.pid")
  const armFile = path.join(dir, "arm.marker")
  const fixture = gitFixture("entry-changed", {
    files: { "scripts/test-suite.ts": spawnerSource(linger, marker, started, pidFile, armFile) },
  })
  writeFileAt(fixture.project, "test/containment-fixture.test.ts", "// fixture test file\n")
  const child = spawnEntry(TEST_CHANGED, [], fixture.project)
  await killEntryAndAssertClean(child, marker, started, pidFile, armFile, "the changed-test tree did not survive the directly invoked script's death")
})

test("a directly invoked test-budget is contained: killing it hard leaves no child descendant", async () => {
  const dir = tempDir("dev-rover-entry-budget-")
  const linger = writeLinger(dir)
  const marker = path.join(dir, "survivor.marker")
  const started = path.join(dir, "started.marker")
  const pidFile = path.join(dir, "linger.pid")
  const armFile = path.join(dir, "arm.marker")
  writeFileAt(dir, "scripts/test-suite.ts", spawnerSource(linger, marker, started, pidFile, armFile))
  const child = spawnEntry(TEST_BUDGET, [], dir)
  await killEntryAndAssertClean(child, marker, started, pidFile, armFile, "the budget tree did not survive the directly invoked script's death")
})

test("a directly invoked check-facet is contained: killing it hard leaves no child descendant", async () => {
  const dir = tempDir("dev-rover-entry-facet-")
  const linger = writeLinger(dir)
  const marker = path.join(dir, "survivor.marker")
  const started = path.join(dir, "started.marker")
  const pidFile = path.join(dir, "linger.pid")
  const armFile = path.join(dir, "arm.marker")
  writeFileAt(dir, "node_modules/vitest/vitest.mjs", spawnerSource(linger, marker, started, pidFile, armFile, true))
  const child = spawnEntry(CHECK_FACET, ["test-web"], dir)
  await killEntryAndAssertClean(child, marker, started, pidFile, armFile, "the facet tree did not survive the directly invoked script's death")
})

test("a directly invoked e2e-build is contained: killing it hard leaves no child descendant", async () => {
  const dir = tempDir("dev-rover-entry-e2e-build-")
  for (const file of [
    "scripts/e2e-build.ts",
    "scripts/e2e-config.ts",
    "scripts/build-verify.ts",
    "scripts/contained-path.ts",
    "src/adapters/containment.ts",
    "src/adapters/containment-launcher.ts",
    "src/adapters/containment-windows-job.ts",
  ]) {
    writeFileAt(dir, file, read(file))
  }
  const linger = writeLinger(dir)
  const marker = path.join(dir, "survivor.marker")
  const started = path.join(dir, "started.marker")
  const pidFile = path.join(dir, "linger.pid")
  const armFile = path.join(dir, "arm.marker")
  writeFileAt(dir, "node_modules/typescript/bin/tsc", spawnerSource(linger, marker, started, pidFile, armFile))
  writeFileAt(dir, "node_modules/vite/bin/vite.js", "process.exit(0)\n")
  const child = spawnEntry(path.join(dir, "scripts", "e2e-build.ts"), [], dir)
  await killEntryAndAssertClean(child, marker, started, pidFile, armFile, "the E2E build tree did not survive the directly invoked script's death")
})
})

test("a directly invoked test-suite exits non-zero and prints the cleanup diagnostic", () => {
  const project = gitFixture("entry-suite-cleanup").project
  writeFileSync(path.join(project, "containment-pass.test.ts"), [
    'import { test } from "node:test"',
    'test("passes", () => {})',
    "",
  ].join("\n"))
  const result = spawnSync(process.execPath, [TEST_SUITE, "--force", "containment-pass.test.ts"], {
    cwd: project,
    env: { ...cleanEnv(), DEV_ROVER_CONTAINMENT_TEST_CLEANUP_FAILURE: "1" },
    encoding: "utf8",
    timeout: 60_000,
  })
  assert.notEqual(result.status, 0, "the contained entry does not report success when cleanup is unconfirmed")
  assert.match(result.stderr, /original exit code 0/)
})

test("a direct run-contained invocation exits non-zero and prints the cleanup diagnostic", () => {
  const dir = tempDir("dev-rover-entry-contained-cleanup-")
  const ok = path.join(dir, "ok.mjs")
  writeFileSync(ok, "process.exit(0)\n")
  const command = `node ${JSON.stringify(ok)}`
  const result = spawnSync(process.execPath, [RUN_CONTAINED, "--shell", command], {
    cwd: ROOT,
    env: { ...cleanEnv(), DEV_ROVER_CONTAINMENT_TEST_CLEANUP_FAILURE: "1" },
    encoding: "utf8",
    timeout: 60_000,
  })
  assert.notEqual(result.status, 0, "the wrapper does not report success when cleanup is unconfirmed")
  assert.match(result.stderr, /original exit code 0/)
})
