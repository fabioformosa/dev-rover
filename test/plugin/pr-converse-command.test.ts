import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import path from "node:path"
import { describe, it } from "node:test"
import { REPLY_MARKER } from "../../src/engine/pull-converse.ts"
import { DevRover, type Context } from "../../src/plugin/runtime.ts"
import { COMMAND_REPORT_KEY, PR_ACTIONS_KEY, PR_DECISION_KEY } from "../../src/plugin/prompts.ts"
import type { KeyValue } from "../../src/plugin/store.ts"
import type { ForgeConversation, ForgePull, ForgeReplyInput, PullRecord } from "../../src/engine/types.ts"
import { gitFixture, setRemoteUrl } from "../support/git.ts"

/**
 * `/dev-rover pr <n> reply` end to end: a real project whose origin is `acme/app`, a forge module
 * answering from a JSON file, the plugin storage in memory and the session's model stubbed. Nothing
 * reaches the network, runs a child session or needs `gh`.
 */

const head = "a".repeat(40)
const url = "https://github.com/acme/app/pull/7"

function pull(edit: Partial<ForgePull> = {}): ForgePull {
  return {
    number: 7,
    url,
    title: "Export invoices as CSV",
    description: "Users need a CSV export.",
    author: "octocat",
    state: "open",
    merged: false,
    draft: false,
    base: "main",
    headSha: head,
    headRef: "pr-7",
    headRepo: "acme/app",
    fork: false,
    commits: [{ sha: head, subject: "Add the export endpoint", author: "octocat" }],
    files: [{ path: "src/export.ts", status: "modified", additions: 3, deletions: 0, patch: "@@ -0,0 +1,3 @@\n+export const rows: string[] = []" }],
    filesTruncated: false,
    comments: [],
    ...edit,
  }
}

/** A live thread, a resolved one, a thread opened by dev-rover's review and a general comment. */
function conversation(edit: Partial<ForgeConversation> = {}): ForgeConversation {
  return {
    login: "dev-rover-bot",
    threads: [
      {
        id: "T1", resolved: false, path: "src/export.ts", line: 12, comments: [
          { id: 11, author: "alice", body: "Please add the header row.", createdAt: "2026-01-02T00:00:00.000Z" },
          { id: 12, author: "bob", body: "I agree with alice.", createdAt: "2026-01-02T01:00:00.000Z", replyToId: 11 },
        ],
      },
      {
        id: "T2", resolved: true, path: "src/export.ts", line: 20, comments: [
          { id: 13, author: "erin", body: "Already handled.", createdAt: "2026-01-03T00:00:00.000Z" },
        ],
      },
      {
        id: "T3", resolved: false, path: "src/export.ts", line: 30, comments: [
          { id: 500, author: "dev-rover-bot", body: "<!-- dev-rover:review -->\nAn earlier review.", createdAt: "2026-01-01T00:00:00.000Z" },
          { id: 14, author: "carol", body: "The separator is missing too.", createdAt: "2026-01-03T01:00:00.000Z", replyToId: 500 },
        ],
      },
    ],
    general: [{ id: 15, author: "dave", body: "Does this handle pagination?", createdAt: "2026-01-04T00:00:00.000Z" }],
    ...edit,
  }
}

function fakeForge(answersFile: string, callsFile: string): string {
  return `
import { existsSync, readFileSync, writeFileSync } from "node:fs"

export default function create() {
  const answers = () => JSON.parse(readFileSync(${JSON.stringify(answersFile)}, "utf8"))
  return {
    async actions() { return ["comment"] },
    async pull() {
      const answer = answers()
      if (answer.error) throw new Error(answer.error)
      return answer.pull
    },
    async conversation() {
      const answer = answers()
      if (answer.conversationError) throw new Error(answer.conversationError)
      return answer.conversation
    },
    async reply(input) {
      const calls = existsSync(${JSON.stringify(callsFile)}) ? JSON.parse(readFileSync(${JSON.stringify(callsFile)}, "utf8")) : []
      calls.push(input)
      writeFileSync(${JSON.stringify(callsFile)}, JSON.stringify(calls))
      const answer = answers()
      if (answer.replyError) throw new Error(answer.replyError)
      return { commentId: 900 + calls.length }
    },
    async open() { throw new Error("the fake forge opens nothing") },
    async read() { throw new Error("the fake forge reads no status") },
  }
}
`
}

