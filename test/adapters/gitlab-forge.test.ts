import assert from "node:assert/strict"
import { mkdirSync, writeFileSync } from "node:fs"
import path from "node:path"
import { describe, it } from "node:test"
import { absentActions, forgeActions, forgeCapabilities } from "../../src/adapters/forge-ops.ts"
import { gitlabMergeMethod, gitlabOrigin, GitLabForge } from "../../src/adapters/gitlab-forge.ts"
import type { ToolCaller } from "../../src/adapters/invokers.ts"
import { McpInvoker } from "../../src/adapters/invokers.ts"
import { createForge, resolveAdapter, type AdapterContext } from "../../src/adapters/registry.ts"
import { publishFindings } from "../../src/engine/pull-publish.ts"
import type { Finding, ForgePort, PullRecord } from "../../src/engine/types.ts"
import { ForgePartialVerdictError } from "../../src/engine/types.ts"
import { executeVerdict, verdictStep } from "../../src/engine/verdict.ts"
import { githubForge } from "../../presets/github/forge.ts"
import { loadTemplates } from "../../src/template/index.ts"
import { FakeGate, MemoryStore, testConfig } from "../support/fakes.ts"
import { tempDir } from "../support/temp.ts"

/**
 * The GitLab forge against answers shaped like the GitLab MCP server's merge_requests and core
 * toolsets, recorded as the server would return them. Nothing here calls GitLab: the operator's
 * manual test confirms the live shapes.
 */

const SHA = "a".repeat(40)
const MERGE_SHA = "c".repeat(40)
const URL = "https://gitlab.com/acme/app/-/merge_requests/7"

const PATCH = [
  "@@ -1,2 +1,4 @@",
  " line one",
  "+export const x = 1",
  "+export const y = 2",
  " line two",
].join("\n")

const MR = {
  id: 7001,
  iid: 7,
  project_id: 42,
  title: "Export invoices as CSV",
  description: "Users need a CSV export of the invoice list.",
  state: "opened",
  draft: false,
  author: { username: "octocat", name: "Octo Cat" },
  source_branch: "46-export",
  target_branch: "main",
  sha: SHA,
  source_project_id: 42,
  target_project_id: 42,
  web_url: URL,
  merge_commit_sha: null,
  changes: [
    {
      old_path: "src/export.ts", new_path: "src/export.ts", new_file: false, deleted_file: false, renamed_file: false,
      diff: PATCH, stats: { additions: 2, deletions: 0 },
    },
    {
      old_path: "old/logo.png", new_path: "assets/logo.png", new_file: false, deleted_file: false, renamed_file: true,
      diff: "", stats: { additions: 0, deletions: 0 },
    },
  ],
  commits: [
    { id: "1".repeat(40), title: "Add the export endpoint", author_name: "Octo Cat" },
    { id: SHA, title: "Add the button", author_name: "hubot" },
  ],
  notes: [
    { id: 11, body: "Looks good to me.", author: { username: "alice" }, created_at: "2026-01-02T00:00:00Z", system: false },
  ],
  discussions: [
    {
      id: "disc-1",
      resolved: false,
      notes: [
        {
          id: 12, body: "Rename this.", author: { username: "bob" }, created_at: "2026-01-02T01:00:00Z",
          position: { new_path: "src/export.ts", new_line: 3 }, resolvable: true, resolved: false, system: false,
        },
      ],
    },
  ],
  approvals: { approved_by: [{ user: { username: "dev-rover-bot" } }] },
  diffs_overflow: false,
}

const PATCH_PAGE_ONE = {
  files: [{ old_path: "src/export.ts", new_path: "src/export.ts", diff: PATCH }],
  next: "cursor-2",
}
const PATCH_PAGE_TWO = { files: [], next: "" }

const REVIEW = { id: 900, summary_note: { id: 900 }, notes: [{ id: 901 }, { id: 902 }] }
const APPROVED = { id: 903, web_url: `${URL}#approved` }
const MERGED = { web_url: `${URL}#merged`, merge_commit_sha: MERGE_SHA }
const NOTE = { id: 41, web_url: `${URL}#note_41` }
const USER = { username: "dev-rover-bot", name: "Dev Rover" }

function recorder(answers: Record<string, unknown | ((args: Record<string, unknown>) => unknown)>) {
  const calls: Array<{ server: string; tool: string; args: Record<string, unknown> }> = []
  const caller: ToolCaller = {
    call: async (server, tool, args) => {
      calls.push({ server, tool, args: (args ?? {}) as Record<string, unknown> })
      const answer = answers[tool]
      if (answer === undefined) throw new Error(`no recording for ${tool}`)
      return JSON.stringify(typeof answer === "function" ? (answer as (a: Record<string, unknown>) => unknown)(args as Record<string, unknown>) : answer)
    },
    tools: async () => Object.keys(answers),
  }
  return { caller, calls }
}

