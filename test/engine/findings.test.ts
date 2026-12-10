import assert from "node:assert/strict"
import { describe, it } from "node:test"
import { demoteReopenedNotes, describeFinding, describeTally, mergeReviewFindings, tallyOf } from "../../src/engine/findings.ts"
import type { LineRange } from "../../src/engine/integrity.ts"
import type { Finding, ReviewReport } from "../../src/engine/types.ts"

/** A note the reviewers accepted on the branch. */
const acceptedNote: Finding = { severity: "NOTE-SMALL", title: "Rename variable", location: "src/export.ts:20" }

/** The same note, re-opened as a MUST-FIX on the same file, another line. */
const reopened: Finding = { severity: "MUST-FIX", title: "Rename  variable", location: "src/export.ts:12" }

function review(findings: Finding[]): ReviewReport {
  return { status: "DONE", summary: "reviewed", findings }
}

/** The changed line ranges of the delta, as `changedLineRanges` reads them. */
function ranges(entries: Record<string, LineRange[]>): Map<string, LineRange[]> {
  return new Map(Object.entries(entries))
}

describe("shared finding rules", () => {
  it("keeps a reviewer's MUST-FIX the coordinator lowered to a note in the same file", () => {
    const kept = mergeReviewFindings([{ severity: "NOTE-SMALL", title: "Rename  variable", location: "src/export.ts:12" }], [
      { role: "reviewer.code", report: review([reopened]) },
    ], [])
    assert.deepEqual(kept.findings.map((finding) => [finding.severity, finding.title]), [
      ["NOTE-SMALL", "Rename  variable"],
      ["MUST-FIX", "Rename  variable"],
    ])
    assert.equal(kept.findings.at(-1)!.source, "reviewer.code", "a restored MUST-FIX names the reviewer who raised it")
  })

  it("restores a MUST-FIX dropped without a ledger entry, and honours the coordinator's ledger", () => {
    const silent = mergeReviewFindings([], [{ role: "reviewer.code", report: review([reopened]) }], [])
    assert.deepEqual(silent.findings.map((finding) => finding.severity), ["MUST-FIX"], "a MUST-FIX never disappears untraced")

    const ledger = [{ role: "Reviewer.Code", title: "Rename  variable", reason: "the code contradicts it" }]
    const dropped = mergeReviewFindings([], [{ role: "reviewer.code", report: review([reopened]) }], ledger)
    assert.deepEqual(dropped.findings, [], "a ledger entry with a reason drops it")
    assert.deepEqual(dropped.drops, ledger)
  })

  it("does not duplicate a MUST-FIX the coordinator kept at the same location", () => {
    const same = mergeReviewFindings([reopened], [{ role: "reviewer.code", report: review([reopened]) }], [])
    assert.equal(same.findings.length, 1)
  })

  it("demotes a re-opened note only when no changed line covers its line", () => {
    const untouched = demoteReopenedNotes([reopened], [acceptedNote], ranges({ "src/other.ts": [[1, 9]] }))
    assert.deepEqual(untouched.findings.map((finding) => finding.severity), ["NOTE-SMALL"])
    assert.equal(untouched.demoted.length, 1)

    const elsewhereInFile = demoteReopenedNotes([reopened], [acceptedNote], ranges({ "src/export.ts": [[1, 9]] }))
    assert.deepEqual(elsewhereInFile.findings.map((finding) => finding.severity), ["NOTE-SMALL"], "another line of the same file leaves the note")

    const touched = demoteReopenedNotes([reopened], [acceptedNote], ranges({ "src/export.ts": [[18, 22]] }))
    assert.deepEqual(touched.findings.map((finding) => finding.severity), ["MUST-FIX"])
    assert.deepEqual(touched.demoted, [])
  })

  it("demotes nothing when the delta could not be read or there is no previous review", () => {
    assert.deepEqual(demoteReopenedNotes([reopened], [acceptedNote], undefined).findings, [reopened])
    assert.deepEqual(demoteReopenedNotes([reopened], undefined, ranges({})).findings, [reopened])
  })

  it("counts a review and prints a finding with its severity, location and detail", () => {
    const tally = tallyOf([{ ...reopened, detail: "The header row is missing." }, acceptedNote])
    assert.deepEqual(tally, { verdict: "NO-GO", mustFix: 1, notes: 1 })
    assert.equal(describeTally(tally), "NO-GO · 1 MUST-FIX · 1 note")
    assert.equal(describeFinding({ ...reopened, detail: "The header row is missing." }), "[MUST-FIX] Rename  variable — src/export.ts:12\n   The header row is missing.")
    assert.equal(describeTally(tallyOf([])), "GO · 0 MUST-FIX · 0 notes")
  })
})
