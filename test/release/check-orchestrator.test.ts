import assert from "node:assert/strict"
import { spawn, spawnSync } from "node:child_process"
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { test } from "node:test"
import { defaultConcurrency, formatSummary, REPOSITORY_CHECKS, runChecks, type CheckDefinition } from "../../scripts/check-orchestrator.ts"
import { acquireSuiteLock } from "../../scripts/suite-lock.ts"
import { cleanStale, tempDir } from "../support/temp.ts"
import { git, gitFixture } from "../support/git.ts"

const ORCHESTRATOR = fileURLToPath(new URL("../../scripts/check-orchestrator.ts", import.meta.url))
const TEST_SUITE = fileURLToPath(new URL("../../scripts/test-suite.ts", import.meta.url))

function quote(value: string): string {
  return `"${value.replaceAll('"', '\\"')}"`
}

function command(script: string, ...args: string[]): string {
  return [quote(process.execPath), quote(script), ...args.map(quote)].join(" ")
}

function cleanEnv(): NodeJS.ProcessEnv {
  const env = { ...process.env }
  delete env.DEV_ROVER_SUITE_TOKEN
  delete env.DEV_ROVER_COVERAGE
  delete env.DEV_ROVER_COVERAGE_FILE
  delete env.DEV_ROVER_TESTS_ALLOW_RUN
  for (const key of Object.keys(env)) if (key.startsWith("NODE_TEST_") || key.startsWith("NODE_CHANNEL_")) delete env[key]
  return env
}

function writeWorker(dir: string): string {
  const script = path.join(dir, "worker.mjs")
  writeFileSync(script, [
    'import { appendFileSync, existsSync, readdirSync, writeFileSync } from "node:fs"',
    "const [id, out, ms] = process.argv.slice(2)",
    "writeFileSync(`${out}/${id}.started`, String(Date.now()))",
    "const gate = new Int32Array(new SharedArrayBuffer(4))",
    "const deadline = Date.now() + 10_000",
    "while (Date.now() < deadline) {",
    "  const active = readdirSync(out).filter((name) => name.endsWith('.started') && !existsSync(`${out}/${name.replace(/\\.started$/, '.done')}`)).length",
    "  if (active >= 2) break",
    "  Atomics.wait(gate, 0, 0, 10)",
    "}",
    "const end = Date.now() + Number(ms)",
    "while (Date.now() < end) {}",
    "writeFileSync(`${out}/${id}.done`, String(Date.now()))",
    "appendFileSync(`${out}/runs.log`, `${id}\\n`)",
    "process.stdout.write(`output of ${id}\\n`)",
    "",
  ].join("\n"))
  return script
}

function writeFailingCheck(dir: string): string {
  const script = path.join(dir, "check.mjs")
  writeFileSync(script, [
    'const [mode, marker] = process.argv.slice(2)',
    "process.stdout.write(`stdout ${marker}\\n`)",
    "process.stderr.write(`stderr ${marker}\\n`)",
    "process.exit(mode === 'fail' ? 1 : 0)",
    "",
  ].join("\n"))
  return script
}

