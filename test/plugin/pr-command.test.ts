import assert from "node:assert/strict"
import { mkdirSync, writeFileSync } from "node:fs"
import path from "node:path"
import { describe, it } from "node:test"
import { DevRover, type Context } from "../../src/plugin/runtime.ts"
import { COMMAND_REPORT_KEY } from "../../src/plugin/prompts.ts"
import type { KeyValue } from "../../src/plugin/store.ts"
import type { ForgePull, PullRecord } from "../../src/engine/types.ts"
import { git, gitFixture } from "../support/git.ts"

/**
 * The fake project and port harness: a real project directory whose origin is a GitHub repository,
 * a forge adapter that answers from a JSON file the test rewrites, and the plugin storage in memory.
 * Nothing reaches the network and no `gh` is needed.
 */

const head = "a".repeat(40)

function pull(edit: Partial<ForgePull> = {}): ForgePull {
  return {
    number: 7,
    url: "https://github.com/acme/app/pull/7",
    title: "Export invoices as CSV",
    author: "octocat",
    state: "open",
    merged: false,
    draft: false,
    base: "main",
    headSha: head,
    headRef: "dev-rover/46-export",
    headRepo: "acme/app",
    fork: false,
    commits: [
      { sha: "1".repeat(40), subject: "Add the export endpoint", author: "octocat" },
      { sha: head, subject: "Add the button", author: "octocat" },
    ],
    files: [{ path: "src/export.ts", status: "modified", additions: 12, deletions: 3, patch: "@@ -1 +1 @@" }],
    filesTruncated: false,
    comments: ["issue:1"],
    ...edit,
  }
}