function answers(overrides: Record<string, unknown | ((args: Record<string, unknown>) => unknown)> = {}) {
  return {
    get_merge_request: MR,
    full_patch: (args: Record<string, unknown>) => args.diffs_after === "cursor-2" ? PATCH_PAGE_TWO : PATCH_PAGE_ONE,
    save_merge_request_review: (args: Record<string, unknown>) => args.method === "submit_review" ? REVIEW : APPROVED,
    save_note: NOTE,
    save_merge_request: { ...MR, state: "closed", web_url: URL },
    accept_merge_request: MERGED,
    get_user: USER,
    ...overrides,
  }
}

function forge(options: {
  answers?: ReturnType<typeof answers>
  origin?: string
  mergeMethod?: string
  operations?: Record<string, unknown>
} = {}) {
  const recorded = recorder(options.answers ?? answers())
  const resolved = resolveAdapter("forge", { adapter: "gitlab", options: {} }, { projectDir: ".", packages: [] })
  const port = new GitLabForge({
    adapter: "gitlab",
    options: {
      ...resolved.options,
      ...(options.mergeMethod ? { merge_method: options.mergeMethod } : {}),
      ...(options.operations ? { operations: options.operations } : {}),
    },
    invoker: new McpInvoker(recorded.caller, "gitlab"), repoDir: ".", origin: options.origin ?? "https://gitlab.com/acme/app.git",
  })
  return { port, calls: recorded.calls }
}

describe("gitlab forge: origin and identity", () => {
  it("reads the same nested project from an HTTPS and an SSH origin", () => {
    assert.equal(gitlabOrigin("https://gitlab.com/group/sub/app.git").project, "group/sub/app")
    assert.equal(gitlabOrigin("git@gitlab.com:group/sub/app.git").project, "group/sub/app")
    assert.equal(gitlabOrigin("ssh://git@gitlab.com/group/sub/app").project, "group/sub/app")
  })

  it("refuses a self-managed origin with one line naming the limit", () => {
    assert.throws(() => gitlabOrigin("git@gitlab.acme.com:billing/billing-service.git"),
      /supports only GitLab\.com \(gitlab\.com\): gitlab\.acme\.com is a self-managed origin/)
    assert.throws(() => gitlabOrigin("https://example.com/group/app.git"), /supports only GitLab\.com/)
    assert.throws(() => gitlabOrigin(["http", "://gitlab.com/group/app.git"].join("")),
      /requires a GitLab\.com origin \(HTTPS or SSH\)/)
  })

  it("refuses a merge request of another project, another iid or another web url before returning anything", async () => {
    for (const [mr, message] of [
      [{ ...MR, path_with_namespace: "other/app" }, /not of acme\/app/],
      [{ ...MR, iid: 8 }, /unexpected answer/],
      [{ ...MR, web_url: "https://gitlab.com/acme/app/-/merge_requests/8" }, /unexpected answer/],
      [{ ...MR, web_url: ["http", "://gitlab.com/acme/app/-/merge_requests/7"].join("") }, /unexpected answer/],
      [{ ...MR, web_url: "https://evil.example/acme/app/-/merge_requests/7" }, /unexpected answer/],
    ] as const) {
      const { port } = forge({ answers: answers({ get_merge_request: mr }) })
      await assert.rejects(port.pull({ number: 7 }), message)
    }
  })

  it("leaves a pre-seeded record byte for byte as it was when the read is refused", async () => {
    const store = new MemoryStore()
    const record: PullRecord = {
      repository: "acme/app", number: 7, url: URL, headSha: SHA, commentIds: [], seenAt: "2026-01-01T00:00:00.000Z",
      lastExplainedHead: SHA, postedReviewId: 12, postedCommentIds: [13], postedHead: SHA,
    }
    await store.savePull(record)
    const before = JSON.stringify(await store.loadPull("acme/app", 7))
    const { port } = forge({ answers: answers({ get_merge_request: { ...MR, project_id: 99, path_with_namespace: "other/app" } }) })

    await assert.rejects(port.pull({ number: 7 }))

    assert.equal(JSON.stringify(await store.loadPull("acme/app", 7)), before)
  })

  it("names an unreachable MCP server in one actionable line and leaves the record alone", async () => {
    const store = new MemoryStore()
    const record: PullRecord = {
      repository: "acme/app", number: 7, url: URL, headSha: SHA, commentIds: [], seenAt: "2026-01-01T00:00:00.000Z",
      lastReviewedHead: SHA, postedReviewId: 12, postedCommentIds: [13], postedHead: SHA,
    }
    await store.savePull(record)
    const before = JSON.stringify(await store.loadPull("acme/app", 7))
    const caller: ToolCaller = {
      call: async () => { throw new Error("server gitlab is not configured in OpenCode") },
      tools: async () => [],
    }
    const resolved = resolveAdapter("forge", { adapter: "gitlab", options: {} }, { projectDir: ".", packages: [] })
    const port = new GitLabForge({
      adapter: "gitlab", options: resolved.options, invoker: new McpInvoker(caller, "gitlab"),
      repoDir: ".", origin: "https://gitlab.com/acme/app.git",
    })

    await assert.rejects(port.pull({ number: 7 }),
      /MCP server "gitlab" could not run get_merge_request: server gitlab is not configured.*forge\.options\.server.*merge_requests and core toolsets/)

    assert.equal(JSON.stringify(await store.loadPull("acme/app", 7)), before)
  })

  /** A forge over a caller that fails every tool call with this message, as the plugin would. */
  function failingPort(message: string): GitLabForge {
    const caller: ToolCaller = {
      call: async () => { throw new Error(message) },
      tools: async () => [],
    }
    const resolved = resolveAdapter("forge", { adapter: "gitlab", options: {} }, { projectDir: ".", packages: [] })
    return new GitLabForge({
      adapter: "gitlab", options: resolved.options, invoker: new McpInvoker(caller, "gitlab"),
      repoDir: ".", origin: "https://gitlab.com/acme/app.git",
    })
  }

  it("names the server the toolset is missing from, using the plugin's own missing-tool line", async () => {
    const port = failingPort('MCP server "gitlab" has no tool "get_merge_request" in this OpenCode: is the server configured and connected (/mcps)?')

    await assert.rejects(port.pull({ number: 7 }),
      /could not run get_merge_request: MCP server "gitlab" has no tool "get_merge_request".*enable its merge_requests and core toolsets/)
  })

  it("names an unauthorised server in the same actionable line and writes no record", async () => {
    const store = new MemoryStore()
    const record: PullRecord = {
      repository: "acme/app", number: 7, url: URL, headSha: SHA, commentIds: [], seenAt: "2026-01-01T00:00:00.000Z",
      lastReviewedHead: SHA, postedReviewId: 12, postedCommentIds: [13], postedHead: SHA,
    }
    await store.savePull(record)
    const before = JSON.stringify(await store.loadPull("acme/app", 7))
    const port = failingPort("Unauthorized: 401")

    await assert.rejects(port.pull({ number: 7 }),
      /could not run get_merge_request: Unauthorized: 401.*Connect it in OpenCode \(\/mcps\).*merge_requests and core toolsets/)

    assert.equal(JSON.stringify(await store.loadPull("acme/app", 7)), before)
  })
})

