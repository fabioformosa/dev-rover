import assert from "node:assert/strict"
import { mkdirSync, readFileSync, writeFileSync } from "node:fs"
import path from "node:path"
import { describe, it } from "node:test"
import type { DevRoverConfig } from "../../src/config/index.ts"
import { startRun } from "../../src/engine/engine.ts"
import type { Finding } from "../../src/engine/types.ts"
import { findings, go, harness, testConfig, testTask } from "../support/fakes.ts"
import { tempDir } from "../support/temp.ts"

const needs = (needsCheck: string, location = "src/export.ts:12"): Finding => ({
  severity: "MUST-FIX",
  title: `Prove the behaviour that ${needsCheck} covers`,
  location,
  needsCheck,
})

/** A GO verdict that lists the reviewer MUST-FIX as dropped with its reason. */
const goDropping = (role: string, title: string): unknown => ({
  ...(go() as Record<string, unknown>),
  dropped: [{ role, title, reason: "the finding is not a defect of this change" }],
})

/** The route's repositories, where only web-portal declares an e2e check. */
const portalChecks = (repo: string): DevRoverConfig => testConfig((config) => {
  if (repo === "web-portal") config.checks = [{ id: "e2e", run: "npm run e2e" }, ...config.checks]
})

const ROUTE = "## Summary\n\nShow the currency of every invoice.\n\n## Route\n\n1. billing-service, web-portal: show the currency\n"

