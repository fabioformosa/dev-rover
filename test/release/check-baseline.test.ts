import assert from "node:assert/strict"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { test } from "node:test"
import {
  BASELINE_SCENARIOS,
  buildScenarioChecks,
  formatBaselineMarkdown,
  formatBaselineSummary,
  formatBaselineTasks,
  type BaselineReport,
} from "../../scripts/check-baseline.ts"
import { REPOSITORY_CHECKS } from "../../scripts/check-orchestrator.ts"

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..")

function scenario(id: string) {
  const found = BASELINE_SCENARIOS.find((entry) => entry.id === id)
  assert.ok(found, `scenario ${id} exists`)
  return found
}

test("baseline scenarios resolve to the concrete checks check:changed would run", () => {
  const web = buildScenarioChecks(scenario("web"), ROOT)
  assert.deepEqual(web.map((check) => check.id), ["typecheck", "test-web"])
  assert.match(web[1]!.run, /web\/src\/api\.test\.ts/)

  const engine = buildScenarioChecks(scenario("engine"), ROOT)
  assert.deepEqual(engine.map((check) => check.id), ["typecheck", "test-node"])
  assert.match(engine[1]!.run, /test\/engine\/verdict\.test\.ts/)

  const adapter = buildScenarioChecks(scenario("adapter"), ROOT)
  assert.deepEqual(adapter.map((check) => check.id), ["typecheck", "test-node"])
  assert.match(adapter[1]!.run, /test\/adapters\/local-md\.test\.ts/)

  const shared = buildScenarioChecks(scenario("shared-types"), ROOT)
  assert.deepEqual(shared.map((check) => check.id), ["typecheck", "test-node"])
  assert.match(shared[1]!.run, /test\/\*\*\/\*\.test\.ts/)

  const docs = buildScenarioChecks(scenario("docs"), ROOT)
  assert.deepEqual(docs.map((check) => check.id), ["typecheck"])

  const full = buildScenarioChecks(scenario("full"), ROOT)
  assert.deepEqual(full.map((check) => check.id), REPOSITORY_CHECKS.map((check) => check.id))
})

test("baseline report prints wall, queue, critical path and reused results separately", () => {
  const report: BaselineReport = {
    schemaVersion: 1,
    generatedAt: "2026-12-31T00:00:00.000Z",
    environment: {
      revision: "abc123",
      branch: "main",
      dirty: false,
      node: "v24.11.1",
      platform: "win32",
      arch: "x64",
      cpus: 12,
      slotBudget: 12,
      fingerprint: "fingerprint",
      cacheState: "isolated",
      slotState: "isolated",
    },
    contention: null,
    runs: [
      {
        scenario: "web",
        mode: "cold",
        description: "web change",
        changedFiles: ["web/src/api.ts"],
        concurrency: 1,
        cacheEntriesBefore: 0,
        cacheEntriesAfter: 1,
        treeUnchanged: true,
        ok: true,
        totalMs: 12_400,
        criticalPath: { taskIds: ["typecheck", "test-web"], totalMs: 12_100, queueMs: 3_000 },
        tasks: [
          { id: "typecheck", run: "npm run typecheck", status: "passed", wallMs: 12_400, queueMs: 3_000, durationMs: 9_400, reused: false },
          { id: "test-web", run: "node vitest", status: "passed", wallMs: 200, queueMs: 0, durationMs: 180, reused: true, recordedMs: 12_600 },
        ],
        reused: [
          { id: "test-web", run: "node vitest", status: "passed", wallMs: 200, queueMs: 0, durationMs: 180, reused: true, recordedMs: 12_600 },
        ],
      },
    ],
  }
  const summary = formatBaselineSummary(report)
  assert.match(summary, /scenario\s+mode\s+total\s+critical path\s+queue\s+reused/)
  assert.match(summary, /web\s+cold\s+12\.4s\s+typecheck -> test-web\s+3\.00s\s+test-web \(recorded 12\.6s\)/)
  const tasks = formatBaselineTasks(report)
  assert.match(tasks, /web\s+cold\s+typecheck\s+12\.4s\s+3\.00s\s+9\.40s\s+RUN/)
  assert.match(tasks, /web\s+cold\s+test-web\s+200ms\s+0ms\s+180ms\s+REUSE \(recorded 12\.6s\)/)
  const markdown = formatBaselineMarkdown(report)
  assert.match(markdown, /\| Scenario \| Mode \| Total \| Critical path \| Queue \| Reused \|/)
  assert.match(markdown, /\| web \| cold \| 12\.4s \| typecheck -> test-web \| 3\.00s \|/)
})
