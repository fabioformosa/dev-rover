import assert from "node:assert/strict"
import { describe, it } from "node:test"
import type { DevRoverConfig } from "../../src/config/index.ts"
import {
  composedReply, conversationOffer, conversationPrompt, converseReplies, parseAnswer, parseDrafts, REPLY_MARKER,
  selectConversation, type ConversationDraft, type ConversationEntry,
} from "../../src/engine/pull-converse.ts"
import { REVIEW_MARKER } from "../../src/engine/pull-publish.ts"
import type {
  ForgeComment, ForgeConversation, ForgePort, ForgeReply, ForgeReplyInput, GatePort, PullRecord, StorePort,
} from "../../src/engine/types.ts"
import { testConfig } from "../support/fakes.ts"

/**
 * The conversation slice, against a recording forge and an in-memory store: no network, no `gh`, no
 * model. The drafts the session's model would write are the harness's own, so what is asserted is the
 * deterministic code around them.
 */

const head = "a".repeat(40)
const login = "dev-rover-bot"
const url = "https://github.com/acme/app/pull/7"

function comment(id: number, author: string, body: string, createdAt: string, edit: Partial<ForgeComment> = {}): ForgeComment {
  return { id, author, body, createdAt, ...edit }
}

/** One conversation: a live thread, a resolved one, a thread opened by dev-rover's review, and generals. */
function conversation(edit: Partial<ForgeConversation> = {}): ForgeConversation {
  return {
    login,
    threads: [
      {
        id: "T1", resolved: false, path: "src/export.ts", line: 12, comments: [
          comment(1, "octocat", "Please add the header row before the first record.", "2026-01-02T00:00:00.000Z"),
          comment(2, "alice", "I agree: the CSV needs a header.", "2026-01-02T01:00:00.000Z", { replyToId: 1 }),
        ],
      },
      {
        id: "T2", resolved: true, path: "src/export.ts", line: 20, comments: [
          comment(3, "bob", "This thread is resolved already.", "2026-01-03T00:00:00.000Z"),
        ],
      },
      {
        id: "T3", resolved: false, path: "src/export.ts", line: 12, comments: [
          comment(500, login, `${REVIEW_MARKER}\n**dev-rover** · automated review\n\nThe header row is missing`, "2026-01-01T00:00:00.000Z"),
          comment(9, "carol", "The header exists, but the separator is missing.", "2026-01-04T00:00:00.000Z", { replyToId: 500 }),
        ],
      },
      {
        id: "T4", resolved: false, path: "src/export.ts", line: 30, comments: [
          comment(7, "dave", "Already answered.", "2026-01-02T12:00:00.000Z"),
          comment(8, "erin", "Dismissed earlier.", "2026-01-02T13:00:00.000Z"),
        ],
      },
      {
        id: "T5", resolved: false, path: "src/export.ts", line: 40, comments: [
          comment(6, login, "A comment by the posting account, without a marker.", "2026-01-02T14:00:00.000Z"),
        ],
      },
    ],
    general: [
      comment(4, "carol", "Does this handle pagination?", "2026-01-03T00:00:00.000Z"),
      comment(5, login, `${REPLY_MARKER}\n**dev-rover** · on behalf of @${login}\n\nAn earlier reply.`, "2026-01-03T01:00:00.000Z"),
    ],
    ...edit,
  }
}

/** The record a previous publication and a previous conversation left. */
function seedRecord(edit: Partial<PullRecord> = {}): PullRecord {
  return {
    repository: "acme/app",
    number: 7,
    url,
    headSha: head,
    commentIds: [],
    seenAt: "2026-01-01T00:00:00.000Z",
    postedReviewId: 42,
    postedCommentIds: [500],
    postedHead: head,
    agreed: {
      headSha: head,
      findings: [
        { severity: "MUST-FIX", title: "The header row is missing", location: "src/export.ts:12", text: `${REVIEW_MARKER}\nthe finding`, anchor: "inline src/export.ts:12" },
        { severity: "MUST-FIX", title: "The error path is untested", text: `${REVIEW_MARKER}\nthe other finding`, anchor: "summary" },
      ],
    },
    conversed: { answered: { "7": 900 }, dismissed: [8] },
    ...edit,
  }
}

interface HarnessOptions {
  conversation?: ForgeConversation
  record?: PullRecord
  config?: (config: DevRoverConfig) => void
  gateAnswer?: boolean
  reply?: (input: ForgeReplyInput) => Promise<ForgeReply>
  draft?: (entries: readonly ConversationEntry[]) => Promise<ConversationDraft[]>
  noReplyCapability?: boolean
}

