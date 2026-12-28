import assert from "node:assert/strict"
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import path from "node:path"
import { describe, it } from "node:test"
import { DevRover, type Context } from "../../src/plugin/runtime.ts"
import { chatLanguageDirective, COMMAND_REPORT_KEY, PR_ACTIONS_KEY, PR_DECISION_KEY } from "../../src/plugin/prompts.ts"
import type { KeyValue } from "../../src/plugin/store.ts"
import type { ForgePull, ForgeReviewInput, PullRecord } from "../../src/engine/types.ts"
import { gitFixture, setRemoteUrl } from "../support/git.ts"

/**
 * A real project whose origin is `acme/app`, a forge module answering from a file, and the plugin
 * storage in memory. The review is seeded into the record the first read writes: publishing needs no
 * worktree, no reviewer and no model, so nothing here runs a child session or reaches the network.
 */

const head = "a".repeat(40)
const url = "https://github.com/acme/app/pull/7"
const patch = "@@ -0,0 +1,3 @@\n+export const rows: string[] = []\n+export function header() {}\n+export function footer() {}"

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
    files: [{ path: "src/export.ts", status: "modified", additions: 3, deletions: 0, patch }],
    filesTruncated: false,
    comments: [],
    ...edit,
  }
}

const mustFix = [
  { severity: "MUST-FIX" as const, title: "The header row is missing", detail: "Add the header before the first row.", location: "src/export.ts:1" },
  { severity: "MUST-FIX" as const, title: "The error path is untested", detail: "Cover the failure branch.", location: "src/export.ts:99" },
]

function fakeForge(answersFile: string, callsFile: string, omitPublishReview = false): string {
  return `
import { existsSync, readFileSync, writeFileSync } from "node:fs"

export default function create() {
  const answers = () => JSON.parse(readFileSync(${JSON.stringify(answersFile)}, "utf8"))
  return {
    async actions() { return ["approve", "comment"] },
    async pull() {
      const answer = answers()
      if (answer.error) throw new Error(answer.error)
      return answer.pull
    },${omitPublishReview ? "" : `
    async publishReview(input) {
      const calls = existsSync(${JSON.stringify(callsFile)}) ? JSON.parse(readFileSync(${JSON.stringify(callsFile)}, "utf8")) : []
      calls.push(input)
      writeFileSync(${JSON.stringify(callsFile)}, JSON.stringify(calls))
      const answer = answers()
      if (answer.publishError) throw new Error(answer.publishError)
      return { reviewId: answer.reviewId ?? 42, commentIds: input.comments.map((_, index) => 100 + index), url: ${JSON.stringify(url)} + "#pullrequestreview-42" }
    },`}
    async open() { throw new Error("the fake forge opens nothing") },
    async read() { throw new Error("the fake forge reads no status") },
  }
}
`
}

function storage(): KeyValue & { values: Map<string, unknown> } {
  const values = new Map<string, unknown>()
  return {
    values,
    async get(key: string) {
      return values.get(key)
    },
    async set(key: string, value: never) {
      values.set(key, JSON.parse(JSON.stringify(value)) as never)
    },
    async scan(options: { prefix: string }) {
      return { entries: [...values.entries()].filter(([key]) => key.startsWith(options.prefix)).map(([key, value]) => ({ key, value })) }
    },
  }
}

