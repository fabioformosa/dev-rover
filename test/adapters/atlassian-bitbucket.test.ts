import assert from "node:assert/strict"
import { mkdirSync, writeFileSync } from "node:fs"
import path from "node:path"
import { describe, it } from "node:test"
import { McpInvoker, type ToolCaller } from "../../src/adapters/invokers.ts"
import { runOperation, type Operation } from "../../src/adapters/operations.ts"
import { capabilityTools, forgeActions, OperationForge } from "../../src/adapters/forge-ops.ts"
import { createForge, resolveAdapter, type AdapterContext } from "../../src/adapters/registry.ts"
import { loadTemplates } from "../../src/template/index.ts"
import { testConfig } from "../support/fakes.ts"
import { tempDir } from "../support/temp.ts"

/**
 * Bitbucket Cloud through Atlassian's official MCP server: three meta-tools answering `{ data: … }`
 * with a trimmed payload. Every answer here is recorded; the human's manual check confirms the live
 * shapes. Nothing in this file calls Atlassian.
 */

const SHA = "a".repeat(40)
const MERGE_SHA = "c".repeat(40)
const URL = "https://bitbucket.org/acme/app/pull-requests/7"
const SITE = "11111111-2222-3333-4444-555555555555"

const PULL = {
  id: 7,
  title: "Export invoices as CSV",
  state: "OPEN",
  draft: false,
  author: { display_name: "Octo Cat" },
  source: { branch: { name: "46-export" } },
  destination: { branch: { name: "main" } },
  links: { html: { href: URL } },
  summary: { raw: "Users need a CSV export of the invoice list." },
}

const REFS = { data: { values: [{ hash: SHA, message: "Add the button\n\nWhy it exists.", author: { raw: "Octo Cat <octo@acme.test>" } }] } }

const DIFF = [
  "diff --git a/src/export.ts b/src/export.ts",
  "--- a/src/export.ts",
  "+++ b/src/export.ts",
  "@@ -1,2 +1,3 @@",
  " line one",
  "+export const x = 1",
  " line two",
  "diff --git a/docs/export.md b/docs/export.md",
  "new file mode 100644",
  "--- /dev/null",
  "+++ b/docs/export.md",
  "@@ -0,0 +1,2 @@",
  "+# Export",
  "+Users download invoices.",
  "",
].join("\n")

/** A diff that also removes lines, deletes a file and renames one, so every header branch is read. */
const RICH_DIFF = [
  "diff --git a/src/export.ts b/src/export.ts",
  "--- a/src/export.ts",
  "+++ b/src/export.ts",
  "@@ -1,3 +1,3 @@",
  " line one",
  "-export const legacy = true",
  "+export const x = 1",
  " line two",
  "diff --git a/docs/old.md b/docs/old.md",
  "deleted file mode 100644",
  "--- a/docs/old.md",
  "+++ /dev/null",
  "@@ -1,2 +0,0 @@",
  "-# Old",
  "-Users read this.",
  "diff --git a/docs/guide.md b/docs/manual.md",
  "similarity index 92%",
  "rename from docs/guide.md",
  "rename to docs/manual.md",
  "--- a/docs/guide.md",
  "+++ b/docs/manual.md",
  "@@ -1,3 +1,3 @@",
  " # Guide",
  "-Old sentence.",
  "+New sentence.",
  " Users read this.",
  "",
].join("\n")

const COMMENTS = { data: { values: [
  { id: 11, content: { raw: "Looks good to me." }, inline: null },
  { id: 12, content: { raw: "Rename this." }, inline: { path: "src/export.ts" } },
] } }

type Answer = unknown | ((args: Record<string, unknown>) => unknown)

/** Records the meta-tool calls and answers them by the operation name the call names. */
function recorder(answers: Record<string, Answer> = {}) {
  const calls: Array<{ server: string; tool: string; args: Record<string, unknown> }> = []
  const caller: ToolCaller = {
    call: async (server, tool, args) => {
      const call = args as Record<string, unknown>
      calls.push({ server, tool, args: call })
      const name = String(call.name)
      const answer = answers[name]
      if (answer === undefined) throw new Error(`no recording for ${name}`)
      return JSON.stringify(typeof answer === "function" ? (answer as (a: Record<string, unknown>) => unknown)(call) : answer)
    },
    tools: async () => Object.keys(answers),
  }
  return { caller, calls }
}

