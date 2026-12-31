import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { describe, test } from "node:test"
import { criticalPathOf, defaultConcurrency, formatSummary, REPOSITORY_CHECKS, runChecks, shardConcurrencyFor, type CheckDefinition, type CheckResult } from "../../scripts/check-orchestrator.ts"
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

function jitlessCommand(script: string, ...args: string[]): string {
  return [quote(process.execPath), "--jitless", quote(script), ...args.map(quote)].join(" ")
}

function cleanEnv(overrides: Record<string, string> = {}): NodeJS.ProcessEnv {
  const env = { ...process.env }
  for (const key of [
    "DEV_ROVER_SUITE_TOKEN",
    "DEV_ROVER_COVERAGE",
    "DEV_ROVER_COVERAGE_FILE",
    "DEV_ROVER_TESTS_ALLOW_RUN",
    "DEV_ROVER_SLOT_TOKEN",
    "DEV_ROVER_SLOT_BUDGET",
    "DEV_ROVER_SLOTS",
    "DEV_ROVER_CHECK_SLOTS",
    "DEV_ROVER_SLOT_DIR",
    "DEV_ROVER_SLOT_ROOT",
    "DEV_ROVER_CACHE_DIR",
  ]) delete env[key]
  for (const key of Object.keys(env)) if (key.startsWith("NODE_TEST_") || key.startsWith("NODE_CHANNEL_")) delete env[key]
  // Each orchestrator test gets its own slot pool and green-result cache so it never contends with
  // the real machine pool, a parent test-suite slot or another test running concurrently.
  return {
    ...env,
    DEV_ROVER_SLOT_DIR: tempDir("dev-rover-orchestrator-slots-"),
    DEV_ROVER_SLOT_BUDGET: "16",
    DEV_ROVER_CACHE_DIR: tempDir("dev-rover-orchestrator-cache-"),
    ...overrides,
  }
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
    "Atomics.wait(gate, 0, 0, Number(ms))",
    "writeFileSync(`${out}/${id}.done`, String(Date.now()))",
    "appendFileSync(`${out}/runs.log`, `${id}\\n`)",
    "process.stdout.write(`output of ${id}\\n`)",
    "",
  ].join("\n"))
  return script
}

function checkCommand(mode: "pass" | "fail", marker: string): string {
  if (process.platform === "win32") {
    return `echo stdout ${marker} & echo stderr ${marker} 1>&2${mode === "fail" ? " & exit /b 1" : ""}`
  }
  return `echo stdout ${marker}; echo stderr ${marker} >&2${mode === "fail" ? "; exit 1" : ""}`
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
    // The last of the seven checks has no partner to wait for.
    '  if (readdirSync(".").filter((name) => name.endsWith(".done")).length >= 6) break',
    "  Atomics.wait(gate, 0, 0, 10)",
    "}",
    "Atomics.wait(gate, 0, 0, ms)",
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
      typecheck: "node stub.mjs typecheck 50",
      lint: "node stub.mjs lint 50",
      "test:web": "node stub.mjs test-web 50",
      "test:e2e:web": "node stub.mjs test-e2e-web 50",
    },
  }))
  mkdirSync(path.join(project, "scripts"), { recursive: true })
  writeFileSync(path.join(project, "scripts", "test-shard.ts"), [
    'import { appendFileSync, existsSync, readdirSync, writeFileSync } from "node:fs"',
    "const id = `test-${process.argv[2]}`",
    "writeFileSync(`${id}.started`, String(Date.now()))",
    "const gate = new Int32Array(new SharedArrayBuffer(4))",
    "const deadline = Date.now() + 10_000",
    "while (Date.now() < deadline) {",
    '  const active = readdirSync(".").filter((name) => name.endsWith(".started") && !existsSync(name.replace(/\\.started$/, ".done"))).length',
    "  if (active >= 2) break",
    '  if (readdirSync(".").filter((name) => name.endsWith(".done")).length >= 6) break',
    "  Atomics.wait(gate, 0, 0, 10)",
    "}",
    "Atomics.wait(gate, 0, 0, 50)",
    "writeFileSync(`${id}.done`, String(Date.now()))",
    "appendFileSync(\"runs.log\", `${id}\\n`)",
    "process.stdout.write(`output of ${id}\\n`)",
    "",
  ].join("\n"))
  // A tiny npm shim avoids spawning npm's CLI for each of the four npm-run checks while the
  // orchestrator still executes the exact `npm run ...` command lines.
  const stub = path.join(project, "stub.mjs")
  if (process.platform === "win32") {
    writeFileSync(path.join(project, "npm.cmd"), [
      "@echo off",
      "set \"id=%~2\"",
      "if \"%id%\"==\"test:web\" set \"id=test-web\"",
      "if \"%id%\"==\"test:e2e:web\" set \"id=test-e2e-web\"",
      `"${process.execPath}" --jitless "${stub}" "%id%" 50`,
      "",
    ].join("\r\n"))
  } else {
    const shim = path.join(project, "npm")
    writeFileSync(shim, [
      "#!/bin/sh",
      "id=\"$2\"",
      "[ \"$id\" = \"test:web\" ] && id=test-web",
      "[ \"$id\" = \"test:e2e:web\" ] && id=test-e2e-web",
      `exec "${process.execPath}" --jitless "${stub}" "$id" 50`,
      "",
    ].join("\n"))
    chmodSync(shim, 0o755)
  }
}

