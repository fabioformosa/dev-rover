import assert from "node:assert/strict"
import { describe, it } from "node:test"
import { startRun } from "../../src/engine/engine.ts"
import type { Finding, LastReview } from "../../src/engine/types.ts"
import { done, findings, go, harness, mustFix, note, testConfig, testTask } from "../support/fakes.ts"

/** A note the reviewers accepted on the branch. */
const acceptedNote: Finding = { severity: "NOTE-SMALL", title: "Rename variable", location: "src/export.ts:20" }

/** The same note, re-opened as a MUST-FIX on the same file. */
const reopened: Finding = { severity: "MUST-FIX", title: "Rename  variable", location: "src/export.ts:12" }

/** A failed merge with the main commit it was prepared on. */
const conflict = (files: string[] = ["src/export.ts"], base = "main0") => ({ kind: "conflict" as const, files, base })

/** A unified diff of one file, with the hunk headers that say which old lines changed. */
const fileDiff = (file: string, hunks: string[]) =>
  [`diff --git a/${file} b/${file}`, "index 1234567..89abcde 100644", `--- a/${file}`, `+++ b/${file}`, ...hunks].join("\n")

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
    assert.equal(alignment.type === "rework" ? alignment.name : undefined, "dev turn #3 (alignment with main)")
    assert.equal(alignment.type === "rework" ? alignment.max : -1, undefined)
    assert.deepEqual(h.worker.callsOf("dev").map((call) => call.name), ["dev turn #1", "dev turn #2", "dev turn #3"])
    const devStep = h.events.filter((event) => event.type === "step" && event.step === "dev")[2]!
    assert.equal(devStep.type === "step" ? devStep.turn : -1, 3, "the step line shows the running turn")
    assert.equal(devStep.type === "step" ? devStep.max : -1, undefined, "an alignment has no budget")
  })

  it("shows a review turn after an alignment without the charged bound", async () => {
    const h = harness()
    h.git.heads["."] = "head-go"
    h.worker.script("coordinator", findings(acceptedNote), findings(mustFix("Missing header row")), go())
    h.git.mergeQueue = [{ kind: "conflict", files: ["src/export.ts"] }]

    const state = await startRun(h.deps, "ABC-1")

    assert.equal(state.status, "done")
    assert.equal(state.devTurn, 2, "only the review-driven rework is charged")
    assert.equal(state.turnNo, 3, "the running turn counts the alignment")
    assert.equal(h.worker.callsOf("dev").length, 3)
    const rework = h.events.find((event) => event.type === "rework" && event.name === "dev turn #3")!
    assert.equal(rework.type === "rework" ? rework.turn : -1, 3)
    assert.equal(rework.type === "rework" ? rework.max : -1, undefined, "the running turn is not bounded by the charged budget")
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
    assert.ok(h.git.diffQueries.some((query) => query.from === "head-go"), "the delta starts at the remembered head")
  })

  it("stays a MUST-FIX when the delta changes the note's line", async () => {
    const h = harness()
    h.git.heads["."] = "head-go"
    h.worker.script("coordinator", findings(acceptedNote), findings(reopened), go())
    h.git.mergeQueue = [{ kind: "conflict", files: ["src/export.ts"] }]
    h.git.diffText = fileDiff("src/export.ts", ["@@ -18,6 +18,6 @@", "+const exported = true"])

    const state = await startRun(h.deps, "ABC-1")

    assert.equal(state.status, "done")
    assert.equal(h.worker.callsOf("dev").length, 3, "the re-opened MUST-FIX sends the change back")
    assert.ok(h.git.diffQueries.some((query) => query.from === "head-go"), "the delta starts at the remembered head")
    assert.ok(!h.events.some((event) => event.type === "warning" && /not demoted/i.test(event.message)), "the delta was read")
  })

  it("demotes the note when the delta changes another line of the same file", async () => {
    const h = harness()
    h.git.heads["."] = "head-go"
    h.worker.script("coordinator", findings(acceptedNote), findings(reopened), go())
    h.git.mergeQueue = [{ kind: "conflict", files: ["src/export.ts"] }]
    h.git.diffText = fileDiff("src/export.ts", ["@@ -12 +12 @@", "+const exported = true"])

    const state = await startRun(h.deps, "ABC-1")

    assert.equal(state.status, "done")
    assert.equal(h.worker.callsOf("dev").length, 2, "line 12 changed, the note on line 20 did not")
    assert.ok(h.tracker.comments.some((comment) => comment.marker === "Review report" && /stays a note/i.test(comment.body)))
    assert.ok(h.git.diffQueries.some((query) => query.from === "head-go"), "the delta starts at the remembered head")
    assert.ok(!h.events.some((event) => event.type === "warning" && /not demoted/i.test(event.message)), "the delta was read")
  })

  it("keeps the note's severity when the delta touches another file", async () => {
    const h = harness()
    h.git.heads["."] = "head-go"
    h.worker.script("coordinator", findings(acceptedNote), findings(reopened))
    h.git.mergeQueue = [{ kind: "conflict", files: ["src/export.ts"] }]
    h.git.diffText = [
      "diff --git a/README.md b/README.md",
      "index 1234567..89abcde 100644",
      "--- a/README.md",
      "+++ b/README.md",
      "@@ -1 +1 @@",
      "+A new line in the readme",
    ].join("\n")

    const state = await startRun(h.deps, "ABC-1")

    assert.equal(state.status, "done")
    assert.equal(h.worker.callsOf("dev").length, 2, "the untouched file is a note again, so the review does not send the change back")
    assert.ok(h.tracker.comments.some((comment) => comment.marker === "Review report" && /stays a note/i.test(comment.body)))
    assert.ok(h.git.diffQueries.some((query) => query.from === "head-go"), "the delta starts at the remembered head")
    assert.ok(!h.events.some((event) => event.type === "warning" && /not demoted/i.test(event.message)), "the delta was read")
  })

  it("keeps a new MUST-FIX on the same untouched file blocking", async () => {
    const h = harness()
    h.git.heads["."] = "head-go"
    const fresh: Finding = { severity: "MUST-FIX", title: "Missing null check", location: "src/export.ts:12" }
    h.worker.script("coordinator", findings(acceptedNote), findings(fresh), go())
    h.git.mergeQueue = [{ kind: "conflict", files: ["src/export.ts"] }]

    const state = await startRun(h.deps, "ABC-1")

    assert.equal(state.status, "done")
    assert.equal(h.worker.callsOf("dev").length, 3, "a different title is a new defect and sends the change back")
    assert.ok(!h.tracker.comments.some((comment) => comment.marker === "Review report" && /stays a note/i.test(comment.body)))
  })

  it("keeps the MUST-FIX blocking when git quotes the touched path", async () => {
    const h = harness()
    h.git.heads["."] = "head-go"
    const accepted: Finding = { severity: "NOTE-SMALL", title: "Rename variable", location: "src/café.ts:20" }
    const again: Finding = { severity: "MUST-FIX", title: "Rename variable", location: "src/café.ts:12" }
    h.worker.script("coordinator", findings(accepted), findings(again), go())
    h.git.mergeQueue = [{ kind: "conflict", files: ["src/café.ts"] }]
    h.git.diffText = [
      'diff --git "a/src/caf\\303\\251.ts" "b/src/caf\\303\\251.ts"',
      '--- "a/src/caf\\303\\251.ts"',
      '+++ "b/src/caf\\303\\251.ts"',
      "@@ -18,6 +18,6 @@",
      "+const exported = true",
    ].join("\n")

    const state = await startRun(h.deps, "ABC-1")

    assert.equal(state.status, "done")
    assert.equal(h.worker.callsOf("dev").length, 3, "the quoted file's line 20 changed, so the MUST-FIX stands")
  })

  it("demotes a re-opened note when a quoted mode-only change covers no line", async () => {
    const h = harness()
    h.git.heads["."] = "head-go"
    const accepted: Finding = { severity: "NOTE-SMALL", title: "Rename variable", location: "src/café.ts:20" }
    const again: Finding = { severity: "MUST-FIX", title: "Rename variable", location: "src/café.ts:12" }
    h.worker.script("coordinator", findings(accepted), findings(again), go())
    h.git.mergeQueue = [{ kind: "conflict", files: ["src/café.ts"] }]
    h.git.diffText = [
      'diff --git "a/src/caf\\303\\251.ts" "b/src/caf\\303\\251.ts"',
      "old mode 100644",
      "new mode 100755",
    ].join("\n")

    const state = await startRun(h.deps, "ABC-1")

    assert.equal(state.status, "done")
    assert.equal(h.worker.callsOf("dev").length, 2, "no changed line covers the note on line 20")
    assert.ok(h.tracker.comments.some((comment) => comment.marker === "Review report" && /stays a note/i.test(comment.body)))
    assert.ok(!h.events.some((event) => event.type === "warning" && /not demoted/i.test(event.message)), "the quoted header names the file")
  })

  it("keeps the MUST-FIX when the note names no line", async () => {
    const h = harness()
    h.git.heads["."] = "head-go"
    const accepted: Finding = { severity: "NOTE-SMALL", title: "Rename variable", location: "src/export.ts" }
    const again: Finding = { severity: "MUST-FIX", title: "Rename variable", location: "src/export.ts:12" }
    h.worker.script("coordinator", findings(accepted), findings(again), go())
    h.git.mergeQueue = [{ kind: "conflict", files: ["src/export.ts"] }]
    h.git.diffText = fileDiff("src/export.ts", ["@@ -1 +1 @@", "+const exported = true"])

    const state = await startRun(h.deps, "ABC-1")

    assert.equal(state.status, "done")
    assert.equal(h.worker.callsOf("dev").length, 3, "a location without a line cannot be covered by a range")
  })

  it("keeps the MUST-FIX and warns when an unquoted mode-only change cannot be read", async () => {
    const h = harness()
    h.git.heads["."] = "head-go"
    h.worker.script("coordinator", findings(acceptedNote), findings(reopened), go())
    h.git.mergeQueue = [{ kind: "conflict", files: ["src/export.ts"] }]
    h.git.diffText = ["diff --git a/src/export.ts b/src/export.ts", "old mode 100644", "new mode 100755"].join("\n")

    const state = await startRun(h.deps, "ABC-1")

    assert.equal(state.status, "done")
    assert.equal(h.worker.callsOf("dev").length, 3, "without a readable delta the reviewer's MUST-FIX stands")
    assert.ok(h.events.some((event) => event.type === "warning" && /not demoted/i.test(event.message)))
  })

  it("keeps the MUST-FIX blocking when an unquoted path holds the b/ separator", async () => {
    const h = harness()
    h.git.heads["."] = "head-go"
    const accepted: Finding = { severity: "NOTE-SMALL", title: "Rename variable", location: "src/foo b/bar.ts:20" }
    const again: Finding = { severity: "MUST-FIX", title: "Rename variable", location: "src/foo b/bar.ts:12" }
    h.worker.script("coordinator", findings(accepted), findings(again), go())
    h.git.mergeQueue = [{ kind: "conflict", files: ["src/foo b/bar.ts"] }]
    h.git.diffText = [
      "diff --git a/src/foo b/bar.ts b/src/foo b/bar.ts",
      "--- a/src/foo b/bar.ts\t",
      "+++ b/src/foo b/bar.ts\t",
      "@@ -18,6 +18,6 @@",
      "+const exported = true",
    ].join("\n")

    const state = await startRun(h.deps, "ABC-1")

    assert.equal(state.status, "done")
    assert.equal(h.worker.callsOf("dev").length, 3, "the path is parsed without splitting on the separator inside it")
  })

  it("keeps the MUST-FIX and warns when the head is unknown", async () => {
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

  it("keeps the MUST-FIX and warns when the diff cannot be read", async () => {
    const h = harness()
    h.git.heads["."] = "head-go"
    h.git.diffErrors["head-go"] = "git diff unreadable"
    h.worker.script("coordinator", findings(acceptedNote), findings(reopened), go())
    h.git.mergeQueue = [{ kind: "conflict", files: ["src/export.ts"] }]

    const state = await startRun(h.deps, "ABC-1")

    assert.equal(state.status, "done")
    assert.equal(h.worker.callsOf("dev").length, 3, "without a delta the reviewer's MUST-FIX stands")
    assert.ok(h.events.some((event) => event.type === "warning" && /not demoted/i.test(event.message)))
    assert.ok(h.git.diffQueries.some((query) => query.from === "head-go"), "the delta starts at the remembered head")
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

  it("stops when the head stands still although the files change", async () => {
    const h = harness()
    h.git.heads["."] = "head0"
    h.git.mergeQueue = [
      { kind: "conflict", files: ["src/a.ts"] },
      { kind: "conflict", files: ["src/b.ts"] },
      { kind: "conflict", files: ["src/c.ts"] },
    ]

    const state = await startRun(h.deps, "ABC-1")

    assert.equal(state.status, "stopped", "an unchanged head is a stall even when another file conflicts")
    assert.match(state.stopReason!, /src\/c\.ts/)
    assert.equal(h.worker.callsOf("dev").length, 3)
  })

  it("stops when the same files conflict again although the head advances", async () => {
    const h = harness()
    h.git.heads["."] = "head0"
    const conflict = { kind: "conflict" as const, files: ["src/a.ts"] }
    h.git.mergeQueue = [conflict, conflict, conflict]
    h.worker.script("dev", done(), () => {
      h.git.heads["."] = "head1"
      return done()
    }, () => {
      h.git.heads["."] = "head2"
      return done()
    })

    const state = await startRun(h.deps, "ABC-1")

    assert.equal(state.status, "stopped", "the same files are a stall even when the head advanced")
    assert.match(state.stopReason!, /src\/a\.ts/)
    assert.equal(h.worker.callsOf("dev").length, 3)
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

  it("needs three stalls again after an alignment that advances the branch", async () => {
    const h = harness()
    h.git.heads["."] = "head0"
    const same = { kind: "conflict" as const, files: ["src/a.ts"] }
    const other = { kind: "conflict" as const, files: ["src/b.ts"] }
    h.git.mergeQueue = [same, same, other, other, other, other]
    h.worker.script("dev", done(), done(), () => {
      h.git.heads["."] = "head-advanced"
      return done()
    }, done(), done(), done())

    const state = await startRun(h.deps, "ABC-1")

    assert.equal(state.status, "stopped")
    assert.equal(h.worker.callsOf("dev").length, 6, "two stalls, progress that reset the count, then three stalls")
    assert.match(state.stopReason!, /src\/b\.ts/)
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

describe("review memory — an alignment narrows the review", () => {
  it("gives the reviewer and the coordinator the alignment's main commit and files, never the dev", async () => {
    const h = harness()
    h.git.mergeQueue = [conflict()]

    const state = await startRun(h.deps, "ABC-1")

    assert.equal(state.status, "done")
    const reviews = h.worker.callsOf("reviewer.code")
    assert.equal(reviews.length, 2)
    assert.equal(reviews[0]!.brief.repos[0]!.alignment, undefined, "no conflict happened before the first review")
    assert.deepEqual(reviews[1]!.brief.repos[0]!.alignment, { main: "main0", files: ["src/export.ts"] })
    const coordinators = h.worker.callsOf("coordinator")
    assert.deepEqual(coordinators[1]!.brief.repos[0]!.alignment, { main: "main0", files: ["src/export.ts"] })
    assert.equal(h.worker.callsOf("dev")[1]!.brief.repos[0]!.alignment, undefined, "the conflict is already in the dev change request")
  })

  it("leaves a repository without a conflict without the alignment field", async () => {
    const ROUTE = "## Summary\n\nShow the currency of every invoice.\n\n## Route\n\n1. billing-service, web-portal: show the currency\n"
    const h = harness({ task: testTask({ description: ROUTE }), repos: ["billing-service", "web-portal"] })
    h.git.mergeQueue = [conflict(["src/service.ts"], "billing-main")]

    const state = await startRun(h.deps, "ABC-1")

    assert.equal(state.status, "done")
    const repos = h.worker.callsOf("reviewer.code").at(-1)!.brief.repos
    assert.deepEqual(repos.find((repo) => repo.repo === "billing-service")!.alignment, { main: "billing-main", files: ["src/service.ts"] })
    assert.equal(repos.find((repo) => repo.repo === "web-portal")!.alignment, undefined)
  })

  it("turns a reviewer MUST-FIX on content identical to main into a non-blocking follow-up, even with the all gate", async () => {
    const h = harness({ config: testConfig((config) => { config.run.review_gate = "all" }) })
    h.worker.script("reviewer.code", go(), findings(mustFix("Missing null check")))
    h.git.mergeQueue = [conflict()]
    h.git.diffText = ""

    const state = await startRun(h.deps, "ABC-1")

    assert.equal(state.status, "done")
    assert.equal(h.worker.callsOf("dev").length, 2, "the alignment is the only development turn after the implementation")
    const followUp = state.lastReview!.findings.find((finding) => finding.title === "Missing null check")!
    assert.equal(followUp.severity, "NOTE-LARGE")
    assert.equal(followUp.fromMain, true)
    const report = h.tracker.comments.findLast((comment) => comment.marker === "Review report")!
    assert.match(report.body, /Verdict: GO/)
    assert.match(report.body, /from main/i)
    assert.ok(!h.tracker.comments.some((comment) => comment.marker === "Change request" && /Missing null check/.test(comment.body)), "no development turn started")
  })

  it("turns a coordinator MUST-FIX on content identical to main into a follow-up", async () => {
    const h = harness()
    h.worker.script("coordinator", go(), findings(mustFix("Missing null check")))
    h.git.mergeQueue = [conflict()]
    h.git.diffText = ""

    const state = await startRun(h.deps, "ABC-1")

    assert.equal(state.status, "done")
    assert.equal(h.worker.callsOf("dev").length, 2)
    const followUp = state.lastReview!.findings.find((finding) => finding.title === "Missing null check")!
    assert.equal(followUp.severity, "NOTE-LARGE")
    assert.equal(followUp.fromMain, true)
    assert.ok(h.tracker.comments.some((comment) => comment.marker === "Review report" && /from main/i.test(comment.body)))
  })

  it("turns an integrity finding in a file identical to main into a follow-up", async () => {
    const h = harness()
    h.git.mergeQueue = [conflict()]
    // Built from parts: the integrity guard reads this work item's own diff too, and a literal
    // suppression directive here would read as one the change added.
    const suppression = ["// es", "lint-disable-next-line"].join("")
    // The first check run sees a clean branch; the alignment brings the suppression from main.
    h.git.diffQueue = ["", fileDiff("src/leftover.ts", ["@@ -1 +1 @@", `+${suppression}`]), "", ""]

    const state = await startRun(h.deps, "ABC-1")

    assert.equal(state.status, "done")
    assert.equal(h.worker.callsOf("dev").length, 2, "the integrity finding from main does not send the change back")
    const followUp = state.lastReview!.findings.find((finding) => finding.source === "integrity-guard")!
    assert.equal(followUp.severity, "NOTE-LARGE")
    assert.equal(followUp.fromMain, true)
    const report = h.tracker.comments.findLast((comment) => comment.marker === "Review report")!
    assert.match(report.body, /from main/i)
    assert.match(report.body, /lint suppression added/)
  })

  it("keeps a MUST-FIX in a file that differs from main blocking", async () => {
    const h = harness()
    h.worker.script("reviewer.code", go(), findings(mustFix("Resolve the conflict badly")))
    h.git.mergeQueue = [conflict()]
    h.git.diffText = fileDiff("src/export.ts", ["@@ -1 +1 @@", "+export const resolved = true"])

    const state = await startRun(h.deps, "ABC-1")

    assert.equal(state.status, "done")
    assert.equal(h.worker.callsOf("dev").length, 3, "the defect in the resolution sends the change back")
    assert.equal(state.devTurn, 2, "the review-driven fix is charged")
    assert.equal(h.worker.callsOf("dev")[2]!.brief.changeRequest[0]!.title, "Resolve the conflict badly")
  })

  it("keeps a MUST-FIX written with a ./ prefix blocking", async () => {
    const h = harness()
    const finding: Finding = { severity: "MUST-FIX", title: "Resolve the conflict badly", location: "./src/export.ts:12" }
    h.worker.script("reviewer.code", go(), findings(finding))
    h.git.mergeQueue = [conflict()]
    h.git.diffTexts["main0"] = fileDiff("src/export.ts", ["@@ -1 +1 @@", "+export const resolved = true"])

    const state = await startRun(h.deps, "ABC-1")

    assert.equal(state.status, "done")
    assert.equal(h.worker.callsOf("dev").length, 3, "the resolution in the delta still sends the change back")
    assert.equal(state.devTurn, 2, "the review-driven fix is charged")
  })

  it("keeps a MUST-FIX written as the worktree's absolute path blocking", async () => {
    const h = harness()
    const finding: Finding = { severity: "MUST-FIX", title: "Resolve the conflict badly", location: "/worktrees/ABC-1/src/export.ts:12" }
    h.worker.script("reviewer.code", go(), findings(finding))
    h.git.mergeQueue = [conflict()]
    h.git.diffTexts["main0"] = fileDiff("src/export.ts", ["@@ -1 +1 @@", "+export const resolved = true"])

    const state = await startRun(h.deps, "ABC-1")

    assert.equal(state.status, "done")
    assert.equal(h.worker.callsOf("dev").length, 3, "the worktree's absolute file is in the delta")
    assert.equal(state.devTurn, 2, "the review-driven fix is charged")
  })

  it("keeps a MUST-FIX whose location carries the repository prefix blocking", async () => {
    const ROUTE = "## Summary\n\nShow the currency of every invoice.\n\n## Route\n\n1. billing-service, web-portal: show the currency\n"
    const h = harness({ task: testTask({ description: ROUTE }), repos: ["billing-service", "web-portal"] })
    const finding: Finding = { severity: "MUST-FIX", title: "Resolve the conflict badly", location: "billing-service/src/service.ts:12" }
    h.worker.script("reviewer.code", go(), findings(finding))
    h.git.mergeQueue = [conflict(["src/service.ts"], "billing-main")]
    h.git.diffTexts["billing-main"] = fileDiff("src/service.ts", ["@@ -1 +1 @@", "+export const resolved = true"])

    const state = await startRun(h.deps, "ABC-1")

    assert.equal(state.status, "done")
    assert.equal(h.worker.callsOf("dev").length, 3, "the repository-prefixed file is in the delta")
    assert.equal(state.devTurn, 2, "the review-driven fix is charged")
    assert.equal(h.worker.callsOf("dev")[2]!.brief.changeRequest[0]!.title, "Resolve the conflict badly")
  })

  it("keeps a MUST-FIX whose location carries the repository colon prefix blocking", async () => {
    const ROUTE = "## Summary\n\nShow the currency of every invoice.\n\n## Route\n\n1. billing-service, web-portal: show the currency\n"
    const h = harness({ task: testTask({ description: ROUTE }), repos: ["billing-service", "web-portal"] })
    const blocking: Finding = { severity: "MUST-FIX", title: "Resolve the conflict badly", location: "billing-service:src/service.ts:12" }
    const background: Finding = { severity: "MUST-FIX", title: "Missing null check", location: "billing-service:src/ledger.ts:12" }
    h.worker.script("reviewer.code", go(), findings(blocking, background), go())
    h.git.mergeQueue = [conflict(["src/service.ts"], "billing-main")]
    h.git.diffTexts["billing-main"] = fileDiff("src/service.ts", ["@@ -1 +1 @@", "+export const resolved = true"])

    const state = await startRun(h.deps, "ABC-1")

    assert.equal(state.status, "done")
    assert.equal(h.worker.callsOf("dev").length, 3, "the colon-prefixed file in the delta sends the change back")
    assert.equal(state.devTurn, 2, "the review-driven fix is charged")
    assert.deepEqual(h.worker.callsOf("dev")[2]!.brief.changeRequest.map((finding) => finding.title), ["Resolve the conflict badly"], "the companion outside the delta is demoted")
    const report = h.tracker.comments.filter((comment) => comment.marker === "Review report").find((comment) => /Missing null check/.test(comment.body))!
    assert.match(report.body, /From main, not this work item's change/)
  })

  it("turns a MUST-FIX in a file the alignment did not change into a follow-up", async () => {
    const h = harness({ config: testConfig((config) => { config.run.review_gate = "all" }) })
    const finding: Finding = { severity: "MUST-FIX", title: "Missing null check", location: "src/ledger.ts:12" }
    h.worker.script("reviewer.code", go(), findings(finding))
    h.git.mergeQueue = [conflict()]
    h.git.diffTexts["main0"] = fileDiff("src/export.ts", ["@@ -1 +1 @@", "+export const resolved = true"])

    const state = await startRun(h.deps, "ABC-1")

    assert.equal(state.status, "done")
    assert.equal(h.worker.callsOf("dev").length, 2, "a file outside the alignment delta does not send the change back")
    const followUp = state.lastReview!.findings.find((known) => known.title === "Missing null check")!
    assert.equal(followUp.severity, "NOTE-LARGE")
    assert.equal(followUp.fromMain, true)
    const report = h.tracker.comments.findLast((comment) => comment.marker === "Review report")!
    assert.match(report.body, /Verdict: GO/)
    assert.match(report.body, /from main/i)
    assert.ok(!h.tracker.comments.some((comment) => comment.marker === "Change request" && /Missing null check/.test(comment.body)), "no development turn started")
  })

  it("keeps the narrowed scope through a review-driven fix and ends it after the merge", async () => {
    const h = harness()
    h.worker.script("reviewer.code", go(), findings(mustFix("Resolve the conflict badly")), go())
    h.ci.queue = [{ result: "failure", url: "https://ci.test/red" }]
    h.git.mergeQueue = [conflict()]
    h.git.diffText = fileDiff("src/export.ts", ["@@ -1 +1 @@", "+export const resolved = true"])

    const state = await startRun(h.deps, "ABC-1")

    assert.equal(state.status, "done")
    const reviews = h.worker.callsOf("reviewer.code")
    assert.equal(reviews.length, 4)
    assert.deepEqual(reviews[2]!.brief.repos[0]!.alignment, { main: "main0", files: ["src/export.ts"] }, "the fix of the resolution is still narrowed")
    assert.equal(reviews[3]!.brief.repos[0]!.alignment, undefined, "the merge closed the alignment")
    assert.equal(reviews[3]!.brief.repos[0]!.reviewFrom, h.git.pushes[0], "after the merge reviews read reviewFrom as today")
  })

  it("keeps the reviewer's MUST-FIX and warns when the alignment's main is unknown", async () => {
    const h = harness()
    h.worker.script("reviewer.code", go(), findings(mustFix("Missing null check")))
    h.git.mergeQueue = [{ kind: "conflict", files: ["src/export.ts"] }]
    h.git.diffText = ""

    const state = await startRun(h.deps, "ABC-1")

    assert.equal(state.status, "done")
    assert.equal(h.worker.callsOf("dev").length, 3, "without a diff base the MUST-FIX stands")
    assert.ok(h.events.some((event) => event.type === "warning" && /alignment\.main of \./.test(event.message) && /unknown/i.test(event.message)))
  })

  it("keeps the reviewer's MUST-FIX and warns when the alignment delta cannot be read", async () => {
    const h = harness()
    h.worker.script("reviewer.code", go(), findings(mustFix("Missing null check")))
    h.git.mergeQueue = [conflict()]
    h.git.diffText = ""
    h.git.diffErrors["main0"] = "git diff unreadable"

    const state = await startRun(h.deps, "ABC-1")

    assert.equal(state.status, "done")
    assert.equal(h.worker.callsOf("dev").length, 3, "without a readable delta the MUST-FIX stands")
    assert.ok(h.events.some((event) => event.type === "warning" && /could not read the alignment delta of \./.test(event.message)))
  })
})