function storage(): KeyValue & { values: Map<string, unknown>; writes: string[] } {
  const values = new Map<string, unknown>()
  const writes: string[] = []
  return {
    values,
    writes,
    async get(key: string) {
      return values.get(key)
    },
    async set(key: string, value: never) {
      writes.push(key)
      values.set(key, JSON.parse(JSON.stringify(value)) as never)
    },
    async scan(options: { prefix: string }) {
      return { entries: [...values.entries()].filter(([key]) => key.startsWith(options.prefix)).map(([key, value]) => ({ key, value })) }
    },
  }
}

/** The record an earlier `/dev-rover pr 7` left: the conversation needs one to answer. */
function seedRecord(): PullRecord {
  return {
    repository: "acme/app",
    number: 7,
    url,
    headSha: head,
    commentIds: [],
    seenAt: "2026-01-01T00:00:00.000Z",
  }
}

interface HarnessOptions {
  answers?: Record<string, unknown>
  config?: Record<string, unknown>
  /** `null` leaves the store with no record of the pull request, as a project that never read it. */
  record?: PullRecord | null
}

function harness(options: HarnessOptions = {}) {
  const fx = gitFixture("app")
  setRemoteUrl(fx.project, "https://github.com/acme/app.git")
  const roverDir = path.join(fx.project, ".dev-rover")
  mkdirSync(roverDir, { recursive: true })
  const answersFile = path.join(roverDir, "pull.json")
  const callsFile = path.join(roverDir, "replies.json")
  const answers = { pull: pull(), conversation: conversation(), ...options.answers }
  writeFileSync(answersFile, JSON.stringify(answers))
  writeFileSync(path.join(fx.project, "fake-forge.mjs"), fakeForge(answersFile, callsFile))
  writeFileSync(path.join(roverDir, "config.jsonc"), JSON.stringify({
    tracker: { adapter: "local-md" },
    forge: { adapter: "script", options: { module: "./fake-forge.mjs" } },
    ...(options.config ?? {}),
  }))

  const disk = storage()
  const projectKey = createHash("sha1").update(path.resolve(fx.project).toLowerCase()).digest("hex").slice(0, 12)
  const pullKey = `projects/${projectKey}/prs/acme/app/7`
  if (options.record !== null) disk.values.set(pullKey, structuredClone(options.record ?? seedRecord()))
  const replies: string[] = []
  const prompts: Array<{ text: string; metadata?: Record<string, unknown> }> = []
  const entries: Array<{ key?: string; value: string }> = []
  const gates: Array<{ action: string; summary: string; taskId?: string }> = []
  const gateAnswers: boolean[] = []
  const generated: string[] = []
  const decisions: unknown[] = []
  const ctx = {
    session: {
      async get() {
        return { id: "ses_pr", title: "a human title", location: { directory: fx.project } }
      },
      async update() {},
      async context() {
        return []
      },
      async synthetic() {},
      async prompt(input: { text: string; metadata?: Record<string, unknown> }) {
        prompts.push({ text: input.text, ...(input.metadata ? { metadata: input.metadata } : {}) })
        const report = input.metadata?.[COMMAND_REPORT_KEY] as { report?: unknown } | undefined
        if (typeof report?.report === "string") replies.push(report.report)
        if (input.metadata?.[PR_DECISION_KEY]) decisions.push(input.metadata[PR_DECISION_KEY])
        return { id: "msg_pr" }
      },
      async generate(input: { prompt?: string }) {
        const prompt = input.prompt ?? ""
        generated.push(prompt)
        // The drafts answer the comments the prompt names, so the harness does not hard-code entry numbers.
        const ids = [...prompt.matchAll(/--- comment (\d+) by @/g)].map((match) => Number(match[1]))
        return { text: JSON.stringify(ids.map((id) => ({ commentId: id, asks: `what ${id} asks`, answers: null, reply: `draft for ${id}` }))) }
      },
      async wait() {},
      async move() {},
      instructions: {
        entry: {
          put: async (input: { key?: string; value: string }) => {
            entries.push({ ...(input.key !== undefined ? { key: input.key } : {}), value: input.value })
          },
        },
      },
    },
    permission: {
      async assert(input: { action: string; resources?: string[]; metadata?: { summary?: string } }) {
        gates.push({ action: input.action, summary: String(input.metadata?.summary ?? ""), ...(input.resources?.[0] ? { taskId: input.resources[0] } : {}) })
        if (gateAnswers.shift() === false) throw new Error("the human denied the permission")
      },
    },
    storage: disk,
    location: { directory: fx.project, project: { directory: fx.project } },
  }
  const rover = new DevRover(ctx as unknown as Context)
  const command = (text: string) => rover.command("ses_pr", text)
  const tool = (input: unknown) => rover.prTool(input, { sessionID: "ses_pr", messageID: "msg_pr", id: "call_pr" })
  const stored = () => disk.values.get(pullKey) as PullRecord
  const save = (record: PullRecord) => disk.values.set(pullKey, structuredClone(record))
  const replyCalls = () => existsSync(callsFile) ? JSON.parse(readFileSync(callsFile, "utf8")) as ForgeReplyInput[] : []
  const recordWrites = () => disk.writes.filter((key) => key === pullKey).length
  const actionTurns = () => prompts.filter((prompt) => prompt.metadata?.[PR_ACTIONS_KEY] === true)
  const actionEntry = () => entries.filter((entry) => entry.key === PR_ACTIONS_KEY).at(-1)?.value
  const parseActionBrief = () => {
    const value = actionEntry()
    assert.ok(value, "an action turn entry exists")
    const fence = /```json\n([\s\S]*?)\n```/.exec(value.slice(value.indexOf("## Brief")))
    assert.ok(fence, value)
    return JSON.parse(fence[1]!) as { step: string; actions: Array<{ key: string; label: string }> }
  }
  return { ...fx, command, tool, replies, prompts, entries, actionTurns, actionEntry, parseActionBrief, gates, gateAnswers, generated, decisions, disk, stored, save, replyCalls, recordWrites }
}

