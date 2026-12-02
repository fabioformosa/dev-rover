import assert from "node:assert/strict"
import { describe, it } from "node:test"
import { startRun } from "../../src/engine/engine.ts"
import type { Finding, LastReview } from "../../src/engine/types.ts"
import { done, findings, go, harness, mustFix, note } from "../support/fakes.ts"

/** A note the reviewers accepted on the branch. */
const acceptedNote: Finding = { severity: "NOTE-SMALL", title: "Rename variable", location: "src/export.ts:20" }

/** The same note, re-opened as a MUST-FIX on the same file. */
const reopened: Finding = { severity: "MUST-FIX", title: "Rename  variable", location: "src/export.ts:12" }

describe("review memory — an approval survives an alignment", () => {
  it("keeps the GO review in the checkpoint", async () => {
    const h = harness()
    h.worker.script("coordinator", findings(note("Rename variable")))
    h.gate.answers = [false]

    const state = await startRun(h.deps, "ABC-1")

    assert.equal(state.status, "stopped")
    const checkpoint = h.tracker.comments.find((comment) => comment.marker === "Merge ready")!
    const saved = checkpoint.data!.lastReview as LastReview
    assert.deepEqual(saved.findings.map((finding) => finding.title), ["Rename variable"])
    assert.equal(saved.heads["."], "base0")
    assert.deepEqual(state.lastReview?.findings.map((finding) => finding.title), ["Rename variable"])
  })

  it("gives the review after an alignment the GO heads and findings", async () => {
    const h = harness()
    h.git.heads["."] = "head-go"
    h.worker.script("coordinator", findings(note("Rename variable")), go())
    h.git.mergeQueue = [{ kind: "conflict", files: ["src/export.ts"] }]

    const state = await startRun(h.deps, "ABC-1")

    assert.equal(state.status, "done")
    const reviews = h.worker.callsOf("reviewer.code")
    assert.equal(reviews.length, 2)
    const next = reviews[1]!.brief
    assert.equal(next.repos[0]!.reviewFrom, "head-go")
    assert.deepEqual(next.previousReview!.heads, { ".": "head-go" })
    assert.deepEqual(next.previousReview!.findings.map((finding) => finding.title), ["Rename variable"])
    assert.equal(h.git.pushes.length, 1)
  })

  it("does not charge the alignment to the development budget", async () => {
    const h = harness()
    h.git.heads["."] = "head-go"
    h.worker.script("coordinator", findings(mustFix("Missing header row")), go(), go())
    h.git.mergeQueue = [{ kind: "conflict", files: ["src/export.ts"] }]

    const state = await startRun(h.deps, "ABC-1")

    assert.equal(state.status, "done", "the run-39 shape reaches the merge")
    assert.equal(state.devTurn, 2, "one implementation turn and one review-driven rework")
    assert.equal(state.turnNo, 3, "the alignment is a development turn the human sees")
    assert.equal(h.worker.callsOf("dev").length, 3)
    assert.equal(h.git.pushes.length, 1)
    const alignment = h.events.find((event) => event.type === "rework" && /alignment/.test(event.name))!
    assert.equal(alignment.type === "rework" ? alignment.name : undefined, "dev #3 (alignment with main)")
    assert.equal(alignment.type === "rework" ? alignment.max : -1, undefined)
  })
})

describe("review memory — a re-opened note", () => {
  it("keeps the note's severity when no delta touches its file", async () => {
    const h = harness()
    h.git.heads["."] = "head-go"
    h.worker.script("coordinator", findings(acceptedNote), findings(reopened))
    h.git.mergeQueue = [{ kind: "conflict", files: ["src/export.ts"] }]

    const state = await startRun(h.deps, "ABC-1")

    assert.equal(state.status, "done")
    assert.equal(h.worker.callsOf("dev").length, 2, "the alignment is the only development turn after the implementation")
    assert.ok(h.tracker.comments.some((comment) => comment.marker === "Review report" && /stays a note/i.test(comment.body)))
  })

  it("stays a MUST-FIX when the delta touches its file", async () => {
    const h = harness()
    h.git.heads["."] = "head-go"
    h.worker.script("coordinator", findings(acceptedNote), findings(reopened), go())
    h.git.mergeQueue = [{ kind: "conflict", files: ["src/export.ts"] }]
    h.git.diffText = "diff --git a/src/export.ts b/src/export.ts\n@@ -1 +1 @@\n+const exported = true"

    const state = await startRun(h.deps, "ABC-1")

    assert.equal(state.status, "done")
    assert.equal(h.worker.callsOf("dev").length, 3, "the re-opened MUST-FIX sends the change back")
  })

  it("keeps the MUST-FIX and warns when the delta cannot be read", async () => {
    const h = harness()
    h.git.head = async () => {
      throw new Error("git head unreadable")
    }
    h.worker.script("coordinator", findings(acceptedNote), findings(reopened), go())
    h.git.mergeQueue = [{ kind: "conflict", files: ["src/export.ts"] }]

    const state = await startRun(h.deps, "ABC-1")

    assert.equal(state.status, "done")
    assert.equal(h.worker.callsOf("dev").length, 3, "without a delta the reviewer's MUST-FIX stands")
    assert.ok(h.events.some((event) => event.type === "warning" && /not demoted/i.test(event.message)))
  })
})

describe("review memory — stalled alignments", () => {
  it("stops after three conflicts that do not advance the branch", async () => {
    const h = harness()
    const conflict = { kind: "conflict" as const, files: ["src/export.ts"] }
    h.git.mergeQueue = [conflict, conflict, conflict]

    const state = await startRun(h.deps, "ABC-1")

    assert.equal(state.status, "stopped")
    assert.match(state.stopReason!, /src\/export\.ts/)
    assert.match(state.stopReason!, /the project/)
    assert.equal(h.worker.callsOf("dev").length, 3, "the implementation and the two alignments before the third conflict")
  })

  it("resets the count when an alignment advances the branch and the files change", async () => {
    const h = harness()
    h.git.heads["."] = "head0"
    const same = { kind: "conflict" as const, files: ["src/a.ts"] }
    const other = { kind: "conflict" as const, files: ["src/b.ts"] }
    h.git.mergeQueue = [same, same, other]
    h.worker.script("dev", done(), done(), () => {
      h.git.heads["."] = "head-advanced"
      return done()
    }, done())

    const state = await startRun(h.deps, "ABC-1")

    assert.equal(state.status, "done")
    assert.equal(h.worker.callsOf("dev").length, 4, "the third conflict is progress, not a third stall")
  })
})

describe("review memory — the post-merge anchor", () => {
  it("reads the review of a CI fix from the pushed commit", async () => {
    const h = harness()
    h.worker.script("coordinator", findings(acceptedNote), go())
    h.ci.queue = [{ result: "failure", url: "https://ci.test/red" }]

    const state = await startRun(h.deps, "ABC-1")

    assert.equal(state.status, "done")
    assert.equal(state.fixTurns, 1)
    const reviews = h.worker.callsOf("reviewer.code")
    assert.equal(reviews.length, 2)
    assert.equal(reviews[1]!.brief.repos[0]!.reviewFrom, h.git.pushes[0])
    assert.deepEqual(reviews[1]!.brief.previousReview!.findings.map((finding) => finding.title), ["Rename variable"])
  })
})
