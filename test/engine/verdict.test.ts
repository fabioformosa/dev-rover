import assert from "node:assert/strict"
import { describe, it } from "node:test"
import { pullStage } from "../../src/engine/pull.ts"
import {
  actionQuestion, deliveryQuestion, executeVerdict, gateOf, hasReviewOn, mergeMethodOf, NO_REVIEW_WARNING,
  refinePrompt, requiresText, takesText, textQuestion, verdictLines, verdictQuestions, verdictStep, verdictSummary,
} from "../../src/engine/verdict.ts"
import type { ForgePort, ForgeVerdictInput, PullRecord, VerdictAction } from "../../src/engine/types.ts"
import { ForgePartialVerdictError } from "../../src/engine/types.ts"
import { FakeGate, MemoryStore } from "../support/fakes.ts"

const head = "a".repeat(40)
const older = "b".repeat(40)
const actions: readonly VerdictAction[] = ["approve", "request-changes", "comment", "merge", "close"]

function record(edit: Partial<PullRecord> = {}): PullRecord {
  return {
    repository: "acme/app",
    number: 7,
    url: "https://github.com/acme/app/pull/7",
    headSha: head,
    commentIds: ["issue:1"],
    seenAt: "2026-01-01T00:00:00.000Z",
    ...edit,
  }
}

class FakeForge implements ForgePort {
  declared: readonly VerdictAction[] = actions
  calls: ForgeVerdictInput[] = []
  fail?: Error
  answer: { url?: string } = { url: "https://github.com/acme/app/pull/7#pullrequestreview-1" }

  async actions(): Promise<readonly VerdictAction[]> {
    return this.declared
  }

  async open(): Promise<never> {
    throw new Error("the fake opens nothing")
  }

  async read(): Promise<never> {
    throw new Error("the fake reads no status")
  }

  async verdict(input: ForgeVerdictInput): Promise<{ url?: string }> {
    this.calls.push(input)
    if (this.fail) throw this.fail
    return this.answer
  }
}

function harness(edit: Partial<PullRecord> = {}) {
  const forge = new FakeForge()
  const gate = new FakeGate([])
  const store = new MemoryStore()
  const pull = record(edit)
  return { forge, gate, store, pull }
}

describe("verdict step", () => {
  it("offers exactly the actions the adapter declares", () => {
    assert.deepEqual(verdictStep({ state: "open", merged: false, headSha: head, actions, decide: false }), {
      kind: "offer",
      actions,
    })
  })

  it("offers nothing on a merged or a closed pull request", () => {
    assert.deepEqual(verdictStep({ state: "closed", merged: true, headSha: head, actions, decide: false }), { kind: "merged" })
    assert.deepEqual(verdictStep({ state: "closed", merged: false, headSha: head, actions, decide: false }), { kind: "closed" })
    // An explicit decide cannot reopen one.
    assert.deepEqual(verdictStep({ state: "closed", merged: true, headSha: head, actions, decide: true }), { kind: "merged" })
  })

  it("offers nothing on a forge that declares no action", () => {
    assert.deepEqual(verdictStep({ state: "open", merged: false, headSha: head, actions: [], decide: true }), { kind: "unavailable" })
  })

  it("still reports a verdict already given on a forge that declares no action", () => {
    const verdict = { action: "comment" as const, headSha: head, at: "2026-01-02T00:00:00.000Z" }
    assert.deepEqual(verdictStep({ state: "open", merged: false, headSha: head, verdict, actions: [], decide: false }), { kind: "decided", verdict })
  })

  it("reports the verdict already given on the same head and asks nothing", () => {
    const verdict = { action: "approve" as const, headSha: head, at: "2026-01-02T00:00:00.000Z" }
    assert.deepEqual(verdictStep({ state: "open", merged: false, headSha: head, verdict, actions, decide: false }), { kind: "decided", verdict })
  })

  it("reports a verdict on an earlier head as expired, and offers again only on decide", () => {
    const verdict = { action: "approve" as const, headSha: older, at: "2026-01-02T00:00:00.000Z" }
    assert.deepEqual(verdictStep({ state: "open", merged: false, headSha: head, verdict, actions, decide: false }), { kind: "expired", verdict })
    assert.deepEqual(verdictStep({ state: "open", merged: false, headSha: head, verdict, actions, decide: true }), { kind: "offer", actions })
  })

  it("lets an explicit decide offer the actions again on the same head", () => {
    const verdict = { action: "approve" as const, headSha: head, at: "2026-01-02T00:00:00.000Z" }
    assert.deepEqual(verdictStep({ state: "open", merged: false, headSha: head, verdict, actions, decide: true }), { kind: "offer", actions })
  })
})

