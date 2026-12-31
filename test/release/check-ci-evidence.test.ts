import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { readFileSync, writeFileSync } from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { test } from "node:test"
import {
  buildEvidence,
  evaluateAggregate,
  REQUIRED_CI_JOBS,
  REQUIRED_COVERAGE_ARTIFACTS,
  verifyEvidence,
  type CiEvidence,
} from "../../scripts/check-ci-evidence.ts"
import { loadGateMap, requiredGaps } from "../../scripts/check-ci-map.ts"
import { REPOSITORY_CHECKS } from "../../scripts/check-orchestrator.ts"
import { SHARD_NAMES } from "../../scripts/test-shards.ts"
import { tempDir } from "../support/temp.ts"

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..")
const SCRIPT = path.join(ROOT, "scripts", "check-ci-evidence.ts")
const CANDIDATE = { headSha: "1111111111111111111111111111111111111111", baseSha: "2222222222222222222222222222222222222222" }

function needsWith(overrides: Readonly<Record<string, string>> = {}): Record<string, { result: string }> {
  const results: Record<string, string> = Object.fromEntries(REQUIRED_CI_JOBS.map((job) => [job, "success"]))
  Object.assign(results, overrides)
  return Object.fromEntries(Object.entries(results).map(([job, result]) => [job, { result }]))
}

function evidenceWith(overrides: Partial<CiEvidence> = {}): CiEvidence {
  return {
    ...buildEvidence({
      candidate: CANDIDATE,
      needs: needsWith(),
      workflow: "ci.yml",
      event: "pull_request",
      runId: "42",
      runAttempt: "1",
      generatedAt: "2026-12-31T00:00:00.000Z",
    }),
    ...overrides,
  }
}

function runCli(args: readonly string[], env: NodeJS.ProcessEnv = process.env): { status: number | null; stdout: string; stderr: string } {
  const result = spawnSync(process.execPath, [SCRIPT, ...args], {
    cwd: ROOT,
    encoding: "utf8",
    env: { DEV_ROVER_CONTAINED_ENTRY: "1", ...env },
    windowsHide: true,
  })
  return { status: result.status, stdout: result.stdout ?? "", stderr: result.stderr ?? "" }
}

test("the aggregate guard accepts only every required job succeeding", () => {
  const green = evaluateAggregate(needsWith())
  assert.equal(green.ok, true)
  assert.deepEqual(green.passed, [...REQUIRED_CI_JOBS])

  for (const [result, pattern] of [
    ["failure", /failed/],
    ["cancelled", /cancelled/],
    ["skipped", /skipped/],
  ] as const) {
    const evaluation = evaluateAggregate(needsWith({ e2e: result }))
    assert.equal(evaluation.ok, false, `${result} required job cannot produce a green aggregate`)
    assert.match(evaluation.failures.join("\n"), pattern)
  }

  const missing = needsWith()
  delete (missing as Record<string, unknown>).web
  const missingEvaluation = evaluateAggregate(missing)
  assert.equal(missingEvaluation.ok, false, "a missing required job cannot produce a green aggregate")
  assert.match(missingEvaluation.failures.join("\n"), /required job web is missing/)
  assert.equal(evaluateAggregate({}).ok, false)
  assert.equal(evaluateAggregate(null).ok, false)
  assert.equal(evaluateAggregate({ ...needsWith(), budget: { result: "failure" } }).ok, true, "optional jobs never decide the aggregate")
})

test("CI evidence records complete work and rejects missing, skipped, cancelled or failed required jobs", () => {
  const evidence = evidenceWith()
  assert.deepEqual(evidence.jobs, Object.fromEntries(REQUIRED_CI_JOBS.map((job) => [job, "success"])))
  assert.deepEqual(evidence.coverageArtifacts, [...REQUIRED_COVERAGE_ARTIFACTS])
  assert.equal(verifyEvidence(evidence, CANDIDATE).ok, true)

  for (const [job, result, pattern] of [
    ["e2e", "failure", /required job e2e failed/],
    ["e2e", "cancelled", /required job e2e was cancelled/],
    ["e2e", "skipped", /required job e2e was skipped/],
  ] as const) {
    const verification = verifyEvidence(evidenceWith({ jobs: { ...evidence.jobs, [job]: result } }), CANDIDATE)
    assert.equal(verification.ok, false)
    assert.match(verification.failures.join("\n"), pattern)
  }
  const missingJob = { ...evidence.jobs }
  delete (missingJob as Record<string, string | null>).test
  assert.match(verifyEvidence(evidenceWith({ jobs: missingJob }), CANDIDATE).failures.join("\n"), /required job test is missing/)
  assert.match(verifyEvidence(evidenceWith({ coverageArtifacts: ["coverage-plugin"] }), CANDIDATE).failures.join("\n"), /required coverage artifact coverage-web is missing/)
  assert.match(verifyEvidence({ ...evidence, schemaVersion: 2 }, CANDIDATE).failures.join("\n"), /schema version/)
  assert.throws(() => buildEvidence({
    candidate: CANDIDATE,
    needs: needsWith({ e2e: "skipped" }),
    workflow: "ci.yml",
    event: "pull_request",
    runId: "42",
    runAttempt: "1",
  }), /cannot record CI evidence.*skipped/)
})

