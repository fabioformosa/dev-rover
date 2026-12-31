import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { existsSync, readFileSync, writeFileSync } from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { test } from "node:test"
import {
  buildAffectedGatePlan,
  REPOSITORY_CHECKS,
  resolveGateMode,
} from "../../scripts/check-orchestrator.ts"
import { planChangedChecks } from "../../scripts/test-changed.ts"
import { commitFiles, git, gitFixture } from "../support/git.ts"
import { tempDir } from "../support/temp.ts"

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..")
const SELECTION = path.join(ROOT, "scripts", "check-selection.ts")
const ORCHESTRATOR = path.join(ROOT, "scripts", "check-orchestrator.ts")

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
    "DEV_ROVER_CHECK_MODE",
    "NODE_TEST_CONTEXT",
  ]) delete env[key]
  for (const key of Object.keys(env)) if (key.startsWith("NODE_TEST_") || key.startsWith("NODE_CHANNEL_")) delete env[key]
  return {
    ...env,
    DEV_ROVER_SLOT_DIR: tempDir("dev-rover-selection-slots-"),
    DEV_ROVER_SLOT_BUDGET: "16",
    DEV_ROVER_CACHE_DIR: tempDir("dev-rover-selection-cache-"),
    ...overrides,
  }
}

function quote(value: string): string {
  return `"${value.replaceAll('"', '\\"')}"`
}

function writeCommandScript(dir: string, name: string, exitCode: number): string {
  const script = path.join(dir, `${name}.mjs`)
  writeFileSync(script, [
    'import { appendFileSync, writeFileSync } from "node:fs"',
    "const [id, marker] = process.argv.slice(2)",
    'writeFileSync(marker, "ran\\n")',
    'appendFileSync(`${marker}.log`, `${id}\\n`)',
    `process.exit(${exitCode})`,
    "",
  ].join("\n"))
  return script
}

function runNode(cwd: string, args: string[], env: NodeJS.ProcessEnv = cleanEnv()) {
  return spawnSync(process.execPath, args, { cwd, env, encoding: "utf8", timeout: 60_000 })
}

test("check:selection prints a plan for files, historical refs and a missing base", () => {
  const files = runNode(ROOT, [SELECTION, "--json", "--root", ROOT, "--files", "src/adapters/local-md.ts"])
  assert.equal(files.status, 0, files.stdout + files.stderr)
  const parsed = JSON.parse(files.stdout) as {
    base?: string
    missingBase: boolean
    planningMs: number
    plan: { nodeTests: string[]; checks: { lint: { mode: string; files: string[] }; e2e: { mode: string } }; entries: Array<{ reason: string }> }
  }
  assert.equal(parsed.missingBase, false)
  assert.ok(parsed.plan.nodeTests.includes("test/adapters/local-md.test.ts"))
  assert.ok(parsed.plan.nodeTests.includes("test/adapters/registry.test.ts"))
  assert.equal(parsed.plan.checks.lint.mode, "changed-files")
  assert.deepEqual(parsed.plan.checks.lint.files, ["src/adapters/local-md.ts"])
  assert.equal(parsed.plan.checks.e2e.mode, "full")
  assert.match(parsed.plan.entries[0]!.reason, /same-name test/)
  assert.ok(parsed.planningMs >= 0)

  const fixture = gitFixture("selection-cli", {
    files: {
      "src/engine/calc.ts": "export const calc = 1\n",
      "test/engine/calc.test.ts": "import { calc } from '../../src/engine/calc.ts'\nexport { calc }\n",
      "docs/guide.md": "# guide\n",
    },
    push: true,
  })
  const base = git(fixture.project, "rev-parse", "HEAD")
  git(fixture.project, "checkout", "--quiet", "-b", "feature")
  commitFiles(fixture.project, { "src/engine/calc.ts": "export const calc = 2\n" })
  const head = git(fixture.project, "rev-parse", "HEAD")
  const historical = runNode(ROOT, [SELECTION, "--json", "--root", fixture.project, "--base", base, "--head", head])
  assert.equal(historical.status, 0, historical.stdout + historical.stderr)
  const historicalPlan = JSON.parse(historical.stdout) as { base?: string; plan: { nodeTests: string[]; fallback?: string } }
  assert.equal(historicalPlan.base, base)
  assert.equal(historicalPlan.plan.fallback, undefined)
  assert.deepEqual(historicalPlan.plan.nodeTests, ["test/engine/calc.test.ts"])

  const noBase = tempDir("dev-rover-selection-no-base-")
  git(noBase, "init", "--quiet", "--initial-branch=work")
  writeFileSync(path.join(noBase, "work.txt"), "content\n")
  git(noBase, "add", ".")
  git(noBase, "commit", "--quiet", "-m", "initial")
  const missing = runNode(noBase, [SELECTION, "--json"])
  assert.equal(missing.status, 0, missing.stdout + missing.stderr)
  const missingPlan = JSON.parse(missing.stdout) as { missingBase: boolean; plan: { fallback?: string; nodeMode: string; checks: { e2e: { mode: string } } } }
  assert.equal(missingPlan.missingBase, true)
  assert.equal(missingPlan.plan.fallback, "missing-base")
  assert.equal(missingPlan.plan.nodeMode, "full")
  assert.equal(missingPlan.plan.checks.e2e.mode, "full")
})

