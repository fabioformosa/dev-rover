import assert from "node:assert/strict"
import { mkdirSync, writeFileSync } from "node:fs"
import path from "node:path"
import { describe, it } from "node:test"
import { McpInvoker, type ToolCaller } from "../../src/adapters/invokers.ts"
import {
  absentActions, bitbucketMergeStrategy, bitbucketOrigin, capabilityTools, forgeActions, forgeCapabilities, OperationForge, type MergeStrategy,
} from "../../src/adapters/forge-ops.ts"
import { createForge, resolveAdapter, type AdapterContext } from "../../src/adapters/registry.ts"
import { publishFindings } from "../../src/engine/pull-publish.ts"
import type { PullRecord } from "../../src/engine/types.ts"
import { ForgePartialVerdictError } from "../../src/engine/types.ts"
import { executeVerdict } from "../../src/engine/verdict.ts"
import { loadTemplates } from "../../src/template/index.ts"
import { FakeGate, MemoryStore, testConfig } from "../support/fakes.ts"
import { tempDir } from "../support/temp.ts"

/**
 * The Bitbucket Cloud forge against answers shaped like the documented API, recorded as the MCP
 * server would return them. Nothing here calls Bitbucket: the operator's manual test confirms the
 * live shapes.
 */

const SHA = "a".repeat(40)
const BASE_SHA = "b".repeat(40)
const MERGE_SHA = "c".repeat(40)
const URL = "https://bitbucket.org/acme/app/pull-requests/7"

/** The same href over plain HTTP: a scheme the forge must refuse. */
function insecure(href: string): string {
  return href.replace(/^https:/, "http:")
}

const PULL = {
  id: 7,
  title: "Export invoices as CSV",
  description: "Users need a CSV export of the invoice list.",
  state: "OPEN",
  draft: false,
  author: { nickname: "octocat", display_name: "Octo Cat" },
  source: { branch: { name: "46-export" }, commit: { hash: SHA }, repository: { full_name: "acme/app" } },
  destination: { branch: { name: "main" }, commit: { hash: BASE_SHA }, repository: { full_name: "acme/app" } },
  links: { html: { href: URL } },
  merge_commit: null,
}

const COMMITS = {
  values: [
    { hash: "1".repeat(40), message: "Add the export endpoint\n\nWhy it exists.", author: { raw: "Octo Cat <octo@acme.test>" } },
    { hash: SHA, message: "Add the button", author: { user: { nickname: "hubot" }, raw: "Hubot <hubot@acme.test>" } },
  ],
  pagelen: 100, size: 2,
}

const DIFFSTAT = {
  values: [
    { status: "modified", old: { path: "src/export.ts" }, new: { path: "src/export.ts" }, lines_added: 2, lines_removed: 0 },
    { status: "added", old: null, new: { path: "assets/logo.png" }, lines_added: 0, lines_removed: 0 },
  ],
  pagelen: 100, size: 2,
}

const DIFF = [
  "diff --git a/src/export.ts b/src/export.ts",
  "index 1111111..2222222 100644",
  "--- a/src/export.ts",
  "+++ b/src/export.ts",
  "@@ -1,2 +1,4 @@",
  " line one",
  "+export const x = 1",
  "+export const y = 2",
  " line two",
  "",
].join("\n")

const COMMENTS = {
  values: [
    { id: 11, content: { raw: "Looks good to me." }, inline: null },
    { id: 12, content: { raw: "Rename this." }, inline: { path: "src/export.ts", to: 3 } },
    { id: 13, content: { raw: "Removed." }, deleted: true },
  ],
  pagelen: 100, size: 3,
}

const READ = {
  get_pull_request: PULL,
  get_pull_request_commits: COMMITS,
  get_pull_request_diffstat: DIFFSTAT,
  get_pull_request_diff: { diff: DIFF },
  get_pull_request_comments: COMMENTS,
}

