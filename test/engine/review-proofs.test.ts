import assert from "node:assert/strict"
import { describe, it } from "node:test"
import { startRun } from "../../src/engine/engine.ts"
import type { Proof } from "../../src/engine/types.ts"
import { findings, go, harness, mustFix } from "../support/fakes.ts"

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
    assert.equal(h.worker.callsOf("coordinator")[0]!.brief.proofs, undefined, "the coordinator brief is unchanged")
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
})