function harness(options: { answers?: Record<string, unknown>; config?: Record<string, unknown>; omitPublishReview?: boolean } = {}) {
  const fx = gitFixture("app")
  setRemoteUrl(fx.project, "https://github.com/acme/app.git")
  const roverDir = path.join(fx.project, ".dev-rover")
  mkdirSync(roverDir, { recursive: true })
  const answersFile = path.join(roverDir, "pull.json")
  const callsFile = path.join(roverDir, "publish.json")
  writeFileSync(answersFile, JSON.stringify({ pull: pull(), ...options.answers }))
  writeFileSync(path.join(fx.project, "fake-forge.mjs"), fakeForge(answersFile, callsFile, options.omitPublishReview))
  writeFileSync(path.join(roverDir, "config.jsonc"), JSON.stringify({
    tracker: { adapter: "local-md" },
    forge: { adapter: "script", options: { module: "./fake-forge.mjs" } },
    ...(options.config ?? {}),
  }))

  const disk = storage()
  const replies: string[] = []
  const prompts: Array<{ text: string; metadata?: Record<string, unknown> }> = []
  const entries: Array<{ key?: string; value: string }> = []
  const gates: Array<{ action: string; summary: string; taskId?: string }> = []
  const gateAnswers: boolean[] = []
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
        const reply = input.metadata?.[COMMAND_REPORT_KEY] as { report?: unknown } | undefined
        if (typeof reply?.report === "string") replies.push(reply.report)
        if (input.metadata?.[PR_DECISION_KEY]) decisions.push(input.metadata[PR_DECISION_KEY])
        return { id: "msg_pr" }
      },
      async generate() {
        throw new Error("publishing never asks a model")
      },
      // A plain read explains the pull request: the turn's brief is an instruction entry of the session.
      instructions: {
        entry: {
          put: async (input: { key?: string; value: string }) => {
            entries.push({ ...(input.key !== undefined ? { key: input.key } : {}), value: input.value })
          },
        },
      },
      async wait() {},
      async move() {},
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
  const pullKey = () => [...disk.values.keys()].find((key) => key.includes("/prs/"))!
  const stored = () => disk.values.get(pullKey()) as PullRecord
  const save = (record: PullRecord) => disk.values.set(pullKey(), structuredClone(record))
  const answer = (values: Record<string, unknown>) => writeFileSync(answersFile, JSON.stringify({ pull: pull(), ...values }))
  const publishCalls = () => existsSync(callsFile) ? JSON.parse(readFileSync(callsFile, "utf8")) as ForgeReviewInput[] : []

  /** The read that creates the record, then the review a work-item-48 invocation would have left. */
  const reviewed = async (findings: NonNullable<PullRecord["review"]>["findings"] = mustFix) => {
    await command("pr 7")
    const record = stored()
    save({
      ...record,
      lastReviewedHead: head,
      review: { headSha: head, at: "2026-01-02T00:00:00.000Z", verdict: "NO-GO", roles: [], findings },
    })
    replies.length = 0
  }
  const actionTurns = () => prompts.filter((prompt) => prompt.metadata?.[PR_ACTIONS_KEY] === true)
  const actionEntry = () => entries.filter((entry) => entry.key === PR_ACTIONS_KEY).at(-1)?.value
  const parseActionBrief = () => {
    const value = actionEntry()
    assert.ok(value, "an action turn entry exists")
    const fence = /```json\n([\s\S]*?)\n```/.exec(value.slice(value.indexOf("## Brief")))
    assert.ok(fence, value)
    return JSON.parse(fence[1]!) as { step: string; actions: Array<{ key: string; label: string }> }
  }
  return { ...fx, command, tool, replies, prompts, entries, actionTurns, actionEntry, parseActionBrief, gates, gateAnswers, decisions, disk, stored, save, answer, publishCalls, reviewed, pullKey }
}

