import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { describe, test } from "node:test"
import { tempDir } from "../support/temp.ts"

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..")
const read = (relative: string) => readFileSync(path.join(ROOT, relative), "utf8")

const FIXTURE_SUITE = `import { appendFileSync } from "node:fs"
const argv = process.argv.slice(2)
const tier = argv.some((arg) => arg.includes("test/plugin/")) ? "plugin" : argv.some((arg) => arg.includes("test/adapters/")) ? "contract" : "unit"
appendFileSync(process.env.DEV_ROVER_BUDGET_FIXTURE_LOG, JSON.stringify({ tier, argv }) + "\\n")
const counts = JSON.parse(process.env.DEV_ROVER_BUDGET_FIXTURE_COUNTS)
if (process.env.DEV_ROVER_BUDGET_FIXTURE_FAIL === tier) {
  process.stdout.write(\`# tests \${counts[tier]}\\nnot ok 1 - fixture failure\\n\`)
  process.exit(1)
}
process.stdout.write(\`# tests \${counts[tier]}\\n# pass \${counts[tier]}\\n\`)
`

function cleanEnv(overrides: Record<string, string> = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env }
  for (const key of [
    "DEV_ROVER_SUITE_TOKEN",
    "DEV_ROVER_TESTS_ALLOW_RUN",
    "DEV_ROVER_SLOT_TOKEN",
    "DEV_ROVER_SLOT_BUDGET",
    "DEV_ROVER_SLOT_DIR",
    "DEV_ROVER_CACHE_DIR",
    "DEV_ROVER_FACET",
    "DEV_ROVER_COVERAGE",
    "DEV_ROVER_BUDGET_UNIT",
    "DEV_ROVER_BUDGET_CONTRACT",
    "DEV_ROVER_BUDGET_PLUGIN",
    "DEV_ROVER_BUDGET_FIXTURE_LOG",
    "DEV_ROVER_BUDGET_FIXTURE_COUNTS",
    "DEV_ROVER_BUDGET_FIXTURE_FAIL",
  ]) delete env[key]
  for (const key of Object.keys(env)) if (key.startsWith("NODE_TEST_") || key.startsWith("NODE_CHANNEL_")) delete env[key]
  return { ...env, ...overrides }
}

interface FixtureRun {
  status: number | null
  stdout: string
  stderr: string
  invocations: { tier: string; argv: string[] }[]
}

function runBudgetGate(options: { counts?: Record<string, number>; failTier?: string; env?: Record<string, string> } = {}): Promise<FixtureRun> {
  const fixture = tempDir("dev-rover-budget-fixture-")
  mkdirSync(path.join(fixture, "scripts"), { recursive: true })
  writeFileSync(path.join(fixture, "scripts", "test-suite.ts"), FIXTURE_SUITE)
  const log = path.join(fixture, "invocations.log")
  const env = cleanEnv({
    DEV_ROVER_BUDGET_FIXTURE_LOG: log,
    DEV_ROVER_BUDGET_FIXTURE_COUNTS: JSON.stringify(options.counts ?? { unit: 50, contract: 10, plugin: 10 }),
    ...(options.failTier ? { DEV_ROVER_BUDGET_FIXTURE_FAIL: options.failTier } : {}),
    ...options.env,
  })
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [path.join(ROOT, "scripts", "test-budget.ts")], { cwd: fixture, env, stdio: ["ignore", "pipe", "pipe"], windowsHide: true })
    let stdout = ""
    let stderr = ""
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => (stdout += chunk))
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => (stderr += chunk))
    child.on("close", (status) => {
      const invocations = existsSync(log)
        ? readFileSync(log, "utf8")
            .trim()
            .split("\n")
            .filter(Boolean)
            .map((line) => JSON.parse(line) as { tier: string; argv: string[] })
        : []
      resolve({ status, stdout, stderr, invocations })
    })
  })
}