function drafted(entries: readonly ConversationEntry[]): ConversationDraft[] {
  return entries.map((entry) => ({
    commentId: entry.commentId,
    asks: `asks ${entry.commentId}`,
    ...(entry.commentId === 2 ? { answers: "answers 1" } : {}),
    reply: `reply ${entry.commentId}`,
  }))
}

function harness(options: HarnessOptions = {}) {
  const calls: ForgeReplyInput[] = []
  const gates: Array<{ action: string; summary: string; taskId?: string }> = []
  const saved: PullRecord[] = []
  const prompts: string[] = []
  let next = 900
  const config = testConfig((value) => options.config?.(value))
  const record = options.record ?? seedRecord()
  const forge: ForgePort = {
    async actions() { return [] },
    async open() { throw new Error("the harness opens no pull request") },
    async read() { throw new Error("the harness reads no status") },
    async verdict() { throw new Error("the harness gives no verdict") },
    ...(options.noReplyCapability ? {} : {
      async reply(input: ForgeReplyInput) {
        calls.push(input)
        return options.reply ? options.reply(input) : { commentId: next++ }
      },
    }),
  }
  const gate: GatePort = {
    async approve(input) {
      gates.push(input)
      return options.gateAnswer ?? true
    },
  }
  const store: StorePort = {
    async load() { return undefined },
    async save() {},
    async loadSession() { return undefined },
    async saveSession() {},
    async loadPull() { return record },
    async savePull(value) { saved.push(structuredClone(value)) },
  }
  const draft = async (entries: readonly ConversationEntry[]) => {
    prompts.push(conversationPrompt({ number: 7, entries, language: config.pr.language }))
    return options.draft ? options.draft(entries) : drafted(entries)
  }
  const converse = (answer: string, overrides: Partial<Parameters<typeof converseReplies>[1]> = {}) => converseReplies(
    { config, forge, gate, store, draft },
    { pull: { number: 7, state: "open", merged: false }, record, conversation: "conversation" in options ? options.conversation : conversation(), answer, ...overrides },
  )
  return { calls, gates, saved, prompts, converse, record }
}

