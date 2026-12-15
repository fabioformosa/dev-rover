import assert from "node:assert/strict"
import { describe, it } from "node:test"
import {
  anchorOf, findingText, parseSelection, publishConfirmation, publishFindings, publishOffer, REVIEW_HEADER, REVIEW_MARKER, summaryBody,
  type PullPublishInput,
} from "../../src/engine/pull-publish.ts"
import type { Finding, ForgeFile, ForgePort, ForgeReviewInput, PullRecord } from "../../src/engine/types.ts"
import { FakeGate, MemoryStore, testConfig } from "../support/fakes.ts"

const sha = "a".repeat(40)
const patch = [
  "@@ -10,3 +10,4 @@",
  " context ten",
  "+added eleven",
  " context twelve",
  " context thirteen",
  "@@ -40,2 +41,2 @@",
  "-removed forty",
  "+added forty-one",
  " context forty-two",
].join("\n")

const files: ForgeFile[] = [
  { path: "src/a.ts", status: "modified", additions: 2, deletions: 1, patch },
  { path: "src/no-patch.png", status: "modified", additions: 0, deletions: 0 },
]

function finding(edit: Partial<Finding> = {}): Finding {
  return {
    severity: "MUST-FIX",
    title: "The header row is missing",
    detail: "Add the header before the first row.",
    location: "src/a.ts:11",
    ...edit,
  }
}

describe("publish anchors", () => {
  it("anchors a line inside a right-side hunk on its path and line", () => {
    assert.deepEqual(anchorOf(files, finding()), { kind: "inline", path: "src/a.ts", line: 11 })
    assert.deepEqual(anchorOf(files, finding({ location: "src/a.ts:13" })), { kind: "inline", path: "src/a.ts", line: 13 }, "a context line is anchorable")
  })

  it("reduces a range to its last line", () => {
    assert.deepEqual(anchorOf(files, finding({ location: "src/a.ts:10-12" })), { kind: "inline", path: "src/a.ts", line: 12 })
  })

  it("sends a line outside every hunk to the summary, named as it was read", () => {
    assert.deepEqual(anchorOf(files, finding({ location: "src/a.ts:99" })), { kind: "summary", location: "src/a.ts:99" })
  })

  it("sends a deleted line to the summary: the right side has no line there", () => {
    assert.deepEqual(anchorOf(files, finding({ location: "src/a.ts:40" })), { kind: "summary", location: "src/a.ts:40" })
  })

  it("sends a file the change does not contain to the summary", () => {
    assert.deepEqual(anchorOf(files, finding({ location: "src/other.ts:11" })), { kind: "summary", location: "src/other.ts:11" })
  })

  it("sends a file without a patch to the summary: an omitted patch is no diff to anchor in", () => {
    assert.deepEqual(anchorOf(files, finding({ location: "src/no-patch.png:1" })), { kind: "summary", location: "src/no-patch.png:1" })
  })

  it("sends an unparseable location, or none, to the summary without inventing a path", () => {
    assert.deepEqual(anchorOf(files, finding({ location: "somewhere in the export" })), { kind: "summary", location: "somewhere in the export" })
    assert.deepEqual(anchorOf(files, finding({ location: "src/a.ts" })), { kind: "summary", location: "src/a.ts" })
    assert.deepEqual(anchorOf(files, finding({ location: undefined })), { kind: "summary" })
  })
})

