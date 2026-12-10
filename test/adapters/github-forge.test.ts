import assert from "node:assert/strict"
import { it } from "node:test"
import createGithub, { githubForge, githubRepository, ghFailure } from "../../presets/github/forge.ts"
import { git, gitFixture } from "../support/git.ts"

const head = "dev-rover/ABC-1"
const base = "main"
const sha = "a".repeat(40)
const mergeSha = "b".repeat(40)
const url = "https://github.com/acme/app/pull/7"
const input = { head, base, sha, title: "ABC-1: Title with spaces", body: "line one\nline two" }
const record = { number: 7, html_url: url, state: "open", head: { ref: head, sha, repo: { full_name: "acme/app" } }, base: { ref: base, repo: { full_name: "acme/app" } } }

it("creates a PR with a JSON body and reads the actual squash-merge SHA", async () => {
  const forge = githubForge("acme/app", async (args, stdin) => {
    if (args.includes("POST")) {
      assert.deepEqual(JSON.parse(stdin!), { head, base, title: input.title, body: input.body })
      return record
    }
    if (args.includes("--slurp")) {
      assert.ok(args.includes(`head=acme:${head}`))
      return [[]]
    }
    assert.equal(args[0], "repos/acme/app/pulls/7")
    return { ...record, state: "closed", merged: true, merge_commit_sha: mergeSha }
  })
  assert.deepEqual(await forge.open(input), { number: 7, url })
  assert.deepEqual(await forge.read({ number: 7, url, head, base }), { status: "merged", headSha: sha, mergeSha })
})

it("recovers a matching PR without creating another one and rejects a mismatched PR", async () => {
  const forge = githubForge("acme/app", async (args) => {
    assert.ok(!args.includes("POST"))
    return args.includes("--slurp")
      ? [[{ ...record, state: "closed", merged_at: "2026-01-01T00:00:00Z" }]]
      : { ...record, base: { ...record.base, ref: "other" } }
  })
  assert.deepEqual(await forge.open(input), { number: 7, url })
  await assert.rejects(forge.read({ number: 7, url, head, base }), /unexpected pull request/)
})

const pullRecord = {
  number: 7,
  html_url: url,
  title: "Export invoices as CSV",
  body: "Users need a CSV export of the invoice list.",
  user: { login: "octocat" },
  state: "open",
  merged: false,
  draft: false,
  base: { ref: base, repo: { full_name: "acme/app" } },
  head: { ref: "46-export", sha, repo: { full_name: "acme/app" } },
}

/** The GitHub answers of one pull request read, by the endpoint each call names. */
function pullApi(answers: {
  pull?: unknown
  commits?: unknown[]
  files?: unknown[]
  issueComments?: unknown[]
  reviewComments?: unknown[]
}) {
  return async (args: string[]): Promise<unknown> => {
    const endpoint = args[0]!
    if (endpoint === "repos/acme/app/pulls/7/commits") return answers.commits ?? []
    if (endpoint === "repos/acme/app/pulls/7/files") return answers.files ?? []
    if (endpoint === "repos/acme/app/issues/7/comments") return answers.issueComments ?? []
    if (endpoint === "repos/acme/app/pulls/7/comments") return answers.reviewComments ?? []
    assert.equal(endpoint, "repos/acme/app/pulls/7")
    return answers.pull ?? pullRecord
  }
}

