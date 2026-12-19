import assert from "node:assert/strict"
import { describe, it } from "node:test"
import { resumeRun, startRun } from "../../src/engine/engine.ts"
import type { Evidence, WorkerInput, WorkerRole } from "../../src/engine/types.ts"
import { done, findings, go, harness, mustFix, testConfig, testTask } from "../support/fakes.ts"

const REVIEW_ROLES: WorkerRole[] = ["reviewer.code", "reviewer.security", "reviewer.test", "coordinator"]

const E1: Evidence = { finding: "Collect the dependency report", command: "gradle dependencies", result: "no conflicts on the runtime classpath" }
const E2: Evidence = { finding: "Collect the invoice test report", command: "gradle test --tests InvoiceTest", result: "3 tests passed" }

const doneWith = (...evidence: Evidence[]): unknown => ({ status: "DONE", summary: "done", evidence })

describe("review — the development turn's evidence", () => {
  it("appears in every reviewer and coordinator brief, and not in the developer's", async () => {
    const h = harness()
    h.worker.script("dev", doneWith(E1))

    const state = await startRun(h.deps, "ABC-1")

    assert.equal(state.status, "done")
    for (const role of REVIEW_ROLES) assert.deepEqual(h.worker.callsOf(role)[0]!.brief.evidence, [E1], role)
    assert.equal(h.worker.callsOf("dev")[0]!.brief.evidence, undefined, "the developer keeps today's brief")
    assert.deepEqual(state.devEvidence, [E1])
  })

  it("is an empty list for reviewers and the coordinator when the developer reported none", async () => {
    const h = harness()

    const state = await startRun(h.deps, "ABC-1")

    assert.equal(state.status, "done")
    for (const role of REVIEW_ROLES) assert.deepEqual(h.worker.callsOf(role)[0]!.brief.evidence, [], role)
    assert.equal(state.devEvidence, undefined)
  })

  it("is replaced by the next development turn's evidence and cleared when that report omits it", async () => {
    const h = harness()
    h.worker.script("dev", doneWith(E1), doneWith(E2))
    h.worker.script("coordinator", findings(mustFix("Missing header row")), go())

    const replaced = await startRun(h.deps, "ABC-1")

    assert.equal(replaced.status, "done")
    assert.deepEqual(h.worker.callsOf("reviewer.code")[0]!.brief.evidence, [E1])
    assert.deepEqual(h.worker.callsOf("coordinator")[0]!.brief.evidence, [E1])
    assert.deepEqual(h.worker.callsOf("reviewer.code")[1]!.brief.evidence, [E2])
    assert.deepEqual(h.worker.callsOf("coordinator")[1]!.brief.evidence, [E2], "the newest evidence replaces the previous one")
    assert.deepEqual(replaced.devEvidence, [E2])

    const c = harness()
    c.worker.script("dev", doneWith(E1), done())
    c.worker.script("coordinator", findings(mustFix("Missing header row")), go())

    const cleared = await startRun(c.deps, "ABC-1")

    assert.equal(cleared.status, "done")
    assert.deepEqual(c.worker.callsOf("reviewer.code")[0]!.brief.evidence, [E1])
    assert.deepEqual(c.worker.callsOf("reviewer.code")[1]!.brief.evidence, [])
    assert.deepEqual(c.worker.callsOf("coordinator")[1]!.brief.evidence, [], "an absent evidence clears the previous one")
    assert.equal(cleared.devEvidence, undefined)
  })

  it("reopens the review round when the evidence changes with the content unchanged", async () => {
    const h = harness()
    // Both turns leave the tree fingerprint where it was: only the reported evidence moves.
    h.worker.script("dev",
      () => ((h.git.trees["."] = "tree0"), doneWith(E1)),
      () => ((h.git.trees["."] = "tree0"), doneWith(E2)))
    h.worker.script("coordinator", findings(mustFix("Missing header row")), go())

    const state = await startRun(h.deps, "ABC-1")

    assert.equal(state.status, "done")
    assert.equal(h.worker.callsOf("reviewer.code").length, 2, "the new evidence asks every reviewer again")
    assert.deepEqual(h.worker.callsOf("reviewer.code")[1]!.brief.evidence, [E2])
    assert.deepEqual(h.worker.callsOf("coordinator")[1]!.brief.evidence, [E2])
  })

  it("combines the evidence of parallel repository development turns", async () => {
    const ROUTE = "## Summary\n\nShow the currency of every invoice.\n\n## Route\n\n1. billing-service, web-portal: show the currency\n"
    const h = harness({
      task: testTask({ description: ROUTE }),
      repos: ["billing-service", "web-portal"],
      config: testConfig((config) => { config.run.parallel.repos = 2 }),
    })
    const perRepo: Record<string, Evidence> = {
      "billing-service": { finding: "Collect the billing report", command: "gradle dependencies", result: "billing report lines" },
      "web-portal": { finding: "Collect the portal report", command: "npm run deps", result: "portal report lines" },
    }
    const dev = (input: WorkerInput) => ({ status: "DONE", summary: "done", evidence: [perRepo[input.workspaces[0]!.repo]!] })
    h.worker.script("dev", dev, dev)

    const state = await startRun(h.deps, "ABC-1")

    assert.equal(state.status, "done")
    const expected = [perRepo["billing-service"]!, perRepo["web-portal"]!]
    for (const role of REVIEW_ROLES) assert.deepEqual(h.worker.callsOf(role)[0]!.brief.evidence, expected, role)
    assert.deepEqual(state.devEvidence, expected)
  })

  it("survives a stop and resume of the review round", async () => {
    const h = harness()
    h.worker.script("dev", doneWith(E1))
    h.worker.script("coordinator",
      { status: "BLOCKED", summary: "a decision is missing", blocker: "which report should answer the finding?", action: "decide the report" },
      go())

    assert.equal((await startRun(h.deps, "ABC-1")).status, "stopped")
    const saved = h.tracker.comments.find((comment) => comment.marker === "Reviews")!
    assert.deepEqual((saved.data as { devEvidence?: Evidence[] }).devEvidence, [E1])
    assert.deepEqual(h.worker.callsOf("coordinator")[0]!.brief.evidence, [E1])

    const state = await resumeRun(h.deps, "ABC-1")

    assert.equal(state.status, "done")
    for (const role of ["reviewer.code", "reviewer.security", "reviewer.test"] as const) {
      assert.equal(h.worker.callsOf(role).length, 1, `${role} is not asked again`)
    }
    assert.deepEqual(h.worker.callsOf("coordinator")[1]!.brief.evidence, [E1])
  })
})