describe("the conversation read", () => {
  it("reports another author's comment once, oldest first, and never dev-rover's own or a resolved thread's", () => {
    const { entries, resolved } = selectConversation(conversation(), seedRecord())
    assert.deepEqual(entries.map((entry) => entry.commentId), [1, 2, 4, 9])
    assert.deepEqual(entries.map((entry) => entry.form), ["thread", "thread", "general", "thread"])
    assert.deepEqual(entries.map((entry) => entry.location), ["src/export.ts:12", "src/export.ts:12", "general", "src/export.ts:12"])
    assert.equal(resolved, 1, "the resolved thread's new entry is counted, not reported")
    assert.equal(entries[3]!.answeredFinding?.title, "The header row is missing", "an answer to dev-rover's review names its finding")
  })

  it("leaves out the answered, the dismissed, the marked and the posting account's own comments", () => {
    const { entries } = selectConversation(conversation(), seedRecord())
    const ids = entries.map((entry) => entry.commentId)
    for (const absent of [5, 6, 7, 8, 500]) assert.ok(!ids.includes(absent), `comment ${absent} is not reported`)
  })

  it("names its author, its location, its words, what it asks, what it answers and the proposed form", async () => {
    const h = harness()
    const { text } = await h.converse("")
    assert.match(text, /^\*\*New replies on pull request #7\*\* \(4 entries\)$/m)
    assert.match(text, /^1\. \*\*@octocat\*\* on `src\/export\.ts:12` · review thread$/m)
    assert.match(text, /^> Please add the header row before the first record\.$/m)
    assert.match(text, /^\*\*Asks:\*\* asks 1$/m)
    assert.match(text, /^\*\*Answers:\*\* nothing — it opens the point\.$/m)
    assert.match(text, /^\*\*Reply as a thread comment\*\*$/m)
    assert.match(text, /^2\. \*\*@alice\*\* on `src\/export\.ts:12` · review thread$/m)
    assert.match(text, /^\*\*Answers:\*\* answers 1$/m)
    assert.match(text, /^\*\*Answers dev-rover's finding:\*\* "The header row is missing" \(`src\/export\.ts:12`\)\.$/m)
    assert.match(text, /^3\. \*\*@carol\*\* on `general` · general comment$/m)
    assert.match(text, /^\*\*Reply as a general comment, naming the comment it answers\*\*$/m)
    assert.match(text, /^1 entry in resolved threads was not reported\.$/m)
    assert.match(text, /`\/dev-rover pr 7 reply <numbers>`/)
    assert.match(text, /^<!-- dev-rover:reply -->$/m)
    assert.match(text, /^\*\*dev-rover\*\* · on behalf of @dev-rover-bot$/m)
    assert.deepEqual(h.calls, [], "an offer posts nothing")
    assert.deepEqual(h.saved, [], "an offer writes no record")
  })
})

describe("the approval of the replies", () => {
  it("posts nothing and writes nothing when the confirmation is declined", async () => {
    const h = harness({ gateAnswer: false })
    const { text, wrote } = await h.converse("1,2")
    assert.deepEqual(h.calls, [])
    assert.deepEqual(h.saved, [])
    assert.equal(wrote, false)
    assert.match(text, /not confirmed/)
    assert.equal(h.gates.length, 1)
    assert.equal(h.gates[0]!.action, "reply")
  })

  it("posts the exact rewritten text of the chosen entry and nothing of the others", async () => {
    const h = harness()
    await h.converse("1: My own words.\nA second line.")
    assert.equal(h.calls.length, 1)
    const call = h.calls[0]!
    assert.equal(call.commentId, 1)
    assert.equal(call.form, "thread")
    assert.ok(call.body.startsWith(`${REPLY_MARKER}\n**dev-rover** · on behalf of @dev-rover-bot\n\n`))
    assert.ok(call.body.endsWith("My own words.\nA second line."), "the rewrite is posted character for character")
    assert.doesNotMatch(call.body, /asks 1|reply 1/)
    assert.doesNotMatch(call.body, /pagination|separator/)
  })

  it("moves a thread entry to one general comment naming the comment it answers", async () => {
    const h = harness()
    await h.converse("2 general: A general answer.")
    assert.equal(h.calls.length, 1)
    const call = h.calls[0]!
    assert.equal(call.form, "general")
    assert.equal(call.commentId, 2)
    assert.match(call.body, /^<!-- dev-rover:reply -->\n\*\*dev-rover\*\* · on behalf of @dev-rover-bot\n\nAnswering comment `2` by @alice on `src\/export\.ts:12`\.\n\nA general answer\.$/)
  })

  it("refuses to move a general entry into a thread, writing nothing", async () => {
    const h = harness()
    const { text } = await h.converse("3 thread: Never a thread.")
    assert.match(text, /cannot move into a review thread/)
    assert.deepEqual(h.calls, [])
    assert.deepEqual(h.saved, [])
    assert.deepEqual(h.gates, [])
  })

  it("posts only the chosen subset: an entry left out appears in no call", async () => {
    const h = harness()
    await h.converse("1")
    assert.deepEqual(h.calls.map((call) => call.commentId), [1])
    assert.doesNotMatch(h.calls[0]!.body, /alice|pagination|separator/)
  })

  it("confirms the final texts with their form before the gate", async () => {
    const h = harness()
    await h.converse("1\nskip 3")
    assert.equal(h.gates.length, 1)
    assert.match(h.gates[0]!.summary, /^\*\*Reply on pull request #7\*\*$/m)
    assert.match(h.gates[0]!.summary, /^- \*\*Thread reply\*\* to comment `1` on `src\/export\.ts:12`$/m)
    assert.match(h.gates[0]!.summary, /reply 1/)
    assert.match(h.gates[0]!.summary, /^- \*\*Dismissed\*\* comment `4`/m)
    assert.equal(h.gates[0]!.taskId, "#7")
  })
})

describe("the record after a successful invocation", () => {
  it("holds answered for every posted reply and dismissed for every skipped entry", async () => {
    const h = harness()
    const { text, wrote } = await h.converse("1,2,4\nskip 3")
    assert.equal(wrote, true)
    assert.equal(h.calls.length, 3)
    const saved = h.saved[0]!
    assert.deepEqual(saved.conversed?.answered, { "7": 900, "1": 900, "2": 901, "9": 902 })
    assert.deepEqual(saved.conversed?.dismissed, [4, 8])
    assert.match(text, /^\*\*Posted\*\* — 3 replies on pull request #7\.$/m)
    assert.match(text, /^1 entry dismissed: they come back only with a new comment in their thread\.$/m)
  })

  it("reports nothing new and posts nothing on a second invocation over the same conversation", async () => {
    const first = harness()
    await first.converse("1,2,4\nskip 3")
    const after = first.saved[0]!
    const second = harness({ record: after })
    const { text } = await second.converse("")
    assert.deepEqual(second.calls, [])
    assert.deepEqual(second.saved, [])
    assert.match(text, /^\*\*Nothing new\*\* — no comment from another author is waiting for an answer/m)
  })

  it("brings a dismissed entry back only with a new comment in its thread", async () => {
    const first = harness()
    await first.converse("1,2,4\nskip 3")
    const after = first.saved[0]!
    const grown = conversation({
      threads: [
        ...conversation().threads.filter((thread) => thread.id !== "T4"),
        {
          id: "T4", resolved: false, path: "src/export.ts", line: 30, comments: [
            comment(7, "dave", "Already answered.", "2026-01-02T12:00:00.000Z"),
            comment(8, "erin", "Dismissed earlier.", "2026-01-02T13:00:00.000Z"),
            comment(10, "frank", "The separator bug is still there.", "2026-01-05T00:00:00.000Z"),
          ],
        },
      ],
    })
    const again = harness({ record: after, conversation: grown })
    const { text } = await again.converse("")
    assert.match(text, /^1\. \*\*@erin\*\* on `src\/export\.ts:30` · review thread$/m)
    assert.match(text, /^2\. \*\*@frank\*\* on `src\/export\.ts:30` · review thread$/m)
    assert.doesNotMatch(text, /Already answered\./, "an answered entry never comes back")
    assert.match(text, /\(2 entries\)$/m, "only the dismissed entry and the new one wait for an answer")
  })

  it("keeps a dismissed entry dismissed while an unselected one in its thread waits, and after a reopen", async () => {
    const thread = conversation({
      threads: [
        ...conversation().threads.filter((candidate) => candidate.id !== "T4"),
        {
          id: "T4", resolved: false, path: "src/export.ts", line: 30, comments: [
            comment(20, "dave", "The first point.", "2026-01-06T00:00:00.000Z"),
            comment(21, "erin", "The second point, dismissed.", "2026-01-06T01:00:00.000Z"),
            comment(22, "frank", "The third point, left for later.", "2026-01-06T02:00:00.000Z"),
          ],
        },
      ],
    })
    const first = harness({ conversation: thread, record: seedRecord({ conversed: {} }) })
    await first.converse("1,2,3,4,5\nskip 6")
    const after = first.saved[0]!
    assert.deepEqual(after.conversed?.dismissed, [21])
    assert.deepEqual(after.conversed?.dismissedAt, { "21": 22 }, "the watermark is what its thread held, not just the dismissed id")

    // The reply posted in the first invocation is now in the thread with a higher id; dev-rover's own
    // comment is not "a new comment" and must not resurrect the dismissal.
    const withReply = conversation({
      threads: thread.threads.map((candidate) => (candidate.id === "T4"
        ? {
            ...candidate,
            comments: [...candidate.comments, comment(905, login, `${REPLY_MARKER}\n**dev-rover** · on behalf of @${login}\n\nreply 20`, "2026-01-06T03:00:00.000Z")],
          }
        : candidate)),
    })
    // Entry 7 (comment 22) was reported and left unanswered, so the thread is not "fresh" by itself:
    // it must not resurrect the dismissed entry 6.
    const second = harness({ conversation: withReply, record: after })
    const offered = await second.converse("")
    const entries = selectConversation(withReply, after).entries
    assert.deepEqual(entries.map((entry) => entry.commentId), [22], "only the never-answered entry waits")
    assert.match(offered.text, /\(1 entry\)$/m)

    // A resolve and a reopen with no new activity leave the dismissal where it was.
    const resolvedThread = conversation({
      threads: withReply.threads.map((candidate) => (candidate.id === "T4" ? { ...candidate, resolved: true } : candidate)),
    })
    const quiet = harness({ conversation: resolvedThread, record: after })
    const nothing = await quiet.converse("")
    assert.deepEqual(selectConversation(resolvedThread, after).entries, [])
    assert.match(nothing.text, /2 entries left in resolved threads/)

    const reopenedThread = conversation({
      threads: withReply.threads.map((candidate) => (candidate.id === "T4" ? { ...candidate, resolved: false } : candidate)),
    })
    const reopened = harness({ conversation: reopenedThread, record: after })
    await reopened.converse("")
    assert.deepEqual(
      selectConversation(reopenedThread, after).entries.map((entry) => entry.commentId),
      [22],
      "a reopened thread brings back only its unanswered, undismissed entry",
    )
  })

  it("records the successful replies and names the one that failed, with its comment id", async () => {
    const h = harness({
      reply: async (input) => {
        if (input.commentId === 2) throw new Error("GitHub CLI request failed: gh: Server Error (HTTP 502)")
        return { commentId: 700 + input.commentId }
      },
    })
    const { text } = await h.converse("1,2")
    assert.equal(h.calls.length, 2, "the failure is not retried")
    const saved = h.saved[0]!
    assert.deepEqual(saved.conversed?.answered, { "7": 900, "1": 701 })
    assert.equal(Object.hasOwn(saved.conversed?.answered ?? {}, "2"), false, "the failed reply is not recorded")
    assert.match(text, /^\*\*Posted\*\* — 1 reply on pull request #7\.$/m)
    assert.match(text, /The reply to comment `2` failed: GitHub CLI request failed[\s\S]*run the command again to retry it\.$/)
  })
})

describe("a resolved thread", () => {
  it("is not reported again until it reopens, and then only its unanswered, undismissed entries", () => {
    const resolved = selectConversation(conversation(), seedRecord())
    assert.ok(!resolved.entries.some((entry) => entry.commentId === 3))

    const reopened = selectConversation(conversation({
      threads: conversation().threads.map((thread) => (thread.id === "T2" ? { ...thread, resolved: false } : thread)),
    }), seedRecord())
    assert.ok(reopened.entries.some((entry) => entry.commentId === 3))
    assert.equal(reopened.resolved, 0)
  })
})

describe("every stop leaves the forge untouched and the record unwritten", () => {
  it("stops when the posting login is unreadable", async () => {
    const h = harness({ conversation: conversation({ login: "  " }) })
    const { text } = await h.converse("1")
    assert.match(text, /did not report the account dev-rover posts as/)
    assert.deepEqual(h.calls, [])
    assert.deepEqual(h.saved, [])
  })

  it("stops when the forge cannot read a conversation", async () => {
    const h = harness({ conversation: undefined })
    const { text } = await h.converse("")
    assert.match(text, /cannot read a pull request's conversation/)
    assert.deepEqual(h.calls, [])
    assert.deepEqual(h.saved, [])
  })

  it("stops when the forge cannot post a reply", async () => {
    const h = harness({ noReplyCapability: true })
    const { text } = await h.converse("1")
    assert.match(text, /cannot post replies/)
    assert.deepEqual(h.saved, [])
  })

  it("stops on an empty or unreadable selection", async () => {
    for (const answer of ["9", "abc", "skip", "1: ", "1\nskip 1"]) {
      const h = harness()
      await h.converse(answer)
      assert.deepEqual(h.calls, [], answer)
      assert.deepEqual(h.saved, [], answer)
      assert.deepEqual(h.gates, [], answer)
    }
  })

  it("stops on a closed or merged pull request", async () => {
    for (const pull of [{ state: "closed" as const, merged: false }, { state: "closed" as const, merged: true }]) {
      const h = harness()
      const { text } = await h.converse("1", { pull: { number: 7, ...pull } })
      assert.match(text, /nothing to reply to/)
      assert.deepEqual(h.calls, [])
      assert.deepEqual(h.saved, [])
    }
  })

  it("writes the prose in the configured pr.language, with the marker and header fixed English", async () => {
    const h = harness({ config: (config) => { config.pr.language = "it" } })
    const offer = await h.converse("")
    assert.match(offer.text, /^\*\*Nuove risposte sulla pull request #7\*\* \(4 voci\)$/m)
    assert.match(offer.text, /^\*\*Chiede:\*\* asks 1$/m)
    await h.converse("1")
    assert.match(h.gates[0]!.summary, /^\*\*Risposta sulla pull request #7\*\*$/m)
    assert.ok(h.calls[0]!.body.startsWith(`${REPLY_MARKER}\n**dev-rover** · on behalf of @${login}\n\n`))
  })
})

describe("the model's drafts and the composed text", () => {
  it("refuses a draft that does not answer the comment it was asked about", () => {
    const entries = selectConversation(conversation(), seedRecord()).entries
    assert.throws(() => parseDrafts("not json", entries), /not JSON/)
    assert.throws(() => parseDrafts("[]", entries), /drafted 0 replies for 4 comments/)
    assert.throws(
      () => parseDrafts(JSON.stringify([{ commentId: 99, asks: "a", reply: "b" }]), entries.slice(0, 1)),
      /draft for comment 1 is incomplete/,
    )
  })

  it("parses the model's fenced JSON into one draft per entry", () => {
    const entries = selectConversation(conversation(), seedRecord()).entries
    const text = `Here they are:\n\`\`\`json\n${JSON.stringify(entries.map((entry) => ({
      commentId: entry.commentId, asks: `asks ${entry.commentId}`, answers: null, reply: `reply ${entry.commentId}`,
    })))}\n\`\`\``
    assert.deepEqual(parseDrafts(text, entries).map((draft) => draft.commentId), [1, 2, 4, 9])
  })

  it("names each comment and its finding in the prompt the session's model receives", () => {
    const entries = selectConversation(conversation(), seedRecord()).entries
    const prompt = conversationPrompt({ number: 7, entries, language: "en" })
    assert.match(prompt, /comment 9 by @carol on src\/export\.ts:12/)
    assert.match(prompt, /dev-rover's finding "The header row is missing"/)
    assert.match(prompt, /Return JSON only/)
  })

  it("composes a general reply with one line naming the comment it answers", () => {
    const entry = selectConversation(conversation(), seedRecord()).entries[1]!
    const text = composedReply({ reply: "Words.", login, form: "general", entry, language: "en" })
    assert.equal(text, `${REPLY_MARKER}\n**dev-rover** · on behalf of @${login}\n\nAnswering comment \`2\` by @alice on \`src/export.ts:12\`.\n\nWords.`)
  })

  it("renders the offer with the exact text each reply would post", () => {
    const entries = selectConversation(conversation(), seedRecord()).entries
    const offer = conversationOffer({ number: 7, login, entries, drafts: drafted(entries), resolved: 0, language: "en" })
    assert.match(offer, /^3\. \*\*@carol\*\* on `general` · general comment$/m)
    assert.match(offer, /Answering comment `4` by @carol\./)
  })

  it("uses pr.dev-rover-signature in the offer and posted replies, keeping the hidden marker and prose unchanged", async () => {
    const h = harness({ config: (config) => { config.pr["dev-rover-signature"] = "Acme PR" } })
    const offer = await h.converse("")
    assert.match(offer.text, /\*\*Acme PR\*\* · on behalf of @dev-rover-bot/)
    assert.doesNotMatch(offer.text, /\*\*dev-rover\*\*/)

    await h.converse("1,2")
    assert.equal(h.calls.length, 2)
    for (const call of h.calls) {
      assert.ok(call.body.startsWith(`${REPLY_MARKER}\n**Acme PR** · on behalf of @${login}\n\n`), call.body.slice(0, 100))
    }
    assert.ok(h.calls[0]!.body.endsWith("\n\nreply 1"))
    assert.ok(h.calls[1]!.body.endsWith("\n\nreply 2"))
  })

  it("neutralizes markup in the reply signature", async () => {
    const h = harness({ config: (config) => { config.pr["dev-rover-signature"] = "*[Acme]<b>" } })
    await h.converse("1")
    const body = h.calls[0]!.body
    assert.ok(body.startsWith(`${REPLY_MARKER}\n**\\*\\[Acme\\]&lt;b&gt;** · on behalf of @dev-rover-bot\n\n`), body)
    assert.ok(body.startsWith(`${REPLY_MARKER}\n**`))
    assert.match(body, /\*\* · on behalf of @dev-rover-bot\n\n/)
    assert.doesNotMatch(body, /<b>/)
  })
})

describe("the answer grammar", () => {
  const entries = selectConversation(conversation(), seedRecord()).entries

  it("selects numbers, rewrites and form changes, and dismisses the rest", () => {
    const parsed = parseAnswer("1, 3\n4 general: A general answer.\nskip 2", entries, "en")
    assert.ok(parsed.kind === "selected")
    assert.deepEqual(parsed.choices, [
      { number: 1 },
      { number: 3 },
      { number: 4, text: "A general answer.", form: "general" },
    ])
    assert.deepEqual(parsed.dismissed, [2])
  })

  it("keeps a multi-line rewrite and trims only its trailing newline", () => {
    const parsed = parseAnswer("1: first\n\nsecond", entries, "en")
    assert.ok(parsed.kind === "selected")
    assert.equal(parsed.choices[0]!.text, "first\n\nsecond")
  })

  it("refuses a number that exists nowhere and an empty answer", () => {
    assert.equal(parseAnswer("9", entries, "en").kind, "error")
    assert.equal(parseAnswer("  ", entries, "en").kind, "error")
  })
})
