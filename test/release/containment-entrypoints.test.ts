import assert from "node:assert/strict"
import { spawn, type ChildProcess } from "node:child_process"
import { existsSync, readFileSync, writeFileSync } from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { test } from "node:test"
import { gitFixture } from "../support/git.ts"
import { tempDir } from "../support/temp.ts"

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..")
const TEST_SUITE = fileURLToPath(new URL("../../scripts/test-suite.ts", import.meta.url))
const RUN_CONTAINED = fileURLToPath(new URL("../../scripts/run-contained.ts", import.meta.url))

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
  for (const key of Object.keys(env)) if (key.startsWith("NODE_TEST_") || key.startsWith("NODE_CHANNEL_")) delete env[key]
  return env
}

function writeLinger(dir: string): string {
  const file = path.join(dir, "linger.mjs")
  writeFileSync(file, [
    'import { writeFileSync } from "node:fs"',
    "const [marker, delay, started] = process.argv.slice(2)",
    "if (started) writeFileSync(started, 'started')",
    "setTimeout(() => writeFileSync(marker, 'survived'), Number(delay))",
    "setTimeout(() => {}, 60_000)",
    "",
  ].join("\n"))
  return file
}

async function killHard(child: ChildProcess): Promise<void> {
  child.kill("SIGKILL")
  await new Promise<void>((resolve) => child.once("exit", () => resolve()))
}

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
  const fixture = path.join(project, "containment-fixture.test.ts")
  writeFileSync(fixture, [
    'import { spawn } from "node:child_process"',
    'import { test } from "node:test"',
    `test("spawns a lingering child", async () => {`,
    `  spawn(process.execPath, [${JSON.stringify(linger)}, ${JSON.stringify(marker)}, "1500", ${JSON.stringify(started)}], { stdio: "ignore" })`,
    "  await new Promise(() => setTimeout(() => {}, 60_000))",
    "})",
    "",
  ].join("\n"))
  const child = spawn(process.execPath, [TEST_SUITE, "--force", "containment-fixture.test.ts"], {
    cwd: project,
    env: cleanEnv(),
    stdio: "ignore",
    windowsHide: true,
  })
  try {
    await waitForFile(started)
    await killHard(child)
    await wait(2000)
    assert.equal(existsSync(marker), false, "the test tree did not survive the directly invoked suite's death")
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL")
  }
})

test("a direct run-contained invocation kills its child tree when killed hard", async () => {
  const dir = tempDir("dev-rover-entry-contained-")
  const linger = writeLinger(dir)
  const marker = path.join(dir, "survivor.marker")
  const started = path.join(dir, "started.marker")
  const command = `node ${JSON.stringify(linger)} ${JSON.stringify(marker)} 1500 ${JSON.stringify(started)}`
  const child = spawn(process.execPath, [RUN_CONTAINED, "--shell", command], {
    cwd: ROOT,
    env: cleanEnv(),
    stdio: "ignore",
    windowsHide: true,
  })
  try {
    await waitForFile(started)
    await killHard(child)
    await wait(2000)
    assert.equal(existsSync(marker), false, "the child tree did not survive the wrapper's death")
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL")
  }
})