test("CI evidence rejects stale evidence after a head or base change", () => {
  const evidence = evidenceWith()
  const otherHead = { headSha: "3333333333333333333333333333333333333333", baseSha: CANDIDATE.baseSha }
  const otherBase = { headSha: CANDIDATE.headSha, baseSha: "4444444444444444444444444444444444444444" }
  const headVerification = verifyEvidence(evidence, otherHead)
  assert.equal(headVerification.ok, false)
  assert.match(headVerification.failures.join("\n"), /stale CI evidence: head/)
  const baseVerification = verifyEvidence(evidence, otherBase)
  assert.equal(baseVerification.ok, false)
  assert.match(baseVerification.failures.join("\n"), /stale CI evidence: base/)
  assert.equal(verifyEvidence(evidence, CANDIDATE).ok, true, "matching head and base stay valid")
})

test("before a direct target push without branch CI, the full local plan covers every required facet", () => {
  const entries = loadGateMap(ROOT)
  const byFacet = new Map(entries.map((entry) => [entry.facet, entry]))
  assert.deepEqual(requiredGaps(entries), [], "every required facet has a CI gate")
  const runs = REPOSITORY_CHECKS.map((check) => check.run)
  for (const facet of ["typecheck", "lint", "test-web", "test-e2e-web"]) {
    assert.ok(runs.includes(byFacet.get(facet)!.local), `the full local plan runs ${facet}: ${byFacet.get(facet)!.local}`)
  }
  for (const shard of SHARD_NAMES) {
    assert.ok(runs.includes(byFacet.get(`test-${shard}`)!.local), `the full local plan runs the ${shard} shard`)
  }
  const contributing = readFileSync(path.join(ROOT, "CONTRIBUTING.md"), "utf8")
  const latency = readFileSync(path.join(ROOT, "docs", "check-latency.md"), "utf8")
  for (const [name, text] of [["CONTRIBUTING.md", contributing], ["docs/check-latency.md", latency]] as const) {
    assert.match(text, /direct target push/i, `${name} documents the direct target push fallback`)
    assert.match(text, /check-orchestrator/, `${name} names the full local gate`)
    assert.match(text, /stale/i, `${name} documents stale evidence rejection`)
  }
})

test("the evidence CLI records a successful candidate and rejects a deliberate failing scenario", () => {
  const dir = tempDir("dev-rover-ci-evidence-")
  const out = path.join(dir, "ci-evidence.json")
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    CANDIDATE_HEAD: CANDIDATE.headSha,
    CANDIDATE_BASE: CANDIDATE.baseSha,
    CI_WORKFLOW: "ci.yml",
    CI_EVENT: "pull_request",
    CI_RUN_ID: "42",
    CI_RUN_ATTEMPT: "1",
    NEEDS: JSON.stringify(needsWith()),
  }
  const written = runCli(["write", "--out", out], env)
  assert.equal(written.status, 0, written.stderr)
  const recorded = JSON.parse(readFileSync(out, "utf8")) as CiEvidence
  assert.deepEqual(recorded.candidate, CANDIDATE)
  assert.match(written.stdout, /CI evidence written/)

  const verified = runCli(["verify", "--evidence", out, "--head", CANDIDATE.headSha, "--base", CANDIDATE.baseSha])
  assert.equal(verified.status, 0, verified.stderr)
  assert.match(verified.stdout, /CI evidence verified/)

  const stale = runCli(["verify", "--evidence", out, "--head", CANDIDATE.headSha, "--base", "4444444444444444444444444444444444444444"])
  assert.equal(stale.status, 1, "a base change rejects stale evidence")
  assert.match(stale.stderr, /stale CI evidence: base/)

  const greenAggregate = runCli(["aggregate"], { ...process.env, NEEDS: JSON.stringify(needsWith()) })
  assert.equal(greenAggregate.status, 0, greenAggregate.stderr)
  assert.match(greenAggregate.stdout, /required CI jobs succeeded: typecheck, lint, test, web, e2e/)

  const failingAggregate = runCli(["aggregate"], { ...process.env, NEEDS: JSON.stringify(needsWith({ web: "skipped" })) })
  assert.equal(failingAggregate.status, 1, "a skipped required job fails the aggregate")
  assert.match(failingAggregate.stderr, /required job web was skipped/)

  const deliberate = evidenceWith({ jobs: { ...evidenceWith().jobs, e2e: "failure" } })
  const deliberateFile = path.join(dir, "failed-evidence.json")
  writeFileSync(deliberateFile, JSON.stringify(deliberate))
  const rejected = runCli(["verify", "--evidence", deliberateFile, "--head", CANDIDATE.headSha, "--base", CANDIDATE.baseSha])
  assert.equal(rejected.status, 1, "a failed required job is rejected")
  assert.match(rejected.stderr, /required job e2e failed/)
})
