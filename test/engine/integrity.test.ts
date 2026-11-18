import assert from "node:assert/strict"
import { describe, it } from "node:test"
import { integrityFindings } from "../../src/engine/integrity.ts"

const fileDiff = (file: string, lines: string[]) =>
  [`diff --git a/${file} b/${file}`, `--- a/${file}`, `+++ b/${file}`, "@@ -1,3 +1,3 @@", ...lines].join("\n")

describe("integrityFindings", () => {
  it("accepts an ordinary change", () => {
    const diff = fileDiff("src/sum.ts", ["-export const sum = (a, b) => a - b", "+export const sum = (a, b) => a + b"])

    assert.deepEqual(integrityFindings(diff), [])
  })

  it("flags new lint and type-check suppressions", () => {
    const diff = fileDiff("src/a.ts", ["+// @ts-ignore", "+// eslint-disable-next-line no-console", "+int x = 1; // NOSONAR"])

    const findings = integrityFindings(diff)

    assert.equal(findings.length, 3)
    assert.ok(findings.every((f) => f.severity === "MUST-FIX" && f.source === "integrity-guard"))
    assert.ok(findings.every((f) => f.location === "src/a.ts"))
  })

  it("flags skipped or disabled tests", () => {
    const diff = [
      fileDiff("test/a.test.ts", ["+it.skip('works', () => {})"]),
      fileDiff("src/test/java/AppTest.java", ["+  @Disabled", "+  @Test void works() {}"]),
      fileDiff("tests/test_app.py", ["+@pytest.mark.skip(reason='flaky')"]),
    ].join("\n")

    assert.equal(integrityFindings(diff).length, 3)
  })

  it("ignores suppressions that were removed", () => {
    const diff = fileDiff("src/a.ts", ["-// @ts-ignore", "-it.skip('x')"])

    assert.deepEqual(integrityFindings(diff), [])
  })

  it("flags a deleted test file", () => {
    const diff = ["diff --git a/test/sum.test.ts b/test/sum.test.ts", "deleted file mode 100644", "--- a/test/sum.test.ts", "+++ /dev/null"].join("\n")

    const findings = integrityFindings(diff)

    assert.equal(findings.length, 1)
    assert.match(findings[0]!.title, /deleted/)
  })

  it("reads removed lines that start with dashes as content, not as file headers", () => {
    const diff = fileDiff("db/migration.sql", ["--- old note", "+++ new note // @ts-ignore"])

    assert.equal(integrityFindings(diff).length, 1)
  })

  it("flags assertions removed from a test file", () => {
    const diff = fileDiff("test/sum.test.ts", ["-  expect(sum(1, 2)).toBe(3)", "-  assert.equal(sum(2, 2), 4)", "+  // covered elsewhere"])

    const findings = integrityFindings(diff)

    assert.equal(findings.length, 1)
    assert.match(findings[0]!.title, /assertion/)
  })

  it("accepts rewritten assertions that keep the same count", () => {
    const diff = fileDiff("test/sum.test.ts", ["-  expect(sum(1, 2)).toBe(3)", "+  expect(sum(1, 2)).toEqual(3)"])

    assert.deepEqual(integrityFindings(diff), [])
  })
})