describe("test budget gate", { concurrency: true }, () => {
test("the test-budget gate thresholds and package script stay unchanged", () => {
  const pkg = JSON.parse(read("package.json")) as { scripts: Record<string, string> }
  assert.equal(pkg.scripts["test:budget"], "node scripts/test-budget.ts")
  const budget = read("scripts/test-budget.ts")
  assert.match(budget, /name: "unit"[\s\S]*?wall: Number\(process\.env\.DEV_ROVER_BUDGET_UNIT \?\? 30_000\)[\s\S]*?share: 0\.4/)
  assert.match(budget, /name: "contract"[\s\S]*?wall: Number\(process\.env\.DEV_ROVER_BUDGET_CONTRACT \?\? 150_000\)/)
  assert.match(budget, /name: "plugin"[\s\S]*?wall: Number\(process\.env\.DEV_ROVER_BUDGET_PLUGIN \?\? 600_000\)/)
  assert.match(budget, /if \(unit\.wall > unit\.budget\)/)
  assert.match(budget, /if \(unit\.share < 0\.4\)/)
  assert.match(budget, /if \(tier\.wall > tier\.budget\)/)
  assert.doesNotMatch(budget, /process\.exit\(0\)\s*\/\/ bypass/i)
})

test("the test-budget gate runs every tier from real suite output and exits green on a passing pyramid", async () => {
  const run = await runBudgetGate({ counts: { unit: 50, contract: 10, plugin: 10 } })
  assert.equal(run.status, 0, `gate failed: ${run.stdout}\n${run.stderr}`)
  assert.match(run.stdout, /pyramid check passed/)
  assert.match(run.stdout, /unit\s+50\s+71%\s+\d+s\s+30s/)
  assert.match(run.stdout, /contract\s+10\s+14%\s+\d+s\s+150s/)
  assert.match(run.stdout, /plugin\s+10\s+14%\s+\d+s\s+600s/)
  assert.deepEqual(run.invocations.map((invocation) => invocation.tier), ["unit", "contract", "plugin"])
  for (const invocation of run.invocations) assert.ok(invocation.argv.includes("--reporter=tap"), "TAP output is requested so test counts can be parsed")
  assert.ok(run.invocations[0]?.argv.includes("test/command/*.test.ts"))
  assert.ok(run.invocations[1]?.argv.includes("test/adapters/*.test.ts"))
  assert.ok(run.invocations[2]?.argv.includes("test/plugin/*.test.ts"))
})

test("the test-budget gate fails at runtime when a tier exceeds its budget", async () => {
  const run = await runBudgetGate({ env: { DEV_ROVER_BUDGET_UNIT: "1" } })
  assert.equal(run.status, 1, "a tier over budget must fail the gate")
  assert.match(run.stderr, /pyramid check failed/)
  assert.match(run.stderr, /the unit tier took \d+s, over its 0s budget/)

  const pluginRun = await runBudgetGate({ env: { DEV_ROVER_BUDGET_PLUGIN: "1" } })
  assert.equal(pluginRun.status, 1, "a slow tier over budget must fail the gate")
  assert.match(pluginRun.stderr, /the plugin tier took \d+s, over its 0s budget/)
})

test("the test-budget gate fails at runtime when the unit share falls under the floor", async () => {
  const run = await runBudgetGate({ counts: { unit: 1, contract: 50, plugin: 50 } })
  assert.equal(run.status, 1, "a unit-heavy share below 40% must fail the gate")
  assert.match(run.stderr, /the unit tier is \d+% of the tests, under the 40% floor/)
})

test("the test-budget gate propagates a red suite instead of reporting green", async () => {
  const run = await runBudgetGate({ failTier: "contract" })
  assert.equal(run.status, 1, "a failing tier must fail the gate")
  assert.match(run.stdout, /not ok 1 - fixture failure/)
  assert.doesNotMatch(run.stdout, /pyramid check passed/)
})
})