const READ_ANSWERS: Record<string, Answer> = {
  getBitbucketRepoPullRequest: { data: PULL },
  listBitbucketRepoCommits: REFS,
  getBitbucketRepoPullRequestDiff: { data: { diff: DIFF } },
  listBitbucketRepoPullRequestComments: COMMENTS,
}

const WRITE_ANSWERS: Record<string, Answer> = {
  addBitbucketRepoPullRequestComment: { data: { id: 11 } },
  approveBitbucketRepoPullRequest: { data: {} },
  requestChangesOnBitbucketRepoPullRequest: { data: {} },
  mergeBitbucketRepoPullRequest: { data: {} },
  declineBitbucketRepoPullRequest: { data: {} },
}

const ANSWERS: Record<string, Answer> = { ...READ_ANSWERS, ...WRITE_ANSWERS }

function forge(answers: Record<string, Answer> = ANSWERS, options: { cloudId?: string; mergeStrategy?: "ff-or-merge" | "squash" } = {}) {
  const recorded = recorder(answers)
  const resolved = resolveAdapter("forge", {
    adapter: "atlassian-bitbucket",
    options: { cloudId: options.cloudId ?? SITE },
  }, { projectDir: ".", packages: [] })
  const port = new OperationForge({
    adapter: "atlassian-bitbucket", options: resolved.options, invoker: new McpInvoker(recorded.caller, "atlassian-jira"),
    repoDir: ".", origin: "https://bitbucket.org/acme/app.git",
    ...(options.mergeStrategy ? { mergeStrategy: options.mergeStrategy } : {}),
  })
  return { port, calls: recorded.calls }
}

function callNames(calls: Array<{ args: Record<string, unknown> }>): string[] {
  return calls.map((call) => String(call.args.name))
}

describe("atlassian-bitbucket: the preset", () => {
  it("resolves to the mcp base with the official server as default and cloudId required", () => {
    const resolved = resolveAdapter("forge", { adapter: "atlassian-bitbucket", options: { cloudId: SITE } }, { projectDir: ".", packages: [] })

    assert.equal(resolved.base, "mcp")
    assert.equal(resolved.options.server, "atlassian-jira")
    assert.equal(resolved.options.cloudId, SITE)
    assert.throws(
      () => resolveAdapter("forge", { adapter: "atlassian-bitbucket", options: {} }, { projectDir: ".", packages: [] }),
      /needs options\.cloudId/,
    )
  })

  it("no longer resolves the old name, and the third-party preset keeps its behaviour under the new one", () => {
    assert.throws(
      () => resolveAdapter("forge", { adapter: "bitbucket", options: {} }, { projectDir: ".", packages: [] }),
      /adapter "bitbucket" not found/,
    )
    const community = resolveAdapter("forge", { adapter: "bitbucket-community", options: {} }, { projectDir: ".", packages: [] })
    assert.equal(community.base, "mcp")
    assert.equal(community.options.server, "bitbucket")
    assert.deepEqual(forgeActions(community.options.operations), ["approve", "request-changes", "comment", "merge", "close"])
  })

  it("refuses a Server or Data Center origin when the forge is created", () => {
    const dir = repo("https://bitbucket.acme.com/scm/billing/billing-service.git")
    const ctx = context(dir, (c) => { c.forge = { adapter: "atlassian-bitbucket", options: { cloudId: SITE } } })

    assert.throws(
      () => createForge(ctx, ctx.config, dir),
      /supports only Bitbucket Cloud \(bitbucket\.org or ssh\.bitbucket\.org\): bitbucket\.acme\.com is a Server or Data Center origin/,
    )
  })

  it("creates the forge from a Bitbucket Cloud origin, with the menu the map declares", async () => {
    const dir = repo("git@bitbucket.org:acme/web-app.git")
    const ctx = context(dir, (c) => { c.forge = { adapter: "atlassian-bitbucket", options: { cloudId: SITE } } })

    const forgePort = createForge(ctx, ctx.config, dir)

    assert.ok(forgePort)
    assert.deepEqual(await forgePort.actions(), ["approve", "request-changes", "comment", "merge", "close"])
  })
})

