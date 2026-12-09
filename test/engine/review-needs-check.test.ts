import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { describe, it } from "node:test"
import type { DevRoverConfig } from "../../src/config/index.ts"
import { startRun } from "../../src/engine/engine.ts"
import type { Finding } from "../../src/engine/types.ts"
import { findings, go, harness, mustFix, testConfig, testTask } from "../support/fakes.ts"

const needs = (needsCheck: string, location = "src/export.ts:12"): Finding => ({
  severity: "MUST-FIX",
  title: `Prove the behaviour that ${needsCheck} covers`,
  location,
  needsCheck,
})

/** The route's repositories, where only web-portal declares an e2e check. */
const portalChecks = (repo: string): DevRoverConfig => testConfig((config) => {
  if (repo === "web-portal") config.checks = [{ id: "e2e", run: "npm run e2e" }, ...config.checks]
})

const ROUTE = "## Summary\n\nShow the currency of every invoice.\n\n## Route\n\n1. billing-service, web-portal: show the currency\n"

describe("review — a finding that needs an undeclared check", () => {
  it("stops before the coordinator, without charging a development turn", async () => {
    const h = harness()
    h.worker.script("reviewer.test", findings(needs("npm run e2e")))

    const state = await startRun(h.deps, "ABC-1")

    assert.equal(state.status, "stopped")
    assert.equal(state.devTurn, 1, "no development turn was charged")
    assert.equal(h.worker.callsOf("coordinator").length, 0, "the coordinator never ran")
    assert.equal(h.worker.callsOf("dev").length, 1)
    assert.ok(!h.tracker.written().includes("Change request"))
  })

  it("names the check and the repository in the stop and in the action the human reads", async () => {
    const h = harness()
    h.worker.script("reviewer.test", findings(needs("npm run e2e")))

    const state = await startRun(h.deps, "ABC-1")

    assert.match(state.stopReason!, /npm run e2e/)
    assert.match(state.stopReason!, /the project/)
    assert.match(state.stopAction!, /npm run e2e/)
    assert.match(state.stopAction!, /the project's \.dev-rover\/repo\.jsonc/)
  })

  it("behaves as today when the check is declared by its id", async () => {
    const h = harness()
    h.worker.script("reviewer.test", findings(needs("test")))
    h.worker.script("coordinator", findings(mustFix("Missing header row")), go())

    const state = await startRun(h.deps, "ABC-1")

    assert.equal(state.status, "done")
    assert.equal(h.worker.callsOf("coordinator").length, 2, "the ordinary review went on")
    assert.equal(state.devTurn, 2, "the declared-check MUST-FIX sent the change back to development")
  })

  it("behaves as today when the check is declared by its command line", async () => {
    const h = harness()
    h.worker.script("reviewer.test", findings(needs("npm   test")))

    const state = await startRun(h.deps, "ABC-1")

    assert.equal(state.status, "done")
    assert.equal(state.devTurn, 2, "whitespace does not change the command, so the finding is an ordinary MUST-FIX")
    assert.equal(h.worker.callsOf("dev")[1]!.brief.changeRequest[0]!.title, "Prove the behaviour that npm   test covers")
  })

  it("is an ordinary MUST-FIX when a multi-repository run names no repository", async () => {
    const h = harness({ task: testTask({ description: ROUTE }), repos: ["billing-service", "web-portal"] })
    h.worker.script("reviewer.test", findings(needs("npm run e2e")))

    const state = await startRun(h.deps, "ABC-1")

    assert.equal(state.status, "done")
    assert.ok(h.worker.callsOf("coordinator").length >= 1, "ambiguity must not stop the run")
    assert.equal(state.devTurn, 2)
  })

  it("behaves as today when the sample the playbook shows is copied against a declared check", async () => {
    const playbook = readFileSync(new URL("../../skills/dev-rover/roles/reviewer.md", import.meta.url), "utf8")
    const sample = /"needsCheck": "([^"]+)"/.exec(playbook)?.[1]
    assert.ok(sample, "the playbook shows a needsCheck sample")
    // Either plain form matches this check; a composite `id: command` matches neither half.
    const h = harness({ config: testConfig((config) => { config.checks = [{ id: "e2e", run: "npm run e2e" }, ...config.checks] }) })
    h.worker.script("reviewer.test", findings(needs(sample)))

    const state = await startRun(h.deps, "ABC-1")

    assert.equal(state.status, "done", "the sample names a declared check, so the run does not stop")
    assert.equal(state.devTurn, 2, "the finding stayed an ordinary MUST-FIX")
  })

  it("compares the check with the declared checks of the repository the finding names", async () => {
    const h = harness({ task: testTask({ description: ROUTE }), repos: ["billing-service", "web-portal"], repoConfig: portalChecks })
    h.worker.script("reviewer.test", findings(needs("npm run e2e", "web-portal: src/page.ts:12")))

    const state = await startRun(h.deps, "ABC-1")

    assert.equal(state.status, "done", "web-portal declares the check the finding names")
    assert.equal(state.devTurn, 2, "the finding stayed an ordinary MUST-FIX")
  })

  it("stops when the repository a finding names does not declare its check", async () => {
    const h = harness({ task: testTask({ description: ROUTE }), repos: ["billing-service", "web-portal"], repoConfig: portalChecks })
    h.worker.script("reviewer.test", findings(needs("npm run e2e", "billing-service: src/service.ts:12")))

    const state = await startRun(h.deps, "ABC-1")

    assert.equal(state.status, "stopped")
    assert.match(state.stopReason!, /billing-service/)
    assert.match(state.stopAction!, /billing-service's \.dev-rover\/repo\.jsonc/)
    assert.equal(h.worker.callsOf("coordinator").length, 0)
    assert.equal(state.devTurn, 1)
  })
})

describe("review — a needsCheck finding from main content", () => {
  const conflict = { kind: "conflict" as const, files: ["src/export.ts"], base: "main0" }

  it("does not stop the run when the finding is a follow-up from content identical to main", async () => {
    const h = harness()
    h.worker.script("reviewer.test", go(), findings(needs("npm run e2e")))
    h.git.mergeQueue = [conflict]
    h.git.diffText = ""

    const state = await startRun(h.deps, "ABC-1")

    assert.equal(state.status, "done")
    assert.equal(h.worker.callsOf("coordinator").length, 2, "the coordinator still gives the verdict")
    assert.equal(h.worker.callsOf("dev").length, 2, "no development turn started")
  })

  it("stops the run when the same finding names the work item's own change", async () => {
    const h = harness()
    h.worker.script("reviewer.test", go(), findings(needs("npm run e2e")))
    h.git.mergeQueue = [conflict]
    h.git.diffText = [
      "diff --git a/src/export.ts b/src/export.ts",
      "--- a/src/export.ts",
      "+++ b/src/export.ts",
      "@@ -10,6 +10,6 @@",
      "+export const resolved = true",
    ].join("\n")

    const state = await startRun(h.deps, "ABC-1")

    assert.equal(state.status, "stopped")
    assert.match(state.stopReason!, /npm run e2e/)
    assert.equal(h.worker.callsOf("coordinator").length, 1, "the coordinator never saw the second round")
  })
})
