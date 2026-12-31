import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { test } from "node:test"
import { parse, type ParseError } from "jsonc-parser"
import { REPOSITORY_CHECKS } from "../../scripts/check-orchestrator.ts"
import { SHARDS } from "../../scripts/test-shards.ts"

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..")
const read = (relative: string) => readFileSync(path.join(ROOT, relative), "utf8")

function configNumber(text: string, key: string): number {
  const match = new RegExp(`${key}:\\s*(\\d[\\d_]*)`).exec(text)
  assert.ok(match, `${key} is declared`)
  return Number(match[1]!.replaceAll("_", ""))
}

test("repo.jsonc declares the affected check orchestrator as its repository check without stale comments", () => {
  const text = read(".dev-rover/repo.jsonc")
  const errors: ParseError[] = []
  const config = parse(text, errors) as { checks?: Array<{ id: string; run: string; timeout?: string }> }
  assert.deepEqual(errors, [])
  assert.deepEqual(config.checks, [{ id: "checks", run: "node scripts/check-orchestrator.ts --affected", timeout: "60m" }])
  const pkg = JSON.parse(read("package.json")) as { scripts: Record<string, string> }
  assert.equal(pkg.scripts["check:parallel"], "node scripts/check-orchestrator.ts")
  assert.equal(pkg.scripts["check:full"], "node scripts/check-orchestrator.ts --full")
  assert.equal(pkg.scripts["check:affected"], config.checks![0]!.run)
  assert.equal(pkg.scripts["check:integration"], "node scripts/check-integration.ts")
  assert.match(text, /DEV_ROVER_CHECK_MODE=full/)
  assert.doesNotMatch(text, /Separate checks, not one/)
  assert.doesNotMatch(text, /node scripts\/test-shard\.ts/)
  assert.doesNotMatch(text, /three Node shards/)
})

test("the orchestrator's default plan runs every repository check command exactly once", () => {
  const ids = REPOSITORY_CHECKS.map((check) => check.id)
  assert.equal(new Set(ids).size, ids.length, "check ids are unique")
  for (const expected of ["typecheck", "lint", "test-web", "test-e2e-web", ...Object.keys(SHARDS).map((shard) => `test-${shard}`)]) {
    assert.ok(ids.includes(expected), `the default plan includes ${expected}`)
  }
  const runs = REPOSITORY_CHECKS.map((check) => check.run)
  assert.equal(new Set(runs).size, runs.length, "every declared command is distinct")
  assert.ok(runs.includes("npm run typecheck"))
  assert.ok(runs.includes("npm run lint"))
  assert.ok(runs.includes("npm run test:web"))
  assert.ok(runs.includes("npm run test:e2e:web"))
  for (const shard of Object.keys(SHARDS)) assert.ok(runs.includes(`node scripts/test-shard.ts ${shard}`))
})

test("no orchestrator check timeout exceeds the timeout declared before the orchestrator", () => {
  const previous: Record<string, number> = {
    typecheck: 10 * 60_000,
    lint: 20 * 60_000,
    "test-plugin": 45 * 60_000,
    "test-contract": 20 * 60_000,
    "test-rest": 30 * 60_000,
    "test-web": 10 * 60_000,
    "test-e2e-web": 30 * 60_000,
  }
  assert.deepEqual(
    REPOSITORY_CHECKS.map((check) => check.id).sort((left, right) => left.localeCompare(right)),
    Object.keys(previous).sort((left, right) => left.localeCompare(right)),
  )
  for (const check of REPOSITORY_CHECKS) {
    const before = previous[check.id]!
    assert.ok(check.timeoutMs !== undefined, `${check.id} declares an explicit timeout`)
    assert.ok(check.timeoutMs <= before, `${check.id} timeout ${check.timeoutMs}ms exceeds the previous ${before}ms`)
  }
})

test("web test and hook timeouts stay above the global async budget with bounded workers", () => {
  const config = read("vitest.web.config.ts")
  const setup = read("web/src/test-setup.ts")
  const asyncTimeout = configNumber(setup, "asyncUtilTimeout")
  assert.ok(configNumber(config, "testTimeout") >= 120_000)
  assert.ok(configNumber(config, "hookTimeout") >= 120_000)
  assert.ok(configNumber(config, "testTimeout") > asyncTimeout)
  assert.ok(configNumber(config, "hookTimeout") > asyncTimeout)
  assert.equal(configNumber(config, "maxWorkers"), 2)
})

test("the plugin shard ceiling covers the chat suite timeout and stays under the outer check timeout", () => {
  const plugin = REPOSITORY_CHECKS.find((check) => check.id === "test-plugin")
  assert.ok(plugin)
  const ceiling = plugin.timeoutMs
  assert.ok(ceiling !== undefined)
  assert.equal(ceiling, 45 * 60_000)
  const chat = read("test/plugin/chat.test.ts")
  const chatMatch = /describe\("plugin in OpenCode — chat",\s*\{\s*timeout:\s*(\d[\d_]*)\s*\}/.exec(chat)
  assert.ok(chatMatch, "chat.test.ts declares its whole-file timeout")
  const chatTimeout = Number(chatMatch[1]!.replaceAll("_", ""))
  assert.ok(ceiling > chatTimeout, `plugin shard ceiling ${ceiling}ms leaves no headroom over chat timeout ${chatTimeout}ms`)
  const repo = read(".dev-rover/repo.jsonc")
  const outer = /"timeout":\s*"(\d+)m"/.exec(repo)
  assert.ok(outer, "repo.jsonc declares the orchestrator check timeout")
  assert.ok(Number(outer[1]) * 60_000 > ceiling, "the 60m outer check timeout leaves headroom above the plugin shard ceiling")
})

test("existing documented commands still cover the full corresponding suites through the reuse layer", () => {
  const pkg = JSON.parse(read("package.json")) as { scripts: Record<string, string> }
  assert.equal(pkg.scripts["test"], 'node scripts/test-suite.ts "test/**/*.test.ts"')
  assert.equal(pkg.scripts["typecheck"], "node scripts/check-facet.ts typecheck")
  assert.equal(pkg.scripts["lint"], "node scripts/check-facet.ts lint")
  assert.equal(pkg.scripts["test:web"], "node scripts/check-facet.ts test-web")
  assert.equal(pkg.scripts["test:e2e:web"], "node scripts/run-contained.ts --shell \"node scripts/e2e-build.ts && playwright test --config playwright.config.ts\"")
  assert.equal(pkg.scripts["check:parallel"], "node scripts/check-orchestrator.ts")
  const facet = read("scripts/check-facet.ts")
  assert.match(facet, /typecheck: "tsc --noEmit && tsc -p web\/tsconfig\.json --noEmit"/)
  assert.match(facet, /lint: "eslint --config tooling\/sonar\/eslint\.config\.js \."/)
  assert.match(facet, /"test-web": "vitest run --config vitest\.web\.config\.ts"/)
  assert.match(facet, /"test-e2e-web": "node scripts\/e2e-build\.ts && playwright test --config playwright\.config\.ts"/)
  const shardScript = read("scripts/test-shard.ts")
  assert.ok(shardScript.includes("...args.slice(1), ...SHARDS[name]"), "test-shard passes the shard's files to test-suite")
  assert.doesNotMatch(shardScript, /--test-concurrency=2/, "shard concurrency is derived from available CPUs, not fixed at 2")
  assert.match(shardScript, /defaultShardConcurrency/)
  const suite = read("scripts/test-suite.ts")
  assert.match(suite, /lookupTaskFacet/)
  assert.match(suite, /recordTaskFacet/)
  assert.match(suite, /acquireSlotSync/)
})