describe("atlassian-bitbucket: reading a pull request", () => {
  it("composes the API object from the pull request and the ref list, and derives the files with no diffstat call", async () => {
    const { port, calls } = forge()

    const pull = await port.pull({ number: 7 })

    assert.ok(calls.every((call) => call.tool === "executeRead"), "the read never writes")
    assert.deepEqual([...new Set(callNames(calls))].sort((a, b) => a.localeCompare(b)), [
      "getBitbucketRepoPullRequest", "getBitbucketRepoPullRequestDiff", "listBitbucketRepoCommits", "listBitbucketRepoPullRequestComments",
    ])
    assert.ok(calls.every((call) => !String(call.args.name).toLowerCase().includes("diffstat")), "no diffstat call is made")
    const refsCall = calls.find((call) => call.args.name === "listBitbucketRepoCommits")!
    assert.deepEqual(refsCall.args, {
      name: "listBitbucketRepoCommits", cloudId: SITE,
      inputs: { workspaceId: "acme", repoId: "app", include: "46-export", exclude: "main", pagelen: 100 },
    })
    assert.deepEqual(calls.find((call) => call.args.name === "getBitbucketRepoPullRequest")!.args, {
      name: "getBitbucketRepoPullRequest", cloudId: SITE,
      inputs: { workspaceId: "acme", repoId: "app", prId: 7 },
    })
    assert.deepEqual(pull, {
      number: 7,
      url: URL,
      title: "Export invoices as CSV",
      description: "Users need a CSV export of the invoice list.",
      author: "Octo Cat",
      state: "open",
      merged: false,
      draft: false,
      base: "main",
      headSha: SHA,
      headRef: "46-export",
      headRepo: "acme/app",
      fork: false,
      commits: [{ sha: SHA, subject: "Add the button", author: "Octo Cat" }],
      files: [
        {
          path: "src/export.ts", status: "modified", additions: 1, deletions: 0,
          patch: "diff --git a/src/export.ts b/src/export.ts\n--- a/src/export.ts\n+++ b/src/export.ts\n@@ -1,2 +1,3 @@\n line one\n+export const x = 1\n line two",
        },
        {
          path: "docs/export.md", status: "added", additions: 2, deletions: 0,
          patch: "diff --git a/docs/export.md b/docs/export.md\nnew file mode 100644\n--- /dev/null\n+++ b/docs/export.md\n@@ -0,0 +1,2 @@\n+# Export\n+Users download invoices.",
        },
      ],
      filesTruncated: false,
      comments: ["comment:11", "comment:12"],
      threads: [{ id: "comment:11" }, { id: "comment:12" }],
    })
  })

  it("derives removed lines and the deleted and renamed statuses from the diff, with no diffstat call", async () => {
    const { port, calls } = forge({ ...READ_ANSWERS, getBitbucketRepoPullRequestDiff: { data: { diff: RICH_DIFF } } })

    const pull = await port.pull({ number: 7 })

    assert.ok(calls.every((call) => call.tool === "executeRead"), "the read never writes")
    assert.ok(calls.every((call) => !String(call.args.name).toLowerCase().includes("diffstat")), "no diffstat call is made")
    assert.deepEqual(pull.files, [
      {
        path: "src/export.ts", status: "modified", additions: 1, deletions: 1,
        patch: "diff --git a/src/export.ts b/src/export.ts\n--- a/src/export.ts\n+++ b/src/export.ts\n@@ -1,3 +1,3 @@\n line one\n-export const legacy = true\n+export const x = 1\n line two",
      },
      {
        path: "docs/old.md", status: "removed", additions: 0, deletions: 2,
        patch: "diff --git a/docs/old.md b/docs/old.md\ndeleted file mode 100644\n--- a/docs/old.md\n+++ /dev/null\n@@ -1,2 +0,0 @@\n-# Old\n-Users read this.",
      },
      {
        path: "docs/manual.md", status: "renamed", additions: 1, deletions: 1,
        patch: "diff --git a/docs/guide.md b/docs/manual.md\nsimilarity index 92%\nrename from docs/guide.md\nrename to docs/manual.md\n--- a/docs/guide.md\n+++ b/docs/manual.md\n@@ -1,3 +1,3 @@\n # Guide\n-Old sentence.\n+New sentence.\n Users read this.",
      },
    ])
  })

  it("reads a merged pull request whose source branch is gone, without head or merge SHA", async () => {
    const merged = { data: { ...PULL, state: "MERGED" } }
    const { port, calls } = forge({ ...READ_ANSWERS, getBitbucketRepoPullRequest: merged })

    const state = await port.read({ number: 7, url: URL, head: "46-export", base: "main" })

    assert.deepEqual(state, { status: "merged" })
    assert.deepEqual(callNames(calls), ["getBitbucketRepoPullRequest"], "the state-only read makes one call")
    assert.equal(typeof port.pull, "function", "the payload reader is still there for /dev-rover pr")
  })

  it("keeps the API object's promise when the map reads it through `pull`: a merge with no commit is refused", async () => {
    const merged = { data: { ...PULL, state: "MERGED" } }
    const { port } = forge({ ...READ_ANSWERS, getBitbucketRepoPullRequest: merged })

    await assert.rejects(port.pull({ number: 7 }), /names no merge commit/)
  })

  it("names the adapter, the MCP server, the site and the operation when a meta-tool call fails", async () => {
    const { port } = forge({ ...READ_ANSWERS, getBitbucketRepoPullRequest: () => { throw new Error("HTTP 401") } })

    await assert.rejects(port.pull({ number: 7 }), (error: Error) => {
      assert.match(error.message, /forge adapter "atlassian-bitbucket"/)
      assert.match(error.message, /MCP server "atlassian-jira"/)
      assert.match(error.message, new RegExp(`site "${SITE}"`))
      assert.match(error.message, /operation "pull"/)
      assert.match(error.message, /HTTP 401/)
      return true
    })
  })

  it("resolves a light find candidate with one pull instead of trusting it", async () => {
    const { port, calls } = forge({
      ...ANSWERS,
      listBitbucketRepoPullRequests: { data: { values: [
        { id: 9, state: "OPEN", source: { branch: { name: "other" } }, destination: { branch: { name: "main" } } },
        { id: 7, state: "OPEN", source: { branch: { name: "46-export" } }, destination: { branch: { name: "main" } } },
      ] } },
      createBitbucketRepoPullRequest: () => { throw new Error("must not create an existing pull request") },
    })
    const opened = await port.open({ head: "46-export", base: "main", sha: SHA, title: "t", body: "b" })

    assert.deepEqual(opened, { number: 7, url: URL })
    assert.ok(callNames(calls).includes("getBitbucketRepoPullRequest"), "the matching candidate is read in full")
    assert.ok(!callNames(calls).includes("createBitbucketRepoPullRequest"))
  })
})