function recorder(answers: Record<string, unknown | ((args: Record<string, unknown>) => unknown)>) {
  const calls: Array<{ server: string; tool: string; args: Record<string, unknown> }> = []
  const caller: ToolCaller = {
    call: async (server, tool, args) => {
      calls.push({ server, tool, args: args as Record<string, unknown> })
      const answer = answers[tool]
      if (answer === undefined) throw new Error(`no recording for ${tool}`)
      return JSON.stringify(typeof answer === "function" ? (answer as (a: Record<string, unknown>) => unknown)(args as Record<string, unknown>) : answer)
    },
    tools: async () => Object.keys(answers),
  }
  return { caller, calls }
}

function forge(
  answers: Record<string, unknown | ((args: Record<string, unknown>) => unknown)> = READ,
  options: { mergeStrategy?: MergeStrategy; origin?: string } = {},
) {
  const recorded = recorder(answers)
  const resolved = resolveAdapter("forge", { adapter: "bitbucket-community", options: {} }, { projectDir: ".", packages: [] })
  const port = new OperationForge({
    adapter: "bitbucket-community", options: resolved.options, invoker: new McpInvoker(recorded.caller, "bitbucket"),
    repoDir: ".", origin: options.origin ?? "https://bitbucket.org/acme/app.git",
    ...(options.mergeStrategy ? { mergeStrategy: options.mergeStrategy } : {}),
  })
  return { port, calls: recorded.calls }
}

describe("bitbucket forge: reading a pull request", () => {
  it("maps the identity, the author, the branches, the commits, the diffstat and the unified diff", async () => {
    const { port, calls } = forge()

    const pull = await port.pull({ number: 7 })

    assert.equal(calls[0]!.server, "bitbucket")
    assert.deepEqual(calls.map((call) => call.tool), [
      "get_pull_request", "get_pull_request_commits", "get_pull_request_diffstat", "get_pull_request_diff", "get_pull_request_comments",
    ])
    assert.deepEqual(calls[0]!.args, { workspace: "acme", repo_slug: "app", pull_request_id: 7 })
    assert.equal(calls[1]!.args.pagelen, 100)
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
        { path: "src/export.ts", status: "modified", additions: 2, deletions: 0, patch: DIFF.trimEnd() },
        { path: "assets/logo.png", status: "added", additions: 0, deletions: 0 },
      ],
      filesTruncated: false,
      comments: ["comment:11", "comment:12"],
      threads: [
        { id: "comment:11" },
        { id: "comment:12", anchor: { path: "src/export.ts", line: 3 } },
      ],
    })
    assert.equal(Object.hasOwn(pull.files[1]!, "patch"), false, "a file the diff does not name keeps no patch")
  })

  it("maps a merged pull request to closed and reads the merge commit", async () => {
    const { port } = forge({ ...READ, get_pull_request: { ...PULL, state: "MERGED", merge_commit: { hash: MERGE_SHA } } })

    assert.deepEqual(await port.read({ number: 7, url: URL, head: "46-export", base: "main" }), {
      status: "merged", headSha: SHA, mergeSha: MERGE_SHA,
    })
    const pull = await port.pull({ number: 7 })
    assert.equal(pull.state, "closed")
    assert.equal(pull.merged, true)
  })

  it("maps a declined and a superseded pull request to closed, not merged", async () => {
    for (const state of ["DECLINED", "SUPERSEDED"]) {
      const { port } = forge({ ...READ, get_pull_request: { ...PULL, state } })
      assert.deepEqual(await port.read({ number: 7, url: URL, head: "46-export", base: "main" }), { status: "closed", headSha: SHA })
      const pull = await port.pull({ number: 7 })
      assert.equal(pull.merged, false)
    }
  })

  it("refuses a merge the forge does not pin to a commit, with one actionable line", async () => {
    const { port } = forge({ ...READ, get_pull_request: { ...PULL, state: "MERGED", merge_commit: null } })

    await assert.rejects(port.pull({ number: 7 }), /reports pull request #7 .* as merged but names no merge commit: open it on Bitbucket/)
    await assert.rejects(port.read({ number: 7, url: URL, head: "46-export", base: "main" }), /names no merge commit/)
  })

  it("refuses another repository, another number and another url before returning anything", async () => {
    for (const [pull, message] of [
      [{ ...PULL, destination: { ...PULL.destination, repository: { full_name: "other/app" } } }, /not of acme\/app/],
      [{ ...PULL, id: 8 }, /unexpected answer/],
      [{ ...PULL, links: { html: { href: "https://bitbucket.org/acme/app/pull-requests/8" } } }, /unexpected answer/],
      [{ ...PULL, links: { html: { href: insecure(URL) } } }, /unexpected answer/],
      [{ ...PULL, links: { html: { href: "https://evil.example/acme/app/pull-requests/7" } } }, /unexpected answer/],
      [{ ...PULL, links: { html: { href: "https://bitbucket.org/acme/app/pull-requests/7?[x](https://evil.example)" } } }, /unexpected answer/],
      [{ ...PULL, links: { html: { href: "https://bitbucket.org/acme/app/pull-requests/7#discussion" } } }, /unexpected answer/],
    ] as const) {
      const { port } = forge({ ...READ, get_pull_request: pull })
      await assert.rejects(port.pull({ number: 7 }), message)
    }
  })

  it("returns the url it validated, never the raw href a server sent with a newline in it", async () => {
    const { port } = forge({ ...READ, get_pull_request: { ...PULL, links: { html: { href: `${URL}\n` } } } })

    const pull = await port.pull({ number: 7 })

    assert.equal(pull.url, URL)
    assert.doesNotMatch(pull.url, /\n/)
  })

  it("names the head repository of a fork and reads it through the base repository", async () => {
    const { port } = forge({ ...READ, get_pull_request: { ...PULL, source: { ...PULL.source, repository: { full_name: "someone/app" } } } })

    const pull = await port.pull({ number: 7 })
    assert.equal(pull.fork, true)
    assert.equal(pull.headRepo, "someone/app")
  })

  it("reports a deleted head repository as absent", async () => {
    const { port } = forge({ ...READ, get_pull_request: { ...PULL, source: { ...PULL.source, repository: null } } })

    const pull = await port.pull({ number: 7 })
    assert.equal(pull.fork, false)
    assert.equal(Object.hasOwn(pull, "headRepo"), false)
  })

  it("marks a diffstat page with a next page as truncated", async () => {
    const { port } = forge({ ...READ, get_pull_request_diffstat: { ...DIFFSTAT, next: "https://api.bitbucket.org/2.0/repositories/acme/app/pullrequests/7/diffstat?page=2" } })

    assert.equal((await port.pull({ number: 7 })).filesTruncated, true)
  })
})