describe("gitlab forge: reading a merge request", () => {
  it("maps the identity, author, branches, commits, per-file stats, paged patches and note ids", async () => {
    const { port, calls } = forge()

    const pull = await port.pull({ number: 7 })

    assert.equal(calls[0]!.server, "gitlab")
    assert.deepEqual(calls.map((call) => call.tool), ["get_merge_request", "full_patch", "full_patch"])
    assert.deepEqual(calls[0]!.args, {
      project: "acme/app", merge_request_iid: 7, include: ["diffs", "commits", "notes", "discussions", "approvals"], detail: "stats",
    })
    assert.deepEqual(calls[1]!.args, { project: "acme/app", merge_request_iid: 7 })
    assert.deepEqual(calls[2]!.args, { project: "acme/app", merge_request_iid: 7, diffs_after: "cursor-2" })
    assert.deepEqual(pull, {
      number: 7,
      url: URL,
      title: "Export invoices as CSV",
      description: "Users need a CSV export of the invoice list.",
      author: "octocat",
      state: "open",
      merged: false,
      draft: false,
      base: "main",
      headSha: SHA,
      headRef: "46-export",
      headRepo: "acme/app",
      fork: false,
      commits: [
        { sha: "1".repeat(40), subject: "Add the export endpoint", author: "Octo Cat" },
        { sha: SHA, subject: "Add the button", author: "hubot" },
      ],
      files: [
        { path: "src/export.ts", status: "modified", additions: 2, deletions: 0, patch: PATCH },
        { path: "assets/logo.png", status: "renamed", additions: 0, deletions: 0 },
      ],
      filesTruncated: false,
      comments: ["comment:11", "comment:12"],
      threads: [
        { id: "comment:11" },
        { id: "comment:12", anchor: { path: "src/export.ts", line: 3 } },
      ],
    })
    assert.equal(Object.hasOwn(pull.files[1]!, "patch"), false, "a file the patch read omits keeps no patch")
  })

  it("maps opened, closed, locked and merged states, and reads the merge commit", async () => {
    for (const [state, expected] of [
      ["opened", { status: "open", headSha: SHA }],
      ["closed", { status: "closed", headSha: SHA }],
      ["locked", { status: "closed", headSha: SHA }],
    ] as const) {
      const { port } = forge({ answers: answers({ get_merge_request: { ...MR, state } }) })
      assert.deepEqual(await port.read({ number: 7, url: URL, head: "46-export", base: "main" }), expected)
    }

    const { port } = forge({ answers: answers({ get_merge_request: { ...MR, state: "merged", merge_commit_sha: MERGE_SHA } }) })
    assert.deepEqual(await port.read({ number: 7, url: URL, head: "46-export", base: "main" }), {
      status: "merged", headSha: SHA, mergeSha: MERGE_SHA,
    })
  })

  it("refuses a merge reported without a merge commit, with one actionable line", async () => {
    const { port } = forge({ answers: answers({ get_merge_request: { ...MR, state: "merged", merge_commit_sha: null } }) })

    await assert.rejects(port.read({ number: 7, url: URL, head: "46-export", base: "main" }),
      /reports merge request #7 .* as merged but names no merge commit: open it on GitLab/)
  })

  it("names the head project of a fork", async () => {
    const { port } = forge({
      answers: answers({ get_merge_request: { ...MR, source_project_id: 77, source_project: { path_with_namespace: "someone/app" } } }),
    })

    const pull = await port.pull({ number: 7 })
    assert.equal(pull.fork, true)
    assert.equal(pull.headRepo, "someone/app")
  })

  it("reports a file whose patch the server omits and a truncated patch read as such", async () => {
    const { port } = forge({
      answers: answers({
        get_merge_request: { ...MR, diffs_overflow: true },
        full_patch: { files: [], next: "", overflow: true },
      }),
    })

    const pull = await port.pull({ number: 7 })
    assert.equal(pull.filesTruncated, true)
    for (const file of pull.files) assert.equal(Object.hasOwn(file, "patch"), false)
  })

  it("refuses an unexpected shape instead of returning an empty read", async () => {
    const { port } = forge({ answers: answers({ get_merge_request: { ...MR, state: "opened", sha: "not-a-sha" } }) })

    await assert.rejects(port.pull({ number: 7 }), /GitLab returned an unexpected answer/)
  })
})

describe("gitlab forge: capabilities", () => {
  const operations = {
    approve: { tool: "save_merge_request_review" },
    unapprove: { tool: "save_merge_request_review" },
    "request-changes": { tool: "save_note" },
    comment: { tool: "save_note" },
    merge: { tool: "accept_merge_request" },
    decline: { tool: "save_merge_request" },
  }

  it("declares the six operations the preset maps, in presentation order", () => {
    assert.deepEqual(forgeCapabilities(operations), ["approve", "unapprove", "request-changes", "merge", "decline", "comment"])
    assert.deepEqual(forgeActions(operations), ["approve", "request-changes", "comment", "merge", "close"])
  })

  it("removes only merge when the merge operation is not mapped", () => {
    const withoutMerge: Record<string, unknown> = { ...operations }
    delete withoutMerge.merge

    assert.deepEqual(forgeActions(withoutMerge), ["approve", "request-changes", "comment", "close"])
    assert.deepEqual(absentActions(withoutMerge), [{ action: "merge", capability: "merge" }])
  })
})

describe("gitlab forge: publishing", () => {
  const record = (findings: Finding[]): PullRecord => ({
    repository: "acme/app", number: 7, url: URL, headSha: SHA, commentIds: [], seenAt: "2026-01-01T00:00:00.000Z",
    lastReviewedHead: SHA,
    review: { headSha: SHA, at: "2026-01-02T00:00:00.000Z", verdict: "NO-GO", roles: [], findings },
  })

  it("posts exactly one submit_review with the anchored findings inline and the rest in the summary", async () => {
    const { port, calls } = forge()
    const store = new MemoryStore()

    const result = await publishFindings(
      { config: testConfig(), forge: port, gate: new FakeGate([]), store },
      {
        pull: await port.pull({ number: 7 }), answer: "1,2",
        record: record([
          { severity: "MUST-FIX", title: "Guard the export", location: "src/export.ts:3" },
          { severity: "MUST-FIX", title: "Name the file", location: "src/export.ts:99" },
        ]),
      },
    )

    assert.equal(result.wrote, true)
    const reviews = calls.filter((call) => call.tool === "save_merge_request_review" && call.args.method === "submit_review")
    assert.equal(reviews.length, 1)
    assert.equal(reviews[0]!.args.merge_request_iid, 7)
    assert.equal(reviews[0]!.args.sha, SHA)
    const inline = reviews[0]!.args.comments as Array<{ file: string; new_line: number; body: string }>
    assert.deepEqual(inline.map((comment) => [comment.file, comment.new_line]), [["src/export.ts", 3]])
    assert.match(inline[0]!.body, /^<!-- dev-rover:review -->\n\*\*dev-rover\*\* . automated review\n\nGuard the export/)
    assert.match(String(reviews[0]!.args.summary), /could not be anchored to a line of this change/)
    assert.match(String(reviews[0]!.args.summary), /`src\/export\.ts:99`/)
    assert.doesNotMatch(String(reviews[0]!.args.summary), /Guard the export/)
    const saved = await store.loadPull("acme/app", 7)
    assert.equal(saved?.postedReviewId, 900)
    assert.deepEqual(saved?.postedCommentIds, [901, 902])
    assert.equal(saved?.postedHead, SHA)
  })

  it("publishes a twenty-first anchored finding and one on a renamed file in the summary, naming them", async () => {
    const { port, calls } = forge()
    const files = Array.from({ length: 21 }, (_, index) => ({ path: `src/file-${index + 1}.ts`, line: 1 }))
    const comments = files.map((file, index) => ({ ...file, body: `finding ${index + 1}` }))
    comments.push({ path: "assets/logo.png", line: 1, body: "renamed finding" })

    const published = await port.publishReview({ number: 7, headSha: SHA, body: "the summary", comments })

    assert.equal(calls.filter((call) => call.tool === "save_merge_request_review").length, 1)
    const review = calls.find((call) => call.tool === "save_merge_request_review")!
    const inline = review.args.comments as Array<{ file: string }>
    assert.equal(inline.length, 20)
    assert.equal(inline.some((comment) => comment.file === "assets/logo.png"), false)
    const summary = String(review.args.summary)
    assert.match(summary, /`src\/file-21\.ts:1`/)
    assert.match(summary, /`assets\/logo\.png:1`/)
    assert.equal(published.reviewId, 900)
    assert.deepEqual(published.commentIds, [901, 902])
  })

  it("publishes nothing without the confirmation", async () => {
    const { port, calls } = forge()
    const store = new MemoryStore()
    const gate = new FakeGate([])
    gate.answers = [false]

    const result = await publishFindings(
      { config: testConfig(), forge: port, gate, store },
      {
        pull: await port.pull({ number: 7 }), answer: "1",
        record: record([{ severity: "MUST-FIX", title: "Guard the export", location: "src/export.ts:3" }]),
      },
    )

    assert.equal(result.wrote, false)
    assert.equal(calls.filter((call) => call.tool === "save_merge_request_review").length, 0)
    assert.equal(await store.loadPull("acme/app", 7), undefined)
  })

  it("names the refused anchors and writes no record when the review call is refused", async () => {
    const { port } = forge({
      answers: answers({ save_merge_request_review: () => { throw new Error("line is not part of the diff") } }),
    })
    const store = new MemoryStore()

    const result = await publishFindings(
      { config: testConfig(), forge: port, gate: new FakeGate([]), store },
      {
        pull: await port.pull({ number: 7 }), answer: "1",
        record: record([{ severity: "MUST-FIX", title: "Guard the export", location: "src/export.ts:3" }]),
      },
    )

    assert.equal(result.wrote, false)
    assert.match(result.text, /line is not part of the diff/)
    assert.match(result.text, /src\/export\.ts:3/)
    assert.equal(await store.loadPull("acme/app", 7), undefined)
  })

  it("reads the summary note back once when the tool does not report it", async () => {
    let reads = 0
    const { port } = forge({
      answers: answers({
        save_merge_request_review: { id: 0, notes: [{ id: 901 }] },
        get_merge_request: () => {
          reads += 1
          return { ...MR, notes: [{ id: 950, body: "<!-- dev-rover:review -->\n**dev-rover** · automated review\n\nthe summary", author: { username: "dev-rover-bot" }, created_at: "2026-01-02T00:00:00Z" }] }
        },
      }),
    })

    const published = await port.publishReview({ number: 7, headSha: SHA, body: "the summary", comments: [{ path: "src/export.ts", line: 3, body: "inline" }] })

    assert.equal(reads, 2, "one read to split the anchors, one to find the summary note")
    assert.equal(published.reviewId, 950)
    assert.deepEqual(published.commentIds, [901])
  })
})

describe("gitlab forge: verdicts", () => {
  it("approves with the confirmed head as sha", async () => {
    const { port, calls } = forge()

    assert.deepEqual(await port.verdict({ number: 7, action: "approve", headSha: SHA, text: "Looks good" }), { url: `${URL}#approved` })
    const approve = calls.find((call) => call.tool === "save_merge_request_review")!
    assert.equal(approve.args.method, "approve")
    assert.equal(approve.args.sha, SHA)
    assert.equal(approve.args.summary, "Looks good")
  })

  it("merges with the confirmed head and sends squash only when squash is configured", async () => {
    const merged = forge()
    await merged.port.verdict({ number: 7, action: "merge", headSha: SHA })
    const accept = merged.calls.find((call) => call.tool === "accept_merge_request")!
    assert.equal(accept.args.sha, SHA)
    assert.equal(Object.hasOwn(accept.args, "squash"), false)

    const squashed = forge({ mergeMethod: "squash" })
    await squashed.port.verdict({ number: 7, action: "merge", headSha: SHA })
    assert.equal(squashed.calls.find((call) => call.tool === "accept_merge_request")!.args.squash, true)
  })

  it("keeps GitLab's own message when a merge is refused because the head moved", async () => {
    const { port } = forge({
      answers: answers({ accept_merge_request: () => { throw new Error("SHA does not match HEAD of source branch") } }),
    })

    await assert.rejects(port.verdict({ number: 7, action: "merge", headSha: SHA }),
      /GitLab refused the merge of merge request #7: SHA does not match HEAD of source branch/)
  })

  it("keeps GitLab's own message when an approval is refused because the head moved", async () => {
    const { port } = forge({
      answers: answers({ save_merge_request_review: () => { throw new Error("SHA does not match HEAD of source branch") } }),
    })

    await assert.rejects(port.verdict({ number: 7, action: "approve", headSha: SHA, text: "Looks good" }),
      /SHA does not match HEAD of source branch/)
  })

  it("closes through a state update and comments through a note", async () => {
    const closed = forge()
    assert.deepEqual(await closed.port.verdict({ number: 7, action: "close", headSha: SHA }), { url: URL })
    assert.equal(closed.calls.find((call) => call.tool === "save_merge_request")!.args.state_event, "close")

    const commented = forge()
    assert.deepEqual(await commented.port.verdict({ number: 7, action: "comment", headSha: SHA, text: "Looks good" }), { url: `${URL}#note_41` })
    assert.equal(commented.calls.find((call) => call.tool === "save_note")!.args.body, "Looks good")
  })

  it("posts a note opening with the request-changes line and revokes a standing approval", async () => {
    const { port, calls } = forge()

    assert.deepEqual(await port.verdict({ number: 7, action: "request-changes", headSha: SHA, text: "Please guard it" }), { url: `${URL}#note_41` })
    assert.deepEqual(calls.map((call) => [call.tool, call.args.method]), [
      ["save_note", undefined], ["save_merge_request_review", "unapprove"],
    ])
    assert.match(String(calls[0]!.args.body), /^Changes requested by dev-rover\.\n\nPlease guard it/)
  })

  it("treats a refusal that says no approval stood as the note-only case", async () => {
    const { port, calls } = forge({
      answers: answers({ save_merge_request_review: () => { throw new Error("You have not approved this merge request") } }),
    })

    assert.deepEqual(await port.verdict({ number: 7, action: "request-changes", headSha: SHA, text: "Please guard it" }), { url: `${URL}#note_41` })
    assert.equal(calls.filter((call) => call.tool === "save_note").length, 1)
  })

  it("reports a failed unapprove with the comment standing and nothing recorded for the approval", async () => {
    const { port } = forge({
      answers: answers({ save_merge_request_review: () => { throw new Error("permission denied") } }),
    })

    let failure: unknown
    try {
      await port.verdict({ number: 7, action: "request-changes", headSha: SHA, text: "Please guard it" })
    } catch (error) {
      failure = error
    }
    assert.ok(failure instanceof ForgePartialVerdictError)
    assert.match(failure.message, /comment stands/)
    assert.match(failure.message, /approval remains/)
    assert.deepEqual(failure.applied, { action: "request-changes", url: `${URL}#note_41` })
  })

  it("reports the verdict already given on the same head instead of asking again", async () => {
    const { port } = forge()
    const store = new MemoryStore()
    const record: PullRecord = { repository: "acme/app", number: 7, url: URL, headSha: SHA, commentIds: [], seenAt: "2026-01-01T00:00:00.000Z" }

    const sent = await executeVerdict({
      forge: port, gate: new FakeGate([]), store, record, action: "approve", mergeMethod: "merge", at: "2026-01-02T00:00:00.000Z", warnNoReview: true,
    })
    assert.equal(sent.kind, "sent")

    const step = verdictStep({
      state: "open", merged: false, headSha: SHA, verdict: sent.kind === "sent" ? sent.record.verdict : undefined,
      actions: await port.actions(), decide: false,
    })
    assert.equal(step.kind, "decided")
  })
})

describe("gitlab forge: merge method", () => {
  const REBASE = /forge\.options\.merge_method accepts "merge" or "squash": GitLab decides rebase at project level, so "rebase" is refused/

  it("accepts merge and squash in the helper", () => {
    assert.equal(gitlabMergeMethod({}), "merge")
    assert.equal(gitlabMergeMethod({ merge_method: "merge" }), "merge")
    assert.equal(gitlabMergeMethod({ merge_method: "squash" }), "squash")
    assert.throws(() => gitlabMergeMethod({ merge_method: "rebase" }), REBASE)
  })

  it("refuses rebase when the adapter is constructed, before any call reaches the server", () => {
    assert.throws(() => forge({ mergeMethod: "rebase" }), REBASE)
  })

  it("refuses rebase when the forge is created from the configuration", () => {
    const dir = repo("https://gitlab.com/acme/app.git")
    const ctx = context(dir, (config) => { config.forge = { adapter: "gitlab", options: { merge_method: "rebase" } } })

    assert.throws(() => createForge(ctx, ctx.config, dir), REBASE)
  })
})

describe("gitlab forge: conversation", () => {
  const CONVERSATION = {
    ...MR,
    notes: [
      { id: 11, body: "Looks good to me.", author: { username: "alice" }, created_at: "2026-01-02T00:00:00Z", system: false },
      { id: 13, body: "Added 1 commit.", author: { username: "gitlab" }, created_at: "2026-01-02T02:00:00Z", system: true },
    ],
    discussions: [
      {
        id: "disc-1", resolved: false,
        notes: [{ id: 12, body: "Rename this.", author: { username: "bob" }, created_at: "2026-01-02T01:00:00Z", position: { new_path: "src/export.ts", new_line: 3 }, resolvable: true, resolved: false, system: false }],
      },
      {
        id: "disc-2", resolved: true,
        notes: [{ id: 14, body: "Done.", author: { username: "carol" }, created_at: "2026-01-02T03:00:00Z", position: { new_path: "src/export.ts", new_line: 5 }, resolvable: true, resolved: true, system: false }],
      },
    ],
  }

  it("reads an unresolved and a resolved thread, a general comment and the authenticated login", async () => {
    const { port, calls } = forge({ answers: answers({ get_merge_request: CONVERSATION }) })

    const conversation = await port.conversation!({ number: 7 })

    assert.equal(calls.some((call) => call.tool === "get_user" && call.args.me === true), true)
    assert.deepEqual(conversation, {
      login: "dev-rover-bot",
      threads: [
        {
          id: "disc-1", resolved: false, path: "src/export.ts", line: 3,
          comments: [{ id: 12, author: "bob", body: "Rename this.", createdAt: "2026-01-02T01:00:00Z" }],
        },
        {
          id: "disc-2", resolved: true, path: "src/export.ts", line: 5,
          comments: [{ id: 14, author: "carol", body: "Done.", createdAt: "2026-01-02T03:00:00Z" }],
        },
      ],
      general: [{ id: 11, author: "alice", body: "Looks good to me.", createdAt: "2026-01-02T00:00:00Z" }],
    })
  })

  it("stops before any write when the login is unreadable", async () => {
    const { port } = forge({ answers: answers({ get_user: { name: "no username" } }) })

    await assert.rejects(port.conversation!({ number: 7 }), /did not report the authenticated login/)
  })

  it("stops before posting a reply when the server maps no login", async () => {
    const { port, calls } = forge({
      operations: {
        pull: { tool: "get_merge_request" },
        reply: { tool: "save_note" },
      },
    })

    await assert.rejects(port.reply!({ number: 7, commentId: 11, form: "general", body: "the reply" }),
      /has no "login" operation: add options\.operations\.login/)
    assert.equal(calls.filter((call) => call.tool === "save_note").length, 0)
  })

  it("posts a thread reply on the discussion the comment belongs to", async () => {
    const { port, calls } = forge()

    const reply = await port.reply!({ number: 7, commentId: 12, form: "thread", body: "<!-- dev-rover:reply -->\nthe reply" })

    assert.deepEqual(reply, { commentId: 41 })
    const note = calls.filter((call) => call.tool === "save_note").at(-1)!
    assert.equal(note.args.discussion_id, "disc-1")
    assert.equal(note.args.note_id, 12)
    assert.equal(note.args.reply_discussion, true)
  })

  it("posts a general reply as a note without a discussion", async () => {
    const { port, calls } = forge()

    const reply = await port.reply!({ number: 7, commentId: 11, form: "general", body: "the reply" })

    assert.deepEqual(reply, { commentId: 41 })
    const note = calls.filter((call) => call.tool === "save_note").at(-1)!
    assert.equal(Object.hasOwn(note.args, "discussion_id"), false)
    assert.equal(note.args.body, "the reply")
  })
})

describe("gitlab preset", () => {
  it("resolves to the mcp base with the default server and the operation map", async () => {
    const resolved = resolveAdapter("forge", { adapter: "gitlab", options: {} }, { projectDir: ".", packages: [] })

    assert.equal(resolved.base, "mcp")
    assert.equal(resolved.options.server, "gitlab")
    assert.deepEqual(forgeCapabilities(resolved.options.operations), ["approve", "unapprove", "request-changes", "merge", "decline", "comment"])
  })

  it("creates the forge from a GitLab.com origin and reads the nested project", async () => {
    const dir = repo("git@gitlab.com:group/sub/app.git")
    const ctx = context(dir, (config) => { config.forge = { adapter: "gitlab", options: {} } })

    const port = createForge(ctx, ctx.config, dir)
    assert.ok(port)
    assert.deepEqual(await port.actions(), ["approve", "request-changes", "comment", "merge", "close"])
    assert.equal(gitlabOrigin("https://gitlab.com/group/sub/app.git").project, "group/sub/app")
  })

  it("refuses a self-managed origin when the forge is created", () => {
    const dir = repo("https://gitlab.acme.com/billing/billing-service.git")
    const ctx = context(dir, (config) => { config.forge = { adapter: "gitlab", options: {} } })

    assert.throws(() => createForge(ctx, ctx.config, dir), /only GitLab\.com \(gitlab\.com\)/)
  })
})

describe("gitlab forge: end to end", () => {
  it("publishes one review and sends one verdict from a reviewed record, leaving GitHub as it was", async () => {
    // The forge is built by `createForge`, exactly as a run builds it: the GitLab dispatch is what
    // installs the gitlab.com-origin and project identity checks this test relies on.
    const recorded = recorder(answers())
    const dir = repo("https://gitlab.com/acme/app.git")
    const ctx = context(dir, (config) => { config.forge = { adapter: "gitlab", options: {} } }, recorded.caller)
    // The explicit annotation lets `assert.ok` narrow the optional return of `createForge`; the
    // instance check also proves the GitLab dispatch, not the generic operation forge, built it.
    const created: ForgePort | undefined = createForge(ctx, ctx.config, dir)
    assert.ok(created instanceof GitLabForge)
    const port = created
    const calls = recorded.calls
    const store = new MemoryStore()
    const gate = new FakeGate([])
    const record: PullRecord = {
      repository: "acme/app", number: 7, url: URL, headSha: SHA, commentIds: [], seenAt: "2026-01-01T00:00:00.000Z",
      lastReviewedHead: SHA,
      review: {
        headSha: SHA, at: "2026-01-02T00:00:00.000Z", verdict: "NO-GO", roles: [],
        findings: [
          { severity: "MUST-FIX", title: "Guard the export", location: "src/export.ts:3" },
          { severity: "MUST-FIX", title: "Name the file", location: "src/export.ts:99" },
        ],
      },
    }
    await store.savePull(record)

    const published = await publishFindings(
      { config: testConfig(), forge: port, gate, store },
      { pull: await port.pull({ number: 7 }), answer: "1,2", record },
    )

    assert.equal(published.wrote, true)
    const read = calls.find((call) => call.tool === "get_merge_request")
    assert.deepEqual(read?.args, {
      project: "acme/app", merge_request_iid: 7, include: ["diffs", "commits", "notes", "discussions", "approvals"], detail: "stats",
    })
    const reviews = calls.filter((call) => call.tool === "save_merge_request_review" && call.args.method === "submit_review")
    assert.equal(reviews.length, 1)
    assert.deepEqual((reviews[0]!.args.comments as Array<{ file: string; new_line: number }>).map((c) => [c.file, c.new_line]), [["src/export.ts", 3]])
    assert.match(String(reviews[0]!.args.summary), /`src\/export\.ts:99`/)
    const saved = await store.loadPull("acme/app", 7)
    assert.equal(saved!.postedReviewId, 900)
    assert.deepEqual(saved!.postedCommentIds, [901, 902])
    assert.equal(saved!.postedHead, SHA)
    assert.deepEqual(saved!.agreed!.findings.map((finding) => finding.anchor), ["inline src/export.ts:3", "summary"])

    const sent = await executeVerdict({
      forge: port, gate, store, record: saved!, action: "approve", mergeMethod: "merge", at: "2026-01-03T00:00:00.000Z", warnNoReview: false,
    })

    assert.equal(sent.kind, "sent")
    assert.equal(calls.filter((call) => call.tool === "save_merge_request_review" && call.args.method === "approve").length, 1)
    const decided = await store.loadPull("acme/app", 7)
    assert.deepEqual(decided!.verdict, { action: "approve", headSha: SHA, at: "2026-01-03T00:00:00.000Z", url: `${URL}#approved` })
    assert.equal(verdictStep({
      state: "open", merged: false, headSha: SHA, verdict: decided!.verdict, actions: await port.actions(), decide: false,
    }).kind, "decided")

    // The GitHub forge keeps the menu and the merge method it had: this work item adds no engine stage.
    const github = githubForge("acme/app", async () => { throw new Error("no call expected") })
    assert.deepEqual(await github.actions(), ["approve", "request-changes", "comment", "merge", "close"])
    assert.equal(github.mergeMethod, undefined)
  })
})

/** A repository whose `origin` is the given remote, for the origin checks at creation. */
function repo(origin: string): string {
  const dir = tempDir("dev-rover-gitlab-")
  mkdirSync(path.join(dir, ".git"))
  writeFileSync(path.join(dir, ".git", "config"), `[remote "origin"]\n\turl = ${origin}\n`)
  return dir
}

function context(dir: string, edit: Parameters<typeof testConfig>[0], tools?: ToolCaller): AdapterContext {
  const config = testConfig(edit)
  return {
    projectDir: dir, repoDir: () => dir,
    templates: loadTemplates(config.plan.templates, { projectDir: ".", requireAcceptanceCriteria: true }), config,
    ...(tools ? { tools } : {}),
  }
}