describe("atlassian-bitbucket: writing", () => {
  it("offers approve, request changes, comment, merge and close, not the two the server lacks", async () => {
    const { port } = forge()
    const resolved = resolveAdapter("forge", { adapter: "atlassian-bitbucket", options: { cloudId: SITE } }, { projectDir: ".", packages: [] })

    assert.deepEqual(await port.actions(), ["approve", "request-changes", "comment", "merge", "close"])
    assert.deepEqual(resolved.options.not_offered, ["unapprove", "remove-request-changes"])
    assert.ok(capabilityTools(resolved.options.operations).some(({ tools }) => tools.includes("executeWrite")))
  })

  it("posts the text, then approves; and a merge approves then merges without closing the source branch", async () => {
    const approve = forge()
    assert.deepEqual(await approve.port.verdict({ number: 7, action: "approve", headSha: SHA, text: "Looks right" }), {})
    assert.deepEqual(
      approve.calls.filter((call) => call.tool !== "executeRead").map((call) => call.args.name),
      ["addBitbucketRepoPullRequestComment", "approveBitbucketRepoPullRequest"],
    )

    const { port, calls } = forge()
    await port.verdict({ number: 7, action: "merge", headSha: SHA })
    const writes = calls.filter((call) => call.tool !== "executeRead")
    assert.deepEqual(writes.map((call) => call.args.name), ["approveBitbucketRepoPullRequest", "mergeBitbucketRepoPullRequest"])
    assert.equal(writes[1]!.tool, "executeDestructive")
    assert.deepEqual(writes[1]!.args, {
      name: "mergeBitbucketRepoPullRequest", cloudId: SITE,
      inputs: { workspaceId: "acme", repoId: "app", prId: 7, mergeStrategy: "merge_commit", closeSourceBranch: false },
    })

    const recorded = forge(ANSWERS, { mergeStrategy: "squash" })
    await recorded.port.verdict({ number: 7, action: "merge", headSha: SHA })
    const merge = recorded.calls.find((call) => call.args.name === "mergeBitbucketRepoPullRequest")!
    assert.equal((merge.args.inputs as Record<string, unknown>).mergeStrategy, "squash")
  })

  it("requests changes as a comment first, and says the comment stands when the state call fails", async () => {
    const recorded = forge({
      ...ANSWERS,
      requestChangesOnBitbucketRepoPullRequest: () => { throw new Error("state transition refused") },
    })
    const port = recorded.port

    await assert.rejects(
      port.verdict({ number: 7, action: "request-changes", headSha: SHA, text: "Rename the file" }),
      (error: Error) => {
        assert.match(error.message, /operation "request-changes" \(step 2\)/)
        assert.match(error.message, /posted as a comment and still stands/)
        assert.match(error.message, /state transition refused/)
        return true
      },
    )
    const writes = recorded.calls.filter((call) => call.tool !== "executeRead").map((call) => call.args.name)
    assert.deepEqual(writes, ["addBitbucketRepoPullRequestComment", "requestChangesOnBitbucketRepoPullRequest"])
  })

  it("sends a comment, an inline comment with its path and new-side line, and a decline", async () => {
    const { port, calls } = forge()
    await port.verdict({ number: 7, action: "comment", headSha: SHA, text: "One note" })
    const comment = calls.find((call) => call.args.name === "addBitbucketRepoPullRequestComment")!
    assert.deepEqual(comment.args, {
      name: "addBitbucketRepoPullRequestComment", cloudId: SITE,
      inputs: { workspaceId: "acme", repoId: "app", prId: 7, content: "One note" },
    })

    const inline = forge()
    const review = await inline.port.publishReview({
      number: 7, headSha: SHA, body: "Summary",
      comments: [{ path: "src/export.ts", line: 2, body: "Explain this" }],
    })
    assert.deepEqual(review, { reviewId: 11, commentIds: [11] })
    const inlineCall = inline.calls.find((call) => String(call.args.name) === "addBitbucketRepoPullRequestComment" && (call.args.inputs as Record<string, unknown>).inlinePath !== undefined)!
    assert.deepEqual((inlineCall.args.inputs as Record<string, unknown>), {
      workspaceId: "acme", repoId: "app", prId: 7, content: "Explain this",
      inlinePath: "src/export.ts", inlineToLine: 2,
    })

    const decline = forge()
    await decline.port.verdict({ number: 7, action: "close", headSha: SHA })
    assert.deepEqual(decline.calls.filter((call) => call.tool === "executeDestructive").map((call) => call.args.name), ["declineBitbucketRepoPullRequest"])
  })
})