describe("bitbucket forge: opening a pull request", () => {
  const input = { head: "46-export", base: "main", sha: SHA, title: "Export", body: "Body" }

  it("recovers the open pull request of the same branches instead of creating another", async () => {
    const { port, calls } = forge({ ...READ, list_pull_requests: { values: [PULL] } })

    assert.deepEqual(await port.open(input), { number: 7, url: URL })
    assert.equal(calls.some((call) => call.tool === "create_pull_request"), false)
  })

  it("creates one when none matches, with the source and destination branches", async () => {
    const { port, calls } = forge({ ...READ, list_pull_requests: { values: [] }, create_pull_request: PULL })

    assert.deepEqual(await port.open(input), { number: 7, url: URL })
    assert.deepEqual(calls.find((call) => call.tool === "create_pull_request")!.args, {
      workspace: "acme", repo_slug: "app", title: "Export", description: "Body",
      source: { branch: { name: "46-export" } }, destination: { branch: { name: "main" } },
    })
  })

  it("refuses an existing pull request whose head is another commit", async () => {
    const { port } = forge({ ...READ, list_pull_requests: { values: [{ ...PULL, source: { ...PULL.source, commit: { hash: "d".repeat(40) } } }] } })

    await assert.rejects(port.open(input), /existing pull request has a different head SHA/)
  })
})