it("reads a pull request with its commits, its files and its comment ids", async () => {
  const forge = githubForge("acme/app", pullApi({
    commits: [
      [{ sha: "1".repeat(40), commit: { message: "Add the export endpoint\n\nWhy it exists.", author: { name: "Octo Cat" } }, author: { login: "octocat" } }],
      [{ sha, commit: { message: "Add the button", author: { name: "Octo Cat" } }, author: null }],
    ],
    files: [[
      { filename: "src/export.ts", status: "modified", additions: 12, deletions: 3, patch: "@@ -1 +1 @@" },
      { filename: "assets/logo.png", status: "modified", additions: 0, deletions: 0 },
    ]],
    issueComments: [[{ id: 1 }, { id: 3 }]],
    reviewComments: [[{ id: 2 }]],
  }))
  const read = await forge.pull!({ number: 7 })
  assert.deepEqual(read, {
    number: 7, url, title: "Export invoices as CSV", description: "Users need a CSV export of the invoice list.", author: "octocat",
    state: "open", merged: false, draft: false,
    base, headSha: sha, headRef: "46-export", headRepo: "acme/app", fork: false,
    commits: [
      { sha: "1".repeat(40), subject: "Add the export endpoint", author: "octocat" },
      { sha, subject: "Add the button", author: "Octo Cat" },
    ],
    files: [
      { path: "src/export.ts", status: "modified", additions: 12, deletions: 3, patch: "@@ -1 +1 @@" },
      { path: "assets/logo.png", status: "modified", additions: 0, deletions: 0 },
    ],
    filesTruncated: false,
    comments: ["issue:1", "issue:3", "review:2"],
  })
  assert.equal(Object.hasOwn(read.files[1]!, "patch"), false, "an omitted patch is not an empty one")
})

it("reads no description when the pull request body is empty", async () => {
  const forge = githubForge("acme/app", pullApi({ pull: { ...pullRecord, body: null } }))
  assert.equal(Object.hasOwn(await forge.pull!({ number: 7 }), "description"), false)
})

it("reads a fork through the base repository and names the head repository", async () => {
  const forge = githubForge("acme/app", pullApi({
    pull: { ...pullRecord, head: { ref: "46-export", sha, repo: { full_name: "someone/app" } } },
  }))
  const read = await forge.pull!({ number: 7 })
  assert.equal(read.fork, true)
  assert.equal(read.headRepo, "someone/app")
})

it("reports a deleted head repository as absent", async () => {
  const forge = githubForge("acme/app", pullApi({ pull: { ...pullRecord, head: { ref: "46-export", sha, repo: null } } }))
  const read = await forge.pull!({ number: 7 })
  assert.equal(read.headRepo, undefined)
  assert.equal(read.fork, false)
})

it("says the file list stops at GitHub's cap of 3 000 files", async () => {
  const files = Array.from({ length: 3000 }, (_, index) => ({ filename: `file-${index}.ts`, status: "modified", additions: 0, deletions: 0 }))
  const forge = githubForge("acme/app", pullApi({ files: [files] }))
  assert.equal((await forge.pull!({ number: 7 })).filesTruncated, true)
})

it("rejects a pull request answer of an unexpected shape", async () => {
  const forge = githubForge("acme/app", pullApi({ pull: { ...pullRecord, head: { ref: "46-export", sha: "not-a-sha" } } }))
  await assert.rejects(forge.pull!({ number: 7 }), /unexpected answer/)
})