/** The forge module the project configures: `pull` answers from `pull.json`, keyed by number. */
function fakeForge(answersFile: string): string {
  return `
import { readFileSync } from "node:fs"

export default function create() {
  return {
    async pull({ number }) {
      const answers = JSON.parse(readFileSync(${JSON.stringify(answersFile)}, "utf8"))
      const answer = answers[String(number)] ?? answers.default
      if (answer?.error) throw new Error(answer.error)
      return answer
    },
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

function harness(options: { config?: Record<string, unknown>; answers?: Record<string, unknown>; forge?: string } = {}) {
  const fx = gitFixture("app")
  git(fx.project, "remote", "set-url", "origin", "https://github.com/acme/app.git")
  const roverDir = path.join(fx.project, ".dev-rover")
  mkdirSync(roverDir, { recursive: true })
  const answers = path.join(roverDir, "pull.json")
  writeFileSync(path.join(fx.project, "fake-forge.mjs"), options.forge ?? fakeForge(answers))
  writeFileSync(answers, JSON.stringify(options.answers ?? {}))
  writeFileSync(path.join(roverDir, "config.jsonc"), JSON.stringify({
    tracker: { adapter: "local-md" },
    ...(options.config ?? { forge: { adapter: "script", options: { module: "./fake-forge.mjs" } } }),
  }))
  return projectHarness(fx.project)
}

function projectHarness(directory: string) {
  const disk = storage()
  const replies: Array<{ invocation: string; report: string }> = []
  const notices: string[] = []
  const ctx = {
    session: {
      async get() {
        return { id: "ses_pr", title: "a human title", location: { directory } }
      },
      async update() {},
      async context() {
        return []
      },
      async synthetic(input: { text?: string }) {
        notices.push(input.text ?? "")
      },
      async prompt(input: { text: string; metadata?: Record<string, unknown> }) {
        const reply = input.metadata?.[COMMAND_REPORT_KEY] as { report?: unknown } | undefined
        if (typeof reply?.report === "string") replies.push({ invocation: input.text, report: reply.report })
        return { id: "msg_pr" }
      },
      async wait() {},
    },
    storage: disk,
    location: { directory, project: { directory } },
  }
  const rover = new DevRover(ctx as unknown as Context)
  const command = (text: string) => rover.command("ses_pr", text)
  const answer = (answers: Record<string, unknown>) => writeFileSync(path.join(directory, ".dev-rover", "pull.json"), JSON.stringify(answers))
  const pullKeys = () => [...disk.values.keys()].filter((key) => key.includes("/prs/")).sort((a, b) => a.localeCompare(b))
  const stored = (key: string) => disk.values.get(key) as PullRecord
  return { command, replies, notices, disk, answer, pullKeys, stored }
}

describe("/dev-rover pr", () => {
  it("reads a pull request by number, prints the report and remembers what it saw", async () => {
    const h = harness({ answers: { "7": pull() } })
    await h.command("pr 7")
    const report = h.replies[0]!.report
    assert.match(report, /^\*\*Pull request #7\*\* — https:\/\/github\.com\/acme\/app\/pull\/7$/m)
    assert.match(report, /^- \*\*Title\*\* Export invoices as CSV$/m)
    assert.match(report, /^- \*\*Author\*\* octocat$/m)
    assert.match(report, /^\*\*Commits\*\* \(2\)$/m)
    assert.match(report, /^\*\*Stage\*\* identified · \*\*Next\*\* explained$/m)
    assert.equal(h.pullKeys().length, 1)
    assert.match(h.pullKeys()[0]!, /\/prs\/acme\/app\/7$/)
    const record = h.stored(h.pullKeys()[0]!)
    assert.equal(record.repository, "acme/app")
    assert.equal(record.number, 7)
    assert.equal(record.headSha, head)
    assert.deepEqual(record.commentIds, ["issue:1"])
    assert.ok(!Number.isNaN(Date.parse(record.seenAt)), "seenAt is an ISO timestamp")
  })

  it("reaches the same pull request from its url and prints the same report", async () => {
    const byNumber = harness({ answers: { "7": pull() } })
    const byUrl = harness({ answers: { "7": pull() } })
    await byNumber.command("pr 7")
    await byUrl.command("pr https://github.com/acme/app/pull/7/")
    assert.equal(byUrl.replies[0]!.report, byNumber.replies[0]!.report)
    assert.deepEqual(byUrl.pullKeys().length, 1)
  })

  it("keeps two pull requests apart", async () => {
    const h = harness({ answers: { "7": pull(), "9": pull({ number: 9, url: "https://github.com/acme/app/pull/9", title: "Another one" }) } })
    await h.command("pr 7")
    await h.command("pr 9")
    const [first, second] = h.pullKeys()
    assert.notEqual(first, second)
    assert.equal(h.stored(first!).number, 7)
    assert.equal(h.stored(second!).number, 9)
    assert.match(h.replies[1]!.report, /^- \*\*Title\*\* Another one$/m)
  })

  it("says nothing changed on a quiet re-read, changing only seenAt", async () => {
    const h = harness({ answers: { "7": pull() } })
    await h.command("pr 7")
    const key = h.pullKeys()[0]!
    const first = structuredClone(h.stored(key))
    await h.command("pr 7")
    const second = h.stored(key)
    assert.deepEqual(second, { ...first, seenAt: second.seenAt })
    assert.match(h.replies[1]!.report, /Nothing changed since the previous read of /)
    assert.match(h.replies[1]!.report, /^\*\*Stage\*\* identified · \*\*Next\*\* explained$/m)
  })

  it("says how many commits are new when the head moved, and how many comments arrived", async () => {
    const h = harness({ answers: { "7": pull() } })
    await h.command("pr 7")
    const moved = "b".repeat(40)
    h.answer({
      "7": pull({
        headSha: moved,
        comments: ["issue:1", "review:5"],
        commits: [
          { sha: "1".repeat(40), subject: "Add the export endpoint", author: "octocat" },
          { sha: head, subject: "Add the button", author: "octocat" },
          { sha: moved, subject: "Rework the export", author: "octocat" },
        ],
      }),
    })
    await h.command("pr 7")
    assert.match(h.replies[1]!.report, /^1 new commit since the previous read, and the files changed\.$/m)
    assert.match(h.replies[1]!.report, /^1 new comment since the previous read\.$/m)
  })

  it("prints the state of a closed pull request", async () => {
    const h = harness({ answers: { "7": pull({ state: "closed" }) } })
    await h.command("pr 7")
    assert.match(h.replies[0]!.report, /^- \*\*State\*\* closed$/m)
  })

  it("stops when the url names another repository, writing nothing", async () => {
    const h = harness({ answers: { "7": pull() } })
    await h.command("pr https://github.com/acme/other/pull/7")
    assert.match(h.replies[0]!.report, /belongs to acme\/other, not to this project's acme\/app/)
    assert.deepEqual(h.pullKeys(), [])
  })

  it("stops with one actionable line when the configured forge cannot read pull requests, writing nothing", async () => {
    const h = harness({
      config: { forge: { adapter: "script", options: { module: "./fake-forge.mjs" } } },
      answers: { "7": pull() },
      forge: `export default () => ({ async open() {}, async read() {} })`,
    })
    await h.command("pr 7")
    assert.match(h.replies[0]!.report, /The configured forge cannot read pull requests[\s\S]+such as "github"/)
    assert.deepEqual(h.pullKeys(), [])
  })

  it("stops when the project configures no forge, writing nothing", async () => {
    const h = harness({ config: {}, answers: { "7": pull() } })
    await h.command("pr 7")
    assert.match(h.replies[0]!.report, /No forge is configured for this project[\s\S]+"adapter": "github"/)
    assert.deepEqual(h.pullKeys(), [])
  })

  it("stops on a forge failure with one line, leaving a stored record byte for byte as it was", async () => {
    const h = harness({ answers: { "7": pull() } })
    await h.command("pr 7")
    const key = h.pullKeys()[0]!
    const before = JSON.stringify(h.stored(key))
    h.answer({ "7": { error: "the GitHub CLI is not authenticated: run `gh auth login --hostname github.com`" } })
    await h.command("pr 7")
    assert.match(h.replies[1]!.report, /the GitHub CLI is not authenticated/)
    assert.equal(JSON.stringify(h.stored(key)), before)
    assert.equal(h.pullKeys().length, 1)
  })
})