describe("verdict report", () => {
  it("names the action and the head of the verdict already given", () => {
    const lines = verdictLines({ kind: "decided", verdict: { action: "approve", headSha: head, at: "2026-01-02T00:00:00.000Z", url: "https://github.com/acme/app/pull/7#pullrequestreview-1" } }, { number: 7, headSha: head })
    assert.match(lines.join("\n"), /\*\*Verdict\*\* approve on `aaaaaaa` at 2026-01-02T00:00:00\.000Z · https:\/\/github\.com\/acme\/app\/pull\/7#pullrequestreview-1 — nothing left/)
  })

  it("names both heads of an expired verdict and points at the decide request", () => {
    const lines = verdictLines({ kind: "expired", verdict: { action: "comment", headSha: older, at: "2026-01-02T00:00:00.000Z" } }, { number: 7, headSha: head })
    const text = lines.join("\n")
    assert.match(text, /comment on `bbbbbbb` — \*\*expired\*\*: this head is `aaaaaaa`\./)
    assert.match(text, /`\/dev-rover pr 7 decide`/)
  })

  it("offers the declared actions only", () => {
    const text = verdictLines({ kind: "offer", actions }, { number: 7, headSha: head }).join("\n")
    assert.match(text, /\*\*Verdict\*\* approve · request changes · comment · merge · close/)
  })

  it("offers nothing on a merged or closed pull request", () => {
    assert.match(verdictLines({ kind: "merged" }, { number: 7, headSha: head }).join("\n"), /nothing left to decide/)
    assert.match(verdictLines({ kind: "closed" }, { number: 7, headSha: head }).join("\n"), /nothing left to decide/)
  })
})

describe("verdict summary", () => {
  const base = { number: 7, headSha: head, action: "merge" as const, mergeMethod: "squash" as const, warnNoReview: true }

  it("names the pull request, the short head, the action and the merge method", () => {
    const summary = verdictSummary(base)
    assert.match(summary, /pull request #7/)
    assert.match(summary, /- \*\*Head\*\* `aaaaaaa`/)
    assert.match(summary, /- \*\*Action\*\* merge/)
    assert.match(summary, /- \*\*Merge method\*\* squash/)
    assert.match(summary, new RegExp(NO_REVIEW_WARNING))
  })

  it("carries the exact text to publish, fence and all", () => {
    const summary = verdictSummary({ ...base, action: "comment", text: "Looks ```fine```\nsecond line" })
    assert.match(summary, /- \*\*Text to publish\*\*/)
    assert.match(summary, /````text\nLooks ```fine```\nsecond line\n````/) // the fence outgrows the text's own run
  })

  it("leaves out the method when not merging and the warning when a review covers the head", () => {
    const summary = verdictSummary({ number: 7, headSha: head, action: "approve", mergeMethod: "merge", warnNoReview: false })
    assert.doesNotMatch(summary, /Merge method/)
    assert.doesNotMatch(summary, /no review on this head/)
  })
})

describe("verdict questions", () => {
  it("offers exactly the declared actions in the adapter's order", () => {
    assert.deepEqual(actionQuestion(actions).options?.map((option) => option.label), ["approve", "request changes", "comment", "merge", "close"])
  })

  it("asks for the text only where the action takes one, required for comment and request changes", () => {
    assert.equal(textQuestion("merge"), undefined)
    assert.equal(textQuestion("close"), undefined)
    assert.equal(textQuestion("approve")?.required, false)
    assert.equal(textQuestion("comment")?.required, true)
    assert.equal(textQuestion("request-changes")?.required, true)
    assert.equal(takesText("approve"), true)
    assert.equal(takesText("merge"), false)
    assert.equal(requiresText("approve"), false)
    assert.equal(requiresText("request-changes"), true)
  })

  it("asks verbatim first and refine second", () => {
    assert.deepEqual(deliveryQuestion().options?.map((option) => option.label), ["verbatim", "refine with AI"])
  })

  it("builds the questions of one action", () => {
    assert.deepEqual(verdictQuestions(actions, "merge").map((question) => question.key), ["action"])
    assert.deepEqual(verdictQuestions(actions, "approve").map((question) => question.key), ["action", "text", "delivery"])
  })

  it("routes merging to its own gate and every other verdict to pr", () => {
    assert.equal(gateOf("merge"), "merge")
    for (const action of ["approve", "request-changes", "comment", "close"] as const) assert.equal(gateOf(action), "pr")
  })
})

describe("refine", () => {
  it("keeps the language and every fact, and carries the text", () => {
    const prompt = refinePrompt("Non sono convinto del nome.")
    assert.match(prompt, /same language as the original/)
    assert.match(prompt, /Keep every fact/)
    assert.match(prompt, /add no fact/)
    assert.match(prompt, /Non sono convinto del nome\./)
  })
})

describe("merge method", () => {
  it("defaults to a merge commit", () => {
    assert.equal(mergeMethodOf({}), "merge")
  })

  it("accepts the three methods GitHub performs", () => {
    assert.equal(mergeMethodOf({ merge_method: "merge" }), "merge")
    assert.equal(mergeMethodOf({ merge_method: "squash" }), "squash")
    assert.equal(mergeMethodOf({ merge_method: "rebase" }), "rebase")
  })

  it("names the key and the three accepted values for anything else", () => {
    assert.throws(() => mergeMethodOf({ merge_method: "fast-forward" }), (error: unknown) => {
      assert.ok(error instanceof Error)
      assert.match(error.message, /forge\.options\.merge_method/)
      assert.match(error.message, /"merge", "squash" or "rebase"/)
      assert.match(error.message, /fast-forward/)
      return true
    })
  })
})

describe("execute verdict", () => {
  const now = "2026-01-02T00:00:00.000Z"

  it("sends nothing when the gate refuses, leaving the record and the stage unchanged", async () => {
    const h = harness()
    h.gate.answers.push(false)
    const result = await executeVerdict({ forge: h.forge, gate: h.gate, store: h.store, record: h.pull, action: "approve", mergeMethod: "merge", warnNoReview: true, at: now })
    assert.deepEqual(result, { kind: "refused" })
    assert.equal(h.forge.calls.length, 0)
    assert.equal(await h.store.loadPull("acme/app", 7), undefined)
    assert.equal(pullStage(h.pull), "identified")
  })

  it("makes exactly one call carrying the confirmed head and writes the record with its action, head and url", async () => {
    const h = harness()
    h.gate.answers.push(true)
    const result = await executeVerdict({ forge: h.forge, gate: h.gate, store: h.store, record: h.pull, action: "approve", mergeMethod: "merge", text: "Looks good", warnNoReview: true, at: now })
    assert.equal(result.kind, "sent")
    assert.deepEqual(h.forge.calls, [{ number: 7, action: "approve", headSha: head, text: "Looks good" }])
    const saved = await h.store.loadPull("acme/app", 7)
    assert.deepEqual(saved?.verdict, { action: "approve", headSha: head, at: now, url: "https://github.com/acme/app/pull/7#pullrequestreview-1" })
    assert.equal(saved ? pullStage(saved) : undefined, "decided")
    assert.deepEqual(h.gate.calls, ["pr"])
    assert.match(h.gate.summaries[0]!, /pull request #7/)
  })

  it("sends the merge method with the merge and pins it to the confirmed head", async () => {
    const h = harness()
    h.gate.answers.push(true)
    await executeVerdict({ forge: h.forge, gate: h.gate, store: h.store, record: h.pull, action: "merge", mergeMethod: "squash", warnNoReview: false, at: now })
    assert.deepEqual(h.forge.calls, [{ number: 7, action: "merge", headSha: head, mergeMethod: "squash" }])
    assert.deepEqual(h.gate.calls, ["merge"])
  })

  it("reports the forge's message after one failed call, writing no record and retrying nothing", async () => {
    const h = harness()
    h.gate.answers.push(true)
    h.forge.fail = new Error("GitHub refused the merge: the pull request head moved after you confirmed it (HTTP 409). gh: Head branch was modified (HTTP 409)")
    const result = await executeVerdict({ forge: h.forge, gate: h.gate, store: h.store, record: h.pull, action: "merge", mergeMethod: "merge", warnNoReview: false, at: now })
    assert.equal(result.kind, "failed")
    assert.match(result.kind === "failed" ? result.message : "", /HTTP 409/)
    assert.equal(h.forge.calls.length, 1)
    assert.equal(await h.store.loadPull("acme/app", 7), undefined)
  })

  it("records the approval a compound verdict applied before its merge failed, and only that", async () => {
    const h = harness()
    h.gate.answers.push(true)
    h.forge.fail = new ForgePartialVerdictError(
      "Bitbucket refused the merge of pull request #7: conflict. The approval stands and stays recorded; nothing was merged and nothing was retried.",
      { action: "approve", url: "https://bitbucket.org/acme/app/pull-requests/7" },
    )
    const result = await executeVerdict({ forge: h.forge, gate: h.gate, store: h.store, record: h.pull, action: "merge", mergeMethod: "merge", warnNoReview: false, at: now })

    assert.equal(result.kind, "failed")
    assert.match(result.kind === "failed" ? result.message : "", /approval stands/)
    assert.deepEqual(result.kind === "failed" ? result.applied : undefined, {
      action: "approve", headSha: head, at: now, url: "https://bitbucket.org/acme/app/pull-requests/7",
    })
    assert.equal(h.forge.calls.length, 1)
    const saved = await h.store.loadPull("acme/app", 7)
    assert.deepEqual(saved?.verdict, { action: "approve", headSha: head, at: now, url: "https://bitbucket.org/acme/app/pull-requests/7" })
    assert.equal(saved ? pullStage(saved) : undefined, "decided")
  })

  it("reports a verdict already given on the same head without asking the gate", () => {
    const verdict = { action: "approve" as const, headSha: head, at: now, url: "https://github.com/acme/app/pull/7#pullrequestreview-1" }
    assert.deepEqual(verdictStep({ state: "open", merged: false, headSha: head, verdict, actions, decide: false }), { kind: "decided", verdict })
  })

  it("does not offer the actions on a changed head unless the human asks to decide", () => {
    const verdict = { action: "approve" as const, headSha: older, at: now }
    assert.equal(verdictStep({ state: "open", merged: false, headSha: head, verdict, actions, decide: false }).kind, "expired")
    assert.equal(verdictStep({ state: "open", merged: false, headSha: head, verdict, actions, decide: true }).kind, "offer")
  })
})

describe("review on a head", () => {
  it("is the record's reviewed head, not any review", () => {
    assert.equal(hasReviewOn(record({ lastReviewedHead: head }), head), true)
    assert.equal(hasReviewOn(record({ lastReviewedHead: older }), head), false)
    assert.equal(hasReviewOn(record({ postedReviewId: 12 }), head), false)
  })
})
