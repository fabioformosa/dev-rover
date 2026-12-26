import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { test } from "node:test"
import { acquireSlotSync, SLOT_BUDGET_ENV, SLOT_DIR_ENV } from "../../scripts/slot-pool.ts"
import { runChecks } from "../../scripts/check-orchestrator.ts"
import { tempDir } from "../support/temp.ts"
import { gitFixture } from "../support/git.ts"

const ORCHESTRATOR = fileURLToPath(new URL("../../scripts/check-orchestrator.ts", import.meta.url))
const TEST_SUITE = fileURLToPath(new URL("../../scripts/test-suite.ts", import.meta.url))
const CHECK_FACET = fileURLToPath(new URL("../../scripts/check-facet.ts", import.meta.url))
const SLOT_POOL_URL = new URL("../../scripts/slot-pool.ts", import.meta.url).href

function quote(value: string): string {
  return `"${value.replaceAll('"', '\\"')}"`
}

function cleanEnv(overrides: Record<string, string> = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env }
  for (const key of ["DEV_ROVER_SUITE_TOKEN", "DEV_ROVER_TESTS_ALLOW_RUN", "DEV_ROVER_SLOT_TOKEN", "DEV_ROVER_SLOT_BUDGET", "DEV_ROVER_SLOT_DIR", "DEV_ROVER_CACHE_DIR"]) delete env[key]
  for (const key of Object.keys(env)) if (key.startsWith("NODE_TEST_") || key.startsWith("NODE_CHANNEL_")) delete env[key]
  return { ...env, ...overrides }
}

interface AsyncRun {
  status: number | null
  stdout: string
  stderr: string
}

function runAsync(cwd: string, args: string[], env: NodeJS.ProcessEnv, onStdout?: (stdout: string) => void): Promise<AsyncRun> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, args, { cwd, env, stdio: ["ignore", "pipe", "pipe"], windowsHide: true })
    let stdout = ""
    let stderr = ""
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
      stdout += chunk
      onStdout?.(stdout)
    })
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => (stderr += chunk))
    child.on("close", (status) => resolve({ status, stdout, stderr }))
  })
}

test("concurrent orchestrator runs share one machine slot budget and wait instead of failing", async () => {
  const slots = tempDir("dev-rover-slot-machine-")
  const shared = tempDir("dev-rover-slot-shared-")
  const worker = path.join(shared, "worker.mjs")
  writeFileSync(worker, [
    'import { appendFileSync, writeFileSync } from "node:fs"',
    "const [id, out, ms] = process.argv.slice(2)",
    "writeFileSync(`${out}/${id}.started`, String(Date.now()))",
    "const end = Date.now() + Number(ms)",
    "while (Date.now() < end) {}",
    "writeFileSync(`${out}/${id}.done`, String(Date.now()))",
    'appendFileSync(`${out}/runs.log`, `${id}\\n`)',
    "",
  ].join("\n"))
  const check = `"${process.execPath.replaceAll('"', '\\"')}" "${worker.replaceAll('"', '\\"')}"`
  const projects: Array<{ project: string; plan: string }> = []
  const ids = ["first", "second"]
  for (const id of ids) {
    const project = gitFixture(`slot-${id}`).project
    const out = path.join(shared, id)
    mkdirSync(out, { recursive: true })
    const projectPlan = path.join(shared, `${id}.json`)
    writeFileSync(projectPlan, JSON.stringify([{ id: "fixture", run: `${check} ${id} ${out} 300` }]))
    projects.push({ project, plan: projectPlan })
  }
  const envFor = () => cleanEnv({
    [SLOT_DIR_ENV]: slots,
    [SLOT_BUDGET_ENV]: "1",
    DEV_ROVER_CACHE_DIR: tempDir("dev-rover-slot-cache-"),
    DEV_ROVER_SLOT_TOKEN: "",
  })
  const run = (index: number) => runAsync(projects[index]!.project, [ORCHESTRATOR, "--plan", projects[index]!.plan, "--concurrency", "1"], envFor())
  const [first, second] = await Promise.all([run(0), run(1)])
  assert.equal(first.status, 0, first.stdout + first.stderr)
  assert.equal(second.status, 0, second.stdout + second.stderr)
  assert.match(`${first.stdout}\n${second.stdout}`, /waiting for a check slot/)
  assert.equal(readdirSync(slots).filter((name) => name.endsWith(".json")).length, 0, "both runs released their slots")

  const events = ids
    .flatMap((id) => {
      const out = path.join(shared, id)
      return [
        { at: Number(readFileSync(path.join(out, `${id}.started`), "utf8")), delta: 1 },
        { at: Number(readFileSync(path.join(out, `${id}.done`), "utf8")), delta: -1 },
      ]
    })
    .sort((left, right) => left.at - right.at)
  let active = 0
  let maxActive = 0
  for (const event of events) {
    active += event.delta
    maxActive = Math.max(maxActive, active)
  }
  assert.equal(maxActive, 1, "active checks never exceed the configured slot budget")
})