function writeDefaultPlanFixture(project: string): void {
  writeFileSync(path.join(project, "stub.mjs"), [
    'import { appendFileSync, existsSync, readdirSync, writeFileSync } from "node:fs"',
    "const [id, rawMs] = process.argv.slice(2)",
    "const ms = Number(rawMs)",
    "writeFileSync(`${id}.started`, String(Date.now()))",
    "const gate = new Int32Array(new SharedArrayBuffer(4))",
    "const deadline = Date.now() + 10_000",
    "while (Date.now() < deadline) {",
    '  const active = readdirSync(".").filter((name) => name.endsWith(".started") && !existsSync(name.replace(/\\.started$/, ".done"))).length',
    "  if (active >= 2) break",
    "  Atomics.wait(gate, 0, 0, 10)",
    "}",
    "const end = Date.now() + ms",
    "while (Date.now() < end) {}",
    "writeFileSync(`${id}.done`, String(Date.now()))",
    "appendFileSync(\"runs.log\", `${id}\\n`)",
    "process.stdout.write(`output of ${id}\\n`)",
    "",
  ].join("\n"))
  writeFileSync(path.join(project, "package.json"), JSON.stringify({
    name: "dev-rover-orchestrator-fixture",
    private: true,
    type: "module",
    scripts: {
      typecheck: "node stub.mjs typecheck 500",
      lint: "node stub.mjs lint 500",
      "test:web": "node stub.mjs test-web 500",
      "test:e2e:web": "node stub.mjs test-e2e-web 500",
    },
  }))
  mkdirSync(path.join(project, "scripts"), { recursive: true })
  writeFileSync(path.join(project, "scripts", "test-shard.ts"), [
    'import { appendFileSync, writeFileSync } from "node:fs"',
    "const id = `test-${process.argv[2]}`",
    "const ms = 500",
    "writeFileSync(`${id}.started`, String(Date.now()))",
    "const end = Date.now() + ms",
    "while (Date.now() < end) {}",
    "writeFileSync(`${id}.done`, String(Date.now()))",
    "appendFileSync(\"runs.log\", `${id}\\n`)",
    "process.stdout.write(`output of ${id}\\n`)",
    "",
  ].join("\n"))
}

interface CliRun {
  status: number | null
  stdout: string
  stderr: string
}

function runCli(cwd: string, plan: readonly CheckDefinition[], extraArgs: string[] = []): CliRun {
  const dir = tempDir("dev-rover-check-plan-")
  const planFile = path.join(dir, "plan.json")
  writeFileSync(planFile, JSON.stringify(plan))
  const result = spawnSync(process.execPath, [ORCHESTRATOR, "--plan", planFile, ...extraArgs], {
    cwd,
    env: cleanEnv(),
    encoding: "utf8",
    timeout: 120_000,
  })
  return { status: result.status, stdout: result.stdout ?? "", stderr: result.stderr ?? "" }
}

function keptLogDir(stdout: string): string {
  const match = /check logs: kept for diagnosis at (.+)$/m.exec(stdout)
  assert.ok(match, `no kept log dir in output:\n${stdout}`)
  return match[1]!.trim()
}

test("default concurrency is bounded by the available CPUs", () => {
  assert.equal(defaultConcurrency(1), 1)
  assert.equal(defaultConcurrency(2), 2)
  assert.equal(defaultConcurrency(32), 4)
})

test("runs every check command exactly once with bounded parallelism and reports durations", async () => {
  const dir = tempDir("dev-rover-check-concurrency-")
  const worker = writeWorker(dir)
  const checks: CheckDefinition[] = ["one", "two", "three", "four"].map((id) => ({
    id,
    run: command(worker, id, dir, "300"),
  }))
  const summary = await runChecks(checks, { root: dir, concurrency: 2, tempRoot: dir, env: cleanEnv() })
  assert.equal(summary.ok, true, `failed: ${summary.failed.join(", ")}`)
  assert.deepEqual(summary.results.map((result) => result.id), ["one", "two", "three", "four"])
  assert.ok(summary.results.every((result) => result.status === "passed" && result.durationMs >= 250))
  assert.deepEqual(readFileSync(path.join(dir, "runs.log"), "utf8").trim().split("\n").sort((left, right) => left.localeCompare(right)), ["four", "one", "three", "two"])

  const events = checks
    .flatMap((check) => [
      { at: Number(readFileSync(path.join(dir, `${check.id}.started`), "utf8")), delta: 1 },
      { at: Number(readFileSync(path.join(dir, `${check.id}.done`), "utf8")), delta: -1 },
    ])
    .sort((left, right) => left.at - right.at)
  let active = 0
  let maxActive = 0
  for (const event of events) {
    active += event.delta
    maxActive = Math.max(maxActive, active)
  }
  assert.equal(maxActive, 2, "two checks ran at once and never more than the concurrency bound")
  assert.equal(summary.logsRemoved, true)
})

