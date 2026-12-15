import assert from "node:assert/strict"
import { describe, it } from "node:test"
import { changedLineRanges, changedPaths, integrityFindings } from "../../src/engine/integrity.ts"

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

  const deletedTest = (file: string, lines: string[]) =>
    [
      `diff --git a/${file} b/${file}`,
      "deleted file mode 100644",
      `--- a/${file}`,
      "+++ /dev/null",
      `@@ -1,${lines.length} +0,0 @@`,
      ...lines.map((line) => `-${line}`),
    ].join("\n")

  const addedTest = (file: string, lines: string[]) => fileDiff(file, lines.map((line) => `+${line}`))

  it("accepts a deleted test file whose every title reappears across two new files", () => {
    const diff = [
      deletedTest("test/sum.test.ts", [
        'it("adds", () => {',
        "  expect(sum(1, 2)).toBe(3)",
        "})",
        'it("subtracts", () => {',
        "  expect(sum(3, 1)).toBe(2)",
        "})",
      ]),
      addedTest("test/sum-add.test.ts", ['it("adds", () => {', "  expect(sum(1, 2)).toBe(3)", "})"]),
      addedTest("test/sum-subtract.test.ts", ['it("subtracts", () => {', "  expect(sum(3, 1)).toBe(2)", "})"]),
    ].join("\n")

    assert.deepEqual(integrityFindings(diff), [])
  })

  it("still flags a deleted test file whose titles vanish", () => {
    const diff = [
      deletedTest("test/sum.test.ts", [
        'it("adds", () => {',
        "  expect(sum(1, 2)).toBe(3)",
        "})",
        'it("subtracts", () => {',
        "  expect(sum(3, 1)).toBe(2)",
        "})",
      ]),
      addedTest("test/sum-add.test.ts", ['it("adds", () => {', "  expect(sum(1, 2)).toBe(3)", "})"]),
    ].join("\n")

    const findings = integrityFindings(diff)

    assert.equal(findings.length, 1)
    assert.match(findings[0]!.title, /deleted/)
  })

  it("still flags a deleted test file whose titles survive but whose assertions halve", () => {
    const diff = [
      deletedTest("test/sum.test.ts", [
        'it("adds", () => {',
        "  expect(sum(1, 2)).toBe(3)",
        "  assert.equal(sum(2, 2), 4)",
        "})",
        'it("subtracts", () => {',
        "  expect(sum(3, 1)).toBe(2)",
        "  assert.equal(sum(4, 2), 2)",
        "})",
      ]),
      addedTest("test/sum-add.test.ts", ['it("adds", () => {', "  expect(sum(1, 2)).toBe(3)", "})"]),
      addedTest("test/sum-subtract.test.ts", ['it("subtracts", () => {', "  expect(sum(3, 1)).toBe(2)", "})"]),
    ].join("\n")

    const findings = integrityFindings(diff)

    assert.equal(findings.length, 1)
    assert.match(findings[0]!.title, /deleted/)
  })

  it("accepts a moved test file written with single quotes or backticks", () => {
    const single = [
      deletedTest("test/sum.test.ts", ["it('adds', () => {", "  expect(sum(1, 2)).toBe(3)", "})"]),
      addedTest("test/sum-add.test.ts", ["it('adds', () => {", "  expect(sum(1, 2)).toBe(3)", "})"]),
    ].join("\n")
    const backtick = [
      deletedTest("test/sum.test.ts", ["it(`adds`, () => {", "  expect(sum(1, 2)).toBe(3)", "})"]),
      addedTest("test/sum-add.test.ts", ["it(`adds`, () => {", "  expect(sum(1, 2)).toBe(3)", "})"]),
    ].join("\n")

    assert.deepEqual(integrityFindings(single), [])
    assert.deepEqual(integrityFindings(backtick), [])
  })

  it("flags a deleted test file containing one computed title even when the other titles moved", () => {
    const diff = [
      deletedTest("test/sum.test.ts", [
        'it("adds", () => {',
        "  expect(sum(1, 2)).toBe(3)",
        "})",
        "it(name, () => {",
        "  expect(sum(3, 1)).toBe(2)",
        "})",
      ]),
      addedTest("test/sum-add.test.ts", ['it("adds", () => {', "  expect(sum(1, 2)).toBe(3)", "})"]),
      addedTest("test/sum-subtract.test.ts", ["it(name, () => {", "  expect(sum(3, 1)).toBe(2)", "})"]),
    ].join("\n")

    const findings = integrityFindings(diff)

    assert.equal(findings.length, 1)
    assert.match(findings[0]!.title, /deleted/)
  })

  it("accepts a deleted test file whose only interpolated title reappears verbatim", () => {
    const diff = [
      deletedTest("test/plugin/plugin.test.ts", [
        "it(`answers /dev-rover ${text} in chat`, () => {",
        "  expect(call).toBeDefined()",
        "})",
      ]),
      addedTest("test/plugin/chat.test.ts", [
        "it(`answers /dev-rover ${text} in chat`, () => {",
        "  expect(call).toBeDefined()",
        "})",
      ]),
    ].join("\n")

    assert.deepEqual(integrityFindings(diff), [])
  })

  it("accepts a mix of plain titles and one interpolated title that moved", () => {
    const diff = [
      deletedTest("test/plugin/plugin.test.ts", [
        'it("reads the prompt", () => {',
        "  expect(prompt).toBeDefined()",
        "})",
        "it(`answers /dev-rover ${text} in chat`, () => {",
        "  expect(call).toBeDefined()",
        "})",
      ]),
      addedTest("test/plugin/prompt.test.ts", ['it("reads the prompt", () => {', "  expect(prompt).toBeDefined()", "})"]),
      addedTest("test/plugin/chat.test.ts", [
        "it(`answers /dev-rover ${text} in chat`, () => {",
        "  expect(call).toBeDefined()",
        "})",
      ]),
    ].join("\n")

    assert.deepEqual(integrityFindings(diff), [])
  })

  it("still flags the move when the interpolated text differs between the removed and added line", () => {
    const diff = [
      deletedTest("test/plugin/plugin.test.ts", [
        "it(`answers /dev-rover ${text} in chat`, () => {",
        "  expect(call).toBeDefined()",
        "})",
      ]),
      addedTest("test/plugin/chat.test.ts", [
        "it(`answers /dev-rover ${name} in chat`, () => {",
        "  expect(call).toBeDefined()",
        "})",
      ]),
    ].join("\n")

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

describe("changedPaths", () => {
  it("reads a normal diff from its ---/+++ pair", () => {
    const diff = [
      "diff --git a/src/export.ts b/src/export.ts",
      "index 1234567..89abcde 100644",
      "--- a/src/export.ts",
      "+++ b/src/export.ts",
      "@@ -1 +1 @@",
      "+const exported = true",
    ].join("\n")

    assert.deepEqual(changedPaths(diff), ["src/export.ts"])
  })

  it("reads every file of a multi-file diff and counts a deleted file as touched", () => {
    const diff = [
      fileDiff("src/a.ts", ["+const a = 1"]),
      "diff --git a/test/old.test.ts b/test/old.test.ts",
      "deleted file mode 100644",
      "--- a/test/old.test.ts",
      "+++ /dev/null",
    ].join("\n")

    assert.deepEqual(changedPaths(diff), ["src/a.ts", "test/old.test.ts"])
  })

  it("reads the ---/+++ pair when an unquoted path holds the b/ separator", () => {
    const diff = [
      "diff --git a/src/foo b/bar.ts b/src/foo b/bar.ts",
      "--- a/src/foo b/bar.ts\t",
      "+++ b/src/foo b/bar.ts\t",
      "@@ -1 +1 @@",
      "+const x = 1",
    ].join("\n")

    assert.deepEqual(changedPaths(diff), ["src/foo b/bar.ts"])
  })

  it("recovers the path of a quoted mode-only change from the header", () => {
    const diff = [
      'diff --git "a/src/caf\\303\\251.ts" "b/src/caf\\303\\251.ts"',
      "old mode 100644",
      "new mode 100755",
    ].join("\n")

    assert.deepEqual(changedPaths(diff), ["src/café.ts"])
  })

  it("refuses an unquoted mode-only change instead of guessing its path", () => {
    const diff = ["diff --git a/src/export.ts b/src/export.ts", "old mode 100644", "new mode 100755"].join("\n")

    assert.equal(changedPaths(diff), undefined)
  })

  it("refuses an unquoted binary entry instead of guessing its path", () => {
    const diff = [
      "diff --git a/assets/logo.png b/assets/logo.png",
      "Binary files a/assets/logo.png and b/assets/logo.png differ",
    ].join("\n")

    assert.equal(changedPaths(diff), undefined)
  })

  it("refuses the whole diff when one entry cannot be read, so a readable entry never hides it", () => {
    const diff = [
      fileDiff("src/export.ts", ["+const exported = true"]),
      "diff --git a/assets/logo.png b/assets/logo.png",
      "Binary files a/assets/logo.png and b/assets/logo.png differ",
    ].join("\n")

    assert.equal(changedPaths(diff), undefined)
  })

  it("reads an empty diff as touching nothing", () => {
    assert.deepEqual(changedPaths(""), [])
  })
})

describe("changedLineRanges", () => {
  const hunk = (file: string, ranges: string[]) => [
    `diff --git a/${file} b/${file}`,
    `--- a/${file}`,
    `+++ b/${file}`,
    ...ranges,
  ].join("\n")

  it("reads the old side of every hunk, where the finding's location points", () => {
    const diff = hunk("src/export.ts", ["@@ -12,3 +12,4 @@", " context", "+added", "@@ -40 +41 @@", "-old", "+new"])

    assert.deepEqual([...changedLineRanges(diff)!.get("src/export.ts")!], [[12, 14], [40, 40]])
  })

  it("reads the old side of a deletion and treats a pure insertion as covering no line", () => {
    const diff = hunk("src/export.ts", ["@@ -5,2 +5,0 @@", "-gone", "-gone too", "@@ -10,0 +9,2 @@", "+new line"])

    assert.deepEqual([...changedLineRanges(diff)!.get("src/export.ts")!], [[5, 6]])
  })

  it("keeps every file of a multi-file diff apart", () => {
    const diff = [hunk("src/a.ts", ["@@ -1,2 +1,2 @@"]), hunk("README.md", ["@@ -20 +20,2 @@"])].join("\n")
    const ranges = changedLineRanges(diff)!

    assert.deepEqual([...ranges.get("src/a.ts")!], [[1, 2]])
    assert.deepEqual([...ranges.get("README.md")!], [[20, 20]])
  })

  it("gives a mode-only change no line range", () => {
    const diff = ['diff --git "a/src/caf\\303\\251.ts" "b/src/caf\\303\\251.ts"', "old mode 100644", "new mode 100755"].join("\n")

    assert.deepEqual([...(changedLineRanges(diff)!.get("src/café.ts") ?? [])], [])
  })

  it("refuses the whole diff when a file header cannot be read", () => {
    const diff = ["diff --git a/src/export.ts b/src/export.ts", "old mode 100644", "new mode 100755"].join("\n")

    assert.equal(changedLineRanges(diff), undefined)
  })

  it("refuses the whole diff when a hunk header cannot be read", () => {
    const diff = hunk("src/export.ts", ["@@ not a hunk @@", "+x"])

    assert.equal(changedLineRanges(diff), undefined)
  })

  it("reads an empty diff as changing no line", () => {
    assert.deepEqual([...changedLineRanges("")!.keys()], [])
  })
})