describe("/dev-rover pr reply", { concurrency: true }, () => {
  it("shows every new comment with what it asks and the drafted reply, posting nothing", async () => {
    const h = harness()
    await h.command("pr 7 reply")

    const report = h.replies.at(-1)!
    assert.match(report, /^\*\*New replies on pull request #7\*\* \(4 entries\)$/m)
    assert.match(report, /^1\. \*\*@alice\*\* on `src\/export\.ts:12` · review thread$/m)
    assert.match(report, /^> Please add the header row\.$/m)
    assert.match(report, /^\*\*Asks:\*\* what 11 asks$/m)
    assert.match(report, /^4\. \*\*@dave\*\* on `general` · general comment$/m)
    assert.match(report, /^1 entry in resolved threads was not reported\.$/m)
    assert.match(report, /draft for 11/)
    assert.equal(h.generated.length, 1, "one model turn drafts every entry")
    assert.deepEqual(h.replyCalls(), [])
    assert.deepEqual(h.gates, [])
    assert.deepEqual(h.stored(), seedRecord(), "the record is byte-for-byte as it was")
    assert.equal(h.recordWrites(), 0, "the offer writes nothing")
  })

  it("posts the confirmed reply under the header naming the account that authenticated", async () => {
    const h = harness()
    await h.command("pr 7 reply 1: My own words.")

    const calls = h.replyCalls()
    assert.equal(calls.length, 1)
    assert.equal(calls[0]!.commentId, 11)
    assert.equal(calls[0]!.form, "thread")
    assert.ok(calls[0]!.body.startsWith(`${REPLY_MARKER}\n**dev-rover** · on behalf of @dev-rover-bot\n\n`))
    assert.ok(calls[0]!.body.endsWith("My own words."))
    assert.equal(h.gates.length, 1)
    assert.equal(h.gates[0]!.action, "dev-rover.reply")
    assert.match(h.gates[0]!.summary, /^\*\*Reply on pull request #7\*\*$/m)
    assert.deepEqual(h.stored().conversed?.answered, { "11": 901 })
    assert.equal(h.recordWrites(), 1, "the record is written once, after the posts")
    assert.match(h.replies.at(-1)!, /^\*\*Posted\*\* — 1 reply on pull request #7\.$/m)
    assert.deepEqual(h.decisions, [], "the conversation starts no verdict turn")
  })

  it("moves a thread entry to one general comment naming the comment it answers", async () => {
    const h = harness()
    await h.command("pr 7 reply 2 general: A general answer.")
    const calls = h.replyCalls()
    assert.equal(calls.length, 1)
    assert.equal(calls[0]!.form, "general")
    assert.match(calls[0]!.body, /Answering comment `12` by @bob on `src\/export\.ts:12`\.\n\nA general answer\.$/)
  })

  it("posts nothing and leaves the record alone when the confirmation is declined", async () => {
    const h = harness()
    h.gateAnswers.push(false)
    await h.command("pr 7 reply 1")
    assert.deepEqual(h.replyCalls(), [])
    assert.deepEqual(h.stored(), seedRecord(), "the record is byte-for-byte as it was")
    assert.equal(h.recordWrites(), 0, "a declined confirmation writes nothing")
    assert.match(h.replies.at(-1)!, /not confirmed/)
  })

  it("refuses to answer a closed pull request and leaves the record alone", async () => {
    const h = harness({ answers: { pull: pull({ state: "closed" }) } })
    await h.command("pr 7 reply 1")
    assert.deepEqual(h.replyCalls(), [])
    assert.deepEqual(h.gates, [], "the closed pull request stops before the confirmation")
    assert.deepEqual(h.stored(), seedRecord(), "the record is byte-for-byte as it was")
    assert.equal(h.recordWrites(), 0, "a closed pull request writes nothing")
    assert.match(h.replies.at(-1)!, /is closed: there is nothing to reply to/)
  })

  it("stops with one actionable line when the conversation cannot be read", async () => {
    const h = harness({ answers: { conversationError: "GitHub returned an unexpected answer for pull request #7 of acme/app" } })
    await h.command("pr 7 reply")
    assert.match(h.replies.at(-1)!, /unexpected answer for pull request #7/)
    assert.deepEqual(h.replyCalls(), [])
    assert.deepEqual(h.stored(), seedRecord(), "the record is byte-for-byte as it was")
    assert.equal(h.recordWrites(), 0, "an unexpected conversation writes nothing")
  })

  it("stops with one actionable line when no forge is configured", async () => {
    const h = harness({ config: { forge: { adapter: "none", options: {} } } })
    await h.command("pr 7 reply")
    assert.match(h.replies.at(-1)!, /No forge is configured for this project/)
    assert.deepEqual(h.replyCalls(), [])
    assert.deepEqual(h.stored(), seedRecord(), "the record is byte-for-byte as it was")
  })

  it("stops with one actionable line when the project has no record of the pull request", async () => {
    const h = harness({ record: null })
    await h.command("pr 7 reply")
    assert.match(h.replies.at(-1)!, /Pull request #7 has not been read in this project: run `\/dev-rover pr 7` first/)
    assert.deepEqual(h.replyCalls(), [])
    assert.equal(h.disk.values.size, 0, "the conversation writes no record where the read never wrote one")
  })

  it("writes the prose in the configured pr.language", async () => {
    const h = harness({ config: { pr: { language: "it" } } })
    await h.command("pr 7 reply")
    assert.match(h.replies.at(-1)!, /^\*\*Nuove risposte sulla pull request #7\*\* \(4 voci\)$/m)
    await h.command("pr 7 reply 1")
    assert.match(h.gates[0]!.summary, /^\*\*Risposta sulla pull request #7\*\*$/m)
    assert.ok(h.replyCalls()[0]!.body.startsWith(`${REPLY_MARKER}\n**dev-rover** · on behalf of @dev-rover-bot\n\n`))
  })
})

describe("/dev-rover pr reply and decide actions", { concurrency: true }, () => {
  it("renders the reply drafts from an offered action with no post, no gate and no record write", async () => {
    const h = harness()
    const before = JSON.stringify(h.stored())

    const reply = await h.tool({ number: 7, action: "Reply" })

    assert.match(reply, /^\*\*New replies on pull request #7\*\* \(4 entries\)$/m)
    assert.match(reply, /draft for 11/)
    assert.deepEqual(h.replyCalls(), [])
    assert.deepEqual(h.gates, [])
    assert.equal(h.recordWrites(), 0)
    assert.equal(JSON.stringify(h.stored()), before)
    assert.equal(h.parseActionBrief().step, "reply")
    assert.deepEqual(h.parseActionBrief().actions, [
      { key: "decide", label: "Decide" },
      { key: "address", label: "Address" },
      { key: "redo-reply", label: "Redo the reply" },
    ])
  })

  it("redo-reply re-renders the drafts without posting or charging a turn", async () => {
    const h = harness()

    const first = await h.tool({ number: 7, action: "reply" })
    const second = await h.tool({ number: 7, action: "Redo the reply" })

    assert.match(first, /^\*\*New replies on pull request #7\*\* \(4 entries\)$/m)
    assert.match(second, /^\*\*New replies on pull request #7\*\* \(4 entries\)$/m)
    assert.equal(h.generated.length, 2, "each re-render drafts with the session model")
    assert.deepEqual(h.replyCalls(), [])
    assert.deepEqual(h.gates, [])
    assert.equal(h.recordWrites(), 0)
    assert.equal(h.parseActionBrief().step, "reply")
  })

  it("starts the reply action turn after drafts are rendered or a post succeeds, not after a declined post", async () => {
    const offered = harness()
    await offered.command("pr 7 reply")
    assert.equal(offered.actionTurns().length, 1)
    assert.equal(offered.parseActionBrief().step, "reply")
    await offered.command("pr 7 reply 1")
    assert.equal(offered.actionTurns().length, 2)
    assert.equal(offered.replyCalls().length, 1)

    const declined = harness()
    declined.gateAnswers.push(false)
    await declined.command("pr 7 reply 1")
    assert.equal(declined.actionTurns().length, 0)
    assert.deepEqual(declined.replyCalls(), [])
  })

  it("opens the native verdict questions from Decide without a forge write or a record write", async () => {
    const h = harness()
    const before = JSON.stringify(h.stored())

    const reply = await h.tool({ number: 7, action: "Decide" })

    assert.match(reply, /\*\*Verdict\*\* comment/)
    assert.equal(h.decisions.length, 1)
    const decision = h.decisions[0] as { number: number; headSha: string; actions: string[] }
    assert.equal(decision.number, 7)
    assert.equal(decision.headSha, head)
    assert.deepEqual(decision.actions, ["comment"])
    assert.deepEqual(h.replyCalls(), [])
    assert.equal(h.recordWrites(), 0)
    assert.equal(JSON.stringify(h.stored()), before)
  })

  it("redo-decide opens the native verdict questions even when a verdict is already recorded", async () => {
    const verdict = { action: "comment" as const, headSha: head, at: "2026-01-02T00:00:00.000Z" }
    const h = harness({ record: { ...seedRecord(), verdict } })
    const before = JSON.stringify(h.stored())

    const reply = await h.tool({ number: 7, action: "Redo the decision" })

    assert.match(reply, /\*\*Verdict\*\* comment/)
    assert.equal(h.decisions.length, 1)
    assert.deepEqual((h.decisions[0] as { actions: string[] }).actions, ["comment"])
    assert.equal(JSON.stringify(h.stored()), before, "opening the questions writes nothing")
  })
})