describe("publish texts", () => {
  it("starts every finding text with the marker and the fixed header, then the title and detail", () => {
    assert.equal(
      findingText(finding()),
      `${REVIEW_MARKER}\n${REVIEW_HEADER}\n\nThe header row is missing\n\nAdd the header before the first row.`,
    )
  })

  it("reproduces a rewritten finding character by character after the marker and header", () => {
    const rewrite = "Use  two spaces and `backticks`.\nA second line."
    assert.equal(findingText(finding(), rewrite), `${REVIEW_MARKER}\n${REVIEW_HEADER}\n\n${rewrite}`)
  })

  it("opens the summary body with the marker, the header and the configured language", () => {
    const body = summaryBody({
      headSha: sha,
      unanchored: [{ location: "src/a.ts:99", text: findingText(finding({ location: "src/a.ts:99" })) }],
      language: "en",
    })
    assert.ok(body.startsWith(`${REVIEW_MARKER}\n${REVIEW_HEADER}\n`))
    assert.match(body, /^Automated review of head `a{7}`\.$/m)
    assert.match(body, /^These findings could not be anchored to a line of this change:$/m)
    assert.match(body, /^\*\*`src\/a\.ts:99`\*\*$/m)
    assert.match(body, /^The header row is missing$/m)
    assert.match(body, /^Add the header before the first row\.$/m)
  })

  it("writes the summary prose in the configured second language", () => {
    const italian = summaryBody({
      headSha: sha,
      unanchored: [{ location: "src/a.ts:99", text: findingText(finding()) }],
      language: "it",
    })
    assert.ok(italian.startsWith(`${REVIEW_MARKER}\n${REVIEW_HEADER}\n`))
    assert.match(italian, /^Review automatica dell'head `a{7}`\.$/m)
    assert.match(italian, /^Queste segnalazioni non hanno potuto essere ancorate a una riga di questa modifica:$/m)
    assert.doesNotMatch(italian, /These findings could not be anchored|Automated review of head/)
  })

  it("renders the numbered offer with the exact text and where each finding would go", () => {
    const offer = publishOffer({ number: 7, headSha: sha, files, findings: [finding(), finding({ location: "src/a.ts:99", title: "A second one" })], language: "en" })
    assert.match(offer, /^\*\*Publish the findings\*\*$/m)
    assert.match(offer, /^1\. \*\*inline\*\* `src\/a\.ts:11`$/m)
    assert.match(offer, /^2\. \*\*in the review body\*\* `src\/a\.ts:99`$/m)
    assert.match(offer, /The header row is missing/)
    assert.match(offer, /`\/dev-rover pr 7 publish <numbers>`/)
    assert.match(offer, /`<n>: <text>`/)
    assert.match(offer, /`summary only`/)
  })

  it("shows the final texts, and the language, in the confirmation", () => {
    const entries = [
      { target: { kind: "inline" as const, path: "src/a.ts", line: 11 }, text: findingText(finding()) },
      { target: { kind: "summary" as const, location: "src/a.ts:99" }, text: findingText(finding(), "My own words") },
    ]
    const english = publishConfirmation({ number: 7, headSha: sha, entries, language: "en" })
    assert.match(english, /^\*\*Publish the review on pull request #7\*\*$/m)
    assert.match(english, /^- \*\*Head\*\* `a{7}`$/m)
    assert.match(english, /- \*\*Inline comment\*\* `src\/a\.ts:11`/)
    assert.match(english, /- \*\*In the review body\*\*/)
    assert.match(english, /My own words/)

    const italian = publishConfirmation({ number: 7, headSha: sha, entries, language: "it" })
    assert.match(italian, /^\*\*Pubblica la review sulla pull request #7\*\*$/m)
    assert.match(italian, /^- \*\*Commento inline\*\* `src\/a\.ts:11`$/m)
    assert.doesNotMatch(italian, /Publish the review on pull request/)
  })
})

/** A forge that records the one review it is asked to publish, or fails it as the test says. */
class FakeForge implements ForgePort {
  calls: ForgeReviewInput[] = []
  failure?: Error
  commentIds = [11, 12]
  reviewId = 42
  async actions() { return [] as const }
  async open(): Promise<never> { throw new Error("the fake forge opens nothing") }
  async read(): Promise<never> { throw new Error("the fake forge reads no status") }
  async verdict(): Promise<never> { throw new Error("the fake forge sends no verdict") }
  async publishReview(input: ForgeReviewInput) {
    this.calls.push(structuredClone(input))
    if (this.failure) throw this.failure
    return { reviewId: this.reviewId, commentIds: this.commentIds, url: "https://github.com/acme/app/pull/7#pullrequestreview-42" }
  }
}

function record(edit: Partial<PullRecord> = {}): PullRecord {
  const findings = [
    finding(),
    finding({ location: "src/a.ts:99", title: "A second one", detail: "This line is outside the change." }),
  ]
  return {
    repository: "acme/app",
    number: 7,
    url: "https://github.com/acme/app/pull/7",
    headSha: sha,
    commentIds: [],
    seenAt: "2026-01-01T00:00:00.000Z",
    lastReviewedHead: sha,
    review: { headSha: sha, at: "2026-01-02T00:00:00.000Z", verdict: "NO-GO", roles: [], findings },
    ...edit,
  }
}

function pull() {
  return { number: 7, url: "https://github.com/acme/app/pull/7", state: "open" as const, merged: false, headSha: sha, files }
}

function harness(options: { answer: string; record?: PullRecord; fail?: Error; approved?: boolean } ) {
  const config = testConfig()
  const gate = new FakeGate([])
  gate.answers = [options.approved ?? true]
  const store = new MemoryStore()
  const forge = new FakeForge()
  if (options.fail) forge.failure = options.fail
  const input: PullPublishInput = { pull: pull(), record: options.record ?? record(), answer: options.answer }
  const run = () => publishFindings({ config, forge, gate, store }, input)
  return { config, gate, store, forge, run, saved: () => store.loadPull("acme/app", 7) }
}

describe("publish flow", () => {
  it("posts exactly one review on the live head: the anchored finding inline, the rest in the body", async () => {
    const h = harness({ answer: "1,2" })
    const result = await h.run()

    assert.equal(result.wrote, true)
    assert.equal(h.forge.calls.length, 1, "one call, one review")
    const call = h.forge.calls[0]!
    assert.equal(call.headSha, sha)
    assert.deepEqual(call.comments.map((comment) => [comment.path, comment.line]), [["src/a.ts", 11]])
    assert.equal(call.comments[0]!.body, findingText(finding()))
    assert.ok(call.body.startsWith(`${REVIEW_MARKER}\n${REVIEW_HEADER}\n`))
    assert.match(call.body, /^These findings could not be anchored to a line of this change:$/m)
    assert.match(call.body, /^\*\*`src\/a\.ts:99`\*\*$/m)
    assert.match(call.body, /^A second one$/m)
    assert.match(call.body, /^This line is outside the change\.$/m)
    assert.equal(h.gate.calls[0], "publish")

    const saved = (await h.saved())!
    assert.equal(saved.postedReviewId, 42)
    assert.deepEqual(saved.postedCommentIds, [11, 12])
    assert.equal(saved.postedHead, sha)
    assert.deepEqual(saved.agreed?.findings.map((entry) => entry.anchor), ["inline src/a.ts:11", "summary"])
    assert.equal(saved.agreed?.findings[0]?.text, findingText(finding()))
    assert.equal(saved.agreed?.headSha, sha)
    assert.equal(h.store.pulls.size, 1, "the record was written once")
  })

  it("publishes only the chosen subset: a finding left out appears in neither place", async () => {
    const h = harness({ answer: "2" })
    const result = await h.run()

    assert.equal(result.wrote, true)
    assert.deepEqual(h.forge.calls[0]!.comments, [], "the chosen finding is not anchored")
    assert.doesNotMatch(h.forge.calls[0]!.body, /The header row is missing/, "the excluded finding is nowhere")
    assert.match(h.forge.calls[0]!.body, /^A second one$/m)
    const saved = (await h.saved())!
    assert.deepEqual(saved.agreed?.findings.map((entry) => entry.title), ["A second one"])
  })

  it("puts every finding in the review body for summary only", async () => {
    const h = harness({ answer: "summary only" })
    await h.run()

    assert.deepEqual(h.forge.calls[0]!.comments, [])
    const body = h.forge.calls[0]!.body
    assert.match(body, /The header row is missing/)
    assert.match(body, /A second one/)
    assert.match(body, /^\*\*`src\/a\.ts:11`\*\*$/m, "an anchorable finding is still named with its path and line")
  })

  it("publishes a rewritten finding exactly as typed, in the body and in the record", async () => {
    const h = harness({ answer: "2: My own words.\nA second line." })
    await h.run()

    const rewrite = "My own words.\nA second line."
    assert.match(h.forge.calls[0]!.body, /My own words\.\nA second line\./)
    const saved = (await h.saved())!
    assert.equal(saved.agreed?.findings[0]?.text, `${REVIEW_MARKER}\n${REVIEW_HEADER}\n\n${rewrite}`)
  })

  it("writes the prose of the offer, the confirmation and the summary in pr.language", async () => {
    const h = harness({ answer: "" })
    h.config.pr.language = "it"
    const offer = await h.run()
    assert.match(offer.text, /^\*\*Pubblica le segnalazioni\*\*$/m)
    assert.doesNotMatch(offer.text, /Publish the findings/)

    const confirmed = harness({ answer: "1,2" })
    confirmed.config.pr.language = "it"
    const result = await confirmed.run()
    assert.match(confirmed.gate.summaries[0]!, /^\*\*Pubblica la review sulla pull request #7\*\*$/m)
    assert.match(confirmed.forge.calls[0]!.body, /^Review automatica dell'head `a{7}`\.$/m)
    assert.match(result.text, /^\*\*Pubblicata\*\*/m)
  })

  it("posts nothing and writes no record when the human does not confirm", async () => {
    const h = harness({ answer: "1,2", approved: false })
    const result = await h.run()

    assert.equal(result.wrote, false)
    assert.deepEqual(h.forge.calls, [])
    assert.equal(h.store.pulls.size, 0)
    assert.match(result.text, /not confirmed/)
  })

  it("posts nothing and writes no record for an empty or unparseable selection", async () => {
    for (const answer of ["", "nope", "9"]) {
      const h = harness({ answer })
      const result = await h.run()
      assert.equal(result.wrote, false, answer)
      assert.deepEqual(h.forge.calls, [], answer)
      assert.equal(h.store.pulls.size, 0, answer)
    }
  })

  it("stops before any forge write when the review evidence is of another head", async () => {
    const reviewed = record().review!
    const h = harness({ answer: "1", record: record({ review: { ...reviewed, headSha: "b".repeat(40) } }) })
    const result = await h.run()
    assert.equal(result.wrote, false)
    assert.deepEqual(h.forge.calls, [])
    assert.deepEqual(h.gate.calls, [])
    assert.match(result.text, /covered head `b{7}`, but the pull request is now at `a{7}`/)
    assert.match(result.text, /run a new review before publishing/)
  })

  it("stops before any forge write when the recorded head is not the live one", async () => {
    const h = harness({ answer: "1", record: record({ headSha: "b".repeat(40) }) })
    const result = await h.run()
    assert.equal(result.wrote, false)
    assert.deepEqual(h.forge.calls, [])
    assert.deepEqual(h.gate.calls, [])
    assert.match(result.text, /run a new review before publishing/)
  })

  it("names the review and posts nothing on a head already published", async () => {
    const h = harness({ answer: "1", record: record({ postedReviewId: 77, postedCommentIds: [3], postedHead: sha }) })
    const result = await h.run()
    assert.equal(result.wrote, false)
    assert.deepEqual(h.forge.calls, [])
    assert.deepEqual(h.gate.calls, [])
    assert.match(result.text, /review `77`/)
    assert.match(result.text, /nothing was posted/)
  })

  it("names the refused anchors on a 422 and offers summary only, writing nothing", async () => {
    const h = harness({ answer: "1,2", fail: new Error("GitHub CLI request failed: gh: Unprocessable Entity (HTTP 422)") })
    const result = await h.run()
    assert.equal(result.wrote, false)
    assert.equal(h.store.pulls.size, 0)
    assert.match(result.text, /`src\/a\.ts:11`/)
    assert.match(result.text, /`summary only`/)
    assert.match(result.text, /HTTP 422/)
  })

  it("reports a failed post once and writes nothing", async () => {
    const h = harness({ answer: "1", fail: new Error("the network is gone") })
    const result = await h.run()
    assert.equal(result.wrote, false)
    assert.equal(h.forge.calls.length, 1, "no retry")
    assert.equal(h.store.pulls.size, 0)
    assert.match(result.text, /not retried/)
  })

  it("stops on no review, no must-fix and a closed pull request", async () => {
    const none = harness({ answer: "1", record: record({ lastReviewedHead: undefined, review: undefined }) })
    assert.match((await none.run()).text, /No review of the live head/)

    const go = harness({ answer: "1", record: record({ review: { headSha: sha, at: "2026-01-02T00:00:00.000Z", verdict: "GO", roles: [], findings: [] } }) })
    assert.match((await go.run()).text, /no MUST-FIX finding/)

    const closed = harness({ answer: "1" })
    const input: PullPublishInput = { pull: { ...pull(), state: "closed" }, record: record(), answer: "1" }
    const result = await publishFindings({ config: closed.config, forge: closed.forge, gate: closed.gate, store: closed.store }, input)
    assert.match(result.text, /nothing to publish/)
    assert.deepEqual(closed.forge.calls, [])
  })
})

describe("publish selection", () => {
  it("reads the numbers to publish, in report order, and traces only those", () => {
    assert.deepEqual(parseSelection("3,1", 3), { kind: "selected", numbers: [1, 3], rewrites: new Map(), summaryOnly: false })
    assert.deepEqual(parseSelection("1 2", 3), { kind: "selected", numbers: [1, 2], rewrites: new Map(), summaryOnly: false })
  })

  it("reads a rewrite as the exact text after its number, across lines", () => {
    const parsed = parseSelection("1 3: first line\nsecond line\n\nthird", 3)
    assert.equal(parsed.kind, "selected")
    if (parsed.kind !== "selected") return
    assert.deepEqual(parsed.numbers, [1, 3])
    assert.equal(parsed.rewrites.get(3), "first line\nsecond line\n\nthird")
  })

  it("lets a rewrite name the only finding to publish", () => {
    const parsed = parseSelection("2: my words", 3)
    assert.equal(parsed.kind, "selected")
    if (parsed.kind !== "selected") return
    assert.deepEqual(parsed.numbers, [2])
    assert.equal(parsed.rewrites.get(2), "my words")
  })

  it("selects every finding for summary only", () => {
    assert.deepEqual(parseSelection("summary only", 3), { kind: "selected", numbers: [1, 2, 3], rewrites: new Map(), summaryOnly: true })
  })

  it("refuses an empty answer, an unknown number and a rewrite without text", () => {
    assert.equal(parseSelection("", 3).kind, "error")
    assert.equal(parseSelection("4", 3).kind, "error")
    assert.equal(parseSelection("1, nope", 3).kind, "error")
    assert.equal(parseSelection("2:", 3).kind, "error")
  })
})

describe("publish with a configured signature", () => {
  it("uses pr.dev-rover-signature on inline findings, the summary body and the offer, keeping markers and prose unchanged", async () => {
    const h = harness({ answer: "1,2" })
    h.config.pr["dev-rover-signature"] = "Acme PR"
    const result = await h.run()

    assert.equal(result.wrote, true)
    const call = h.forge.calls[0]!
    assert.equal(call.comments[0]!.body, `<!-- dev-rover:review -->\n**Acme PR** · automated review\n\nThe header row is missing\n\nAdd the header before the first row.`)
    assert.ok(call.body.startsWith("<!-- dev-rover:review -->\n**Acme PR** · automated review\n\nAutomated review of head `aaaaaaa`."))
    assert.match(call.body, /^A second one$/m)
    assert.doesNotMatch(call.body, /\*\*dev-rover\*\*/)
    assert.equal((await h.saved())!.agreed?.findings[0]?.text, call.comments[0]!.body)

    const offer = harness({ answer: "" })
    offer.config.pr["dev-rover-signature"] = "Acme PR"
    const text = (await offer.run()).text
    assert.match(text, /\*\*Acme PR\*\* · automated review/)
    assert.doesNotMatch(text, /\*\*dev-rover\*\*/)
  })

  it("renders a markup-containing signature literally in both headers and recognizes the hidden marker", async () => {
    const h = harness({ answer: "1,2" })
    h.config.pr["dev-rover-signature"] = "*[Acme]<b>"
    await h.run()
    const call = h.forge.calls[0]!
    const header = "**\\*\\[Acme\\]&lt;b&gt;** · automated review"
    assert.ok(call.comments[0]!.body.startsWith(`<!-- dev-rover:review -->\n${header}\n\n`), call.comments[0]!.body)
    assert.ok(call.body.startsWith(`<!-- dev-rover:review -->\n${header}\n\n`), call.body)
    assert.match(call.comments[0]!.body, /\*\* · automated review\n\n/)
    assert.doesNotMatch(call.comments[0]!.body, /<b>/)
    assert.doesNotMatch(call.body, /<b>/)
    assert.ok(call.body.includes("<!-- dev-rover:review -->"))
  })
})