test("green checks remove the run log directory and red checks keep one log per check", async () => {
  const dir = tempDir("dev-rover-check-logs-")
  const check = writeFailingCheck(dir)
  const green = await runChecks([
    { id: "unit", run: command(check, "pass", "green-unit") },
    { id: "lint", run: command(check, "pass", "green-lint") },
  ], { root: dir, concurrency: 2, tempRoot: dir, env: cleanEnv() })
  assert.equal(green.ok, true)
  assert.equal(green.logsRemoved, true)
  assert.equal(existsSync(green.logDir), false, "the log directory is removed on green")
  assert.deepEqual(green.results.map((result) => path.basename(result.logFile)), ["unit.log", "lint.log"])

  const red = await runChecks([
    { id: "unit", run: command(check, "pass", "red-unit") },
    { id: "lint", run: command(check, "fail", "red-lint") },
  ], { root: dir, concurrency: 2, tempRoot: dir, env: cleanEnv() })
  try {
    assert.equal(red.ok, false)
    assert.equal(red.logsRemoved, false)
    assert.deepEqual(red.failed, ["lint"])
    assert.equal(existsSync(red.logDir), true, "the log directory is retained on red")
    assert.equal(new Set(red.results.map((result) => result.logFile)).size, 2, "one distinct log file per check")
    const unitLog = readFileSync(path.join(red.logDir, "unit.log"), "utf8")
    const lintLog = readFileSync(path.join(red.logDir, "lint.log"), "utf8")
    assert.match(unitLog, /stdout red-unit/)
    assert.doesNotMatch(unitLog, /red-lint/)
    assert.match(lintLog, /stdout red-lint/)
    assert.match(lintLog, /stderr red-lint/)
    assert.match(formatSummary(red), /1 of 2 checks failed: lint/)
  } finally {
    rmSync(red.logDir, { recursive: true, force: true })
  }
})

test("the CLI runs checks once, prints per-check paths and durations, and exits non-zero on a failing child", () => {
  const project = gitFixture("orchestrator-cli").project
  const dir = tempDir("dev-rover-check-cli-")
  const check = writeFailingCheck(dir)
  const green = runCli(project, [
    { id: "alpha", run: command(check, "pass", "alpha") },
    { id: "beta", run: command(check, "pass", "beta") },
  ], ["--concurrency", "2"])
  assert.equal(green.status, 0, green.stdout + green.stderr)
  assert.match(green.stdout, /PASS\s+alpha\s+[\d.]+s\s+log: .*alpha\.log/)
  assert.match(green.stdout, /PASS\s+beta\s+[\d.]+s\s+log: .*beta\.log/)
  assert.match(green.stdout, /all 2 checks passed/)
  assert.match(green.stdout, /total: [\d.]+s/)
  const greenDir = /check logs: removed on green \((.+)\)/.exec(green.stdout)?.[1]
  assert.ok(greenDir)
  assert.equal(existsSync(greenDir), false)

  const red = runCli(project, [
    { id: "alpha", run: command(check, "pass", "alpha") },
    { id: "broken", run: command(check, "fail", "broken") },
  ], ["--concurrency=2"])
  assert.notEqual(red.status, 0)
  assert.match(red.stdout, /FAIL\s+broken\s+[\d.]+s, exit 1\s+log: .*broken\.log/)
  assert.match(red.stdout, /1 of 2 checks failed: broken/)
  assert.match(red.stdout, /total: [\d.]+s/)
  const retained = keptLogDir(red.stdout)
  assert.match(path.basename(retained), /^dev-rover-\d+-checks-/)
  assert.equal(existsSync(retained), true)
  assert.equal(existsSync(path.join(retained, "alpha.log")), true)
  assert.equal(existsSync(path.join(retained, "broken.log")), true)
  assert.match(readFileSync(path.join(retained, "broken.log"), "utf8"), /stderr broken/)

  // The retained run directory carries the orchestrator's pid, so once that process is gone the
  // existing reaper removes it without waiting a day.
  cleanStale()
  assert.equal(existsSync(retained), false, "npm run test:clean reaps a retained run directory")
})

