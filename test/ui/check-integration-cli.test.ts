import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { existsSync, readFileSync, writeFileSync } from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { test } from "node:test"
import {
  buildEvidence,
  REQUIRED_CI_JOBS,
  type CiCandidate,
  type CiEvidence,
} from "../../scripts/check-ci-evidence.ts"
import { gitFixture } from "../support/git.ts"
import { tempDir } from "../support/temp.ts"

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..")
const SCRIPT = path.join(ROOT, "scripts", "check-integration.ts")
const CANDIDATE: CiCandidate = {
  headSha: "1111111111111111111111111111111111111111",
  baseSha: "2222222222222222222222222222222222222222",
}

function cleanEnv(overrides: Record<string, string> = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env }
  for (const key of [
    "DEV_ROVER_SUITE_TOKEN",
    "DEV_ROVER_TESTS_ALLOW_RUN",
    "DEV_ROVER_SLOT_TOKEN",
    "DEV_ROVER_SLOT_BUDGET",
    "DEV_ROVER_SLOT_DIR",
    "DEV_ROVER_CACHE_DIR",
    "DEV_ROVER_COVERAGE",
    "DEV_ROVER_CHECK_MODE",
    "NODE_TEST_CONTEXT",
  ]) delete env[key]
  for (const key of Object.keys(env)) if (key.startsWith("NODE_TEST_") || key.startsWith("NODE_CHANNEL_")) delete env[key]
  return {
    ...env,
    DEV_ROVER_SLOT_DIR: tempDir("dev-rover-integration-slots-"),
    DEV_ROVER_SLOT_BUDGET: "16",
    DEV_ROVER_CACHE_DIR: tempDir("dev-rover-integration-cache-"),
    ...overrides,
  }
}

function quote(value: string): string {
  return `"${value.replaceAll('"', '\\"')}"`
}

function evidenceFor(candidate: CiCandidate): CiEvidence {
  return buildEvidence({
    candidate,
    needs: Object.fromEntries(REQUIRED_CI_JOBS.map((job) => [job, { result: "success" }])),
    workflow: "ci.yml",
    event: "pull_request",
    runId: "42",
    runAttempt: "1",
    generatedAt: "2026-12-31T00:00:00.000Z",
  })
}

function writeMarkerScript(dir: string, name: string, exitCode: number): string {
  const script = path.join(dir, `${name}.mjs`)
  writeFileSync(script, [
    'import { appendFileSync } from "node:fs"',
    "const [id, marker] = process.argv.slice(2)",
    'appendFileSync(marker, `${id}\\n`)',
    `process.exit(${exitCode})`,
    "",
  ].join("\n"))
  return script
}

function writePlan(dir: string, checks: Array<{ id: string; exitCode: number }>, markers: Record<string, string>): string {
  const entries = checks.map(({ id, exitCode }) => {
    const script = writeMarkerScript(dir, `${id}-${exitCode}`, exitCode)
    return { id, run: `${quote(process.execPath)} ${quote(script)} ${id} ${quote(markers[id]!)}` }
  })
  const plan = path.join(dir, "plan.json")
  writeFileSync(plan, JSON.stringify(entries))
  return plan
}

function runCli(cwd: string, args: string[], env: NodeJS.ProcessEnv = cleanEnv()): { status: number | null; stdout: string; stderr: string } {
  const result = spawnSync(process.execPath, [SCRIPT, ...args], { cwd, env, encoding: "utf8", timeout: 60_000, windowsHide: true })
  return { status: result.status, stdout: result.stdout ?? "", stderr: result.stderr ?? "" }
}

test("branch path: complete CI evidence for the exact candidate is accepted before merge without a local run", () => {
  const project = gitFixture("integration-branch").project
  const tools = tempDir("dev-rover-integration-branch-")
  const marker = path.join(tools, "local-gate.log")
  const plan = writePlan(tools, [{ id: "alpha", exitCode: 0 }], { alpha: marker })
  const evidenceFile = path.join(tools, "ci-evidence.json")
  writeFileSync(evidenceFile, JSON.stringify(evidenceFor(CANDIDATE)))
  const reportFile = path.join(tools, "integration-report.json")

  const result = runCli(project, [
    "--head", CANDIDATE.headSha,
    "--base", CANDIDATE.baseSha,
    "--evidence", evidenceFile,
    "--plan", plan,
    "--report", reportFile,
  ])
  assert.equal(result.status, 0, result.stdout + result.stderr)
  assert.match(result.stdout, /complete CI evidence verified for head/)
  assert.equal(existsSync(marker), false, "valid complete CI evidence needs no local gate run")
  const report = JSON.parse(readFileSync(reportFile, "utf8")) as { proof: string; ok: boolean; candidate: CiCandidate; evidenceFailures: string[] }
  assert.equal(report.proof, "ci-evidence")
  assert.equal(report.ok, true)
  assert.deepEqual(report.candidate, CANDIDATE)
  assert.deepEqual(report.evidenceFailures, [])
})

