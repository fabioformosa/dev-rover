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

test("repo.jsonc declares the check orchestrator as its repository check without stale comments", () => {
  const text = read(".dev-rover/repo.jsonc")
  const errors: ParseError[] = []
  const config = parse(text, errors) as { checks?: Array<{ id: string; run: string; timeout?: string }> }
  assert.deepEqual(errors, [])
  assert.deepEqual(config.checks, [{ id: "checks", run: "node scripts/check-orchestrator.ts", timeout: "60m" }])
  const pkg = JSON.parse(read("package.json")) as { scripts: Record<string, string> }
  assert.equal(pkg.scripts["check:parallel"], config.checks![0]!.run)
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
    "test-plugin": 30 * 60_000,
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

test("existing documented commands still cover the full corresponding suites", () => {
  const pkg = JSON.parse(read("package.json")) as { scripts: Record<string, string> }
  assert.equal(pkg.scripts["test"], 'node scripts/test-suite.ts "test/**/*.test.ts"')
  assert.equal(pkg.scripts["typecheck"], "tsc --noEmit && tsc -p web/tsconfig.json --noEmit")
  assert.equal(pkg.scripts["lint"], "eslint --config tooling/sonar/eslint.config.js .")
  assert.equal(pkg.scripts["test:web"], "vitest run --config vitest.web.config.ts")
  assert.equal(pkg.scripts["test:e2e:web"], "node scripts/e2e-build.ts && playwright test --config playwright.config.ts")
  assert.equal(pkg.scripts["check:parallel"], "node scripts/check-orchestrator.ts")
  const shardScript = read("scripts/test-shard.ts")
  assert.ok(shardScript.includes("...args.slice(1), ...SHARDS[name]"), "test-shard passes the shard's files to test-suite")
})