test("the CLI without --plan runs every declared repository check once with bounded overlap", () => {
  const project = gitFixture("orchestrator-default-plan").project
  writeDefaultPlanFixture(project)
  const result = spawnSync(process.execPath, [ORCHESTRATOR, "--concurrency", "2"], {
    cwd: project,
    env: cleanEnv(),
    encoding: "utf8",
    timeout: 120_000,
  })
  const stdout = result.stdout ?? ""
  assert.equal(result.status, 0, stdout + (result.stderr ?? ""))
  const expected = REPOSITORY_CHECKS.map((check) => check.id)
  const runs = readFileSync(path.join(project, "runs.log"), "utf8").trim().split(/\r?\n/)
  assert.equal(runs.length, expected.length, `unexpected command runs: ${runs.join(", ")}`)
  for (const id of expected) {
    assert.equal(runs.filter((run) => run === id).length, 1, `${id} ran exactly once`)
    assert.match(stdout, new RegExp(`PASS\\s+${id}\\b`))
  }
  const events = expected
    .flatMap((id) => [
      { at: Number(readFileSync(path.join(project, `${id}.started`), "utf8")), delta: 1 },
      { at: Number(readFileSync(path.join(project, `${id}.done`), "utf8")), delta: -1 },
    ])
    .sort((left, right) => left.at - right.at)
  let active = 0
  let maxActive = 0
  for (const event of events) {
    active += event.delta
    maxActive = Math.max(maxActive, active)
  }
  assert.equal(maxActive, 2, "checks overlap within the requested concurrency bound")
})

test("the CLI refuses an external suite lock and a dirty dev-rover worktree", () => {
  const project = gitFixture("orchestrator-guard").project
  const dir = tempDir("dev-rover-check-guard-")
  const check = writeFailingCheck(dir)
  const plan: CheckDefinition[] = [{ id: "ok", run: command(check, "pass", "ok") }]

  const lock = acquireSuiteLock({ root: project })
  assert.equal(lock.ok, true)
  try {
    const refused = runCli(project, plan)
    assert.equal(refused.status, 2)
    assert.match(refused.stderr, /checks refused: another suite is running in this checkout/)
  } finally {
    if (lock.ok) lock.release()
  }

  const linked = path.join(path.dirname(project), "run-dirty-orchestrator")
  git(project, "worktree", "add", "--quiet", "-b", "dev-rover/dirty-orchestrator-check", linked)
  writeFileSync(path.join(linked, "uncommitted.txt"), "the run is editing this file\n")
  const dirty = runCli(project, plan)
  assert.equal(dirty.status, 2)
  assert.match(dirty.stderr, /checks refused: the run worktree .* has uncommitted changes: a dev-rover run is working there/)
})

test("an orchestrator lets its child shards run concurrently in the same checkout", () => {
  const project = gitFixture("orchestrator-shards").project
  writeFileSync(path.join(project, "fixture.test.ts"), [
    'import assert from "node:assert/strict"',
    'import { test } from "node:test"',
    'test("shard fixture passes", () => assert.equal(1, 1))',
    "",
  ].join("\n"))
  const shard = command(TEST_SUITE, "--reporter=tap", "fixture.test.ts")
  const run = runCli(project, [
    { id: "shard-a", run: shard },
    { id: "shard-b", run: shard },
  ], ["--concurrency", "2"])
  assert.equal(run.status, 0, run.stdout + run.stderr)
  assert.match(run.stdout, /PASS\s+shard-a/)
  assert.match(run.stdout, /PASS\s+shard-b/)
  assert.match(run.stdout, /all 2 checks passed/)
})

