import assert from "node:assert/strict"
import { cpSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import path from "node:path"
import { describe, it } from "node:test"
import { refinePrompt } from "../../src/engine/verdict.ts"
import { DevRover, type Context } from "../../src/plugin/runtime.ts"
import { COMMAND_REPORT_KEY, chatLanguageDirective, PR_ACTIONS_KEY, PR_DECISION_KEY, PR_EXPLAIN_KEY, prDecisionInstructions, prExplainContext } from "../../src/plugin/prompts.ts"
import { PluginStore, type KeyValue } from "../../src/plugin/store.ts"
import type { PullExplainBrief } from "../../src/engine/pull.ts"
import type { ForgePull, PullRecord } from "../../src/engine/types.ts"
import { git, gitFixture, setRemoteUrl } from "../support/git.ts"
import { tempDir } from "../support/temp.ts"

/**
 * The fake project and port harness: a real project directory whose origin is a GitHub repository,
 * a forge adapter that answers from a JSON file the test rewrites, and the plugin storage in memory.
 * Nothing reaches the network and no `gh` is needed.
 */

const head = "a".repeat(40)
const offered = [
  { key: "comment", label: "Comment" },
  { key: "review", label: "Go on with the reviewers" },
  { key: "accept", label: "Accept" },
  { key: "reject", label: "Reject" },
  { key: "redo-explain", label: "Redo the explanation" },
]

function pull(edit: Partial<ForgePull> = {}): ForgePull {
  return {
    number: 7,
    url: "https://github.com/acme/app/pull/7",
    title: "Export invoices as CSV",
    description: "Adds an export endpoint and a button that downloads the invoices as CSV.",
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

/**
 * The forge module the project configures: `pull` answers from `pull.json`, keyed by number; a
 * verdict is appended to `verdicts.json` and answers from the same file's `verdict` entry.
 */
function fakeForge(answersFile: string, actions: readonly string[] = ["approve", "request-changes", "comment", "merge", "close"]): string {
  const log = path.join(path.dirname(answersFile), "verdicts.json")
  return `
import { existsSync, readFileSync, writeFileSync } from "node:fs"

export default function create() {
  return {
    async actions() { return ${JSON.stringify(actions)} },
    async pull({ number }) {
      const answers = JSON.parse(readFileSync(${JSON.stringify(answersFile)}, "utf8"))
      const answer = answers[String(number)] ?? answers.default
      if (answer?.error) throw new Error(answer.error)
      return answer
    },
    async verdict(input) {
      const answers = JSON.parse(readFileSync(${JSON.stringify(answersFile)}, "utf8"))
      const calls = existsSync(${JSON.stringify(log)}) ? JSON.parse(readFileSync(${JSON.stringify(log)}, "utf8")) : []
      calls.push(input)
      writeFileSync(${JSON.stringify(log)}, JSON.stringify(calls))
      if (answers.verdict?.error) throw new Error(answers.verdict.error)
      return answers.verdict?.url ? { url: answers.verdict.url } : { url: "https://github.com/acme/app/pull/7#pullrequestreview-1" }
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

function harness(options: {
  config?: Record<string, unknown>
  answers?: Record<string, unknown>
  forge?: string
  actions?: readonly string[]
  origin?: string
  /** The Bitbucket MCP server's tools, answering recorded responses, for the real forge. */
  mcp?: Record<string, unknown | ((args: Record<string, unknown>) => unknown)>
} = {}) {
  const fx = gitFixture("app")
  setRemoteUrl(fx.project, options.origin ?? "https://github.com/acme/app.git")
  const roverDir = path.join(fx.project, ".dev-rover")
  mkdirSync(roverDir, { recursive: true })
  const answers = path.join(roverDir, "pull.json")
  writeFileSync(path.join(fx.project, "fake-forge.mjs"), options.forge ?? fakeForge(answers, options.actions))
  writeFileSync(answers, JSON.stringify(options.answers ?? {}))
  writeFileSync(path.join(roverDir, "config.jsonc"), JSON.stringify({
    tracker: { adapter: "local-md" },
    ...(options.config ?? { forge: { adapter: "script", options: { module: "./fake-forge.mjs" } } }),
  }))
  return projectHarness(fx.project, options.mcp)
}

/**
 * A namespace of MCP tools as OpenCode offers them, answering from recordings: the shape
 * `OpenCodeTools` lists and calls, so the plugin's real path reaches it.
 */
function mcpServer(answers: Record<string, unknown | ((args: Record<string, unknown>) => unknown)>) {
  const tools = Object.keys(answers).map((name) => ({
    id: `bitbucket_${name}`,
    name,
    description: name,
    options: { namespace: "bitbucket" },
    execute: async (args: Record<string, unknown>) => {
      const answer = answers[name]
      if (answer === undefined) throw new Error(`no recording for ${name}`)
      const value = typeof answer === "function" ? (answer as (a: Record<string, unknown>) => unknown)(args) : answer
      return { content: JSON.stringify(value) }
    },
  }))
  return { list: async () => tools }
}

/**
 * A multi-repository project: the project folder is not itself a clone, and each checkout inside it
 * owns its settings. The checkout's `repo.jsonc` declares the script forge, whose module resolves
 * against the project folder, so the fake module lives at the hub root. Only the checkout sets the
 * patch budget the read obeys, which is how a test tells its options from the project's.
 */
function hubHarness(options: {
  checkouts?: Array<{ folder: string; origin: string }>
  answers?: Record<string, unknown>
  config?: Record<string, unknown>
} = {}) {
  const hub = tempDir("dev-rover-pr-hub-")
  const answers = path.join(hub, ".dev-rover", "pull.json")
  mkdirSync(path.join(hub, ".dev-rover"), { recursive: true })
  writeFileSync(path.join(hub, "fake-forge.mjs"), fakeForge(answers))
  writeFileSync(answers, JSON.stringify(options.answers ?? {}))
  writeFileSync(path.join(hub, ".dev-rover", "config.jsonc"), JSON.stringify({
    tracker: { adapter: "local-md" },
    repos: { discovery: { roots: ["."], exclude: [".dev-rover"] } },
    ...(options.config ?? {}),
  }))
  const checkouts: string[] = []
  const source = gitFixture("checkout")
  for (const checkout of options.checkouts ?? [{ folder: "checkouts/other", origin: "https://github.com/acme/other.git" }]) {
    const dir = path.join(hub, checkout.folder)
    mkdirSync(path.dirname(dir), { recursive: true })
    // Copied from a local clone, then pointed at the forge URL the test names: no network, no clone fork.
    cpSync(source.project, dir, { recursive: true })
    setRemoteUrl(dir, checkout.origin)
    mkdirSync(path.join(dir, ".dev-rover"), { recursive: true })
    writeFileSync(path.join(dir, ".dev-rover", "repo.jsonc"), JSON.stringify({
      forge: { adapter: "script", options: { module: "./fake-forge.mjs", explain_max_patch_lines: 0 } },
    }))
    checkouts.push(dir)
  }
  return { ...projectHarness(hub), hub, checkouts }
}

function projectHarness(directory: string, mcp?: Record<string, unknown | ((args: Record<string, unknown>) => unknown)>) {
  const disk = storage()
  const replies: Array<{ invocation: string; report: string }> = []
  const prompts: Array<{ text: string; metadata?: Record<string, unknown> }> = []
  const contexts: string[] = []
  const entries: Array<{ key?: string; value: string }> = []
  const notices: string[] = []
  const decisions: Array<{ number: number; headSha: string; actions: readonly string[]; mergeMethod: string; warnNoReview: boolean; report: string; chatLanguage?: string }> = []
  const gates: Array<{ action: string; summary: string; taskId?: string }> = []
  const gateAnswers: boolean[] = []
  const generated: string[] = []
  let generateAnswer: () => string = () => "A clearer text."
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
        prompts.push({ text: input.text, ...(input.metadata ? { metadata: input.metadata } : {}) })
        const reply = input.metadata?.[COMMAND_REPORT_KEY] as { report?: unknown } | undefined
        if (typeof reply?.report === "string") replies.push({ invocation: input.text, report: reply.report })
        const decision = input.metadata?.[PR_DECISION_KEY] as (typeof decisions)[number] | undefined
        if (decision) decisions.push(decision)
        return { id: "msg_pr" }
      },
      async generate(input: { prompt?: string }) {
        generated.push(input.prompt ?? "")
        return { text: generateAnswer() }
      },
      async wait() {},
      instructions: {
        entry: {
          async put(input: { key?: string; value: string }) {
            contexts.push(input.value)
            entries.push({ ...(input.key !== undefined ? { key: input.key } : {}), value: input.value })
          },
        },
      },
    },
    permission: {
      async assert(input: { action: string; resources?: string[]; metadata?: { summary?: string } }) {
        gates.push({ action: input.action, summary: String(input.metadata?.summary ?? "") })
        // A denial is a rejected permission, not a false answer: that is how the human's no arrives.
        if (gateAnswers.shift() === false) throw new Error("the human denied the permission")
      },
    },
    storage: disk,
    location: { directory, project: { directory } },
    ...(mcp ? { tool: mcpServer(mcp) } : {}),
  }
  const rover = new DevRover(ctx as unknown as Context)
  const command = (text: string) => rover.command("ses_pr", text)
  const tool = (input: unknown) => rover.prTool(input, { sessionID: "ses_pr", messageID: "msg_pr", id: "call_pr" })
  const answer = (answers: Record<string, unknown>) => writeFileSync(path.join(directory, ".dev-rover", "pull.json"), JSON.stringify(answers))
  const pullKeys = () => [...disk.values.keys()].filter((key) => key.includes("/prs/")).sort((a, b) => a.localeCompare(b))
  const stored = (key: string) => disk.values.get(key) as PullRecord
  /** The turns a `pr` read started: every prompt but the report replies. */
  const explanations = () => prompts.filter((prompt) => prompt.metadata?.[COMMAND_REPORT_KEY] === undefined)
  const actionTurns = () => prompts.filter((prompt) => prompt.metadata?.[PR_ACTIONS_KEY] === true)
  const actionEntry = () => entries.filter((entry) => entry.key === PR_ACTIONS_KEY).at(-1)?.value
  const brief = (): PullExplainBrief => {
    const context = contexts.at(-1)!
    const fence = /```json\n([\s\S]*?)\n```/.exec(context.slice(context.indexOf("## Brief")))
    assert.ok(fence, context)
    return JSON.parse(fence[1]!) as PullExplainBrief
  }
  const projectKey = () => {
    const match = /^projects\/(.+)\/prs\//.exec(pullKeys()[0] ?? "")
    assert.ok(match, "a pull request record exists")
    return match[1]!
  }
  const verdictCalls = () => {
    const file = path.join(directory, ".dev-rover", "verdicts.json")
    return existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) as Array<Record<string, unknown>> : []
  }
  return {
    command, tool, replies, prompts, contexts, entries, notices, decisions, gates, gateAnswers, generated, verdictCalls, disk, answer, pullKeys, stored, explanations, actionTurns, actionEntry, brief, projectKey,
    script: (answer: () => string) => { generateAnswer = answer },
  }
}

describe("/dev-rover pr", { concurrency: true }, () => {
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

  it("stops when no checkout owns the url's repository, naming it and the discovery roots, writing nothing", async () => {
    const h = harness({ answers: { "7": pull() } })
    await h.command("pr https://github.com/acme/other/pull/7")
    assert.match(h.replies[0]!.report, /No checkout owns acme\/other/)
    assert.match(h.replies[0]!.report, /repos\.discovery\.roots \(\.\)/)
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

  it("puts the chat language directive in the explanation context and the decision turn from the project config", async () => {
    for (const language of ["it", "auto"] as const) {
      const h = harness({
        config: { chat: { language }, forge: { adapter: "script", options: { module: "./fake-forge.mjs" } } },
        answers: { "7": pull() },
      })
      await h.command("pr 7")
      const context = h.contexts.at(-1)!
      const directive = chatLanguageDirective(language)
      if (directive) {
        assert.ok(context.includes(directive))
        assert.match(context, /"it"/)
      } else {
        assert.ok(!context.includes(chatLanguageDirective("it")))
        assert.equal(context, prExplainContext(h.brief()))
      }
      // Tracker language and PR prose are untouched by the chat setting.
      assert.match(h.replies[0]!.report, /^\*\*Pull request #7\*\* — https:\/\/github\.com\/acme\/app\/pull\/7$/m)

      await h.command("pr 7 decide")
      const decision = h.decisions.at(-1)!
      assert.equal(decision.chatLanguage, language)
      const instructions = prDecisionInstructions(decision as never)
      if (directive) {
        assert.ok(instructions.includes(directive))
        assert.match(instructions, /"it"/)
      } else {
        assert.ok(!instructions.includes(chatLanguageDirective("it")))
      }
    }
  })
})

describe("/dev-rover pr in a multi-repository project", { concurrency: true }, () => {
  const url = "https://github.com/acme/other/pull/7"
  const checkoutPull = () => pull({ url, headRepo: "acme/other" })

  it("reads the pull request of a discovered checkout and stores it under the url's repository", async () => {
    const h = hubHarness({ answers: { "7": checkoutPull() } })

    await h.command(`pr ${url}`)

    assert.match(h.replies[0]!.report, /^\*\*Pull request #7\*\* — https:\/\/github\.com\/acme\/other\/pull\/7$/m)
    assert.match(h.replies[0]!.report, /^\*\*Stage\*\* identified · \*\*Next\*\* explained$/m)
    assert.equal(h.pullKeys().length, 1)
    assert.match(h.pullKeys()[0]!, /\/prs\/acme\/other\/7$/)
    const record = h.stored(h.pullKeys()[0]!)
    assert.equal(record.repository, "acme/other")
    assert.equal(record.headSha, head)
    // The explanation brief carries the checkout's forge options, not another repository's: only the
    // checkout sets the patch budget, so a budget of 0 leaves the patch known by its counts alone.
    assert.equal(h.brief().files[0]!.read, "counts")
    assert.equal(h.explanations().length, 1)
  })

  it("refuses a url whose repository no checkout owns, naming it and the discovery roots and writing nothing", async () => {
    const h = hubHarness()

    await h.command("pr https://github.com/acme/missing/pull/7")

    assert.match(h.replies[0]!.report, /No checkout owns acme\/missing/)
    assert.match(h.replies[0]!.report, /repos\.discovery\.roots \(\.\)/)
    assert.deepEqual(h.pullKeys(), [])
    assert.deepEqual(h.explanations(), [])
  })

  it("refuses two checkouts whose origin names the same repository, listing both paths and writing nothing", async () => {
    const h = hubHarness({
      checkouts: [
        { folder: "checkouts/one", origin: "https://github.com/acme/other.git" },
        { folder: "checkouts/two", origin: "https://github.com/acme/other.git" },
      ],
      answers: { "7": checkoutPull() },
    })

    await h.command(`pr ${url}`)

    const report = h.replies[0]!.report
    assert.match(report, /2 checkouts have the origin acme\/other/)
    assert.ok(report.includes(path.join(h.hub, "checkouts", "one")), report)
    assert.ok(report.includes(path.join(h.hub, "checkouts", "two")), report)
    assert.deepEqual(h.pullKeys(), [])
  })

  it("refuses a catalog name two checkouts answer to, listing both paths and writing nothing", async () => {
    const h = hubHarness({
      checkouts: [
        { folder: "checkouts/one", origin: "https://github.com/acme/other.git" },
        // Another origin whose slug is the same word: the catalog name cannot tell them apart.
        { folder: "checkouts/other", origin: "https://github.com/elsewhere/other.git" },
      ],
      answers: { "7": checkoutPull() },
    })

    await h.command(`pr ${url}`)

    const report = h.replies[0]!.report
    assert.match(report, /catalog name "other"/)
    assert.ok(report.includes(path.join(h.hub, "checkouts", "one")), report)
    assert.ok(report.includes(path.join(h.hub, "checkouts", "other")), report)
    assert.deepEqual(h.pullKeys(), [])
  })

  it("resolves a mixed-case url to the same checkout", async () => {
    const h = hubHarness({ answers: { "7": checkoutPull() } })

    await h.command("pr https://github.com/Acme/Other/pull/7")

    assert.equal(h.pullKeys().length, 1)
    assert.match(h.pullKeys()[0]!, /\/prs\/acme\/other\/7$/)
    assert.equal(h.stored(h.pullKeys()[0]!).repository.toLowerCase(), "acme/other")
    assert.equal(h.explanations().length, 1)
  })

  it("refuses a url whose owner and slug differ only by a separator from a checkout's origin", async () => {
    const h = hubHarness({
      checkouts: [{ folder: "checkouts/foo-bar", origin: "https://github.com/acme-foo/bar.git" }],
      answers: { "7": checkoutPull() },
    })

    await h.command("pr https://github.com/acme/foo.bar/pull/7")

    assert.match(h.replies[0]!.report, /No checkout owns acme\/foo\.bar/)
    assert.deepEqual(h.pullKeys(), [])
    assert.deepEqual(h.explanations(), [])
  })

  it("refuses a url whose organization and slug are the checkout's, split at a different separator", async () => {
    const h = hubHarness({
      checkouts: [{ folder: "checkouts/org-myservice", origin: "https://github.com/my/org-myservice.git" }],
      answers: { "7": checkoutPull() },
    })

    await h.command("pr https://github.com/my-org/myservice/pull/7")

    assert.match(h.replies[0]!.report, /No checkout owns my-org\/myservice/)
    assert.deepEqual(h.pullKeys(), [])
    assert.deepEqual(h.explanations(), [])
  })

  it("refuses a url whose owner and slug differ only by a separator from the project's own origin", async () => {
    const h = harness({ origin: "https://github.com/acme/api_v1.git", answers: { "7": pull() } })

    await h.command("pr https://github.com/acme/api-v1/pull/7")

    assert.match(h.replies[0]!.report, /No checkout owns acme\/api-v1/)
    assert.deepEqual(h.pullKeys(), [])
  })

  it("refuses a bare number when the project has no origin, naming the url and writing nothing", async () => {
    const h = hubHarness({ answers: { "7": checkoutPull() } })

    await h.command("pr 7")

    assert.match(h.replies[0]!.report, /cannot be resolved without a url/)
    assert.match(h.replies[0]!.report, /\/dev-rover pr <the pull request url>/)
    assert.deepEqual(h.pullKeys(), [])
    assert.deepEqual(h.explanations(), [])
  })
})

describe("/dev-rover pr explanation turn", { concurrency: true }, () => {
  it("starts one turn after a successful read, with the playbook and the brief of the new head", async () => {
    const h = harness({ answers: { "7": pull() } })
    await h.command("pr 7")
    assert.equal(h.replies.length, 1)
    assert.equal(h.explanations().length, 1)
    assert.equal(h.prompts.at(-1)?.metadata?.[PR_EXPLAIN_KEY], true, "the turn is marked, so the plugin narrows its tools")
    assert.match(h.contexts[0]!, /Seven parts,\s+always in this order/)
    const brief = h.brief()
    assert.equal(brief.mode, "explain")
    assert.equal(brief.pull.headSha, head)
    assert.equal(brief.pull.description, "Adds an export endpoint and a button that downloads the invoices as CSV.")
    assert.deepEqual(brief.actions, offered)
    assert.equal(brief.files[0]!.read, "diff")
    assert.equal(brief.files[0]!.patch, "@@ -1 +1 @@")
    assert.equal(brief.changedSince, undefined)
  })

  it("starts no turn when the read failed, writing nothing", async () => {
    const h = harness({ answers: { "7": { error: "the GitHub CLI is not authenticated: run `gh auth login --hostname github.com`" } } })
    await h.command("pr 7")
    assert.match(h.replies[0]!.report, /not authenticated/)
    assert.deepEqual(h.explanations(), [])
    assert.deepEqual(h.contexts, [])
    assert.deepEqual(h.pullKeys(), [])
  })

  it("says the head is unchanged and carries no patch when the last explanation covered it", async () => {
    const h = harness({ answers: { "7": pull() } })
    await h.command("pr 7")
    assert.match(await h.tool({ number: 7, head }), /Recorded the explanation/)
    await h.command("pr 7")
    const brief = h.brief()
    assert.equal(brief.mode, "unchanged")
    assert.equal(brief.previousHead, head)
    assert.deepEqual(brief.files, [])
    assert.deepEqual(brief.commits, [])
    assert.equal(brief.changedSince, undefined)
    assert.deepEqual(brief.actions, offered)
  })

  it("opens a moved head with the commits added since and the files the pull request changes now", async () => {
    const h = harness({ answers: { "7": pull() } })
    await h.command("pr 7")
    await h.tool({ number: 7, head })
    const moved = "b".repeat(40)
    h.answer({
      "7": pull({
        headSha: moved,
        commits: [
          { sha: "1".repeat(40), subject: "Add the export endpoint", author: "octocat" },
          { sha: head, subject: "Add the button", author: "octocat" },
          { sha: moved, subject: "Rework the export", author: "octocat" },
        ],
        files: [
          { path: "src/export.ts", status: "modified", additions: 12, deletions: 3, patch: "@@ -1 +1 @@" },
          { path: "src/rework.ts", status: "added", additions: 20, deletions: 0, patch: "@@ -0,0 +1 @@" },
        ],
      }),
    })
    await h.command("pr 7")
    const brief = h.brief()
    assert.equal(brief.mode, "explain")
    assert.equal(brief.previousHead, head)
    assert.match(brief.changedSince!, /1 new commit/)
    assert.match(brief.changedSince!, /Rework the export/)
    // `src/export.ts` was already in the pull request: only the current change set names it.
    assert.match(brief.changedSince!, /now changes 2 files in all \(`src\/export\.ts`, `src\/rework\.ts`\)/)
    assert.doesNotMatch(brief.changedSince!, /new files?|files? added/)
    assert.equal(brief.pull.headSha, moved)
  })

  it("offers no action and says nothing is left to decide on a closed pull request", async () => {
    const h = harness({ answers: { "7": pull({ state: "closed" }) } })
    await h.command("pr 7")
    const brief = h.brief()
    assert.deepEqual(brief.actions, [])
    assert.match(brief.noAction!, /closed[\s\S]*nothing is left to decide/i)
  })
})

describe("/dev-rover pr verdict", { concurrency: true }, () => {
  it("offers exactly the adapter's actions and starts the decision turn", async () => {
    const h = harness({ answers: { "7": pull() } })
    await h.command("pr 7 decide")
    assert.match(h.replies[0]!.report, /^\*\*Verdict\*\* approve · request changes · comment · merge · close$/m)
    assert.equal(h.decisions.length, 1)
    assert.deepEqual(h.decisions[0]!.actions, ["approve", "request-changes", "comment", "merge", "close"])
    assert.equal(h.decisions[0]!.number, 7)
    assert.equal(h.decisions[0]!.headSha, head)
    assert.equal(h.decisions[0]!.mergeMethod, "merge")
    assert.equal(h.decisions[0]!.warnNoReview, true)
    assert.match(h.decisions[0]!.report, /^\*\*Pull request #7\*\*/m)
  })

  it("offers only the four actions a stub adapter declares, never merge", async () => {
    const h = harness({ answers: { "7": pull() }, actions: ["approve", "request-changes", "comment", "close"] })
    await h.command("pr 7 decide")
    assert.match(h.replies[0]!.report, /^\*\*Verdict\*\* approve · request changes · comment · close$/m)
    assert.doesNotMatch(h.replies[0]!.report, /merge/)
    assert.deepEqual(h.decisions[0]!.actions, ["approve", "request-changes", "comment", "close"])
  })

  it("reports a merged or a closed pull request with no actions and no question", async () => {
    for (const state of [{ state: "closed" as const }, { state: "closed" as const, merged: true }]) {
      const h = harness({ answers: { "7": pull(state) } })
      await h.command("pr 7")
      assert.match(h.replies[0]!.report, /nothing left to decide/)
      assert.doesNotMatch(h.replies[0]!.report, /^\*\*Verdict\*\* approve/m)
      assert.deepEqual(h.decisions, [])
    }
  })

  it("writes the verdict after one confirmed call and reports it on the same head without asking again", async () => {
    const h = harness({ answers: { "7": pull() } })
    await h.command("pr 7")
    const key = h.pullKeys()[0]!
    const sent = await h.tool({ number: 7, action: "approve", text: "Looks good", delivery: "verbatim" })
    assert.match(sent, /Verdict sent/)
    const calls = h.verdictCalls()
    assert.equal(calls.length, 1)
    assert.deepEqual(calls[0], { number: 7, action: "approve", headSha: head, text: "Looks good" })
    const verdict = h.stored(key).verdict
    assert.equal(verdict?.action, "approve")
    assert.equal(verdict?.headSha, head)
    assert.equal(verdict?.url, "https://github.com/acme/app/pull/7#pullrequestreview-1")
    assert.ok(!Number.isNaN(Date.parse(verdict?.at ?? "")))

    h.decisions.length = 0
    h.gates.length = 0
    await h.command("pr 7")
    assert.match(h.replies[1]!.report, /^\*\*Verdict\*\* approve on `aaaaaaa` .* nothing left\.$/m)
    assert.deepEqual(h.decisions, [])
    assert.deepEqual(h.gates, [], "a verdict already given asks no gate")
  })

  it("reports an expired verdict on a changed head and offers the actions only on decide", async () => {
    const h = harness({ answers: { "7": pull() } })
    await h.command("pr 7")
    await h.tool({ number: 7, action: "approve", delivery: "verbatim" })
    const moved = "b".repeat(40)
    h.answer({
      "7": pull({
        headSha: moved,
        commits: [
          { sha: "1".repeat(40), subject: "Add the export endpoint", author: "octocat" },
          { sha: head, subject: "Add the button", author: "octocat" },
          { sha: moved, subject: "Rework the export", author: "octocat" },
        ],
      }),
    })
    h.decisions.length = 0
    h.gates.length = 0
    await h.command("pr 7")
    const expired = h.replies[1]!.report
    assert.match(expired, /approve on `aaaaaaa` — \*\*expired\*\*: this head is `bbbbbbb`/)
    assert.match(expired, /`\/dev-rover pr 7 decide`/)
    assert.equal(h.decisions.length, 0, "an expired verdict is not offered on its own")
    assert.deepEqual(h.gates, [], "reporting an expired verdict asks no gate")

    await h.command("pr 7 decide")
    assert.match(h.replies[2]!.report, /^\*\*Verdict\*\* approve · request changes · comment · merge · close$/m)
    assert.equal(h.decisions.length, 1)
    assert.equal(h.decisions[0]!.headSha, moved)
  })

  it("asks dev-rover.merge for a merge and dev-rover.pr for every other verdict", async () => {
    for (const [action, text] of [["approve", undefined], ["request-changes", "change it"], ["comment", "a note"], ["merge", undefined], ["close", undefined]] as const) {
      const h = harness({ answers: { "7": pull() } })
      await h.command("pr 7")
      await h.tool({ number: 7, action, ...(text ? { text } : {}), delivery: "verbatim" })
      assert.equal(h.gates[0]?.action, action === "merge" ? "dev-rover.merge" : "dev-rover.pr")
    }
  })

  it("builds a confirmation with the pull request, the short head, the action, the method, the exact text and the warning", async () => {
    const h = harness({ answers: { "7": pull() } })
    await h.command("pr 7")
    await h.tool({ number: 7, action: "merge", delivery: "verbatim" })
    const merge = h.gates[0]!.summary
    assert.match(merge, /pull request #7/)
    assert.match(merge, /- \*\*Head\*\* `aaaaaaa`/)
    assert.match(merge, /- \*\*Action\*\* merge/)
    assert.match(merge, /- \*\*Merge method\*\* merge/)
    assert.match(merge, /no review on this head/)

    const approve = harness({ answers: { "7": pull() } })
    await approve.command("pr 7")
    await approve.tool({ number: 7, action: "approve", text: "Line one\nline two", delivery: "verbatim" })
    const summary = approve.gates[0]!.summary
    assert.match(summary, /- \*\*Action\*\* approve/)
    assert.match(summary, /Line one\nline two/)
    assert.doesNotMatch(summary, /Merge method/)
  })

  it("reads a denial as no, sending nothing and leaving the record unchanged", async () => {
    const h = harness({ answers: { "7": pull() } })
    await h.command("pr 7")
    const key = h.pullKeys()[0]!
    h.gateAnswers.push(false)
    const result = await h.tool({ number: 7, action: "approve", delivery: "verbatim" })
    assert.match(result, /did not confirm/)
    assert.deepEqual(h.verdictCalls(), [])
    assert.equal(h.stored(key).verdict, undefined)
    assert.equal(h.gates.length, 1)
  })

  it("reports the forge's message after one failed call, writing no record and retrying nothing", async () => {
    const h = harness({ answers: { "7": pull(), verdict: { error: "GitHub refused the merge: the pull request is not mergeable (HTTP 405)" } } })
    await h.command("pr 7")
    const key = h.pullKeys()[0]!
    h.gateAnswers.push(true)
    const result = await h.tool({ number: 7, action: "merge", delivery: "verbatim" })
    assert.match(result, /The verdict was not sent/)
    assert.match(result, /HTTP 405/)
    assert.match(result, /not retried/)
    assert.equal(h.verdictCalls().length, 1)
    assert.equal(h.stored(key).verdict, undefined)
  })

  it("sends the human's text unchanged when verbatim is chosen", async () => {
    const h = harness({ answers: { "7": pull() } })
    await h.command("pr 7")
    const text = "Line one\nwith `backticks` and  two spaces"
    await h.tool({ number: 7, action: "comment", text, delivery: "verbatim" })
    assert.equal(h.verdictCalls()[0]?.text, text)
  })

  it("shows a refined text and sends nothing until its own confirmation", async () => {
    const h = harness({ answers: { "7": pull() } })
    await h.command("pr 7")
    const key = h.pullKeys()[0]!
    h.script(() => "A clearer text.")
    const refined = await h.tool({ number: 7, action: "comment", text: "My own words", delivery: "refine" })
    assert.match(refined, /Refined text/)
    assert.match(refined, /A clearer text\./)
    assert.match(refined, /Nothing has been sent/)
    assert.deepEqual(h.verdictCalls(), [])
    assert.equal(h.stored(key).verdict, undefined)

    // Keeping the original publishes it verbatim.
    await h.tool({ number: 7, action: "comment", text: "My own words", delivery: "verbatim" })
    assert.equal(h.verdictCalls()[0]?.text, "My own words")
  })

  it("publishes the refined text only after its own confirmation, sending the human's text to the model", async () => {
    const h = harness({ answers: { "7": pull() } })
    await h.command("pr 7")
    const key = h.pullKeys()[0]!
    h.script(() => "A clearer text.")
    await h.tool({ number: 7, action: "comment", text: "My own words", delivery: "refine" })
    assert.ok(h.generated[0]?.includes(refinePrompt("My own words")), "the refinement is the human's own text")
    assert.deepEqual(h.verdictCalls(), [], "the refinement alone sends nothing")

    // Publishing the refined text: one confirmation naming it, one call carrying it, no second refinement.
    h.gateAnswers.push(true)
    const published = await h.tool({ number: 7, action: "comment", text: "A clearer text.", delivery: "verbatim" })
    assert.match(published, /Verdict sent/)
    assert.equal(h.gates.length, 1)
    assert.match(h.gates[0]!.summary, /A clearer text\./)
    assert.equal(h.verdictCalls().length, 1)
    assert.equal(h.verdictCalls()[0]?.text, "A clearer text.")
    assert.equal(h.generated.length, 1, "publishing the refined text refines nothing")
    const verdict = h.stored(key).verdict
    assert.equal(verdict?.action, "comment")
    assert.equal(verdict?.headSha, head)
  })

  it("sends nothing when the human cancels after seeing the refined text", async () => {
    const h = harness({ answers: { "7": pull() } })
    await h.command("pr 7")
    const key = h.pullKeys()[0]!
    const before = JSON.stringify(h.stored(key))
    h.script(() => "A clearer text.")
    await h.tool({ number: 7, action: "comment", text: "My own words", delivery: "refine" })
    // Cancelling is the human answering nothing: no confirmation is asked and no verdict goes out.
    assert.deepEqual(h.gates, [])
    assert.deepEqual(h.verdictCalls(), [])
    assert.equal(JSON.stringify(h.stored(key)), before)
  })

  it("reports a failed refinement and offers the original text again, making no forge call", async () => {
    const h = harness({ answers: { "7": pull() } })
    await h.command("pr 7")
    h.script(() => { throw new Error("the model is unreachable") })
    const result = await h.tool({ number: 7, action: "comment", text: "My own words", delivery: "refine" })
    assert.match(result, /refinement failed: the model is unreachable/)
    assert.match(result, /offer the original text verbatim/)
    assert.deepEqual(h.verdictCalls(), [])
    assert.deepEqual(h.gates, [], "no confirmation is asked for a refinement that failed")
  })

  it("asks for the text only where the action takes one, and never for merge or close", async () => {
    const h = harness({ answers: { "7": pull() } })
    await h.command("pr 7")
    const missing = await h.tool({ number: 7, action: "comment", delivery: "verbatim" })
    assert.match(missing, /comment needs the human's text/)
    const extra = await h.tool({ number: 7, action: "close", text: "one more thing", delivery: "verbatim" })
    assert.match(extra, /close takes no text/)
    assert.deepEqual(h.verdictCalls(), [])
    assert.deepEqual(h.gates, [])

    // Approve accepts no text at all.
    await h.tool({ number: 7, action: "approve", delivery: "verbatim" })
    assert.equal(h.verdictCalls()[0]?.text, undefined)
  })

  it("does not touch a pull request that was never read", async () => {
    const h = harness({ answers: { "7": pull() } })
    const result = await h.tool({ number: 7, action: "approve", delivery: "verbatim" })
    assert.match(result, /has not been read in this project/)
    assert.deepEqual(h.verdictCalls(), [])
  })
})

describe("dev_rover_pr", { concurrency: true }, () => {
  it("refuses an unknown pull request with one actionable line and writes nothing", async () => {
    // The forge answers for #9, so the missing-record refusal is the only thing between the read and
    // `savePull`: without it the tool attempts that write instead of stopping with the line below.
    const h = harness({ answers: { "7": pull(), "9": pull({ number: 9 }) } })
    const reply = await h.tool({ number: 9, head })
    assert.match(reply, /no record[\s\S]*\/dev-rover pr 9/)
    assert.deepEqual(h.pullKeys(), [])
  })

  it("refuses a head that is not the live head, leaving a stored record byte for byte as it was", async () => {
    const h = harness({ answers: { "7": pull() } })
    await h.command("pr 7")
    const key = h.pullKeys()[0]!
    const before = JSON.stringify(h.stored(key))
    h.answer({
      "7": pull({
        headSha: "b".repeat(40),
        commits: [{ sha: "b".repeat(40), subject: "Rework the export", author: "octocat" }],
      }),
    })
    const reply = await h.tool({ number: 7, head })
    assert.match(reply, /moved to `bbbbbbb`[\s\S]*Nothing was recorded/)
    assert.equal(JSON.stringify(h.stored(key)), before)
  })

  it("accepts a seven-character prefix of the live head and stores the full sha", async () => {
    const h = harness({ answers: { "7": pull() } })
    await h.command("pr 7")
    const reply = await h.tool({ number: 7, head: head.slice(0, 7) })
    assert.match(reply, /Recorded the explanation of pull request #7 at `aaaaaaa`[\s\S]*Nothing has been written to the forge/)
    assert.equal(h.stored(h.pullKeys()[0]!).lastExplainedHead, head)
  })

  it("accepts a longer, mixed-case prefix of the live head and stores the full sha", async () => {
    const h = harness({ answers: { "7": pull() } })
    await h.command("pr 7")
    const reply = await h.tool({ number: 7, head: "AAAAAAAAAAAA" })
    assert.match(reply, /Recorded the explanation of pull request #7 at `aaaaaaa`/)
    assert.equal(h.stored(h.pullKeys()[0]!).lastExplainedHead, head)
  })

  it("refuses a head shorter than seven characters, naming the live head and leaving the record byte-identical", async () => {
    const h = harness({ answers: { "7": pull() } })
    await h.command("pr 7")
    const key = h.pullKeys()[0]!
    const before = JSON.stringify(h.stored(key))
    const reply = await h.tool({ number: 7, head: "aaaaaa" })
    assert.match(reply, /is at `aaaaaaa`[\s\S]*at least 7 characters[\s\S]*Nothing was recorded/)
    assert.doesNotMatch(reply, /\n/, "the refusal is one line")
    assert.equal(JSON.stringify(h.stored(key)), before)
  })

  it("refuses in one line a value that is not a prefix of the live head, naming the value and the live head, leaving the record byte-identical", async () => {
    const h = harness({ answers: { "7": pull() } })
    await h.command("pr 7")
    const key = h.pullKeys()[0]!
    const before = JSON.stringify(h.stored(key))
    const reply = await h.tool({ number: 7, head: "bbbbbbb" })
    assert.match(reply, /is at `aaaaaaa`/)
    assert.match(reply, /`bbbbbbb` is not a prefix of it/)
    assert.match(reply, /Nothing was recorded/)
    assert.doesNotMatch(reply, /\n/, "the refusal is one line")
    assert.equal(JSON.stringify(h.stored(key)), before)
  })

  it("refuses an action outside the four, leaving a stored record byte for byte as it was", async () => {
    const h = harness({ answers: { "7": pull() } })
    await h.command("pr 7")
    const key = h.pullKeys()[0]!
    const before = JSON.stringify(h.stored(key))
    const reply = await h.tool({ number: 7, head, action: "merge" })
    assert.match(reply, /one of comment, review, accept, reject/)
    assert.equal(JSON.stringify(h.stored(key)), before)
  })

  it("records the explained head without an action", async () => {
    const h = harness({ answers: { "7": pull() } })
    await h.command("pr 7")
    const reply = await h.tool({ number: 7, head })
    assert.match(reply, /Recorded the explanation[\s\S]*Nothing has been written to the forge/)
    const record = h.stored(h.pullKeys()[0]!)
    assert.equal(record.lastExplainedHead, head)
    assert.equal(record.nextAction, undefined)
    assert.equal(record.chosenAt, undefined)
  })

  it("records \"Go on with the reviewers\" as review, never accept, with or without the head", async () => {
    for (const withHead of [false, true]) {
      const h = harness({ answers: { "7": pull() }, config: { forge: { adapter: "script", options: { module: "./fake-forge.mjs" } }, run: { reviewers: [] } } })
      await h.command("pr 7")
      await h.tool({ number: 7, head })
      const reply = await h.tool({ number: 7, ...(withHead ? { head } : {}), action: "Go on with the reviewers" })
      assert.equal(reply, 'Recorded `review` ("Go on with the reviewers") for pull request #7 at `aaaaaaa`: the reviewers read this head now, in the same turn. Nothing has been written to the forge.\n\nNo reviewers are selected in `run.reviewers`: nothing was reviewed.')
      const record = h.stored(h.pullKeys()[0]!)
      assert.equal(record.nextAction, "review")
      assert.notEqual(record.nextAction, "accept")
    }
  })

  it("records \"Accept\" as accept, never review, with or without the head", async () => {
    for (const withHead of [false, true]) {
      const h = harness({ answers: { "7": pull() } })
      await h.command("pr 7")
      await h.tool({ number: 7, head })
      const reply = await h.tool({ number: 7, ...(withHead ? { head } : {}), action: "Accept" })
      assert.equal(reply, 'Recorded `accept` ("Accept") for pull request #7 at `aaaaaaa`: `/dev-rover pr 7 decide` asks the verdict. Nothing has been written to the forge.')
      assert.equal(h.stored(h.pullKeys()[0]!).nextAction, "accept")
    }
  })

  it("resolves case and whitespace variants of labels and keys, never collapsing review into accept", async () => {
    const h = harness({ answers: { "7": pull() } })
    await h.command("pr 7")
    await h.tool({ number: 7, head })
    const key = h.pullKeys()[0]!
    const cases: Array<[string, "comment" | "review" | "accept" | "reject"]> = [
      ["  go on with the reviewers  ", "review"],
      ["GO ON WITH THE REVIEWERS", "review"],
      ["  Accept\n", "accept"],
      ["  comment ", "comment"],
      ["\tREJECT ", "reject"],
      ["  REVIEW  ", "review"],
    ]
    for (const [action, expected] of cases) {
      const reply = await h.tool({ number: 7, action })
      assert.ok(reply.startsWith(`Recorded \`${expected}\` ("`), `"${action}" recorded ${expected}: ${reply}`)
      assert.equal(h.stored(key).nextAction, expected, `"${action}" recorded ${expected}`)
      assert.equal(h.stored(key).lastExplainedHead, head)
    }
  })

  it("refuses an unknown label in one line naming the four allowed keys and leaves the record byte-identical", async () => {
    const h = harness({ answers: { "7": pull() } })
    await h.command("pr 7")
    await h.tool({ number: 7, head })
    const key = h.pullKeys()[0]!
    const before = JSON.stringify(h.stored(key))
    for (const call of [
      { number: 7, action: "Go on with the reviewer" },
      { number: 7, head, action: "Ship it" },
      { number: 7, action: "  accept review  " },
    ]) {
      const reply = await h.tool(call)
      assert.match(reply, /one of comment, review, accept, reject/)
      assert.doesNotMatch(reply, /\n/, "the refusal is one line")
      assert.equal(JSON.stringify(h.stored(key)), before)
    }
  })

  it("records a chosen action, readable through a second store instance", async () => {
    const h = harness({ answers: { "7": pull() } })
    await h.command("pr 7")
    const reply = await h.tool({ number: 7, head, action: "comment" })
    assert.match(reply, /Recorded `comment`[\s\S]*Nothing has been written to the forge/)
    const record = h.stored(h.pullKeys()[0]!)
    assert.equal(record.nextAction, "comment")
    assert.ok(!Number.isNaN(Date.parse(record.chosenAt!)), "chosenAt is an ISO timestamp")
    const second = new PluginStore(h.disk, h.projectKey())
    const loaded = await second.loadPull("acme/app", 7)
    assert.equal(loaded?.nextAction, "comment")
    assert.equal(loaded?.chosenAt, record.chosenAt)
  })

  it("records a choice made with no head after the turn, resolving it from the record, for all four actions", async () => {
    // The answer arrives once the explanation turn has ended, so the brief and its full head are gone
    // from the session: the tool resolves the head from the record the turn wrote.
    const h = harness({ answers: { "7": pull() }, config: { forge: { adapter: "script", options: { module: "./fake-forge.mjs" } }, run: { reviewers: [] } } })
    await h.command("pr 7")
    await h.tool({ number: 7, head })
    const key = h.pullKeys()[0]!
    for (const action of ["comment", "review", "accept", "reject"] as const) {
      const reply = await h.tool({ number: 7, action })
      assert.match(reply, new RegExp(`Recorded \`${action}\`[\\s\\S]*Nothing has been written to the forge`))
      const record = h.stored(key)
      assert.equal(record.nextAction, action)
      assert.equal(record.lastExplainedHead, head)
      assert.ok(!Number.isNaN(Date.parse(record.chosenAt!)), "chosenAt is an ISO timestamp")
    }
  })

  it("refuses a head-less choice when no explanation has been recorded, leaving the record as it was", async () => {
    const h = harness({ answers: { "7": pull() } })
    await h.command("pr 7")
    const key = h.pullKeys()[0]!
    const before = JSON.stringify(h.stored(key))
    const reply = await h.tool({ number: 7, action: "accept" })
    assert.match(reply, /has not been explained[\s\S]*\/dev-rover pr 7[\s\S]*Nothing was recorded/)
    assert.equal(JSON.stringify(h.stored(key)), before)
  })

  it("refuses a head-less choice after the head moved, leaving the record as it was", async () => {
    const h = harness({ answers: { "7": pull() } })
    await h.command("pr 7")
    await h.tool({ number: 7, head })
    const key = h.pullKeys()[0]!
    const before = JSON.stringify(h.stored(key))
    h.answer({ "7": pull({ headSha: "b".repeat(40) }) })
    const reply = await h.tool({ number: 7, action: "review" })
    assert.match(reply, /moved to `bbbbbbb`[\s\S]*Nothing was recorded/)
    assert.equal(JSON.stringify(h.stored(key)), before)
  })

  it("states what each choice triggers and that nothing was written to the forge", async () => {
    const h = harness({ answers: { "7": pull() }, config: { forge: { adapter: "script", options: { module: "./fake-forge.mjs" } }, run: { reviewers: [] } } })
    await h.command("pr 7")
    await h.tool({ number: 7, head })
    const expected: Record<string, RegExp> = {
      comment: /posting a comment is not wired to an invocation yet/,
      review: /reviewers read this head now, in the same turn/,
      accept: /`\/dev-rover pr 7 decide` asks the verdict/,
      reject: /`\/dev-rover pr 7 decide` asks the verdict/,
    }
    const labels: Record<string, string> = {
      comment: "Comment",
      review: "Go on with the reviewers",
      accept: "Accept",
      reject: "Reject",
    }
    for (const [action, trigger] of Object.entries(expected)) {
      const reply = await h.tool({ number: 7, action })
      assert.match(reply, new RegExp(`Recorded \`${action}\` \\("${labels[action]}"\\)`))
      assert.match(reply, trigger)
      assert.match(reply, /Nothing has been written to the forge\./)
      if (action === "review") {
        assert.match(reply, /No reviewers are selected in `run\.reviewers`: nothing was reviewed\./)
        assert.doesNotMatch(reply, /next time this pull request is read|next `\/dev-rover pr 7`/)
      }
    }
  })

  it("replaces an earlier action with the later choice", async () => {
    const h = harness({ answers: { "7": pull() } })
    await h.command("pr 7")
    await h.tool({ number: 7, head, action: "comment" })
    await h.tool({ number: 7, head, action: "accept" })
    assert.equal(h.stored(h.pullKeys()[0]!).nextAction, "accept")
  })
})