test("direct push path: without branch CI evidence the full local gate runs even when affected mode is requested", () => {
  const project = gitFixture("integration-direct-push").project
  const tools = tempDir("dev-rover-integration-direct-")
  const markers = { alpha: path.join(tools, "alpha.log"), beta: path.join(tools, "beta.log") }
  const plan = writePlan(tools, [
    { id: "alpha", exitCode: 0 },
    { id: "beta", exitCode: 0 },
  ], markers)
  const reportFile = path.join(tools, "integration-report.json")

  const result = runCli(project, [
    "--head", CANDIDATE.headSha,
    "--base", CANDIDATE.baseSha,
    "--plan", plan,
    "--report", reportFile,
  ], cleanEnv({ DEV_ROVER_CHECK_MODE: "affected" }))
  assert.equal(result.status, 0, result.stdout + result.stderr)
  assert.match(result.stdout, /complete CI evidence unavailable for head/)
  assert.match(result.stdout, /no evidence file provided/)
  assert.match(result.stdout, /selected or shadow green cannot satisfy integration/)
  assert.match(result.stdout, /full local gate passed/)
  assert.equal(existsSync(markers.alpha), true, "the full local gate ran alpha")
  assert.equal(existsSync(markers.beta), true, "the full local gate ran beta")
  const report = JSON.parse(readFileSync(reportFile, "utf8")) as {
    proof: string
    ok: boolean
    localGate: { ok: boolean; results: Array<{ id: string; reused: boolean }>; deferred: unknown[] }
  }
  assert.equal(report.proof, "full-local-gate")
  assert.equal(report.ok, true)
  assert.equal(report.localGate.ok, true)
  assert.deepEqual(report.localGate.results.map((entry) => entry.id), ["alpha", "beta"])
  assert.deepEqual(report.localGate.deferred, [])

  const failingTools = tempDir("dev-rover-integration-direct-fail-")
  const failingMarkers = { broken: path.join(failingTools, "broken.log") }
  const failingPlan = writePlan(failingTools, [{ id: "broken", exitCode: 1 }], failingMarkers)
  const failed = runCli(project, [
    "--head", CANDIDATE.headSha,
    "--base", CANDIDATE.baseSha,
    "--plan", failingPlan,
  ])
  assert.equal(failed.status, 1, "a red full local gate fails the integration proof")
  assert.match(failed.stdout, /full local gate failed/)
  assert.equal(existsSync(failingMarkers.broken), true)
})

test("realignment path: evidence from the old head or base is stale and triggers the full local gate", () => {
  const project = gitFixture("integration-realignment").project
  const tools = tempDir("dev-rover-integration-realign-")
  const marker = path.join(tools, "local-gate.log")
  const plan = writePlan(tools, [{ id: "alpha", exitCode: 0 }], { alpha: marker })
  const oldCandidate: CiCandidate = {
    headSha: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
    baseSha: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
  }
  const evidenceFile = path.join(tools, "old-evidence.json")
  writeFileSync(evidenceFile, JSON.stringify(evidenceFor(oldCandidate)))
  const reportFile = path.join(tools, "realign-report.json")

  const movedBase: CiCandidate = {
    headSha: oldCandidate.headSha,
    baseSha: "cccccccccccccccccccccccccccccccccccccccc",
  }
  const result = runCli(project, [
    "--head", movedBase.headSha,
    "--base", movedBase.baseSha,
    "--evidence", evidenceFile,
    "--plan", plan,
    "--report", reportFile,
  ])
  assert.equal(result.status, 0, result.stdout + result.stderr)
  assert.match(result.stdout, /stale CI evidence: base/)
  assert.match(result.stdout, /full local gate passed/)
  assert.equal(existsSync(marker), true, "the full local gate reruns for the realigned candidate")
  const report = JSON.parse(readFileSync(reportFile, "utf8")) as { proof: string; evidenceFailures: string[] }
  assert.equal(report.proof, "full-local-gate")
  assert.match(report.evidenceFailures.join("\n"), /stale CI evidence: base/)

  const movedHeadMarker = path.join(tools, "local-gate-head.log")
  const headPlan = writePlan(tools, [{ id: "alpha", exitCode: 0 }], { alpha: movedHeadMarker })
  const movedHead: CiCandidate = {
    headSha: "dddddddddddddddddddddddddddddddddddddddd",
    baseSha: oldCandidate.baseSha,
  }
  const headResult = runCli(project, [
    "--head", movedHead.headSha,
    "--base", movedHead.baseSha,
    "--evidence", evidenceFile,
    "--plan", headPlan,
  ])
  assert.equal(headResult.status, 0, headResult.stdout + headResult.stderr)
  assert.match(headResult.stdout, /stale CI evidence: head/)
  assert.equal(existsSync(movedHeadMarker), true, "a new branch head reruns the full local gate")
})