describe("atlassian-bitbucket: opening a pull request", () => {
  const created = { data: { id: 7 } }
  const answers = {
    ...ANSWERS,
    listBitbucketRepoPullRequests: { data: { values: [] } },
    createBitbucketRepoPullRequest: created,
  }

  it("creates the pull request, then reads the created one and its ref list", async () => {
    const { port, calls } = forge(answers)

    const opened = await port.open({ head: "46-export", base: "main", sha: SHA, title: "70: Export", body: "Work item: 70" })

    assert.deepEqual(opened, { number: 7, url: URL })
    const create = calls.find((call) => call.args.name === "createBitbucketRepoPullRequest")!
    assert.equal(create.tool, "executeWrite")
    assert.deepEqual(create.args, {
      name: "createBitbucketRepoPullRequest", cloudId: SITE,
      inputs: {
        workspaceId: "acme", repoId: "app", title: "70: Export",
        sourceBranch: "46-export", targetBranch: "main", description: "Work item: 70",
      },
    })
  })

  it("recovers a create answer that names no id from the open list and the matching branches", async () => {
    let listed = 0
    const recorded = forge({
      ...ANSWERS,
      createBitbucketRepoPullRequest: { data: {} },
      // The created pull request has no id to read, so only the open list can name it.
      getBitbucketRepoPullRequest: (call: Record<string, unknown>) => {
        if ((call.inputs as Record<string, unknown>).prId !== 7) throw new Error("a pull request number is required")
        return { data: PULL }
      },
      listBitbucketRepoPullRequests: () => ({ data: { values: listed++ === 0 ? [] : [
        { id: 7, state: "OPEN", source: { branch: { name: "46-export" } }, destination: { branch: { name: "main" } } },
      ] } }),
    })
    const port = recorded.port

    const opened = await port.open({ head: "46-export", base: "main", sha: SHA, title: "t", body: "b" })

    assert.deepEqual(opened, { number: 7, url: URL })
    assert.equal(recorded.calls.filter((call) => call.args.name === "createBitbucketRepoPullRequest").length, 1, "creation is not retried")
    assert.deepEqual(callNames(recorded.calls).filter((name) => name === "listBitbucketRepoPullRequests").length, 2)
  })
})