function withFixturePath(project: string, env: NodeJS.ProcessEnv = cleanEnv()): NodeJS.ProcessEnv {
  const key = Object.keys(env).find((name) => name.toLowerCase() === "path") ?? "PATH"
  const value = `${project}${path.delimiter}${env[key] ?? ""}`
  const result = { ...env, [key]: value }
  if (key !== "PATH") result.PATH = value
  if (key !== "Path") result.Path = value
  return result
}

interface CliRun {
  status: number | null
  stdout: string
  stderr: string
}

function runNode(cwd: string, args: string[], env: NodeJS.ProcessEnv = cleanEnv()): Promise<CliRun> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, args, { cwd, env, stdio: ["ignore", "pipe", "pipe"], windowsHide: true })
    let stdout = ""
    let stderr = ""
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => (stdout += chunk))
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => (stderr += chunk))
    const timer = setTimeout(() => {
      child.kill()
      resolve({ status: null, stdout, stderr })
    }, 120_000)
    timer.unref()
    child.on("close", (status) => {
      clearTimeout(timer)
      resolve({ status, stdout, stderr })
    })
  })
}

function runCli(cwd: string, plan: readonly CheckDefinition[], extraArgs: string[] = [], env: NodeJS.ProcessEnv = cleanEnv()): Promise<CliRun> {
  const dir = tempDir("dev-rover-check-plan-")
  const planFile = path.join(dir, "plan.json")
  writeFileSync(planFile, JSON.stringify(plan))
  return runNode(cwd, [ORCHESTRATOR, "--plan", planFile, ...extraArgs], env)
}

function keptLogDir(stdout: string): string {
  const match = /check logs: kept for diagnosis at (.+)$/m.exec(stdout)
  assert.ok(match, `no kept log dir in output:\n${stdout}`)
  return match[1]!.trim()
}

