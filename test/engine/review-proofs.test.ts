import assert from "node:assert/strict"
import { describe, it } from "node:test"
import { startRun } from "../../src/engine/engine.ts"
import type { Proof } from "../../src/engine/types.ts"
import { done, findings, go, harness, mustFix } from "../support/fakes.ts"

/** A development report that declares proofs beside its summary. */
const doneWith = (...proofs: Proof[]): unknown => ({ status: "DONE", summary: "done", proofs })

const PROOF_1: Proof = { criterion: 1, test: "test/export.test.ts:10", mutation: "remove the button in src/export.ts:4 and this test fails" }
const PROOF_2: Proof = { criterion: 2, test: "test/export.test.ts:40", mutation: "drop the row loop in src/export.ts:30 and this test fails" }
const PROOF_2_AGAIN: Proof = { criterion: 2, test: "test/export.test.ts:41", mutation: "drop the header row in src/export.ts:31 and this test fails" }

describe("review proofs — what the developer declared", () => {
  it("renders one entry per criterion, in criterion order, in every reviewer brief", async () => {
    const h = harness()
    h.worker.script("dev", doneWith(PROOF_2, PROOF_1))

    const state = await startRun(h.deps, "ABC-1")

    assert.equal(state.status, "done")
    for (const role of ["reviewer.code", "reviewer.security", "reviewer.test"] as const) {
      assert.deepEqual(h.worker.callsOf(role)[0]!.brief.proofs, [PROOF_1, PROOF_2], role)
    }
    assert.deepEqual(h.worker.callsOf("coordinator")[0]!.brief.proofs, [PROOF_1, PROOF_2], "the coordinator reads the same ledger")
    assert.equal(h.worker.callsOf("dev")[0]!.brief.proofs, undefined, "the developer keeps today's brief")
  })

  it("marks a criterion the developer left out as missing", async () => {
    const h = harness()
    h.worker.script("dev", doneWith(PROOF_1))

    await startRun(h.deps, "ABC-1")

    assert.deepEqual(h.worker.callsOf("reviewer.test")[0]!.brief.proofs, [PROOF_1, { criterion: 2, missing: true }])
  })

  it("reads every criterion as missing when the report carries no proofs, and accepts it", async () => {
    const h = harness()

    const state = await startRun(h.deps, "ABC-1")

    assert.equal(state.status, "done")
    assert.deepEqual(h.worker.callsOf("reviewer.test")[0]!.brief.proofs, [
      { criterion: 1, missing: true },
      { criterion: 2, missing: true },
    ])
    assert.equal(state.proofs, undefined)
  })

  it("keeps the newest entry per criterion across turns, so a proof stays proven", async () => {
    const h = harness()
    h.worker.script("dev", doneWith(PROOF_1, PROOF_2), doneWith(PROOF_2_AGAIN))
    h.worker.script("coordinator", findings(mustFix("Missing header row")), go())

    const state = await startRun(h.deps, "ABC-1")

    assert.equal(state.status, "done")
    assert.equal(h.worker.callsOf("dev").length, 2)
    assert.deepEqual(h.worker.callsOf("reviewer.test")[1]!.brief.proofs, [PROOF_1, PROOF_2_AGAIN])
    assert.deepEqual(h.worker.callsOf("reviewer.code")[1]!.brief.proofs, [PROOF_1, PROOF_2_AGAIN], "the newest entry replaced the earlier one")
  })

  it("keeps the proofs in the checkpoint beside the change request", async () => {
    const h = harness()
    h.worker.script("dev", doneWith(PROOF_1, PROOF_2))
    h.worker.script("coordinator", findings(mustFix("Missing header row")), go())

    const state = await startRun(h.deps, "ABC-1")

    assert.equal(state.status, "done")
    const review = h.tracker.comments.find((comment) => comment.marker === "Reviews")!
    assert.deepEqual((review.data as { proofs?: Proof[] }).proofs, [PROOF_1, PROOF_2])
  })

  it("reopens the round when a turn declares a proof, even with the content unchanged", async () => {
    const h = harness()
    // Both turns leave the tree fingerprint where it was: only the declared proof moves.
    h.worker.script("dev",
      () => ((h.git.trees["."] = "tree0"), doneWith(PROOF_1)),
      () => ((h.git.trees["."] = "tree0"), doneWith(PROOF_2)))
    const missing = findings(mustFix("Criterion 2 has no declared proof"))
    h.worker.script("reviewer.code", missing, go())
    h.worker.script("reviewer.security", missing, go())
    h.worker.script("reviewer.test", missing, go())
    h.worker.script("coordinator", findings(mustFix("Criterion 2 has no declared proof")), go())

    const state = await startRun(h.deps, "ABC-1")

    assert.equal(state.status, "done")
    assert.equal(h.worker.callsOf("reviewer.code").length, 2, "the second round asks every reviewer again")
    assert.deepEqual(h.worker.callsOf("reviewer.test")[1]!.brief.proofs, [PROOF_1, PROOF_2], "the reviewer reads the new ledger")
    assert.equal(h.worker.callsOf("coordinator").length, 2)
    assert.deepEqual(h.worker.callsOf("coordinator")[1]!.brief.proofs, [PROOF_1, PROOF_2], "the coordinator judges the finding on the ledger")
  })

  it("reopens the round when a turn replaces a declared proof, even with the content unchanged", async () => {
    const h = harness()
    // Both turns leave the tree fingerprint where it was and keep the same criteria: only the proof of criterion 2 moves.
    h.worker.script("dev",
      () => ((h.git.trees["."] = "tree0"), doneWith(PROOF_1, PROOF_2)),
      () => ((h.git.trees["."] = "tree0"), doneWith(PROOF_2_AGAIN)))
    const missing = findings(mustFix("Criterion 2 has no declared proof"))
    h.worker.script("reviewer.code", missing, go())
    h.worker.script("reviewer.security", missing, go())
    h.worker.script("reviewer.test", missing, go())
    h.worker.script("coordinator", findings(mustFix("Criterion 2 has no declared proof")), go())

    const state = await startRun(h.deps, "ABC-1")

    assert.equal(state.status, "done")
    assert.equal(h.worker.callsOf("reviewer.code").length, 2, "the replaced proof asks every reviewer again")
    assert.deepEqual(h.worker.callsOf("reviewer.test")[1]!.brief.proofs, [PROOF_1, PROOF_2_AGAIN], "the reviewer reads the replaced proof")
    assert.equal(h.worker.callsOf("coordinator").length, 2)
    assert.deepEqual(h.worker.callsOf("coordinator")[1]!.brief.proofs, [PROOF_1, PROOF_2_AGAIN], "the coordinator reads the replaced proof")
  })

  it("opens a new round when the content changes, whatever the ledger says", async () => {
    const h = harness()
    // The harness moves the fingerprint on every development turn: the proof is redeclared unchanged.
    h.worker.script("dev", doneWith(PROOF_1), doneWith(PROOF_1))
    h.worker.script("coordinator", findings(mustFix("Missing header row")), go())

    const state = await startRun(h.deps, "ABC-1")

    assert.equal(state.status, "done")
    assert.equal(h.worker.callsOf("reviewer.code").length, 2, "the new content starts a new round")
  })

  it("keeps the round when a turn redeclares the same proof and the content does not change", async () => {
    const h = harness()
    // The second turn lists the same proofs in another order: the ledger is ordered by criterion.
    h.worker.script("dev",
      () => ((h.git.trees["."] = "tree0"), doneWith(PROOF_1, PROOF_2)),
      () => ((h.git.trees["."] = "tree0"), doneWith(PROOF_2, PROOF_1)))
    h.worker.script("coordinator", findings(mustFix("Missing header row")), go())

    const state = await startRun(h.deps, "ABC-1")

    assert.equal(state.status, "done")
    assert.equal(h.worker.callsOf("reviewer.code").length, 1, "the round is reused: neither content nor ledger changed")
    assert.equal(h.worker.callsOf("coordinator").length, 2, "the coordinator is re-asked on the same reviews")
  })

  it("keeps the round and the ledger when a turn reports no proofs and the content does not change", async () => {
    const h = harness()
    h.worker.script("dev",
      () => ((h.git.trees["."] = "tree0"), doneWith(PROOF_1, PROOF_2)),
      () => ((h.git.trees["."] = "tree0"), done()))
    h.worker.script("coordinator", findings(mustFix("Missing header row")), go())

    const state = await startRun(h.deps, "ABC-1")

    assert.equal(state.status, "done")
    assert.equal(h.worker.callsOf("reviewer.code").length, 1, "the round is reused")
    assert.equal(h.worker.callsOf("coordinator").length, 2)
    assert.deepEqual(state.proofs, [PROOF_1, PROOF_2], "the ledger is untouched")
  })
})