describe("bitbucket forge: capabilities", () => {  const mapped = {
    approve: { tool: "approve_pull_request" },
    unapprove: { tool: "unapprove_pull_request" },
    "request-changes": { tool: "request_changes_pull_request" },
    "remove-request-changes": { tool: "remove_request_changes_pull_request" },
    merge: { tool: "merge_pull_request" },
    decline: { tool: "decline_pull_request" },
    comment: { tool: "add_pull_request_comment" },
    "inline-comment": { tool: "add_inline_comment" },
  }

  it("declares exactly the actions its mapped operations name, approve and merge among them", () => {
    assert.deepEqual(forgeActions(mapped), ["approve", "request-changes", "comment", "merge", "close"])
    assert.deepEqual(forgeCapabilities(mapped), [
      "approve", "unapprove", "request-changes", "remove-request-changes", "merge", "decline", "comment", "inline-comment",
    ])
    assert.deepEqual(absentActions(mapped), [])
  })

  it("drops an action whose operation is not mapped, and names the capability it would need", () => {
    const withoutMerge: Record<string, unknown> = { ...mapped }
    delete withoutMerge.merge

    assert.deepEqual(forgeActions(withoutMerge), ["approve", "request-changes", "comment", "close"])
    assert.deepEqual(forgeCapabilities(withoutMerge), [
      "approve", "unapprove", "request-changes", "remove-request-changes", "decline", "comment", "inline-comment",
    ])
    assert.deepEqual(absentActions(withoutMerge), [{ action: "merge", capability: "merge" }])
  })

  it("treats a value that is not an operation object as unmapped, so the action is absent instead of failing at runtime", () => {
    for (const value of [null, false, "", 0, "merge_pull_request"]) {
      const operations: Record<string, unknown> = { ...mapped, merge: value }

      assert.deepEqual(forgeCapabilities(operations), [
        "approve", "unapprove", "request-changes", "remove-request-changes", "decline", "comment", "inline-comment",
      ])
      assert.deepEqual(forgeActions(operations), ["approve", "request-changes", "comment", "close"])
      assert.deepEqual(absentActions(operations), [{ action: "merge", capability: "merge" }])
      assert.equal(capabilityTools(operations).some(({ capability }) => capability === "merge"), false)
    }
  })

  it("refuses an action whose operation is not an operation object instead of reaching the forge", async () => {
    const port = new OperationForge({
      adapter: "bitbucket-community", repoDir: ".", origin: "https://bitbucket.org/acme/app.git",
      options: {
        operations: {
          pull: { tool: "get_pull_request" }, commits: { tool: "get_pull_request_commits" },
          diffstat: { tool: "get_pull_request_diffstat" }, diff: { tool: "get_pull_request_diff" },
          comments: { tool: "get_pull_request_comments" },
          ...mapped, merge: false,
        },
      },
      invoker: new McpInvoker(recorder({}).caller, "bitbucket"),
    })

    assert.deepEqual(await port.actions(), ["approve", "request-changes", "comment", "close"])
    await assert.rejects(port.verdict({ number: 7, action: "merge", headSha: SHA }), /performs no "merge" verdict/)
  })
})