test("affected local gate plans selected checks and reports every complete-plan check as run, partial or deferred", () => {
  const docs = buildAffectedGatePlan(planChangedChecks(["docs/note.md", "README.md"], ROOT), ROOT, 0.2)
  assert.equal(docs.mode, "affected")
  assert.equal(docs.scope, "selected")
  assert.deepEqual(docs.checks, [])
  assert.deepEqual(docs.deferred.map((check) => check.id), REPOSITORY_CHECKS.map((check) => check.id))
  assert.match(docs.reason, /documentation-only/)
  assert.match(docs.deferred.find((check) => check.id === "test-e2e-web")!.reason, /no application or web input changed/)

  const engine = buildAffectedGatePlan(planChangedChecks(["src/engine/verdict.ts"], ROOT), ROOT, 0.4)
  assert.deepEqual(engine.checks.map((check) => [check.id, check.scope]), [
    ["typecheck", "full"],
    ["lint", "changed-files"],
    ["test-node", "selected"],
    ["test-e2e-web", "full"],
  ])
  assert.deepEqual(engine.deferred.map((check) => check.id), ["lint", "test-plugin", "test-contract", "test-rest", "test-web"])
  assert.match(engine.checks.find((check) => check.id === "lint")!.run, /src\/engine\/verdict\.ts/)
  assert.match(engine.checks.find((check) => check.id === "test-node")!.run, /test\/engine\/verdict\.test\.ts/)
  assert.match(engine.checks.find((check) => check.id === "test-e2e-web")!.run, /npm run test:e2e:web/)
  assert.match(engine.deferred.find((check) => check.id === "test-web")!.reason, /no web test selected/)
  assert.match(engine.deferred.find((check) => check.id === "lint")!.reason, /full lint deferred/)

  const shared = buildAffectedGatePlan(planChangedChecks(["src/engine/types.ts"], ROOT), ROOT)
  assert.equal(shared.mode, "affected")
  assert.equal(shared.scope, "complete")
  assert.equal(shared.fallback, "shared")
  assert.deepEqual(shared.checks.map((check) => check.id), REPOSITORY_CHECKS.map((check) => check.id))
  assert.deepEqual(shared.deferred, [])
  assert.match(shared.reason, /full fallback \(shared\)/)
})

test("local gate mode defaults to full and DEV_ROVER_CHECK_MODE=full is the rollback switch over --affected", () => {
  assert.equal(resolveGateMode({}, {}), "full")
  assert.equal(resolveGateMode({ affected: true }, {}), "affected")
  assert.equal(resolveGateMode({ affected: true }, { DEV_ROVER_CHECK_MODE: "full" }), "full")
  assert.equal(resolveGateMode({ full: true, affected: true }, {}), "full")
  assert.equal(resolveGateMode({}, { DEV_ROVER_CHECK_MODE: "affected" }), "affected")
  assert.throws(() => resolveGateMode({ affected: true }, { DEV_ROVER_CHECK_MODE: "nonsense" }), /unknown DEV_ROVER_CHECK_MODE/)
})