describe("review — a finding that needs an undeclared check", () => {
  it("hands the finding to the coordinator intact without stopping, charging a development turn or running the command", async () => {
    const root = tempDir("dev-rover-needs-check-")
    const configPath = path.join(root, "ABC-1", "app", ".dev-rover", "repo.jsonc")
    mkdirSync(path.dirname(configPath), { recursive: true })
    const configText = JSON.stringify({ checks: [{ id: "test", run: "npm test" }] }, null, 2)
    writeFileSync(configPath, configText)
    const h = harness({ workspaceRoot: root })
    const finding: Finding = {
      severity: "MUST-FIX",
      title: "Prove the export command reports the rows",
      detail: "Run the dependency report and include the output lines that answer the finding.",
      location: "src/export.ts:12",
      needsCheck: "  npm run e2e --  --grep export  ",
    }
    h.worker.script("reviewer.test", findings(finding))
    h.worker.script("coordinator", goDropping("reviewer.test", finding.title))

    const state = await startRun(h.deps, "ABC-1")

    assert.equal(state.status, "done")
    assert.equal(state.stopReason, undefined)
    assert.equal(h.worker.callsOf("coordinator").length, 1)
    const reviews = h.worker.callsOf("coordinator")[0]!.brief.reviews!
    const forwarded = reviews.flatMap((review) => review.report.findings).find((entry) => entry.title === finding.title)
    assert.deepEqual(forwarded, finding)
    assert.equal(forwarded!.needsCheck, finding.needsCheck, "the exact needsCheck string is unchanged")
    assert.equal(h.worker.callsOf("dev").length, 1, "no development turn was charged before or after the coordinator")
    const undeclared = finding.needsCheck!.trim()
    assert.ok(h.checks.lists.flat().every((check) => check.run !== undeclared && check.run !== finding.needsCheck), "the engine never runs the undeclared command")
    assert.ok(!h.journal.includes(undeclared), "the undeclared command is never executed")
    assert.equal(readFileSync(configPath, "utf8"), configText, ".dev-rover/repo.jsonc is unchanged")
    assert.equal(h.git.files["."]?.[".dev-rover/repo.jsonc"], undefined)
  })

  it("is an ordinary MUST-FIX when the check is declared by its id and runs with the next development turn", async () => {
    const h = harness()
    h.worker.script("reviewer.test", findings(needs("test")))

    const state = await startRun(h.deps, "ABC-1")

    assert.equal(state.status, "done")
    assert.equal(state.devTurn, 2, "the declared-check MUST-FIX sent the change back to development")
    assert.equal(h.checks.calls, 2, "the declared check ran with the next development turn")
    assert.ok(h.checks.lists[1]!.some((check) => check.id === "test" && check.run === "npm test"))
    const second = h.worker.callsOf("dev")[1]!.brief.changeRequest
    assert.equal(second.length, 1)
    assert.equal(second[0]!.severity, "MUST-FIX")
    assert.equal(second[0]!.needsCheck, "test")
    assert.equal(h.worker.callsOf("coordinator")[0]!.brief.reviews!.flatMap((review) => review.report.findings)[0]!.needsCheck, "test")
  })

  it("is an ordinary MUST-FIX when the check is declared by its command line", async () => {
    const h = harness()
    h.worker.script("reviewer.test", findings(needs("npm   test")))

    const state = await startRun(h.deps, "ABC-1")

    assert.equal(state.status, "done")
    assert.equal(state.devTurn, 2, "whitespace does not change the command, so the finding is an ordinary MUST-FIX")
    assert.equal(h.checks.calls, 2, "the declared command ran with the next development turn")
    assert.equal(h.worker.callsOf("dev")[1]!.brief.changeRequest[0]!.title, "Prove the behaviour that npm   test covers")
    assert.equal(h.worker.callsOf("dev")[1]!.brief.changeRequest[0]!.needsCheck, "npm   test")
  })

  it("is an ordinary MUST-FIX when a multi-repository run names no repository", async () => {
    const h = harness({ task: testTask({ description: ROUTE }), repos: ["billing-service", "web-portal"] })
    const finding = needs("npm run e2e")
    h.worker.script("reviewer.test", findings(finding))

    const state = await startRun(h.deps, "ABC-1")

    assert.equal(state.status, "done")
    assert.equal(state.stopReason, undefined)
    assert.equal(h.worker.callsOf("coordinator").length, 2, "the ordinary review went on")
    const forwarded = h.worker.callsOf("coordinator")[0]!.brief.reviews!.flatMap((review) => review.report.findings)[0]
    assert.deepEqual(forwarded, finding)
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

    assert.equal(state.status, "done", "the sample names a declared check, so the ordinary flow continues")
    assert.equal(state.devTurn, 2, "the finding stayed an ordinary MUST-FIX")
  })

  it("compares the check with the declared checks of the repository the finding names", async () => {
    const h = harness({ task: testTask({ description: ROUTE }), repos: ["billing-service", "web-portal"], repoConfig: portalChecks })
    h.worker.script("reviewer.test", findings(needs("npm run e2e", "web-portal: src/page.ts:12")))

    const state = await startRun(h.deps, "ABC-1")

    assert.equal(state.status, "done", "web-portal declares the check the finding names")
    assert.equal(state.devTurn, 2, "the finding stayed an ordinary MUST-FIX")
  })

  it("hands a finding naming another repository's undeclared check to the coordinator intact", async () => {
    const h = harness({ task: testTask({ description: ROUTE }), repos: ["billing-service", "web-portal"], repoConfig: portalChecks })
    const finding = needs("npm run e2e", "billing-service: src/service.ts:12")
    h.worker.script("reviewer.test", findings(finding))
    h.worker.script("coordinator", goDropping("reviewer.test", finding.title))

    const state = await startRun(h.deps, "ABC-1")

    assert.equal(state.status, "done")
    assert.equal(state.stopReason, undefined)
    assert.equal(h.worker.callsOf("coordinator").length, 1)
    const forwarded = h.worker.callsOf("coordinator")[0]!.brief.reviews!.flatMap((review) => review.report.findings)[0]
    assert.deepEqual(forwarded, finding)
    assert.equal(state.devTurn, 1, "no development turn was charged before the coordinator")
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
    assert.equal(h.worker.callsOf("dev").length, 2, "no development turn started for the follow-up")
    const forwarded = h.worker.callsOf("coordinator")[1]!.brief.reviews!.flatMap((review) => review.report.findings)
      .find((finding) => finding.needsCheck === "npm run e2e")
    assert.deepEqual(forwarded, needs("npm run e2e"))
    assert.equal(state.lastReview!.findings.find((finding) => finding.needsCheck === "npm run e2e")!.severity, "NOTE-LARGE")
  })

  it("hands the finding to the coordinator when it names the work item's own change, without stopping", async () => {
    const finding = needs("npm run e2e")
    const h = harness()
    h.worker.script("reviewer.test", go(), findings(finding))
    h.worker.script("coordinator", go(), goDropping("reviewer.test", finding.title))
    h.git.mergeQueue = [conflict]
    h.git.diffText = [
      "diff --git a/src/export.ts b/src/export.ts",
      "--- a/src/export.ts",
      "+++ b/src/export.ts",
      "@@ -10,6 +10,6 @@",
      "+export const resolved = true",
    ].join("\n")

    const state = await startRun(h.deps, "ABC-1")

    assert.equal(state.status, "done")
    assert.equal(state.stopReason, undefined)
    assert.equal(h.worker.callsOf("coordinator").length, 2, "the coordinator saw the second round")
    const forwarded = h.worker.callsOf("coordinator")[1]!.brief.reviews!.flatMap((review) => review.report.findings)
      .find((entry) => entry.title === finding.title)
    assert.deepEqual(forwarded, finding)
  })
})
