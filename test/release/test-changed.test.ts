import assert from "node:assert/strict"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { test } from "node:test"
import { planChangedTests } from "../../scripts/test-changed.ts"
import { testFiles } from "../../scripts/test-shards.ts"

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..")

test("changing mapping maps web, tooling/support and test-only files to relevant tests", () => {
  const web = planChangedTests(["web/src/api.ts"], ROOT)
  assert.equal(web.fallback, undefined)
  assert.deepEqual(web.webTests, ["web/src/api.test.ts"])
  assert.deepEqual(web.nodeTests, [])

  const webTest = planChangedTests(["web/src/App.test.tsx"], ROOT)
  assert.deepEqual(webTest.webTests, ["web/src/App.test.tsx"])

  const nodeTest = planChangedTests(["test/command/parse.test.ts"], ROOT)
  assert.deepEqual(nodeTest.nodeTests, ["test/command/parse.test.ts"])

  const support = planChangedTests(["test/support/temp.ts"], ROOT)
  assert.equal(support.fallback, undefined)
  assert.ok(support.nodeTests.includes("test/support/temp.test.ts"), "the support test itself runs")
  assert.ok(support.nodeTests.some((file) => file.startsWith("test/adapters/")), "tests importing the support helper run")
  assert.ok(support.nodeTests.length < testFiles().length, "mapping is narrower than the full suite")

  const fakeLlm = planChangedTests(["test/support/fake-llm.ts"], ROOT)
  assert.equal(fakeLlm.fallback, undefined)
  assert.ok(fakeLlm.nodeTests.some((file) => file.startsWith("test/plugin/")), "transitive dependants of plugin-host run")

  const script = planChangedTests(["scripts/test-shards.ts"], ROOT)
  assert.equal(script.fallback, undefined)
  assert.ok(script.nodeTests.includes("test/release/shards.test.ts"))
  assert.ok(script.nodeTests.includes("test/release/check-config.test.ts"))

  const tooling = planChangedTests(["tooling/sonar/eslint.config.js"], ROOT)
  assert.equal(tooling.fallback, undefined)
  assert.ok(tooling.nodeTests.includes("test/release/check-config.test.ts"))
})

test("shared/core changes keep the full-suite fallback and docs-only changes run nothing", () => {
  for (const file of ["src/engine/types.ts", "src/index.ts", "schema/repo.schema.json", "package.json", "vite.web.config.ts"]) {
    const plan = planChangedTests([file], ROOT)
    assert.equal(plan.fallback, "shared", `${file} is a shared change`)
    assert.deepEqual(plan.nodeTests, [])
    assert.deepEqual(plan.webTests, [])
  }
  const mapped = planChangedTests(["src/adapters/local-md.ts"], ROOT)
  assert.equal(mapped.fallback, undefined)
  assert.deepEqual(mapped.nodeTests, ["test/adapters/local-md.test.ts"])

  const docs = planChangedTests(["docs/design.md", "README.md", "notes.txt"], ROOT)
  assert.equal(docs.docsOnly, true)
  assert.deepEqual(docs.code, [])
  assert.equal(docs.fallback, undefined)
  assert.deepEqual(docs.nodeTests, [])
  assert.deepEqual(docs.webTests, [])
})