test("shadow selection runs every complete check and the complete result decides pass or fail", () => {
  const fixture = gitFixture("selection-shadow", {
    files: { "docs/note.md": "# note\n" },
    push: true,
  }).project
  commitFiles(fixture, { "docs/note.md": "# changed note\n" })
  const tools = tempDir("dev-rover-selection-tools-")
  const pass = writeCommandScript(tools, "pass", 0)
  const fail = writeCommandScript(tools, "fail", 1)
  const passMarker = path.join(tools, "pass.marker")
  const failMarker = path.join(tools, "fail.marker")
  const planFile = path.join(tools, "plan.json")
  writeFileSync(planFile, JSON.stringify([
    { id: "alpha", run: `${quote(process.execPath)} ${quote(pass)} alpha ${quote(passMarker)}` },
    { id: "beta", run: `${quote(process.execPath)} ${quote(fail)} beta ${quote(failMarker)}` },
  ]))
  const reportFile = path.join(tools, "shadow.json")
  const red = runNode(fixture, [ORCHESTRATOR, "--plan", planFile, "--concurrency", "2", "--shadow-selection", "--shadow-report", reportFile])
  assert.equal(red.status, 1, red.stdout + red.stderr)
  assert.equal(existsSync(passMarker), true, "the complete plan ran the passing check even though selection had no work")
  assert.equal(existsSync(failMarker), true, "the complete plan ran the failing check too")
  assert.match(red.stdout, /shadow selection: advisory only; the complete check plan below is authoritative and selection never skips a check/)
  assert.match(red.stdout, /fallback none/)
  assert.match(red.stdout, /complete plan runs 2 checks: alpha, beta/)
  assert.match(red.stdout, /shadow selection: complete plan ran all 2 checks and finished red; exit code follows the complete plan only/)
  assert.match(red.stdout, /1 of 2 checks failed: beta/)
  const report = JSON.parse(readFileSync(reportFile, "utf8")) as {
    authoritative: string
    ok: boolean
    failed: string[]
    planningMs: number
    selection: { docsOnly: boolean; nodeMode: string; webMode: string }
    completeChecks: Array<{ id: string }>
  }
  assert.equal(report.authoritative, "complete")
  assert.equal(report.ok, false)
  assert.deepEqual(report.failed, ["beta"])
  assert.equal(report.selection.docsOnly, true)
  assert.equal(report.selection.nodeMode, "none")
  assert.equal(report.selection.webMode, "none")
  assert.deepEqual(report.completeChecks.map((check) => check.id), ["alpha", "beta"])
  assert.ok(report.planningMs >= 0)

  const greenMarker = path.join(tools, "green.marker")
  const greenPlan = path.join(tools, "green-plan.json")
  writeFileSync(greenPlan, JSON.stringify([
    { id: "alpha", run: `${quote(process.execPath)} ${quote(pass)} alpha ${quote(greenMarker)}` },
  ]))
  const greenReport = path.join(tools, "shadow-green.json")
  const green = runNode(fixture, [ORCHESTRATOR, "--plan", greenPlan, "--concurrency", "1", "--shadow-report", greenReport])
  assert.equal(green.status, 0, green.stdout + green.stderr)
  assert.equal(existsSync(greenMarker), true)
  const greenParsed = JSON.parse(readFileSync(greenReport, "utf8")) as { ok: boolean; failed: string[] }
  assert.equal(greenParsed.ok, true)
  assert.deepEqual(greenParsed.failed, [])

  commitFiles(fixture, {
    "src/engine/feature.ts": "export const feature = 1\n",
    "test/engine/feature.test.ts": "import { feature } from '../../src/engine/feature.ts'\nexport { feature }\n",
  })
  const selectedReport = path.join(tools, "shadow-selected.json")
  const selected = runNode(fixture, [ORCHESTRATOR, "--plan", greenPlan, "--concurrency", "1", "--shadow-selection", "--shadow-report", selectedReport])
  assert.equal(selected.status, 0, selected.stdout + selected.stderr)
  const selectedParsed = JSON.parse(readFileSync(selectedReport, "utf8")) as {
    selection: { nodeMode: string; nodeTests: string[]; checks: { typecheck: { mode: string }; lint: { mode: string } } }
  }
  assert.equal(selectedParsed.selection.nodeMode, "selected")
  assert.ok(selectedParsed.selection.nodeTests.includes("test/engine/feature.test.ts"))
  assert.equal(selectedParsed.selection.checks.typecheck.mode, "full")
  assert.equal(selectedParsed.selection.checks.lint.mode, "changed-files")
})
