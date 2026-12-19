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

  it("rejects in strict mode an answer that names no comment, no verdict or no words", () => {
    const base = { status: "DONE", summary: "ok" }
    assert.throws(() => parseWorkReport({ ...base, answers: [{ source: "review:1", addressed: true, what: "x" }] }, { strict: true }), MalformedReportError)
    assert.throws(() => parseWorkReport({ ...base, answers: [{ source: "comment:1", addressed: "yes", what: "x" }] }, { strict: true }), MalformedReportError)
    assert.throws(() => parseWorkReport({ ...base, answers: [{ source: "comment:1", addressed: false, what: "  " }] }, { strict: true }), MalformedReportError)
    assert.throws(() => parseWorkReport({ ...base, answers: "all of them" }, { strict: true }), MalformedReportError)
  })

  it("strict mode rejects every unusable answers entry and a non-array answers", () => {
    const base = { status: "DONE", summary: "ok" }
    for (const answers of [
      ["not an object"],
      [{ source: "src/export.ts", addressed: true, what: "x" }],
      [{ source: "comment:1", addressed: "yes", what: "x" }],
      [{ source: "comment:1", addressed: true, what: "" }],
      "all of them",
    ]) {
      assert.throws(() => parseWorkReport({ ...base, answers }, { strict: true }), MalformedReportError)
    }
    assert.throws(
      () => parseWorkReport({ ...base, answers: [{ source: "src/export.ts", addressed: true, what: "x" }] }, { strict: true }),
      /answers\[0\]\.source must be comment:<id>/,
    )
    assert.deepEqual(parseWorkReport({ ...base, answers: [{ source: "comment:1", addressed: true, what: "x" }] }, { strict: true }), {
      ...base,
      answers: [{ source: "comment:1", addressed: true, what: "x" }],
    })
  })

  it("drops unusable answers entries with a warning while keeping summary, proofs and valid answers", () => {
    const proofs = [{ criterion: 1, test: "test/a.test.ts:1", mutation: "remove the call and this test fails" }]
    const report = parseWorkReport({
      status: "DONE",
      summary: "ok",
      proofs,
      answers: [
        { source: "comment:11", addressed: true, what: " added the row " },
        "not an object",
        { source: "src/export.ts", addressed: true, what: "x" },
        { source: "comment:12", addressed: "yes", what: "x" },
        { source: "comment:13", addressed: false, what: "  " },
      ],
    })

    assert.equal(report.summary, "ok")
    assert.deepEqual(report.proofs, proofs)
    assert.deepEqual(report.answers, [{ source: "comment:11", addressed: true, what: "added the row" }])
    assert.equal(report.warnings?.length, 4)
    assert.match(report.warnings![0]!, /answers\[1\].*not an object/)
    assert.match(report.warnings![1]!, /answers\[2\].*src\/export\.ts.*comment:<id>/)
    assert.match(report.warnings![2]!, /answers\[3\].*addressed.*true or false/)
    assert.match(report.warnings![3]!, /answers\[4\].*what must say what changed/)
  })

  it("ignores a non-array answers with a warning and leaves a valid report without warnings", () => {
    const ignored = parseWorkReport({ status: "DONE", summary: "ok", answers: "all of them" })
    assert.equal(ignored.summary, "ok")
    assert.equal(ignored.answers, undefined)
    assert.equal(ignored.warnings?.length, 1)
    assert.match(ignored.warnings![0]!, /answers.*ignored.*array/)

    const clean = parseWorkReport({ status: "DONE", summary: "ok", answers: [{ source: "comment:1", addressed: true, what: "x" }] })
    assert.equal(clean.warnings, undefined)
  })

  it("reads one evidence entry per finding: the finding, the command run and what it showed", () => {
    const report = parseWorkReport({
      status: "DONE",
      summary: "ok",
      evidence: [{ finding: " Collect the dependency report ", command: " gradle dependencies ", result: " no conflicts " }],
    })

    assert.deepEqual(report.evidence, [{ finding: "Collect the dependency report", command: "gradle dependencies", result: "no conflicts" }])
  })

  it("accepts a report without evidence, changing nothing", () => {
    assert.deepEqual(parseWorkReport({ status: "DONE", summary: "ok" }), { status: "DONE", summary: "ok" })
    assert.equal(parseWorkReport({ status: "DONE", summary: "ok" }).evidence, undefined)
  })

  it("strict mode rejects every unusable evidence entry and a non-array evidence", () => {
    const base = { status: "DONE", summary: "ok" }
    for (const evidence of [
      ["not an object"],
      [{ finding: "", command: "gradle dependencies", result: "ok" }],
      [{ finding: "Collect deps", command: "  ", result: "ok" }],
      [{ finding: "Collect deps", command: "gradle dependencies", result: "" }],
      "all of it",
    ]) {
      assert.throws(() => parseWorkReport({ ...base, evidence }, { strict: true }), MalformedReportError)
    }
    assert.throws(
      () => parseWorkReport({ ...base, evidence: [{ finding: "Collect deps", command: "", result: "ok" }] }, { strict: true }),
      /evidence\[0\]\.command must name the command run/,
    )
    assert.deepEqual(parseWorkReport({ ...base, evidence: [{ finding: "Collect deps", command: "gradle dependencies", result: "no conflicts" }] }, { strict: true }), {
      ...base,
      evidence: [{ finding: "Collect deps", command: "gradle dependencies", result: "no conflicts" }],
    })
  })

  it("drops unusable evidence entries with a warning while keeping summary, proofs and valid evidence", () => {
    const proofs = [{ criterion: 1, test: "test/a.test.ts:1", mutation: "remove the call and this test fails" }]
    const report = parseWorkReport({
      status: "DONE",
      summary: "ok",
      proofs,
      evidence: [
        { finding: "Collect deps", command: "gradle dependencies", result: " no conflicts " },
        "not an object",
        { finding: "  ", command: "gradle dependencies", result: "ok" },
        { finding: "Collect deps", command: 42, result: "ok" },
        { finding: "Collect deps", command: "gradle dependencies", result: "  " },
      ],
    })

    assert.equal(report.summary, "ok")
    assert.deepEqual(report.proofs, proofs)
    assert.deepEqual(report.evidence, [{ finding: "Collect deps", command: "gradle dependencies", result: "no conflicts" }])
    assert.equal(report.warnings?.length, 4)
    assert.match(report.warnings![0]!, /evidence\[1\].*not an object/)
    assert.match(report.warnings![1]!, /evidence\[2\].*finding must name the finding/)
    assert.match(report.warnings![2]!, /evidence\[3\].*command must name the command run/)
    assert.match(report.warnings![3]!, /evidence\[4\].*result must say what the command showed/)
  })

  it("ignores a non-array evidence with a warning and leaves a valid report without warnings", () => {
    const ignored = parseWorkReport({ status: "DONE", summary: "ok", evidence: "a dependency report" })
    assert.equal(ignored.summary, "ok")
    assert.equal(ignored.evidence, undefined)
    assert.equal(ignored.warnings?.length, 1)
    assert.match(ignored.warnings![0]!, /evidence.*ignored.*array/)

    const clean = parseWorkReport({ status: "DONE", summary: "ok", evidence: [{ finding: "Collect deps", command: "gradle dependencies", result: "ok" }] })
    assert.equal(clean.warnings, undefined)
  })

  it("still rejects other malformed fields in lenient mode", () => {
    assert.throws(() => parseWorkReport({ summary: "ok" }), MalformedReportError)
    assert.throws(() => parseWorkReport({ status: "DONE" }), MalformedReportError)
    assert.throws(() => parseWorkReport({ status: "DONE", summary: "ok", proofs: "bad" }), MalformedReportError)
    assert.throws(() => parseWorkReport({ status: "DONE", summary: "ok", proofs: [{ criterion: 1, mutation: "x" }] }), MalformedReportError)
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

  it("still rejects malformed findings entries in lenient and strict mode", () => {
    const base = { status: "DONE", summary: "changes needed", verdict: "NO-GO" }
    for (const options of [{}, { strict: true }]) {
      assert.throws(
        () => parseReviewReport({ ...base, findings: [{ severity: "UNKNOWN", title: "x" }] }, options),
        MalformedReportError,
      )
      assert.throws(
        () => parseReviewReport({ ...base, findings: [{ severity: "MUST-FIX" }] }, options),
        MalformedReportError,
      )
      assert.throws(
        () => parseReviewReport({ ...base, findings: ["not a finding"] }, options),
        MalformedReportError,
      )
    }
  })

  it("forwards strict validation of evidence to review reports too, staying lenient by default", () => {
    const review = {
      status: "DONE",
      summary: "go",
      verdict: "GO",
      findings: [],
      evidence: [{ finding: "Collect deps", command: "", result: "ok" }],
    }
    assert.throws(() => parseReviewReport(review, { strict: true }), MalformedReportError)
    const lenient = parseReviewReport(review)
    assert.deepEqual(lenient.evidence, [])
    assert.match(lenient.warnings![0]!, /evidence\[0\].*command must name the command run/)
  })

  it("forwards strict validation of answers to review reports and stays lenient by default", () => {
    const review = {
      status: "DONE",
      summary: "go",
      verdict: "GO",
      findings: [],
      answers: [{ source: "src/export.ts", addressed: true, what: "x" }],
    }
    assert.throws(() => parseReviewReport(review, { strict: true }), MalformedReportError)
    const lenient = parseReviewReport(review)
    assert.deepEqual(lenient.findings, [])
    assert.deepEqual(lenient.answers, [])
    assert.match(lenient.warnings![0]!, /answers\[0\].*src\/export\.ts.*comment:<id>/)
    assert.throws(() => parseReviewReport({ status: "DONE", summary: "go", verdict: "GO" }), MalformedReportError)
  })
})
