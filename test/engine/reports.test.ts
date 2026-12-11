import assert from "node:assert/strict"
import { describe, it } from "node:test"
import { MalformedReportError, parseReviewReport, parseWorkReport } from "../../src/engine/reports.ts"

describe("work report", () => {
  it("keeps the action the worker says the human must take", () => {
    assert.deepEqual(
      parseWorkReport({ status: "BLOCKED", summary: "red", blocker: "the suite times out", action: "raise its wait timeouts" }),
      { status: "BLOCKED", summary: "red", blocker: "the suite times out", action: "raise its wait timeouts" },
    )
  })

  it("drops an empty action and rejects one that is not text", () => {
    assert.deepEqual(parseWorkReport({ status: "DONE", summary: "ok", action: "" }), { status: "DONE", summary: "ok" })
    assert.throws(() => parseWorkReport({ status: "BLOCKED", summary: "red", action: 42 }), MalformedReportError)
  })

  it("accepts a report without proofs, and changes nothing", () => {
    assert.deepEqual(parseWorkReport({ status: "DONE", summary: "ok" }), { status: "DONE", summary: "ok" })
  })

  it("reads a proof per criterion: the test and its mutation, or none with a reason", () => {
    const report = parseWorkReport({
      status: "DONE",
      summary: "ok",
      proofs: [
        { criterion: 2, test: "test/engine/reports.test.ts:40", mutation: "remove the `none` branch in src/engine/reports.ts:17 and this test fails" },
        { criterion: 9, none: "documentation-only criterion: no test can prove it" },
      ],
    })

    assert.deepEqual(report.proofs, [
      { criterion: 2, test: "test/engine/reports.test.ts:40", mutation: "remove the `none` branch in src/engine/reports.ts:17 and this test fails" },
      { criterion: 9, none: "documentation-only criterion: no test can prove it" },
    ])
  })

  it("rejects a proof that names no test, no mutation or no criterion", () => {
    assert.throws(() => parseWorkReport({ status: "DONE", summary: "ok", proofs: [{ criterion: 1, mutation: "delete the header" }] }), MalformedReportError)
    assert.throws(() => parseWorkReport({ status: "DONE", summary: "ok", proofs: [{ criterion: 1, test: "test/a.test.ts:1" }] }), MalformedReportError)
    assert.throws(() => parseWorkReport({ status: "DONE", summary: "ok", proofs: [{ criterion: 0, none: "docs" }] }), MalformedReportError)
    assert.throws(() => parseWorkReport({ status: "DONE", summary: "ok", proofs: [{ criterion: 1, none: "  " }] }), MalformedReportError)
    assert.throws(() => parseWorkReport({ status: "DONE", summary: "ok", proofs: "every criterion" }), MalformedReportError)
  })

  it("reads one answer per pull-request comment: the source, whether it was addressed and what changed", () => {
    const report = parseWorkReport({
      status: "DONE",
      summary: "ok",
      answers: [{ source: "comment:11", addressed: true, what: " added the header row " }],
    })

    assert.deepEqual(report.answers, [{ source: "comment:11", addressed: true, what: "added the header row" }])
  })

  it("rejects an answer that names no comment, no verdict or no words", () => {
    const base = { status: "DONE", summary: "ok" }
    assert.throws(() => parseWorkReport({ ...base, answers: [{ source: "review:1", addressed: true, what: "x" }] }), MalformedReportError)
    assert.throws(() => parseWorkReport({ ...base, answers: [{ source: "comment:1", addressed: "yes", what: "x" }] }), MalformedReportError)
    assert.throws(() => parseWorkReport({ ...base, answers: [{ source: "comment:1", addressed: false, what: "  " }] }), MalformedReportError)
    assert.throws(() => parseWorkReport({ ...base, answers: "all of them" }), MalformedReportError)
  })
})

describe("review report", () => {
  it("keeps the check a finding names it needs", () => {
    const report = parseReviewReport({
      status: "DONE",
      summary: "changes needed",
      verdict: "NO-GO",
      findings: [{ severity: "MUST-FIX", title: "Prove the cancel path", needsCheck: "npm run e2e" }],
    })

    assert.equal(report.findings[0]!.needsCheck, "npm run e2e")
  })

  it("reads the coordinator's dropped list, ignoring an entry with no role, title or reason", () => {
    const report = parseReviewReport({
      status: "DONE",
      summary: "go",
      verdict: "GO",
      findings: [],
      dropped: [
        { role: "reviewer.test", title: "Missing header row", reason: "the code contradicts it: the row is at src/export.ts:40" },
        { role: "reviewer.test", title: "  ", reason: "empty title" },
        { title: "No role", reason: "x" },
        { role: "reviewer.code", title: "No reason", reason: "" },
        "not an entry",
      ],
    })

    assert.deepEqual(report.dropped, [
      { role: "reviewer.test", title: "Missing header row", reason: "the code contradicts it: the row is at src/export.ts:40" },
    ])
  })

  it("rejects a dropped value that is not a list", () => {
    assert.throws(
      () => parseReviewReport({ status: "DONE", summary: "go", verdict: "GO", findings: [], dropped: "everything" }),
      MalformedReportError,
    )
  })
})
