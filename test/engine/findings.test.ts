import assert from "node:assert/strict"
import { describe, it } from "node:test"
import { demoteReopenedNotes, describeFinding, describeTally, keepReviewerMustFix, tallyOf } from "../../src/engine/findings.ts"
import type { Finding, ReviewReport } from "../../src/engine/types.ts"

/** A note the reviewers accepted on the branch. */
const acceptedNote: Finding = { severity: "NOTE-SMALL", title: "Rename variable", location: "src/export.ts:20" }

/** The same note, re-opened as a MUST-FIX on the same file, another line. */
const reopened: Finding = { severity: "MUST-FIX", title: "Rename  variable", location: "src/export.ts:12" }

function review(findings: Finding[], verdict?: "GO" | "NO-GO"): ReviewReport {
  return { status: "DONE", summary: "reviewed", ...(verdict ? { verdict } : {}), findings }
}

describe("shared finding rules", () => {
  it("keeps a reviewer's MUST-FIX the coordinator lowered to a note in the same file", () => {
    const kept = keepReviewerMustFix([{ severity: "NOTE-SMALL", title: "Rename  variable", location: "src/export.ts:12" }], [
      { role: "reviewer.code", report: review([reopened]) },
    ])
    assert.deepEqual(kept.map((finding) => [finding.severity, finding.title]), [
      ["NOTE-SMALL", "Rename  variable"],
      ["MUST-FIX", "Rename  variable"],
    ])
  })

  it("honours the coordinator's drop of a finding, and a reviewer's own MUST-FIX at the same line", () => {
    const dropped = keepReviewerMustFix([], [{ role: "reviewer.code", report: review([reopened]) }])
    assert.deepEqual(dropped, [], "a finding absent from the coordinator's list stays dropped")

    const same = keepReviewerMustFix([reopened], [{ role: "reviewer.code", report: review([reopened]) }])
    assert.equal(same.length, 1, "the same MUST-FIX at the same line is not duplicated")
  })

  it("demotes a re-opened note only when the delta did not touch its file", () => {
    const untouched = demoteReopenedNotes([reopened], [acceptedNote], new Set(["src/other.ts"]))
    assert.deepEqual(untouched.findings.map((finding) => finding.severity), ["NOTE-SMALL"])
    assert.equal(untouched.demoted.length, 1)

    const touched = demoteReopenedNotes([reopened], [acceptedNote], new Set(["src/export.ts"]))
    assert.deepEqual(touched.findings.map((finding) => finding.severity), ["MUST-FIX"])
    assert.deepEqual(touched.demoted, [])
  })

  it("demotes nothing when the delta could not be read or there is no previous review", () => {
    assert.deepEqual(demoteReopenedNotes([reopened], [acceptedNote], undefined).findings, [reopened])
    assert.deepEqual(demoteReopenedNotes([reopened], undefined, new Set()).findings, [reopened])
  })

  it("counts a review and prints a finding with its severity, location and detail", () => {
    const tally = tallyOf([{ ...reopened, detail: "The header row is missing." }, acceptedNote])
    assert.deepEqual(tally, { verdict: "NO-GO", mustFix: 1, notes: 1 })
    assert.equal(describeTally(tally), "NO-GO · 1 MUST-FIX · 1 note")
    assert.equal(describeFinding({ ...reopened, detail: "The header row is missing." }), "[MUST-FIX] Rename  variable — src/export.ts:12\n   The header row is missing.")
    assert.equal(describeTally(tallyOf([])), "GO · 0 MUST-FIX · 0 notes")
  })
})