test("direct test-suite and check-facet runs wait for a machine slot instead of breaking the budget", async () => {
  const slots = tempDir("dev-rover-slot-direct-")
  const shared = tempDir("dev-rover-slot-direct-shared-")
  const holder = path.join(shared, "holder.mjs")
  const releaseFile = path.join(shared, "holder.release")
  writeFileSync(holder, [
    `import { acquireSlot } from ${JSON.stringify(SLOT_POOL_URL)}`,
    'import { existsSync, writeFileSync } from "node:fs"',
    "const slot = await acquireSlot({ root: process.cwd(), checkId: 'holder', env: process.env })",
    `writeFileSync(${JSON.stringify(path.join(shared, "holder.started"))}, String(Date.now()))`,
    "const deadline = Date.now() + 30_000",
    `while (Date.now() < deadline && !existsSync(${JSON.stringify(releaseFile)})) await new Promise((resolve) => setTimeout(resolve, 10))`,
    `writeFileSync(${JSON.stringify(path.join(shared, "holder.done"))}, String(Date.now()))`,
    "slot.release()",
    "process.exit(0)",
    "",
  ].join("\n"))

  const suiteFixture = gitFixture("slot-direct-suite").project
  mkdirSync(path.join(suiteFixture, "test"), { recursive: true })
  writeFileSync(path.join(suiteFixture, "test", "fixture.test.ts"), [
    'import assert from "node:assert/strict"',
    'import { writeFileSync } from "node:fs"',
    'import { test } from "node:test"',
    'test("slow fixture", () => {',
    `  writeFileSync(${JSON.stringify(path.join(shared, "suite.started"))}, String(Date.now()))`,
    "  const end = Date.now() + 200",
    "  while (Date.now() < end) {}",
    `  writeFileSync(${JSON.stringify(path.join(shared, "suite.done"))}, String(Date.now()))`,
    "  assert.equal(1, 1)",
    "})",
    "",
  ].join("\n"))

  const facetFixture = gitFixture("slot-direct-facet").project
  writeFileSync(path.join(facetFixture, ".gitignore"), "node_modules/\n")
  mkdirSync(path.join(facetFixture, "node_modules", "typescript", "bin"), { recursive: true })
  writeFileSync(path.join(facetFixture, "node_modules", "typescript", "bin", "tsc"), [
    'import { writeFileSync } from "node:fs"',
    `writeFileSync(${JSON.stringify(path.join(shared, "facet.started"))}, String(Date.now()))`,
    "const end = Date.now() + 200",
    "while (Date.now() < end) {}",
    `writeFileSync(${JSON.stringify(path.join(shared, "facet.done"))}, String(Date.now()))`,
    "",
  ].join("\n"))

  const env = cleanEnv({
    [SLOT_DIR_ENV]: slots,
    [SLOT_BUDGET_ENV]: "1",
    DEV_ROVER_CACHE_DIR: tempDir("dev-rover-slot-direct-cache-"),
  })
  const holderRun = runAsync(shared, [holder], env)
  const deadline = Date.now() + 10_000
  while (!existsSync(path.join(shared, "holder.started"))) {
    if (Date.now() > deadline) throw new Error("holder did not start")
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
  let released = false
  const releaseHolder = (): void => {
    if (released) return
    released = true
    writeFileSync(releaseFile, String(Date.now()))
  }
  const releaseWhenWaiting = (stdout: string): void => {
    if (stdout.includes("waiting for a check slot")) releaseHolder()
  }
  const fallbackRelease = setTimeout(releaseHolder, 25_000)
  const [holderResult, suiteResult, facetResult] = await Promise.all([
    holderRun,
    runAsync(suiteFixture, [TEST_SUITE, "--force", "--reporter=tap", "test/fixture.test.ts"], env, releaseWhenWaiting),
    runAsync(facetFixture, [CHECK_FACET, "typecheck"], env, releaseWhenWaiting),
  ]).finally(() => {
    clearTimeout(fallbackRelease)
    releaseHolder()
  })
  assert.equal(holderResult.status, 0, holderResult.stdout + holderResult.stderr)
  assert.equal(suiteResult.status, 0, suiteResult.stdout + suiteResult.stderr)
  assert.equal(facetResult.status, 0, facetResult.stdout + facetResult.stderr)
  assert.match(`${suiteResult.stdout}\n${facetResult.stdout}`, /waiting for a check slot/, "a waiting direct script prints a status line")
  assert.equal(readdirSync(slots).filter((name) => name.endsWith(".json")).length, 0, "all direct runs released their slots")

  const ids = ["holder", "suite", "facet"]
  const events = ids
    .flatMap((id) => [
      { at: Number(readFileSync(path.join(shared, `${id}.started`), "utf8")), delta: 1 },
      { at: Number(readFileSync(path.join(shared, `${id}.done`), "utf8")), delta: -1 },
    ])
    .sort((left, right) => left.at - right.at)
  let active = 0
  let maxActive = 0
  for (const event of events) {
    active += event.delta
    maxActive = Math.max(maxActive, active)
  }
  assert.equal(maxActive, 1, "active direct checks never exceed the configured slot budget")
})

test("an orchestrator worker takes its own slot even when its parent has a live token", async () => {
  const slots = tempDir("dev-rover-slot-nested-")
  const project = gitFixture("slot-nested-token").project
  const shared = tempDir("dev-rover-slot-nested-shared-")
  const worker = path.join(shared, "worker.mjs")
  const startedFile = path.join(shared, "worker.started")
  writeFileSync(worker, [
    'import { writeFileSync } from "node:fs"',
    `writeFileSync(${JSON.stringify(startedFile)}, String(Date.now()))`,
    "const end = Date.now() + 30",
    "while (Date.now() < end) {}",
    "",
  ].join("\n"))
  const baseEnv = cleanEnv({
    [SLOT_DIR_ENV]: slots,
    [SLOT_BUDGET_ENV]: "1",
    DEV_ROVER_CACHE_DIR: tempDir("dev-rover-slot-nested-cache-"),
  })
  const parent = acquireSlotSync({ root: project, checkId: "parent", env: baseEnv, log: () => {}, pollMs: 10 })
  let releaseAt = 0
  let timer: NodeJS.Timeout | undefined = setTimeout(() => {
    releaseAt = Date.now()
    parent.release()
  }, 300)
  const lines: string[] = []
  try {
    const summary = await runChecks([{ id: "nested", run: `${quote(process.execPath)} ${quote(worker)}` }], {
      root: project,
      env: { ...baseEnv, DEV_ROVER_SLOT_TOKEN: parent.token },
      tempRoot: tempDir("dev-rover-slot-nested-check-"),
      concurrency: 1,
      write: (line) => lines.push(line),
    })
    assert.equal(summary.ok, true, `failed: ${summary.failed.join(", ")}`)
    assert.ok(lines.some((line) => /waiting for a check slot/.test(line)), `no waiting line in ${lines.join(" | ")}`)
    assert.ok(Number(readFileSync(startedFile, "utf8")) >= releaseAt - 5, "the worker did not inherit the parent's slot")
  } finally {
    if (timer) clearTimeout(timer)
    timer = undefined
    parent.release()
  }
})

test("a check whose timeout is shorter than its wait still completes green after the slot frees", async () => {
  const slots = tempDir("dev-rover-slot-timeout-")
  const project = gitFixture("slot-wait-timeout").project
  const shared = tempDir("dev-rover-slot-timeout-shared-")
  const worker = path.join(shared, "worker.mjs")
  const marker = path.join(shared, "ran")
  writeFileSync(worker, [
    'import { writeFileSync } from "node:fs"',
    `writeFileSync(${JSON.stringify(marker)}, String(Date.now()))`,
    "const end = Date.now() + 20",
    "while (Date.now() < end) {}",
    "",
  ].join("\n"))
  const env = cleanEnv({
    [SLOT_DIR_ENV]: slots,
    [SLOT_BUDGET_ENV]: "1",
    DEV_ROVER_CACHE_DIR: tempDir("dev-rover-slot-timeout-cache-"),
  })
  const parent = acquireSlotSync({ root: project, checkId: "parent", env, log: () => {}, pollMs: 10 })
  const timer = setTimeout(() => parent.release(), 2500)
  const lines: string[] = []
  try {
    const summary = await runChecks([{ id: "short-timeout", run: `${quote(process.execPath)} ${quote(worker)}`, timeoutMs: 1200 }], {
      root: project,
      env,
      tempRoot: tempDir("dev-rover-slot-timeout-check-"),
      concurrency: 1,
      write: (line) => lines.push(line),
    })
    assert.equal(summary.ok, true, `check should pass after waiting: ${lines.join(" | ")}`)
    assert.equal(summary.results[0]!.status, "passed")
    assert.ok(lines.some((line) => /waiting for a check slot/.test(line)))
    assert.equal(existsSync(marker), true)
  } finally {
    clearTimeout(timer)
    parent.release()
  }
})

test("a child process holding a slot releases it on exit", async () => {
  const slots = tempDir("dev-rover-slot-exit-")
  const root = tempDir("dev-rover-slot-exit-root-")
  const script = path.join(root, "hold.mjs")
  const slotPool = new URL("../../scripts/slot-pool.ts", import.meta.url).href
  writeFileSync(script, [
    `import { acquireSlot } from ${JSON.stringify(slotPool)}`,
    "const slot = await acquireSlot({ root: process.cwd(), checkId: 'exit', env: process.env })",
    'process.stdout.write("acquired\\n")',
    "setTimeout(() => { slot.release(); process.exit(0) }, 20)",
    "",
  ].join("\n"))
  const result = await runAsync(root, [script], cleanEnv({ [SLOT_DIR_ENV]: slots, [SLOT_BUDGET_ENV]: "1" }))
  assert.equal(result.status, 0, result.stdout + result.stderr)
  assert.match(result.stdout, /acquired/)
  assert.equal(slots.length > 0 && readdirSync(slots).filter((name) => name.startsWith("slot-")).length === 0, true)
})
