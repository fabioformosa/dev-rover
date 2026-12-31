import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { test } from "node:test"
import {
  buildEvidence,
  REQUIRED_CI_JOBS,
  type CiCandidate,
  type CiEvidence,
} from "../../scripts/check-ci-evidence.ts"
import { decideIntegrationProof } from "../../scripts/check-integration.ts"

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..")
const CANDIDATE: CiCandidate = {
  headSha: "1111111111111111111111111111111111111111",
  baseSha: "2222222222222222222222222222222222222222",
}

function needsWith(overrides: Readonly<Record<string, string>> = {}): Record<string, { result: string }> {
  const results: Record<string, string> = Object.fromEntries(REQUIRED_CI_JOBS.map((job) => [job, "success"]))
  Object.assign(results, overrides)
  return Object.fromEntries(Object.entries(results).map(([job, result]) => [job, { result }]))
}

function evidenceFor(candidate: CiCandidate): CiEvidence {
  return buildEvidence({
    candidate,
    needs: needsWith(),
    workflow: "ci.yml",
    event: "pull_request",
    runId: "42",
    runAttempt: "1",
    generatedAt: "2026-12-31T00:00:00.000Z",
  })
}

test("integration proof accepts complete CI evidence and otherwise falls back to the full local gate", () => {
  const valid = decideIntegrationProof(CANDIDATE, { evidence: evidenceFor(CANDIDATE) })
  assert.equal(valid.proof, "ci-evidence")
  assert.deepEqual(valid.evidenceFailures, [])

  const missing = decideIntegrationProof(CANDIDATE)
  assert.equal(missing.proof, "full-local-gate")
  assert.match(missing.evidenceFailures.join("\n"), /no evidence file provided/)

  const incompleteEvidence = evidenceFor(CANDIDATE)
  const incomplete = decideIntegrationProof(CANDIDATE, {
    evidence: { ...incompleteEvidence, jobs: { ...incompleteEvidence.jobs, e2e: "skipped" } },
  })
  assert.equal(incomplete.proof, "full-local-gate")
  assert.match(incomplete.evidenceFailures.join("\n"), /required job e2e was skipped/)

  const staleHead = decideIntegrationProof({ ...CANDIDATE, headSha: "3333333333333333333333333333333333333333" }, { evidence: evidenceFor(CANDIDATE) })
  assert.equal(staleHead.proof, "full-local-gate")
  assert.match(staleHead.evidenceFailures.join("\n"), /stale CI evidence: head/)

  const staleBase = decideIntegrationProof({ ...CANDIDATE, baseSha: "4444444444444444444444444444444444444444" }, { evidence: evidenceFor(CANDIDATE) })
  assert.equal(staleBase.proof, "full-local-gate")
  assert.match(staleBase.evidenceFailures.join("\n"), /stale CI evidence: base/)

  const unreadable = decideIntegrationProof(CANDIDATE, { unavailableReason: "CI evidence unavailable: cannot read evidence.json" })
  assert.equal(unreadable.proof, "full-local-gate")
  assert.match(unreadable.evidenceFailures.join("\n"), /cannot read evidence\.json/)
})

test("integration documentation names the complete proof, full local fallback and exercised paths", () => {
  const contributing = readFileSync(path.join(ROOT, "CONTRIBUTING.md"), "utf8")
  const selection = readFileSync(path.join(ROOT, "docs", "check-selection.md"), "utf8")
  const latency = readFileSync(path.join(ROOT, "docs", "check-latency.md"), "utf8")
  for (const [name, text] of [["CONTRIBUTING.md", contributing], ["docs/check-selection.md", selection], ["docs/check-latency.md", latency]] as const) {
    assert.match(text, /complete CI evidence/i, `${name} names complete CI evidence`)
    assert.match(text, /full local gate/i, `${name} names the full local gate fallback`)
    assert.match(text, /rollback switch/i, `${name} documents the rollback switch`)
  }
  for (const word of ["branch", "direct push", "realignment"]) {
    assert.match(contributing, new RegExp(word, "i"), `CONTRIBUTING.md names the ${word} path`)
    assert.match(selection, new RegExp(word, "i"), `docs/check-selection.md names the ${word} path`)
  }
})