describe("/dev-rover pr publish - the approval", { concurrency: true }, () => {
  it("keeps published PR prose in pr.language and tracker content in tracker.language when chat.language is concrete", async () => {
    const h = harness({ config: { chat: { language: "it" }, tracker: { adapter: "local-md", language: "en" }, pr: { language: "en" } } })
    await h.reviewed()

    await h.command("pr 7 publish")
    const offer = h.replies.at(-1)!
    assert.match(offer, /^\*\*Publish the findings\*\*$/m)
    assert.match(offer, /in the review body/)
    assert.doesNotMatch(offer, /configured chat language/i)
    assert.doesNotMatch(offer, /Pubblica|nel corpo della review/)

    await h.command("pr 7 publish 1,2")
    const call = h.publishCalls()[0]!
    assert.match(call.body, /^Automated review of head `a{7}`\.$/m)
    assert.match(call.body, /^These findings could not be anchored to a line of this change:$/m)
    const published = h.replies.at(-1)!
    assert.match(published, /^\*\*Published\*\* — review `42` on head `a{7}`/m)
    assert.doesNotMatch(published, /Pubblicata|configured chat language/i)
    assert.ok(!JSON.stringify({ bodies: h.publishCalls().map((entry) => [entry.body, ...entry.comments.map((comment) => comment.body)]), replies: h.replies }).includes(chatLanguageDirective("it")))
  })

  it("posts exactly one review on the live head and records the publication once", async () => {
    const h = harness()
    await h.reviewed()
    await h.command("pr 7 publish 1,2")

    assert.equal(h.publishCalls().length, 1, "one call, one review")
    const call = h.publishCalls()[0]!
    assert.equal(call.headSha, head)
    assert.deepEqual(call.comments.map((comment) => [comment.path, comment.line]), [["src/export.ts", 1]])
    assert.ok(call.comments[0]!.body.startsWith("<!-- dev-rover:review -->\n**dev-rover** · automated review"))
    assert.ok(call.body.startsWith("<!-- dev-rover:review -->\n**dev-rover** · automated review"))
    assert.match(call.body, /^These findings could not be anchored to a line of this change:$/m)
    assert.match(call.body, /^\*\*`src\/export\.ts:99`\*\*$/m)
    assert.match(call.body, /^The error path is untested$/m)
    assert.match(call.body, /^Cover the failure branch\.$/m)

    assert.equal(h.gates.length, 1)
    assert.equal(h.gates[0]!.action, "dev-rover.publish")
    assert.match(h.gates[0]!.summary, /^\*\*Publish the review on pull request #7\*\*$/m)
    assert.match(h.gates[0]!.summary, /`src\/export\.ts:1`/)
    assert.match(h.gates[0]!.summary, /The header row is missing/)

    const record = h.stored()
    assert.equal(record.postedReviewId, 42)
    assert.deepEqual(record.postedCommentIds, [100])
    assert.equal(record.postedHead, head)
    assert.deepEqual(record.agreed?.findings.map((entry) => entry.anchor), ["inline src/export.ts:1", "summary"])
    assert.equal(record.agreed?.findings[0]?.text, call.comments[0]!.body)
    assert.equal(record.agreed?.headSha, head)
    assert.match(h.replies.at(-1)!, /^\*\*Published\*\* — review `42` on head `a{7}`/m)
  })

  it("publishes only the chosen subset, and nowhere names the finding left out", async () => {
    const h = harness()
    await h.reviewed()
    await h.command("pr 7 publish 2")

    const call = h.publishCalls()[0]!
    assert.deepEqual(call.comments, [])
    assert.doesNotMatch(call.body, /The header row is missing/)
    assert.match(call.body, /The error path is untested/)
    assert.deepEqual(h.stored().agreed?.findings.map((entry) => entry.title), ["The error path is untested"])
  })

  it("puts every finding in the body for summary only, with no inline comment", async () => {
    const h = harness()
    await h.reviewed()
    await h.command("pr 7 publish summary only")

    const call = h.publishCalls()[0]!
    assert.deepEqual(call.comments, [])
    assert.match(call.body, /^The header row is missing$/m)
    assert.match(call.body, /^The error path is untested$/m)
    assert.match(call.body, /^\*\*`src\/export\.ts:1`\*\*$/m, "the anchorable finding is still named with its line")
  })

  it("publishes a rewritten finding exactly as typed", async () => {
    const h = harness()
    await h.reviewed()
    await h.command("pr 7 publish 2: My own words.\nA second line.")

    assert.match(h.publishCalls()[0]!.body, /My own words\.\nA second line\./)
    assert.equal(h.stored().agreed?.findings[0]?.text, "<!-- dev-rover:review -->\n**dev-rover** · automated review\n\nMy own words.\nA second line.")
  })

  it("shows the numbered texts before asking for an answer, and posts nothing", async () => {
    const h = harness()
    await h.reviewed()
    await h.command("pr 7 publish")

    assert.match(h.replies.at(-1)!, /^\*\*Publish the findings\*\*$/m)
    assert.match(h.replies.at(-1)!, /^1\. \*\*inline\*\* `src\/export\.ts:1`$/m)
    assert.match(h.replies.at(-1)!, /^2\. \*\*in the review body\*\* `src\/export\.ts:99`$/m)
    assert.match(h.replies.at(-1)!, /`\/dev-rover pr 7 publish <numbers>`/)
    assert.deepEqual(h.publishCalls(), [])
    assert.deepEqual(h.gates, [])
  })

  it("posts nothing and records nothing when the confirmation is declined", async () => {
    const h = harness()
    await h.reviewed()
    h.gateAnswers.push(false)
    await h.command("pr 7 publish 1,2")

    assert.deepEqual(h.publishCalls(), [])
    assert.equal(h.stored().postedReviewId, undefined)
    assert.equal(h.stored().agreed, undefined)
    assert.match(h.replies.at(-1)!, /not confirmed/)
  })

  it("posts nothing for an empty or unparseable selection", async () => {
    for (const answer of ["nope", "9"]) {
      const h = harness()
      await h.reviewed()
      await h.command(`pr 7 publish ${answer}`)
      assert.deepEqual(h.publishCalls(), [], answer)
      assert.deepEqual(h.gates, [], answer)
      assert.equal(h.stored().postedReviewId, undefined, answer)
    }
  })

  it("stops before any forge write when the review covered another head", async () => {
    const h = harness()
    await h.reviewed()
    h.save({ ...h.stored(), lastReviewedHead: "b".repeat(40) })
    await h.command("pr 7 publish 1")

    assert.deepEqual(h.publishCalls(), [])
    assert.deepEqual(h.gates, [])
    assert.match(h.replies.at(-1)!, /run a new review before publishing/)
    assert.equal(h.stored().postedReviewId, undefined)
  })

  it("says the findings are already published, names the review and posts nothing", async () => {
    const h = harness()
    await h.reviewed()
    await h.command("pr 7 publish 1,2")
    const calls = h.publishCalls().length

    await h.command("pr 7")
    assert.match(h.replies.at(-1)!, /^\*\*Already published\*\* — the findings of head `a{7}` are in review `42`: nothing was posted\.$/m)
    assert.equal(h.publishCalls().length, calls)

    await h.command("pr 7 publish 1")
    assert.equal(h.publishCalls().length, calls, "the publish command posts nothing either")
    assert.match(h.replies.at(-1)!, /review `42`/)
  })

  it("stops on a review with no MUST-FIX finding", async () => {
    const h = harness()
    await h.reviewed([{ severity: "NOTE-SMALL", title: "Rename the variable", detail: "`rows` is clearer." }])
    await h.command("pr 7 publish 1")

    assert.deepEqual(h.publishCalls(), [])
    assert.deepEqual(h.gates, [])
    assert.match(h.replies.at(-1)!, /no MUST-FIX finding/)
  })

  it("names the refused anchors on a 422 and offers the body-only path, writing nothing", async () => {
    const h = harness({ answers: { publishError: "GitHub CLI request failed: gh: Unprocessable Entity (HTTP 422)" } })
    await h.reviewed()
    await h.command("pr 7 publish 1,2")

    assert.match(h.replies.at(-1)!, /`src\/export\.ts:1`/)
    assert.match(h.replies.at(-1)!, /`summary only`/)
    assert.match(h.replies.at(-1)!, /HTTP 422/)
    assert.equal(h.stored().postedReviewId, undefined)
  })

  it("writes the prose in the configured pr.language", async () => {
    const h = harness({ config: { pr: { language: "it" } } })
    await h.reviewed()
    await h.command("pr 7 publish")
    assert.match(h.replies.at(-1)!, /^\*\*Pubblica le segnalazioni\*\*$/m)

    await h.command("pr 7 publish 1,2")
    assert.match(h.gates[0]!.summary, /^\*\*Pubblica la review sulla pull request #7\*\*$/m)
    assert.match(h.publishCalls()[0]!.body, /^Review automatica dell'head `a{7}`\.$/m)
    assert.match(h.replies.at(-1)!, /^\*\*Pubblicata\*\*/m)
  })

  it("stops with one actionable line when no forge is configured, writing nothing", async () => {
    const h = harness({ config: { forge: { adapter: "none", options: {} } } })
    await h.command("pr 7 publish 1")

    assert.match(h.replies.at(-1)!, /No forge is configured for this project/)
    assert.deepEqual(h.publishCalls(), [])
    assert.equal(h.disk.values.size, 0, "no record was written")
  })

  it("stops with one actionable line when the forge module implements no publishReview, writing nothing", async () => {
    const h = harness({ omitPublishReview: true })
    await h.reviewed()
    await h.command("pr 7 publish 1,2")

    assert.match(h.replies.at(-1)!, /cannot publish a review/)
    assert.deepEqual(h.publishCalls(), [], "the forge wrote nothing")
    const record = h.stored()
    assert.equal(record.postedReviewId, undefined)
    assert.equal(record.postedCommentIds, undefined)
    assert.equal(record.postedHead, undefined)
    assert.equal(record.agreed, undefined, "no posted fields were recorded")
  })

  it("stops when the pull request is closed or merged, posting nothing", async () => {
    for (const state of [{ state: "closed" as const }, { state: "closed" as const, merged: true }]) {
      const h = harness({ answers: { pull: pull(state) } })
      await h.reviewed()
      await h.command("pr 7 publish 1")
      assert.match(h.replies.at(-1)!, /nothing to publish/)
      assert.deepEqual(h.publishCalls(), [])
      assert.equal(h.stored().postedReviewId, undefined)
    }
  })

  it("offers the numbered texts on a re-read of a reviewed head, before any publication", async () => {
    const h = harness()
    await h.reviewed()
    await h.command("pr 7")

    const report = h.replies.at(-1)!
    assert.match(report, /^\*\*Publish the findings\*\*$/m)
    assert.match(report, /^2\. \*\*in the review body\*\* `src\/export\.ts:99`$/m)
    assert.deepEqual(h.publishCalls(), [])
  })

  it("re-renders the numbered offer from an offered action with no forge write and no record write", async () => {
    const h = harness()
    await h.reviewed()
    const before = JSON.stringify(h.stored())
    const gates = h.gates.length

    const reply = await h.tool({ number: 7, action: "Publish the findings" })

    assert.match(reply, /^\*\*Publish the findings\*\*$/m)
    assert.match(reply, /^1\. \*\*inline\*\* `src\/export\.ts:1`$/m)
    assert.match(reply, /^2\. \*\*in the review body\*\* `src\/export\.ts:99`$/m)
    assert.deepEqual(h.publishCalls(), [])
    assert.equal(h.gates.length, gates)
    assert.equal(JSON.stringify(h.stored()), before)
    assert.equal(h.parseActionBrief().step, "publish")
    assert.deepEqual(h.parseActionBrief().actions, [
      { key: "decide", label: "Decide" },
      { key: "reply", label: "Reply" },
      { key: "address", label: "Address" },
      { key: "redo-publish", label: "Redo the publish" },
    ])
  })

  it("redo-publish reports the findings already published and posts nothing", async () => {
    const h = harness()
    await h.reviewed()
    await h.command("pr 7 publish 1,2")
    const calls = h.publishCalls().length
    const turns = h.actionTurns().length

    const reply = await h.tool({ number: 7, action: "redo-publish" })

    assert.match(reply, /^\*\*Already published\*\* — the findings of head `a{7}` are in review `42`: nothing was posted\.$/m)
    assert.equal(h.publishCalls().length, calls)
    assert.equal(h.actionTurns().length, turns + 1, "the completed redo starts the publish action turn")
    assert.equal(h.parseActionBrief().step, "publish")
  })

  it("refuses Publish the findings when the live head kept no MUST-FIX, writing nothing and starting no turn", async () => {
    const h = harness()
    await h.reviewed([{ severity: "NOTE-SMALL", title: "Rename the variable", detail: "`rows` is clearer." }])
    const before = JSON.stringify(h.stored())
    const turns = h.actionTurns().length

    const reply = await h.tool({ number: 7, action: "publish" })

    assert.match(reply, /no MUST-FIX finding/)
    assert.deepEqual(h.publishCalls(), [])
    assert.deepEqual(h.gates, [])
    assert.equal(JSON.stringify(h.stored()), before)
    assert.equal(h.actionTurns().length, turns)
  })

  it("starts the publish action turn after an offer is rendered or a post succeeds, not after a declined post", async () => {
    const offered = harness()
    await offered.reviewed()
    assert.equal(offered.actionTurns().length, 0)
    await offered.command("pr 7 publish")
    assert.equal(offered.actionTurns().length, 1)
    assert.equal(offered.parseActionBrief().step, "publish")
    await offered.command("pr 7 publish 1,2")
    assert.equal(offered.actionTurns().length, 2)

    const declined = harness()
    await declined.reviewed()
    declined.gateAnswers.push(false)
    await declined.command("pr 7 publish 1,2")
    assert.equal(declined.actionTurns().length, 0)
  })
})