it("names a pull request the repository does not have", async () => {
  const forge = githubForge("acme/app", async () => {
    throw new Error("GitHub CLI request failed: gh: Not Found (HTTP 404)")
  })
  await assert.rejects(forge.pull!({ number: 7 }), /pull request #7 was not found in acme\/app/)
})

it("turns a failed sign-in into the one step that fixes it", () => {
  assert.match(ghFailure("gh: Bad credentials (HTTP 401)"), /not authenticated or does not have access[\s\S]+gh auth login --hostname github.com/)
  assert.match(ghFailure("HTTP 403: Resource not accessible by integration"), /gh auth login/)
  assert.match(ghFailure("gh: Not logged in to any GitHub hosts"), /gh auth login/)
  assert.equal(ghFailure("gh: Server Error (HTTP 502)"), "GitHub CLI request failed: gh: Server Error (HTTP 502)")
})

it("requires one GitHub repository for both fetching and pushing", async () => {
  const { project } = gitFixture("app")
  git(project, "remote", "set-url", "origin", "git@github.com:acme/app.git")
  assert.equal(await githubRepository(project), "acme/app")
  git(project, "remote", "set-url", "--push", "origin", "https://github.com/acme/other.git")
  await assert.rejects(githubRepository(project), /same origin repository/)
})

/** One verdict call: the arguments it was made with, and its answer. */
function verdictApi(answer: unknown = { html_url: "https://github.com/acme/app/pull/7#pullrequestreview-1" }) {
  const calls: Array<{ args: string[]; body?: unknown }> = []
  const api = async (args: string[], stdin?: string): Promise<unknown> => {
    calls.push({ args, ...(stdin !== undefined ? { body: JSON.parse(stdin) } : {}) })
    return answer
  }
  return { calls, api }
}

it("declares the five verdict actions in presentation order", async () => {
  const forge = githubForge("acme/app", async () => ({}))
  assert.deepEqual(await forge.actions(), ["approve", "request-changes", "comment", "merge", "close"])
})

it("approves with a review event, sending the body only when there is text", async () => {
  const bare = verdictApi()
  await githubForge("acme/app", bare.api).verdict({ number: 7, action: "approve", headSha: sha })
  assert.deepEqual(bare.calls, [{ args: ["repos/acme/app/pulls/7/reviews", "--method", "POST", "--input", "-"], body: { event: "APPROVE" } }])

  const withText = verdictApi()
  await githubForge("acme/app", withText.api).verdict({ number: 7, action: "approve", headSha: sha, text: "Looks good" })
  assert.deepEqual(withText.calls[0]?.body, { event: "APPROVE", body: "Looks good" })
})

it("requests changes with a review event and the human's text", async () => {
  const { calls, api } = verdictApi()
  await githubForge("acme/app", api).verdict({ number: 7, action: "request-changes", headSha: sha, text: "Name it differently" })
  assert.deepEqual(calls, [{
    args: ["repos/acme/app/pulls/7/reviews", "--method", "POST", "--input", "-"],
    body: { event: "REQUEST_CHANGES", body: "Name it differently" },
  }])
})

it("comments on the conversation, not as a review", async () => {
  const { calls, api } = verdictApi({ html_url: "https://github.com/acme/app/pull/7#issuecomment-1" })
  assert.deepEqual(await githubForge("acme/app", api).verdict({ number: 7, action: "comment", headSha: sha, text: "A note" }), {
    url: "https://github.com/acme/app/pull/7#issuecomment-1",
  })
  assert.deepEqual(calls, [{
    args: ["repos/acme/app/issues/7/comments", "--method", "POST", "--input", "-"],
    body: { body: "A note" },
  }])
})

it("merges with the project's method, pinned to the confirmed head", async () => {
  const { calls, api } = verdictApi({ sha: mergeSha, merged: true })
  await githubForge("acme/app", api, { mergeMethod: "squash" }).verdict({ number: 7, action: "merge", headSha: sha, mergeMethod: "squash" })
  assert.deepEqual(calls, [{
    args: ["repos/acme/app/pulls/7/merge", "--method", "PUT", "--input", "-"],
    body: { merge_method: "squash", sha },
  }])
})

it("closes the pull request with a PATCH of its state", async () => {
  const { calls, api } = verdictApi({ html_url: url })
  await githubForge("acme/app", api).verdict({ number: 7, action: "close", headSha: sha })
  assert.deepEqual(calls, [{
    args: ["repos/acme/app/pulls/7", "--method", "PATCH", "--input", "-"],
    body: { state: "closed" },
  }])
})

it("reports a refused merge after one call, with the forge's own message", async () => {
  for (const [status, reason] of [["405", "not mergeable"], ["409", "head branch was modified"]] as const) {
    let calls = 0
    const api = async (): Promise<unknown> => {
      calls++
      throw new Error(`GitHub CLI request failed: gh: Pull Request is ${reason} (HTTP ${status})`)
    }
    await assert.rejects(
      githubForge("acme/app", api).verdict({ number: 7, action: "merge", headSha: sha }),
      (error: unknown) => {
        assert.ok(error instanceof Error)
        assert.match(error.message, new RegExp(`HTTP ${status}`))
        assert.match(error.message, new RegExp(reason))
        return true
      },
    )
    assert.equal(calls, 1, `a ${status} is not retried`)
  }
})

/** One published review: the two calls it makes and the answers they receive. */
function reviewApi(answers: { review?: unknown; comments?: unknown[] } = {}) {
  const calls: Array<{ args: string[]; body?: unknown }> = []
  const api = async (args: string[], stdin?: string): Promise<unknown> => {
    calls.push({ args, ...(stdin !== undefined ? { body: JSON.parse(stdin) } : {}) })
    if (args[0] === "repos/acme/app/pulls/7/reviews/42/comments") return answers.comments ?? []
    return answers.review ?? { id: 42, html_url: `${url}#pullrequestreview-42` }
  }
  return { calls, api }
}

it("posts one review on the head with its inline comments and reads their ids back", async () => {
  const { calls, api } = reviewApi({ comments: [[{ id: 11 }, { id: 12 }]] })
  const review = await githubForge("acme/app", api).publishReview!({
    number: 7,
    headSha: sha,
    body: "<!-- dev-rover:review -->\nthe summary",
    comments: [
      { path: "src/export.ts", line: 12, body: "<!-- dev-rover:review -->\none" },
      { path: "src/export.ts", line: 20, body: "<!-- dev-rover:review -->\ntwo" },
    ],
  })
  assert.deepEqual(review, { reviewId: 42, commentIds: [11, 12], url: `${url}#pullrequestreview-42` })
  assert.deepEqual(calls[0], {
    args: ["repos/acme/app/pulls/7/reviews", "--method", "POST", "--input", "-"],
    body: {
      commit_id: sha,
      event: "COMMENT",
      body: "<!-- dev-rover:review -->\nthe summary",
      comments: [
        { path: "src/export.ts", line: 12, side: "RIGHT", body: "<!-- dev-rover:review -->\none" },
        { path: "src/export.ts", line: 20, side: "RIGHT", body: "<!-- dev-rover:review -->\ntwo" },
      ],
    },
  })
  assert.deepEqual(calls[1]?.args.slice(0, 4), ["repos/acme/app/pulls/7/reviews/42/comments", "--method", "GET", "--paginate"])
})

it("posts a review with no inline comment in one call, without a comments member", async () => {
  const { calls, api } = reviewApi()
  const review = await githubForge("acme/app", api).publishReview!({ number: 7, headSha: sha, body: "the summary", comments: [] })
  assert.deepEqual(review, { reviewId: 42, commentIds: [], url: `${url}#pullrequestreview-42` })
  assert.equal(calls.length, 1, "no comment list is read when none was posted")
  assert.deepEqual(calls[0]?.body, { commit_id: sha, event: "COMMENT", body: "the summary" })
})

it("reports a failed review after one call, with the forge's own message", async () => {
  let calls = 0
  const api = async (): Promise<unknown> => {
    calls++
    throw new Error("GitHub CLI request failed: gh: Unprocessable Entity (HTTP 422)")
  }
  await assert.rejects(
    githubForge("acme/app", api).publishReview!({ number: 7, headSha: sha, body: "the summary", comments: [] }),
    /HTTP 422/,
  )
  assert.equal(calls, 1, "a refused review is not retried")
})

it("reports an unexpected review answer instead of recording a guessed id", async () => {
  const { api } = reviewApi({ review: { html_url: url } })
  await assert.rejects(
    githubForge("acme/app", api).publishReview!({ number: 7, headSha: sha, body: "the summary", comments: [] }),
    /unexpected answer for pull request #7/,
  )
})

it("refuses to create the adapter with a merge method GitHub does not perform", async () => {
  await assert.rejects(
    createGithub({ merge_method: "fast-forward" }, { projectDir: ".", templates: {} as never, shell: (() => {}) as never }),
    (error: unknown) => {
      assert.ok(error instanceof Error)
      assert.match(error.message, /forge\.options\.merge_method/)
      assert.match(error.message, /"merge", "squash" or "rebase"/)
      return true
    },
  )
})