describe("atlassian-bitbucket: every call the preset makes", () => {
  /** One call as the server receives it: the meta-tool, the operation name and the inputs. */
  interface ExpectedCall {
    tool: string
    name: string
    inputs: Record<string, unknown>
  }

  const identifiers = { workspaceId: "acme", repoId: "app" }
  const pr = { ...identifiers, prId: 7 }
  const branches = { ...identifiers, include: "46-export", exclude: "main", pagelen: 100 }

  /** Every tool the table reaches, including the create and the open list the other blocks answer locally. */
  const TABLE_ANSWERS: Record<string, Answer> = {
    ...ANSWERS,
    createBitbucketRepoPullRequest: { data: { id: 7 } },
    listBitbucketRepoPullRequests: { data: { values: [] } },
  }

  /**
   * The complete call of each operation, read from the server's own schemas with `discover` on
   * 12 December 2026. The inputs are asserted whole, so a renamed or extra key fails here.
   */
  const CALLS: Array<{ operation: string; scope: Record<string, unknown>; calls: ExpectedCall[] }> = [
    {
      operation: "pull",
      scope: { number: 7 },
      calls: [
        { tool: "executeRead", name: "getBitbucketRepoPullRequest", inputs: pr },
        { tool: "executeRead", name: "listBitbucketRepoCommits", inputs: branches },
      ],
    },
    {
      operation: "read",
      scope: { number: 7 },
      calls: [{ tool: "executeRead", name: "getBitbucketRepoPullRequest", inputs: pr }],
    },
    {
      operation: "commits",
      scope: { number: 7 },
      calls: [
        { tool: "executeRead", name: "getBitbucketRepoPullRequest", inputs: pr },
        { tool: "executeRead", name: "listBitbucketRepoCommits", inputs: branches },
      ],
    },
    {
      operation: "diff",
      scope: { number: 7 },
      calls: [{ tool: "executeRead", name: "getBitbucketRepoPullRequestDiff", inputs: pr }],
    },
    {
      operation: "comments",
      scope: { number: 7 },
      calls: [{ tool: "executeRead", name: "listBitbucketRepoPullRequestComments", inputs: { ...pr, pagelen: 100 } }],
    },
    {
      operation: "find",
      scope: { head: "46-export", base: "main" },
      calls: [{ tool: "executeRead", name: "listBitbucketRepoPullRequests", inputs: { ...identifiers, state: "OPEN", pagelen: 50 } }],
    },
    {
      operation: "open",
      scope: { head: "46-export", base: "main", title: "70: Export", body: "Work item: 70" },
      calls: [
        {
          tool: "executeWrite", name: "createBitbucketRepoPullRequest",
          inputs: {
            ...identifiers, title: "70: Export", sourceBranch: "46-export", targetBranch: "main", description: "Work item: 70",
          },
        },
        { tool: "executeRead", name: "getBitbucketRepoPullRequest", inputs: pr },
        { tool: "executeRead", name: "listBitbucketRepoCommits", inputs: branches },
      ],
    },
    {
      operation: "approve",
      scope: { number: 7 },
      calls: [{ tool: "executeWrite", name: "approveBitbucketRepoPullRequest", inputs: pr }],
    },
    {
      operation: "request-changes",
      scope: { number: 7, text: "Rename the file" },
      calls: [
        { tool: "executeWrite", name: "addBitbucketRepoPullRequestComment", inputs: { ...pr, content: "Rename the file" } },
        { tool: "executeWrite", name: "requestChangesOnBitbucketRepoPullRequest", inputs: pr },
      ],
    },
    {
      operation: "merge",
      scope: { number: 7, strategy: "merge_commit" },
      calls: [
        {
          tool: "executeDestructive", name: "mergeBitbucketRepoPullRequest",
          inputs: { ...pr, mergeStrategy: "merge_commit", closeSourceBranch: false },
        },
      ],
    },
    {
      operation: "decline",
      scope: { number: 7 },
      calls: [{ tool: "executeDestructive", name: "declineBitbucketRepoPullRequest", inputs: pr }],
    },
    {
      operation: "comment",
      scope: { number: 7, text: "One note" },
      calls: [{ tool: "executeWrite", name: "addBitbucketRepoPullRequestComment", inputs: { ...pr, content: "One note" } }],
    },
    {
      operation: "inline-comment",
      scope: { number: 7, path: "src/export.ts", line: 2, text: "Explain this" },
      calls: [
        {
          tool: "executeWrite", name: "addBitbucketRepoPullRequestComment",
          inputs: { ...pr, content: "Explain this", inlinePath: "src/export.ts", inlineToLine: 2 },
        },
      ],
    },
  ]

  /** Runs one operation of the resolved preset and returns the calls as the server receives them. */
  async function callsOf(operation: string, scope: Record<string, unknown>): Promise<unknown> {
    const recorded = recorder(TABLE_ANSWERS)
    const resolved = resolveAdapter("forge", { adapter: "atlassian-bitbucket", options: { cloudId: SITE } }, { projectDir: ".", packages: [] })
    const operations = resolved.options.operations as Record<string, Operation>
    await runOperation(operation, operations[operation]!, {
      ...scope, options: resolved.options, workspace: "acme", repository: "app",
    }, new McpInvoker(recorded.caller, "atlassian-jira"))
    return recorded.calls
  }

  it("covers all thirteen operations", () => {
    assert.equal(CALLS.length, 13)
    assert.deepEqual(CALLS.map((entry) => entry.operation).sort((a, b) => a.localeCompare(b)), [
      "approve", "comment", "comments", "commits", "decline", "diff", "find", "inline-comment", "merge", "open", "pull", "read", "request-changes",
    ])
  })

  for (const entry of CALLS) {
    it(`${entry.operation}: every call names server, tool, operation, site and the complete inputs`, async () => {
      const expected = entry.calls.map((call) => ({
        server: "atlassian-jira", tool: call.tool,
        args: { name: call.name, cloudId: SITE, inputs: call.inputs },
      }))
      assert.deepEqual(await callsOf(entry.operation, entry.scope), expected)
    })
  }
})

/** A repository whose `origin` is the given remote, for the origin checks at creation. */
function repo(origin: string): string {
  const dir = tempDir("dev-rover-atlassian-")
  mkdirSync(path.join(dir, ".git"))
  writeFileSync(path.join(dir, ".git", "config"), `[remote "origin"]\n\turl = ${origin}\n`)
  return dir
}

function context(dir: string, edit: Parameters<typeof testConfig>[0]): AdapterContext {
  const config = testConfig(edit)
  return { projectDir: dir, repoDir: () => dir, templates: loadTemplates(config.plan.templates, { projectDir: ".", requireAcceptanceCriteria: true }), config }
}