describe("dev_rover_pr in a multi-repository project", { concurrency: true }, () => {
  const checkoutPull = (repo: string) => pull({ url: `https://github.com/acme/${repo}/pull/7`, headRepo: `acme/${repo}` })

  it("records the explanation and the chosen action on the resolved checkout's record", async () => {
    const h = hubHarness({ answers: { "7": checkoutPull("other") } })
    await h.command("pr https://github.com/acme/other/pull/7")

    assert.match(await h.tool({ number: 7, head }), /Recorded the explanation/)
    const key = h.pullKeys()[0]!
    assert.match(key, /\/prs\/acme\/other\/7$/)
    assert.equal(h.stored(key).lastExplainedHead, head)

    assert.match(await h.tool({ number: 7, action: "accept" }), /Recorded `accept`/)
    assert.equal(h.stored(key).nextAction, "accept")
  })

  it("refuses a number no checkout stored, naming the command that writes the record", async () => {
    const h = hubHarness({ answers: { "8": pull({ number: 8, url: "https://github.com/acme/other/pull/8", headRepo: "acme/other" }) } })

    const reply = await h.tool({ number: 8, head })

    assert.match(reply, /no record[\s\S]*\/dev-rover pr 8/)
    assert.deepEqual(h.pullKeys(), [])
  })

  it("refuses a number stored in two checkouts, naming both and writing nothing", async () => {
    const h = hubHarness({
      checkouts: [
        { folder: "checkouts/one", origin: "https://github.com/acme/other.git" },
        { folder: "checkouts/two", origin: "https://github.com/acme/other2.git" },
      ],
      answers: { "7": checkoutPull("other") },
    })
    await h.command("pr https://github.com/acme/other/pull/7")
    h.answer({ "7": checkoutPull("other2") })
    await h.command("pr https://github.com/acme/other2/pull/7")
    const before = h.pullKeys().map((key) => JSON.stringify(h.stored(key)))
    assert.equal(before.length, 2, "each read wrote its own record")

    const reply = await h.tool({ number: 7, head })

    assert.match(reply, /stored for 2 repositories/)
    assert.match(reply, /acme\/other/)
    assert.match(reply, /acme\/other2/)
    assert.match(reply, /Nothing was recorded/)
    assert.deepEqual(h.pullKeys().map((key) => JSON.stringify(h.stored(key))), before)
  })

  it("keeps two repositories apart when their origins differ only by a separator", async () => {
    // `acme/foo.bar` and `acme-foo/bar` are different repositories: folding separators would drop one
    // candidate and answer "no record" for a number that is stored.
    const h = hubHarness({
      checkouts: [
        { folder: "checkouts/one", origin: "https://github.com/acme/foo.bar.git" },
        { folder: "checkouts/two", origin: "https://github.com/acme-foo/bar.git" },
      ],
      answers: { "7": pull({ url: "https://github.com/acme/foo.bar/pull/7", headRepo: "acme/foo.bar" }) },
    })
    await h.command("pr https://github.com/acme/foo.bar/pull/7")
    h.answer({ "7": pull({ url: "https://github.com/acme-foo/bar/pull/7", headRepo: "acme-foo/bar" }) })
    await h.command("pr https://github.com/acme-foo/bar/pull/7")
    assert.equal(h.pullKeys().length, 2, "each read wrote its own record")

    const reply = await h.tool({ number: 7, head })

    assert.match(reply, /stored for 2 repositories/)
    assert.match(reply, /acme\/foo\.bar/)
    assert.match(reply, /acme-foo\/bar/)
  })
})