describe("bitbucket forge: verdicts", () => {
  const answers = {
    get_pull_request: PULL,
    approve_pull_request: { id: 31, links: { html: { href: `${URL}/approve` } } },
    merge_pull_request: { links: { html: { href: `${URL}/merged` } } },
    request_changes_pull_request: { links: { html: { href: `${URL}/request-changes` } } },
    add_pull_request_comment: { id: 41, links: { html: { href: `${URL}/comments/41` } } },
    decline_pull_request: { links: { html: { href: `${URL}/declined` } } },
  }

  it("approves alone when the human chose approve, publishing its text as a comment first", async () => {
    const { port, calls } = forge(answers)

    assert.deepEqual(await port.verdict({ number: 7, action: "approve", headSha: SHA, text: "Looks good" }), { url: `${URL}/approve` })
    assert.deepEqual(calls.map((call) => call.tool), ["add_pull_request_comment", "approve_pull_request"])
    assert.equal((calls[0]!.args.content as { raw: string }).raw, "Looks good")
  })

  it("approves then merges when the human chose merge, with the strategy vcs.merge.strategy names", async () => {
    const { port, calls } = forge(answers, { mergeStrategy: "squash" })

    assert.deepEqual(await port.verdict({ number: 7, action: "merge", headSha: SHA }), { url: `${URL}/merged` })
    assert.deepEqual(calls.map((call) => call.tool), ["get_pull_request", "approve_pull_request", "merge_pull_request"])
    assert.equal(calls[2]!.args.merge_strategy, "squash")
    assert.equal(calls[2]!.args.close_source_branch, false)
  })

  it("refuses to merge a head that moved past the confirmed one", async () => {
    const { port, calls } = forge({ ...answers, get_pull_request: { ...PULL, source: { ...PULL.source, commit: { hash: "d".repeat(40) } } } })

    await assert.rejects(port.verdict({ number: 7, action: "merge", headSha: SHA }),
      /reports pull request #7 at ddddddd, not the confirmed aaaaaaa: read it again before merging/)
    assert.deepEqual(calls.map((call) => call.tool), ["get_pull_request"])
  })

  it("maps ff-or-merge to a merge commit and refuses rebase without merging anything", async () => {
    assert.equal(bitbucketMergeStrategy("ff-or-merge"), "merge_commit")
    assert.equal(bitbucketMergeStrategy("squash"), "squash")
    assert.throws(() => bitbucketMergeStrategy("rebase"), /Bitbucket Cloud has no rebase merge/)

    assert.equal(forge({}, { mergeStrategy: "ff-or-merge" }).port.mergeMethod(), "merge")
    assert.equal(forge({}, { mergeStrategy: "squash" }).port.mergeMethod(), "squash")

    const { port, calls } = forge(answers, { mergeStrategy: "rebase" })
    assert.equal(port.mergeMethod(), "rebase")
    await assert.rejects(port.verdict({ number: 7, action: "merge", headSha: SHA }), /Bitbucket Cloud has no rebase merge/)
    assert.deepEqual(calls, [], "nothing reaches the forge")
  })

  it("reports a failed merge with the approval that stands, and carries it for the record", async () => {
    const { port } = forge({
      ...answers,
      merge_pull_request: () => { throw new Error("pull request is not mergeable: conflicts") },
    })

    let failure: unknown
    try {
      await port.verdict({ number: 7, action: "merge", headSha: SHA })
    } catch (error) {
      failure = error
    }
    assert.ok(failure instanceof ForgePartialVerdictError)
    assert.match(failure.message, /The approval stands and stays recorded/)
    assert.match(failure.message, /nothing was merged and nothing was retried/)
    assert.deepEqual(failure.applied, { action: "approve", url: `${URL}/approve` })
  })

  it("reports a failed approval before the merge and attempts no merge", async () => {
    const { port, calls } = forge({
      ...answers,
      approve_pull_request: () => { throw new Error("you cannot approve your own pull request") },
    })

    await assert.rejects(port.verdict({ number: 7, action: "merge", headSha: SHA }),
      /refused the approval before merging pull request #7: .*Nothing was merged/)
    assert.deepEqual(calls.map((call) => call.tool), ["get_pull_request", "approve_pull_request"])
  })

  it("declines to close", async () => {
    const { port, calls } = forge(answers)

    assert.deepEqual(await port.verdict({ number: 7, action: "close", headSha: SHA }), { url: `${URL}/declined` })
    assert.deepEqual(calls.map((call) => call.tool), ["decline_pull_request"])
  })

  it("never returns a verdict url that is not on Bitbucket Cloud", async () => {
    for (const answer of [
      { links: { html: { href: "https://evil.example/acme/app/pull-requests/7" } } },
      { links: { html: { href: insecure(URL) } } },
      { url: "https://evil.example/acme/app/pull-requests/7" },
    ]) {
      const { port } = forge({ ...answers, approve_pull_request: answer })
      assert.deepEqual(await port.verdict({ number: 7, action: "approve", headSha: SHA }), {})
    }

    const { port } = forge({ ...answers, approve_pull_request: { url: `${URL}#approved` } })
    assert.deepEqual(await port.verdict({ number: 7, action: "approve", headSha: SHA }), { url: `${URL}#approved` })
  })

  it("returns the verdict url it validated, never the raw href a server sent with a newline in it", async () => {
    const { port } = forge({
      ...answers,
      approve_pull_request: { links: { html: { href: `${URL}#a\n\n**Injected**` } } },
    })

    const result = await port.verdict({ number: 7, action: "approve", headSha: SHA })

    assert.equal(result.url, `${URL}#a**Injected**`)
    assert.doesNotMatch(result.url ?? "", /\n/)
  })

  it("refuses an action the map does not declare", async () => {
    const port = new OperationForge({
      adapter: "bitbucket-community", repoDir: ".", origin: "https://bitbucket.org/acme/app.git",
      options: {
        operations: {
          pull: { tool: "get_pull_request" }, commits: { tool: "get_pull_request_commits" },
          diffstat: { tool: "get_pull_request_diffstat" }, diff: { tool: "get_pull_request_diff" },
          comments: { tool: "get_pull_request_comments" },
        },
      },
      invoker: new McpInvoker(recorder({}).caller, "bitbucket"),
    })

    assert.deepEqual(await port.actions(), [])
    await assert.rejects(port.verdict({ number: 7, action: "merge", headSha: SHA }), /performs no "merge" verdict/)
  })
})

describe("bitbucket forge: writing", () => {
  it("publishes the anchored findings inline and the rest in the summary, naming the unanchored one", async () => {
    const { port, calls } = forge({
      ...READ,
      add_pull_request_comment: { id: 41, links: { html: { href: `${URL}/comments/41` } } },
      add_inline_comment: { id: 42, links: { html: { href: `${URL}/comments/42` } } },
    })
    const pull = await port.pull({ number: 7 })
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
    const store = new MemoryStore()

    const result = await publishFindings(
      { config: testConfig(), forge: port, gate: new FakeGate([]), store },
      { pull, record, answer: "1,2" },
    )

    assert.equal(result.wrote, true)
    const inline = calls.filter((call) => call.tool === "add_inline_comment")
    assert.equal(inline.length, 1, "only the finding inside the diff is anchored")
    assert.equal(inline[0]!.args.pull_request_id, 7)
    assert.deepEqual(inline[0]!.args.inline, { path: "src/export.ts", to: 3 })
    const body = (inline[0]!.args.content as { raw: string }).raw
    assert.match(body, /^<!-- dev-rover:review -->\n\*\*dev-rover\*\* · automated review\n\nGuard the export/)
    const summary = calls.find((call) => call.tool === "add_pull_request_comment")!
    const summaryBody = (summary.args.content as { raw: string }).raw
    assert.match(summaryBody, /could not be anchored to a line of this change/)
    assert.match(summaryBody, /`src\/export\.ts:99`/)
    assert.match(summaryBody, /Name the file/)
    assert.doesNotMatch(summaryBody, /Guard the export/)
    const saved = await store.loadPull("acme/app", 7)
    assert.equal(saved?.postedReviewId, 41)
    assert.deepEqual(saved?.postedCommentIds, [42])
    assert.equal(saved?.postedHead, SHA)
  })

  it("records nothing when the forge refuses the summary, and says what was already posted", async () => {
    const { port } = forge({
      ...READ,
      add_inline_comment: { id: 42 },
      add_pull_request_comment: () => { throw new Error("permission denied") },
    })
    const pull = await port.pull({ number: 7 })
    const record: PullRecord = {
      repository: "acme/app", number: 7, url: URL, headSha: SHA, commentIds: [], seenAt: "2026-01-01T00:00:00.000Z",
      lastReviewedHead: SHA,
      review: {
        headSha: SHA, at: "2026-01-02T00:00:00.000Z", verdict: "NO-GO", roles: [],
        findings: [{ severity: "MUST-FIX", title: "Guard the export", location: "src/export.ts:3" }],
      },
    }
    const store = new MemoryStore()

    const result = await publishFindings(
      { config: testConfig(), forge: port, gate: new FakeGate([]), store },
      { pull, record, answer: "1" },
    )

    assert.equal(result.wrote, false)
    assert.match(result.text, /refused the review summary: .*permission denied/)
    assert.match(result.text, /1 inline comment\(s\) were posted first/)
    assert.equal(await store.loadPull("acme/app", 7), undefined)
  })

  it("refuses to publish on a head that moved since the review, posting nothing", async () => {
    const { port, calls } = forge({
      ...READ,
      get_pull_request: { ...PULL, source: { ...PULL.source, commit: { hash: "d".repeat(40) } } },
    })

    await assert.rejects(
      port.publishReview({ number: 7, headSha: SHA, body: "the summary", comments: [{ path: "src/export.ts", line: 3, body: "inline" }] }),
      /reports pull request #7 at ddddddd, not the confirmed aaaaaaa: read it again before publishing/,
    )
    assert.deepEqual(calls.map((call) => call.tool), ["get_pull_request"])
  })

  it("keeps an approval that landed before a failed merge in the record, and records nothing else", async () => {
    const { port } = forge({ ...READ, approve_pull_request: { id: 51 }, merge_pull_request: () => { throw new Error("conflict") } })
    const store = new MemoryStore()
    const gate = new FakeGate([])
    const record: PullRecord = { repository: "acme/app", number: 7, url: URL, headSha: SHA, commentIds: [], seenAt: "2026-01-01T00:00:00.000Z" }

    const result = await executeVerdict({
      forge: port, gate, store, record, action: "merge", mergeMethod: "merge",
      warnNoReview: true, at: "2026-01-02T00:00:00.000Z",
    })

    assert.equal(result.kind, "failed")
    assert.match(result.kind === "failed" ? result.message : "", /The approval stands/)
    const saved = await store.loadPull("acme/app", 7)
    assert.deepEqual(saved?.verdict, { action: "approve", headSha: SHA, at: "2026-01-02T00:00:00.000Z" })
  })

  it("records nothing when a comment is refused", async () => {
    const { port } = forge({ ...READ, add_pull_request_comment: () => { throw new Error("permission denied") } })
    const store = new MemoryStore()
    const record: PullRecord = { repository: "acme/app", number: 7, url: URL, headSha: SHA, commentIds: [], seenAt: "2026-01-01T00:00:00.000Z" }

    const result = await executeVerdict({
      forge: port, gate: new FakeGate([]), store, record, action: "comment", mergeMethod: "merge",
      text: "Looks good", warnNoReview: true, at: "2026-01-02T00:00:00.000Z",
    })

    assert.equal(result.kind, "failed")
    assert.match(result.kind === "failed" ? result.message : "", /permission denied/)
    assert.equal(await store.loadPull("acme/app", 7), undefined)
  })
})

describe("bitbucket origin", () => {
  it("accepts every Bitbucket Cloud shape on both hosts and reads the workspace and the slug", () => {
    for (const origin of [
      "https://bitbucket.org/acme/widget-service",
      "https://bitbucket.org/acme/widget-service.git",
      "git@bitbucket.org:acme/widget-service.git",
      "ssh://git@bitbucket.org/acme/widget-service.git",
      "git@ssh.bitbucket.org:acme/widget-service.git",
      "ssh://git@ssh.bitbucket.org/acme/widget-service.git",
    ]) {
      assert.deepEqual(bitbucketOrigin(origin), { workspace: "acme", repository: "widget-service", name: "acme/widget-service" }, origin)
    }
  })

  it("refuses HTTPS on the SSH-only host with one Cloud-only line", () => {
    assert.throws(
      () => bitbucketOrigin("https://ssh.bitbucket.org/acme/widget-service"),
      /Bitbucket Cloud origin \(bitbucket\.org as HTTPS, ssh\.bitbucket\.org as SSH\) naming a workspace and a repository/,
    )
  })

  it("refuses a Server or Data Center origin with one line naming the offending host", () => {
    assert.throws(() => bitbucketOrigin("git@bitbucket.acme.com:acme/widget-service.git"), {
      message: "the bitbucket forge supports only Bitbucket Cloud (bitbucket.org or ssh.bitbucket.org): bitbucket.acme.com is a Server or Data Center origin",
    })
  })
})

describe("bitbucket preset", () => {
  it("resolves to the mcp base with the default server and the default map", async () => {
    const resolved = resolveAdapter("forge", { adapter: "bitbucket-community", options: {} }, { projectDir: ".", packages: [] })

    assert.equal(resolved.base, "mcp")
    assert.equal(resolved.options.server, "bitbucket")
    assert.deepEqual(forgeActions(resolved.options.operations), ["approve", "request-changes", "comment", "merge", "close"])
  })

  it("needs the MCP server name it is configured with", () => {
    const dir = repo("https://bitbucket.org/acme/app.git")
    const ctx = context(dir, (c) => { c.forge = { adapter: "bitbucket-community", options: { server: "" } } })

    assert.throws(() => createForge(ctx, ctx.config, dir), /options\.server must name the MCP server/)
  })

  it("creates the forge from a Bitbucket Cloud origin and reads the workspace and the slug", async () => {
    const dir = repo("git@bitbucket.org:acme/web-app.git")
    const ctx = context(dir, (c) => { c.forge = { adapter: "bitbucket-community", options: {} } })

    const forgePort = createForge(ctx, ctx.config, dir)
    assert.ok(forgePort)
    assert.deepEqual(await forgePort.actions(), ["approve", "request-changes", "comment", "merge", "close"])
    assert.equal(bitbucketOrigin("https://bitbucket.org/acme/web-app.git").name, "acme/web-app")
  })

  it("creates the forge from a repository migrated to ssh.bitbucket.org, so the first failure can only be the MCP call", async () => {
    const dir = repo("git@ssh.bitbucket.org:acme/widget-service.git")
    const ctx = context(dir, (c) => { c.forge = { adapter: "bitbucket-community", options: {} } })

    const forgePort = createForge(ctx, ctx.config, dir)
    assert.ok(forgePort)
    assert.deepEqual(await forgePort.actions(), ["approve", "request-changes", "comment", "merge", "close"])
    assert.equal(bitbucketOrigin("git@ssh.bitbucket.org:acme/widget-service.git").name, "acme/widget-service")
  })

  it("refuses a Server or a Data Center origin when the forge is created, naming the Cloud-only limit", () => {
    assert.throws(() => bitbucketOrigin("git@bitbucket.acme.com:billing/billing-service.git"),
      /supports only Bitbucket Cloud \(bitbucket\.org or ssh\.bitbucket\.org\): bitbucket\.acme\.com is a Server or Data Center origin/)
    const dir = repo("https://bitbucket.acme.com/scm/billing/billing-service.git")
    const ctx = context(dir, (c) => { c.forge = { adapter: "bitbucket-community", options: {} } })

    assert.throws(() => createForge(ctx, ctx.config, dir), /only Bitbucket Cloud \(bitbucket\.org or ssh\.bitbucket\.org\)/)
  })
})

/** A repository whose `origin` is the given remote, for the origin checks at creation. */
function repo(origin: string): string {
  const dir = tempDir("dev-rover-bitbucket-")
  mkdirSync(path.join(dir, ".git"))
  writeFileSync(path.join(dir, ".git", "config"), `[remote "origin"]\n\turl = ${origin}\n`)
  return dir
}

function context(dir: string, edit: Parameters<typeof testConfig>[0]): AdapterContext {
  const config = testConfig(edit)
  return { projectDir: dir, repoDir: () => dir, templates: loadTemplates(config.plan.templates, { projectDir: ".", requireAcceptanceCriteria: true }), config }
}
