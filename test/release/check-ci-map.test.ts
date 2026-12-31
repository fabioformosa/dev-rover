import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { mkdirSync, writeFileSync } from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { test } from "node:test"
import { FACETS } from "../../scripts/check-cache.ts"
import { buildGateMap, loadGateMap, renderGateMap, requiredGaps, workflowJobs, workflowTriggers } from "../../scripts/check-ci-map.ts"
import { tempDir } from "../support/temp.ts"

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..")
const SCRIPT = path.join(ROOT, "scripts", "check-ci-map.ts")

function entryMap(entries: ReturnType<typeof buildGateMap>): Map<string, ReturnType<typeof buildGateMap>[number]> {
  return new Map(entries.map((entry) => [entry.facet, entry]))
}

test("the repository gate map covers every required facet and flags optional facets explicitly", () => {
  const entries = loadGateMap(ROOT)
  const byFacet = entryMap(entries)
  for (const facet of FACETS) {
    assert.ok(byFacet.has(facet), `facet ${facet} appears in the gate map`)
  }
  for (const facet of ["typecheck", "lint", "test-plugin", "test-contract", "test-rest", "test-node", "test-web", "test-e2e-web", "coverage"]) {
    assert.equal(byFacet.get(facet)?.status, "covered", `${facet} has a complete integration gate`)
    assert.equal(byFacet.get(facet)?.requirement, "required", `${facet} is required`)
  }
  assert.match(byFacet.get("test-e2e-web")?.ci ?? "", /ci\.yml#e2e/)
  for (const facet of ["packaging", "build", "test-budget", "changed-selection"]) {
    assert.equal(byFacet.get(facet)?.requirement, "optional", `${facet} is optional`)
  }
  assert.equal(byFacet.get("packaging")?.status, "release-only")
  assert.equal(byFacet.get("build")?.status, "release-only")
  assert.equal(byFacet.get("test-budget")?.status, "missing")
  assert.equal(byFacet.get("changed-selection")?.status, "local-only")
  assert.match(byFacet.get("packaging")?.ci ?? "", /release\.yml#check/)
  assert.deepEqual(requiredGaps(entries), [], "no required facet is missing from the integration path")
  const table = renderGateMap(entries)
  assert.match(table, /test-e2e-web/)
  assert.match(table, /REQUIRED/)
  assert.match(table, /OPTIONAL/)
  const markdown = renderGateMap(entries, "markdown")
  assert.match(markdown, /^\| Facet \| Local \| CI \| Requirement \| Status \|/m)
  assert.match(markdown, /\*\*COVERED\*\*/)
})

test("gate map detects Playwright with browser setup, packaging and budget once an integration workflow runs them", () => {
  const ci = [
    "on:",
    "  push:",
    "  pull_request:",
    "    branches: [main]",
    "jobs:",
    "  e2e:",
    "    runs-on: ubuntu-latest",
    "    steps:",
    "      - run: npx playwright install --with-deps chromium",
    "      - run: npm run test:e2e:web",
    "  package:",
    "    runs-on: ubuntu-latest",
    "    steps:",
    "      - run: npm pack --pack-destination \"$RUNNER_TEMP\"",
    "  budget:",
    "    runs-on: ubuntu-latest",
    "    steps:",
    "      - run: npm run test:budget",
    "",
  ].join("\n")
  const entries = buildGateMap([{ file: "ci.yml", content: ci }], { prepack: "npm run build" })
  const byFacet = entryMap(entries)
  assert.equal(byFacet.get("test-e2e-web")?.status, "covered")
  assert.equal(byFacet.get("test-e2e-web")?.ci, "ci.yml#e2e")
  assert.equal(byFacet.get("test-e2e-web")?.requirement, "required")
  assert.equal(byFacet.get("packaging")?.status, "covered")
  assert.equal(byFacet.get("build")?.status, "covered")
  assert.equal(byFacet.get("test-budget")?.status, "covered")
  assert.equal(byFacet.get("lint")?.status, "missing")
  assert.ok(requiredGaps(entries).some((entry) => entry.facet === "lint"), "a missing required facet is flagged")
})

test("Playwright without browser setup is partial and a missing required facet fails the gate CLI", () => {
  const noSetup = [
    "on:",
    "  push:",
    "jobs:",
    "  e2e:",
    "    runs-on: ubuntu-latest",
    "    steps:",
    "      - run: npm run test:e2e:web",
    "",
  ].join("\n")
  const noSetupEntries = buildGateMap([{ file: "ci.yml", content: noSetup }], {})
  const e2e = entryMap(noSetupEntries).get("test-e2e-web")
  assert.equal(e2e?.status, "partial")
  assert.match(e2e?.ci ?? "", /missing browser setup/)
  assert.ok(requiredGaps(noSetupEntries).some((entry) => entry.facet === "test-e2e-web"))

  const root = tempDir("dev-rover-ci-map-gate-")
  mkdirSync(path.join(root, ".github", "workflows"), { recursive: true })
  writeFileSync(path.join(root, ".github", "workflows", "ci.yml"), noSetup)
  writeFileSync(path.join(root, "package.json"), JSON.stringify({ scripts: {} }))
  const env = { ...process.env, DEV_ROVER_CONTAINED_ENTRY: "1" }
  const failed = spawnSync(process.execPath, [SCRIPT, "--json"], { cwd: root, env, encoding: "utf8", windowsHide: true })
  assert.equal(failed.status, 1, "a missing required integration gate must fail the check")
  const report = JSON.parse(failed.stdout) as { ok: boolean; requiredGaps: Array<{ facet: string }> }
  assert.equal(report.ok, false)
  assert.ok(report.requiredGaps.some((entry) => entry.facet === "test-e2e-web"))

  const healthy = spawnSync(process.execPath, [SCRIPT, "--json"], { cwd: ROOT, env, encoding: "utf8", windowsHide: true })
  assert.equal(healthy.status, 0, healthy.stderr)
  assert.equal((JSON.parse(healthy.stdout) as { ok: boolean }).ok, true)
})

test("workflow parsing reads triggers and job blocks without top-level keys", () => {
  assert.deepEqual(workflowTriggers("on:\n  push:\n  pull_request:\n    branches: [main]\n"), ["push", "pull_request"])
  assert.deepEqual(workflowTriggers("on:\n  release:\n    types: [published]\n"), ["release"])
  assert.deepEqual(workflowTriggers("on: [push, workflow_dispatch]\n"), ["push", "workflow_dispatch"])
  const jobs = workflowJobs("name: CI\non:\n  push:\njobs:\n  lint:\n    runs-on: ubuntu-latest\n    steps:\n      - run: npm run lint\n  web:\n    runs-on: ubuntu-latest\n    steps:\n      - run: npm run test:web\npermissions:\n  contents: read\n")
  assert.deepEqual(Object.keys(jobs), ["lint", "web"])
  assert.match(jobs.lint ?? "", /npm run lint/)
  assert.match(jobs.web ?? "", /npm run test:web/)
})
