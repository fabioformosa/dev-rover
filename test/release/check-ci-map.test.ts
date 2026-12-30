import assert from "node:assert/strict"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { test } from "node:test"
import { FACETS } from "../../scripts/check-cache.ts"
import { buildGateMap, loadGateMap, renderGateMap, workflowJobs, workflowTriggers } from "../../scripts/check-ci-map.ts"

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..")

function entryMap(entries: ReturnType<typeof buildGateMap>): Map<string, ReturnType<typeof buildGateMap>[number]> {
  return new Map(entries.map((entry) => [entry.facet, entry]))
}

test("the repository gate map covers every local facet and flags the missing integration gates", () => {
  const entries = loadGateMap(ROOT)
  const byFacet = entryMap(entries)
  for (const facet of FACETS) {
    assert.ok(byFacet.has(facet), `facet ${facet} appears in the gate map`)
  }
  assert.equal(byFacet.get("typecheck")?.status, "covered")
  assert.equal(byFacet.get("lint")?.status, "covered")
  assert.equal(byFacet.get("test-plugin")?.status, "covered")
  assert.equal(byFacet.get("test-contract")?.status, "covered")
  assert.equal(byFacet.get("test-rest")?.status, "covered")
  assert.equal(byFacet.get("test-node")?.status, "covered")
  assert.equal(byFacet.get("test-web")?.status, "covered")
  assert.equal(byFacet.get("coverage")?.status, "covered")
  assert.equal(byFacet.get("test-e2e-web")?.status, "missing", "Playwright is local-only today")
  assert.equal(byFacet.get("packaging")?.status, "release-only")
  assert.equal(byFacet.get("build")?.status, "release-only")
  assert.equal(byFacet.get("test-budget")?.status, "missing")
  assert.equal(byFacet.get("changed-selection")?.status, "local-only")
  assert.match(byFacet.get("packaging")?.ci ?? "", /release\.yml#check/)
  const table = renderGateMap(entries)
  assert.match(table, /test-e2e-web/)
  assert.match(table, /MISSING/)
  const markdown = renderGateMap(entries, "markdown")
  assert.match(markdown, /^\| Facet \| Local \| CI \| Status \|/m)
  assert.match(markdown, /\*\*MISSING\*\*/)
})

test("gate map detects Playwright, packaging and budget once an integration workflow runs them", () => {
  const ci = [
    "on:",
    "  push:",
    "  pull_request:",
    "    branches: [main]",
    "jobs:",
    "  e2e:",
    "    runs-on: ubuntu-latest",
    "    steps:",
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
  assert.equal(byFacet.get("packaging")?.status, "covered")
  assert.equal(byFacet.get("build")?.status, "covered")
  assert.equal(byFacet.get("test-budget")?.status, "covered")
  assert.equal(byFacet.get("lint")?.status, "missing")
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