function writeLingeringCheck(dir: string): string {
  const script = path.join(dir, "lingering-check.mjs")
  writeFileSync(script, [
    'import { spawn } from "node:child_process"',
    'import { writeFileSync } from "node:fs"',
    "const [marker, delay, mode, started] = process.argv.slice(2)",
    "if (mode === 'linger') {",
    "  setTimeout(() => writeFileSync(marker, 'survived'), Number(delay))",
    "  setTimeout(() => {}, 60_000)",
    "} else {",
    "  spawn(process.execPath, [process.argv[1], marker, delay, 'linger'], { stdio: 'ignore' })",
    "  if (started) writeFileSync(started, 'started')",
    "  if (mode === 'stay') setTimeout(() => {}, 60_000)",
    "}",
    "",
  ].join("\n"))
  return script
}

function wait(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

test("a timed-out check kills its whole unit and leaves no surviving marker", async () => {
  const dir = tempDir("dev-rover-orchestrator-timeout-")
  const script = writeLingeringCheck(dir)
  const marker = path.join(dir, "survivor.marker")
  const summary = await runChecks([
    { id: "slow", run: command(script, marker, "1200", "stay"), timeoutMs: 700 },
  ], { root: dir, tempRoot: dir, env: cleanEnv() })
  try {
    assert.equal(summary.results[0]!.status, "timed-out")
    assert.equal(summary.ok, false)
    await wait(1800)
    assert.equal(existsSync(marker), false)
  } finally {
    rmSync(summary.logDir, { recursive: true, force: true })
  }
})

test("a check leaving residual descendants passes only after its unit is cleaned", async () => {
  const dir = tempDir("dev-rover-orchestrator-residual-")
  const script = writeLingeringCheck(dir)
  const marker = path.join(dir, "survivor.marker")
  const summary = await runChecks([
    { id: "leaky", run: command(script, marker, "1200", "exit") },
  ], { root: dir, tempRoot: dir, env: cleanEnv() })
  assert.equal(summary.results[0]!.status, "passed")
  assert.equal(summary.ok, true)
  await wait(1800)
  assert.equal(existsSync(marker), false)
})

test("a check whose cleanup cannot be confirmed fails and its log carries the diagnostic", async () => {
  const dir = tempDir("dev-rover-orchestrator-cleanup-")
  const check = writeFailingCheck(dir)
  const summary = await runChecks([
    { id: "ok", run: command(check, "pass", "cleanup-ok") },
  ], { root: dir, tempRoot: dir, env: { ...cleanEnv(), DEV_ROVER_CONTAINMENT_TEST_CLEANUP_FAILURE: "1" } })
  try {
    assert.equal(summary.ok, false)
    assert.deepEqual(summary.failed, ["ok"])
    assert.equal(summary.results[0]!.status, "failed")
    assert.match(readFileSync(summary.results[0]!.logFile, "utf8"), /original exit code 0/)
  } finally {
    rmSync(summary.logDir, { recursive: true, force: true })
  }
})

test("killing the orchestrator hard terminates its active check unit and descendants", async () => {
  const project = gitFixture("orchestrator-owner-death").project
  const dir = tempDir("dev-rover-orchestrator-owner-")
  const script = writeLingeringCheck(dir)
  const marker = path.join(dir, "survivor.marker")
  const started = path.join(dir, "started.marker")
  const planFile = path.join(dir, "plan.json")
  writeFileSync(planFile, JSON.stringify([{ id: "slow", run: command(script, marker, "1500", "stay", started) }]))
  const child = spawn(process.execPath, [ORCHESTRATOR, "--plan", planFile], {
    cwd: project,
    env: cleanEnv(),
    stdio: "ignore",
    windowsHide: true,
  })
  try {
    const deadline = Date.now() + 20_000
    while (!existsSync(started) && Date.now() < deadline) await wait(50)
    assert.equal(existsSync(started), true, "the check started before the orchestrator was killed")
    child.kill("SIGKILL")
    await new Promise<void>((resolve) => child.once("exit", () => resolve()))
    await wait(2200)
    assert.equal(existsSync(marker), false, "the check descendant did not survive the orchestrator's death")
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL")
  }
})