describe("check orchestrator", { concurrency: true }, () => {
test("default concurrency is bounded by the available CPUs", () => {
  assert.equal(defaultConcurrency(1), 1)
  assert.equal(defaultConcurrency(2), 2)
  assert.equal(defaultConcurrency(32), 4)
  assert.equal(shardConcurrencyFor(12, 4), 2, "shards split the cores across active checks and leave room for lint")
  assert.equal(shardConcurrencyFor(4, 4), 1)
  assert.equal(shardConcurrencyFor(16, 2), 4, "never above the shard cap")
})

test("orchestrator workers pass the derived shard concurrency unless the caller overrides it", async () => {
  const dir = tempDir("dev-rover-check-shard-concurrency-")
  const check = path.join(dir, "assert-env.mjs")
  writeFileSync(check, [
    'const actual = process.env.DEV_ROVER_TEST_CONCURRENCY',
    'if (!actual) process.exit(1)',
    'const expected = process.argv[2]',
    'if (expected && actual !== expected) process.exit(1)',
    "",
  ].join("\n"))
  const derived = await runChecks([{ id: "env", run: `${quote(process.execPath)} ${quote(check)}` }], { root: dir, concurrency: 2, tempRoot: dir, env: cleanEnv() })
  assert.equal(derived.ok, true, "the orchestrator gives its checks a derived shard concurrency")
  const overridden = await runChecks([{ id: "env", run: `${quote(process.execPath)} ${quote(check)} 2` }], {
    root: dir,
    concurrency: 2,
    tempRoot: dir,
    env: cleanEnv({ DEV_ROVER_TEST_CONCURRENCY: "2" }),
  })
  assert.equal(overridden.ok, true, "an explicit shard concurrency override reaches the checks")
})

test("runs every check command exactly once with bounded parallelism and reports durations", async () => {
  const dir = tempDir("dev-rover-check-concurrency-")
  const worker = writeWorker(dir)
  const checks: CheckDefinition[] = ["one", "two", "three", "four"].map((id) => ({
    id,
    run: jitlessCommand(worker, id, dir, "300"),
  }))
  const summary = await runChecks(checks, { root: dir, concurrency: 2, tempRoot: dir, env: cleanEnv() })
  assert.equal(summary.ok, true, `failed: ${summary.failed.join(", ")}`)
  assert.deepEqual(summary.results.map((result) => result.id), ["one", "two", "three", "four"])
  assert.ok(summary.results.every((result) => result.status === "passed" && result.durationMs >= 250))
  assert.ok(summary.results.every((result) => result.wallMs >= result.durationMs && result.queueMs >= 0))
  assert.ok(summary.criticalPath.taskIds.length >= 1 && summary.criticalPath.taskIds.length <= 4)
  assert.ok(summary.criticalPath.totalMs >= 450, `critical path ${summary.criticalPath.totalMs}ms covers the serialized work`)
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
  const green = await runChecks([
    { id: "unit", run: checkCommand("pass", "green-unit") },
    { id: "lint", run: checkCommand("pass", "green-lint") },
  ], { root: dir, concurrency: 2, tempRoot: dir, env: cleanEnv() })
  assert.equal(green.ok, true)
  assert.equal(green.logsRemoved, true)
  assert.equal(existsSync(green.logDir), false, "the log directory is removed on green")
  assert.deepEqual(green.results.map((result) => path.basename(result.logFile)), ["unit.log", "lint.log"])

  const red = await runChecks([
    { id: "unit", run: checkCommand("pass", "red-unit") },
    { id: "lint", run: checkCommand("fail", "red-lint") },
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

test("the CLI runs checks once, prints per-check paths and durations, and exits non-zero on a failing child", async () => {
  const project = gitFixture("orchestrator-cli").project
  // Keep the retained log directory under a private temp root: a concurrent suite's startup reaper
  // would otherwise reclaim a dead orchestrator's directory before this test inspects it.
  const tempRoot = tempDir("dev-rover-cli-temp-")
  const env = cleanEnv({
    TMPDIR: tempRoot,
    TEMP: tempRoot,
    TMP: tempRoot,
    DEV_ROVER_SLOT_DIR: path.join(tempRoot, "slots"),
    DEV_ROVER_CACHE_DIR: path.join(tempRoot, "cache"),
  })
  const reportFile = path.join(tempRoot, "report.json")
  const green = await runCli(project, [
    { id: "alpha", run: checkCommand("pass", "alpha") },
    { id: "beta", run: checkCommand("pass", "beta") },
  ], ["--concurrency", "2", "--report", reportFile], env)
  assert.equal(green.status, 0, green.stdout + green.stderr)
  assert.match(green.stdout, /PASS\s+alpha\s+[\d.]+s\s+log: .*alpha\.log/)
  assert.match(green.stdout, /PASS\s+beta\s+[\d.]+s\s+log: .*beta\.log/)
  assert.match(green.stdout, /all 2 checks passed/)
  assert.match(green.stdout, /total: [\d.]+s/)
  const greenDir = /check logs: removed on green \((.+)\)/.exec(green.stdout)?.[1]
  assert.ok(greenDir)
  assert.equal(existsSync(greenDir), false)
  const report = JSON.parse(readFileSync(reportFile, "utf8")) as {
    results: Array<{ id: string; wallMs: number; queueMs: number; durationMs: number; reused: boolean }>
    criticalPath: { taskIds: string[]; totalMs: number; queueMs: number }
    totalMs: number
  }
  assert.equal(report.results.length, 2)
  assert.ok(report.results.every((result) => result.wallMs >= result.durationMs && result.queueMs >= 0 && result.reused === false))
  assert.ok(report.criticalPath.taskIds.length >= 1 && report.criticalPath.totalMs >= 0)
  assert.ok(report.totalMs >= report.criticalPath.totalMs)

  const red = await runCli(project, [
    { id: "alpha", run: checkCommand("pass", "alpha") },
    { id: "broken", run: checkCommand("fail", "broken") },
  ], ["--concurrency=2"], env)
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
  cleanStale({ tempRoot })
  assert.equal(existsSync(retained), false, "npm run test:clean reaps a retained run directory")
})

test("the CLI without --plan runs every declared repository check once with bounded overlap", async () => {
  const project = gitFixture("orchestrator-default-plan").project
  writeDefaultPlanFixture(project)
  const result = await runNode(project, [ORCHESTRATOR, "--concurrency", "2"], withFixturePath(project))
  const stdout = result.stdout
  assert.equal(result.status, 0, stdout + result.stderr)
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

test("the CLI refuses an external suite lock and a dirty dev-rover worktree", async () => {
  const project = gitFixture("orchestrator-guard").project
  const plan: CheckDefinition[] = [{ id: "ok", run: checkCommand("pass", "ok") }]

  const lock = acquireSuiteLock({ root: project })
  assert.equal(lock.ok, true)
  try {
    const refused = await runCli(project, plan)
    assert.equal(refused.status, 2)
    assert.match(refused.stderr, /checks refused: another suite is running in this checkout/)
  } finally {
    if (lock.ok) lock.release()
  }

  const linked = path.join(path.dirname(project), "run-dirty-orchestrator")
  git(project, "worktree", "add", "--quiet", "-b", "dev-rover/dirty-orchestrator-check", linked)
  writeFileSync(path.join(linked, "uncommitted.txt"), "the run is editing this file\n")
  const dirty = await runCli(project, plan)
  assert.equal(dirty.status, 2)
  assert.match(dirty.stderr, /checks refused: the run worktree .* has uncommitted changes: a dev-rover run is working there/)
})

test("an orchestrator lets its child shards run concurrently in the same checkout", async () => {
  const project = gitFixture("orchestrator-shards").project
  writeFileSync(path.join(project, "fixture.test.ts"), [
    'import assert from "node:assert/strict"',
    'import { test } from "node:test"',
    'test("shard fixture passes", () => assert.equal(1, 1))',
    "",
  ].join("\n"))
  const shard = command(TEST_SUITE, "--reporter=tap", "fixture.test.ts")
  const run = await runCli(project, [
    { id: "shard-a", run: shard },
    { id: "shard-b", run: shard },
  ], ["--concurrency", "2"])
  assert.equal(run.status, 0, run.stdout + run.stderr)
  assert.match(run.stdout, /PASS\s+shard-a/)
  assert.match(run.stdout, /PASS\s+shard-b/)
  assert.match(run.stdout, /all 2 checks passed/)
})

function syntheticResult(overrides: Partial<CheckResult> & Pick<CheckResult, "id" | "queuedAt" | "startedAt" | "finishedAt">): CheckResult {
  return {
    run: overrides.id,
    status: "passed",
    exitCode: 0,
    signal: null,
    durationMs: overrides.finishedAt - overrides.startedAt,
    queueMs: overrides.startedAt - overrides.queuedAt,
    wallMs: overrides.finishedAt - overrides.queuedAt,
    logFile: "",
    reused: false,
    ...overrides,
  }
}

test("critical path follows the tasks that account for elapsed time, including a slot wait", () => {
  const sequential = criticalPathOf([
    syntheticResult({ id: "first", queuedAt: 1000, startedAt: 1000, finishedAt: 1400 }),
    syntheticResult({ id: "second", queuedAt: 1400, startedAt: 1400, finishedAt: 1900 }),
    syntheticResult({ id: "parallel", queuedAt: 1000, startedAt: 1000, finishedAt: 1150 }),
  ])
  assert.deepEqual(sequential.taskIds, ["first", "second"])
  assert.equal(sequential.totalMs, 900)

  const slotWait = criticalPathOf([
    syntheticResult({ id: "holder", queuedAt: 1000, startedAt: 1000, finishedAt: 1500 }),
    syntheticResult({ id: "waiter", queuedAt: 1000, startedAt: 1500, finishedAt: 1800 }),
  ])
  assert.deepEqual(slotWait.taskIds, ["holder", "waiter"])
  assert.equal(slotWait.totalMs, 800)
  assert.equal(slotWait.queueMs, 500)
})

test("slot wait time is reported separately from execution time", async () => {
  const dir = tempDir("dev-rover-orchestrator-queue-")
  const script = path.join(dir, "sleep.mjs")
  writeFileSync(script, "Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 120)\n")
  const summary = await runChecks([
    { id: "holder", run: command(script) },
    { id: "waiter", run: command(script) },
  ], { root: dir, concurrency: 2, tempRoot: dir, env: cleanEnv({ DEV_ROVER_SLOT_BUDGET: "1" }) })
  assert.equal(summary.ok, true, `failed: ${summary.failed.join(", ")}`)
  assert.ok(summary.results.some((result) => result.queueMs >= 80), "one check waited for the single machine slot")
  assert.ok(summary.results.every((result) => result.wallMs >= result.durationMs))
  assert.ok(summary.criticalPath.queueMs >= 80)
  assert.ok(summary.criticalPath.totalMs >= 200)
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
    `  spawn(process.execPath, [process.argv[1], marker, delay, 'linger'], { stdio: 'ignore', detached: ${JSON.stringify(process.platform === "win32")} }).unref()`,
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
    { id: "slow", run: command(script, marker, "4000", "stay"), timeoutMs: 700 },
  ], { root: dir, tempRoot: dir, env: cleanEnv() })
  try {
    assert.equal(summary.results[0]!.status, "timed-out")
    assert.equal(summary.ok, false)
    await wait(4000)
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
    { id: "leaky", run: command(script, marker, "3000", "exit") },
  ], { root: dir, tempRoot: dir, env: cleanEnv() })
  assert.equal(summary.results[0]!.status, "passed")
  assert.equal(summary.ok, true)
  await wait(3200)
  assert.equal(existsSync(marker), false)
})

test("a check whose cleanup cannot be confirmed fails and its log carries the diagnostic", async () => {
  const dir = tempDir("dev-rover-orchestrator-cleanup-")
  const summary = await runChecks([
    { id: "ok", run: checkCommand("pass", "cleanup-ok") },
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
  writeFileSync(planFile, JSON.stringify([{ id: "slow", run: command(script, marker, "5000", "stay", started) }]))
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
    await wait(5500)
    assert.equal(existsSync(marker), false, "the check descendant did not survive the orchestrator's death")
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL")
  }
})
})
