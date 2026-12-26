import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { test } from "node:test"
import { SLOT_BUDGET_ENV, SLOT_DIR_ENV } from "../../scripts/slot-pool.ts"
import { tempDir } from "../support/temp.ts"
import { gitFixture } from "../support/git.ts"

const ORCHESTRATOR = fileURLToPath(new URL("../../scripts/check-orchestrator.ts", import.meta.url))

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

function runAsync(cwd: string, args: string[], env: NodeJS.ProcessEnv): Promise<AsyncRun> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, args, { cwd, env, stdio: ["ignore", "pipe", "pipe"], windowsHide: true })
    let stdout = ""
    let stderr = ""
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => (stdout += chunk))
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