describe("/dev-rover pr on Bitbucket Cloud", { concurrency: true }, () => {
  const sha = "a".repeat(40)
  const url = "https://bitbucket.org/acme/app/pull-requests/7"
  const mcp = {
    get_pull_request: {
      id: 7,
      title: "Export invoices as CSV",
      description: "Users need a CSV export of the invoice list.",
      state: "OPEN",
      draft: false,
      author: { nickname: "octocat", display_name: "Octo Cat" },
      source: { branch: { name: "46-export" }, commit: { hash: sha }, repository: { full_name: "acme/app" } },
      destination: { branch: { name: "main" }, commit: { hash: "b".repeat(40) }, repository: { full_name: "acme/app" } },
      links: { html: { href: url } },
      merge_commit: null,
    },
    get_pull_request_commits: { values: [{ hash: sha, message: "Add the button", author: { raw: "Octo Cat <octo@acme.test>" } }], size: 1 },
    get_pull_request_diffstat: {
      values: [{ status: "modified", old: { path: "src/export.ts" }, new: { path: "src/export.ts" }, lines_added: 1, lines_removed: 0 }],
      size: 1,
    },
    get_pull_request_diff: { diff: ["diff --git a/src/export.ts b/src/export.ts", "--- a/src/export.ts", "+++ b/src/export.ts", "@@ -1 +1,2 @@", " line one", "+export const x = 1", ""].join("\n") },
    get_pull_request_comments: { values: [], size: 0 },
    approve_pull_request: { id: 51, links: { html: { href: `${url}#approved` } } },
    merge_pull_request: () => { throw new Error("pull request is not mergeable: conflicts") },
  }

  /**
   * The real `OperationForge` over a recorded Bitbucket MCP server: the failure reaches the model
   * through the plugin's own path, not through a fake forge that could never answer with a partial.
   */
  it("prints the approval that outlived a failed merge, and keeps it in the record", async () => {
    const h = harness({
      origin: "https://bitbucket.org/acme/app.git",
      config: { forge: { adapter: "bitbucket-community", options: { server: "bitbucket" } } },
      mcp,
    })
    await h.command("pr 7 decide")
    const key = h.pullKeys()[0]!
    const report = h.replies[0]!.report
    assert.match(report, /^\*\*Pull request #7\*\* — https:\/\/bitbucket\.org\/acme\/app\/pull-requests\/7$/m)
    assert.match(report, /^- \*\*Title\*\* Export invoices as CSV$/m)
    assert.match(report, /^\*\*Commits\*\* \(1\)$/m)
    assert.match(report, /^\*\*Stage\*\* identified · \*\*Next\*\* explained$/m)
    assert.match(report, /^\*\*Verdict\*\* approve · request changes · comment · merge · close$/m)
    assert.equal(h.stored(key).url, url)
    h.gateAnswers.push(true)

    const result = await h.tool({ number: 7, action: "merge", delivery: "verbatim" })

    assert.match(result, /The verdict was not sent/)
    assert.match(result, /The approval stands and stays recorded/)
    assert.match(result, /The record keeps the approve on `aaaaaaa`/)
    assert.match(result, /`\/dev-rover pr 7 decide`/)
    assert.doesNotMatch(result, /Nothing was recorded/, "the record holds the approval, so claiming otherwise would be false")

    const verdict = h.stored(key).verdict
    assert.equal(verdict?.action, "approve")
    assert.equal(verdict?.headSha, sha)
    assert.equal(verdict?.url, `${url}#approved`)
  })
})

describe("/dev-rover pr step actions", { concurrency: true }, () => {
  const parseBrief = (value: string): Record<string, unknown> => {
    const fence = /```json\n([\s\S]*?)\n```/.exec(value.slice(value.indexOf("## Brief")))
    assert.ok(fence, value)
    return JSON.parse(fence[1]!) as Record<string, unknown>
  }

  it("starts the restricted action turn after the explanation is recorded, with only actions and state", async () => {
    const h = harness({ answers: { "7": pull() } })
    await h.command("pr 7")
    assert.equal(h.actionTurns().length, 0, "the explanation turn itself is not an action turn")

    await h.tool({ number: 7, head })

    assert.equal(h.actionTurns().length, 1)
    assert.equal(h.actionTurns()[0]!.metadata?.[PR_ACTIONS_KEY], true)
    const entry = h.actionEntry()!
    const brief = parseBrief(entry)
    assert.equal(brief.step, "explain")
    assert.deepEqual(brief.pull, { number: 7, headSha: head, state: "open" })
    assert.deepEqual(brief.actions, offered)
    assert.doesNotMatch(entry, /Export invoices as CSV|Adds an export endpoint|@@ -1 \+1 @@/)
  })

  it("starts no action turn when the explanation is recorded on a closed or merged pull request", async () => {
    for (const state of [{ state: "closed" as const }, { state: "closed" as const, merged: true }]) {
      const h = harness({ answers: { "7": pull(state) } })
      await h.command("pr 7")
      await h.tool({ number: 7, head })
      assert.equal(h.actionTurns().length, 0)
    }
  })

  it("redo-explain starts a full explanation of the live head even when it was already explained, writing nothing", async () => {
    const h = harness({ answers: { "7": pull() } })
    await h.command("pr 7")
    await h.tool({ number: 7, head })
    const before = JSON.stringify(h.stored(h.pullKeys()[0]!))
    const gates = h.gates.length

    const reply = await h.tool({ number: 7, action: "Redo the explanation" })

    assert.match(reply, /Redoing the explanation/)
    assert.equal(h.prompts.at(-1)?.metadata?.[PR_EXPLAIN_KEY], true)
    const brief = parseBrief(h.entries.filter((entry) => entry.key === PR_EXPLAIN_KEY).at(-1)!.value)
    assert.equal(brief.mode, "explain")
    assert.equal(brief.previousHead, head)
    assert.equal(brief.changedSince, undefined)
    assert.equal((brief.files as unknown[]).length, 1)
    assert.equal((brief.commits as unknown[]).length, 2)
    assert.deepEqual(brief.actions, offered)
    assert.equal(JSON.stringify(h.stored(h.pullKeys()[0]!)), before, "the redo writes nothing")
    assert.equal(h.gates.length, gates)
    assert.deepEqual(h.verdictCalls(), [])
  })

  it("redo-explain re-explains a moved live head with the changedSince line once it was read", async () => {
    const h = harness({ answers: { "7": pull() } })
    await h.command("pr 7")
    await h.tool({ number: 7, head })
    const moved = "b".repeat(40)
    h.answer({
      "7": pull({
        headSha: moved,
        commits: [
          { sha: "1".repeat(40), subject: "Add the export endpoint", author: "octocat" },
          { sha: head, subject: "Add the button", author: "octocat" },
          { sha: moved, subject: "Rework the export", author: "octocat" },
        ],
      }),
    })
    await h.command("pr 7")

    const reply = await h.tool({ number: 7, action: "redo-explain" })

    assert.match(reply, /Redoing the explanation/)
    const brief = parseBrief(h.entries.filter((entry) => entry.key === PR_EXPLAIN_KEY).at(-1)!.value)
    assert.equal(brief.mode, "explain")
    assert.equal((brief.pull as { headSha: string }).headSha, moved)
    assert.match(String(brief.changedSince), /1 new commit/)
  })

  it("redo-explain refuses an unread moved head with the existing moved-head line and writes nothing", async () => {
    const h = harness({ answers: { "7": pull() } })
    await h.command("pr 7")
    await h.tool({ number: 7, head })
    const key = h.pullKeys()[0]!
    const before = JSON.stringify(h.stored(key))
    h.answer({ "7": pull({ headSha: "b".repeat(40) }) })

    const reply = await h.tool({ number: 7, action: "redo-explain" })

    assert.match(reply, /moved to `bbbbbbb`[\s\S]*Nothing was recorded/)
    assert.equal(JSON.stringify(h.stored(key)), before)
  })

  it("refuses a redo action on a moved recorded head and writes nothing", async () => {
    const h = harness({ answers: { "7": pull() } })
    await h.command("pr 7")
    await h.tool({ number: 7, head })
    const key = h.pullKeys()[0]!
    const before = JSON.stringify(h.stored(key))
    h.answer({ "7": pull({ headSha: "b".repeat(40) }) })

    const reply = await h.tool({ number: 7, action: "Redo the review" })

    assert.match(reply, /moved to `bbbbbbb`[\s\S]*Nothing was recorded/)
    assert.equal(JSON.stringify(h.stored(key)), before)
  })

  it("starts the decide action turn after a verdict is sent and none after a refused verdict", async () => {
    const h = harness({ answers: { "7": pull() } })
    await h.command("pr 7")
    await h.tool({ number: 7, action: "approve", delivery: "verbatim" })

    assert.equal(h.actionTurns().length, 1)
    const brief = parseBrief(h.actionEntry()!)
    assert.equal(brief.step, "decide")
    assert.deepEqual(brief.actions, [{ key: "redo-decide", label: "Redo the decision" }])
    assert.doesNotMatch(h.actionEntry()!, /Export invoices as CSV/)

    const refused = harness({ answers: { "7": pull() } })
    await refused.command("pr 7")
    refused.gateAnswers.push(false)
    await refused.tool({ number: 7, action: "approve", delivery: "verbatim" })
    assert.equal(refused.actionTurns().length, 0, "a refused verdict starts no action turn")
  })

  it("opens the native verdict questions from a Decide action on the live head", async () => {
    const h = harness({ answers: { "7": pull() } })
    await h.command("pr 7")
    const reply = await h.tool({ number: 7, action: "Decide" })

    assert.match(reply, /\*\*Verdict\*\* approve/)
    assert.equal(h.decisions.length, 1)
    assert.equal(h.decisions[0]!.number, 7)
    assert.equal(h.decisions[0]!.headSha, head)
  })
})
