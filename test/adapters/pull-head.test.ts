import assert from "node:assert/strict"
import { existsSync } from "node:fs"
import path from "node:path"
import { describe, it } from "node:test"
import { GitCli } from "../../src/adapters/git.ts"
import { commitFile, copyGitFixture, git, gitFixture } from "../support/git.ts"

/**
 * A pull request head that exists on the origin only as `refs/pull/7/head`: a branch forked from
 * main, its commit pushed under the pull ref, and no branch of that name anywhere.
 */
const templates = new Map<string, ReturnType<typeof gitFixture>>()
const templateData = new Map<string, { base: string; head: string }>()

function pullSetup() {
  let data = templateData.get("pull")
  if (!data) {
    const fx = gitFixture()
    const base = fx.remoteMain()
    git(fx.project, "fetch", "--quiet", "origin", "main")
    git(fx.project, "checkout", "--quiet", "-B", "pr-branch", "origin/main")
    const head = commitFile(fx.project, "export.ts", "export const rows = []\n")
    git(fx.project, "push", "--quiet", "origin", `${head}:refs/pull/7/head`)
    git(fx.project, "checkout", "--quiet", "-B", "main", "origin/main")
    data = { base, head }
    templateData.set("pull", data)
    templates.set("pull", fx)
  }
  const fx = copyGitFixture(templates.get("pull")!, "dev-rover-pull-pull-")
  const cli = new GitCli({ repoDir: () => fx.project, worktreeRoot: path.join(fx.root, "worktrees") })
  return { fx, cli, base: data.base, head: data.head }
}

/**
 * A head that exists on the origin only as a branch, the shape a Bitbucket Cloud pull request has:
 * no `refs/pull/<n>/head` is served at all.
 */
function branchSetup() {
  let data = templateData.get("branch")
  if (!data) {
    const fx = gitFixture()
    const base = fx.remoteMain()
    git(fx.project, "fetch", "--quiet", "origin", "main")
    git(fx.project, "checkout", "--quiet", "-B", "feature/x", "origin/main")
    const head = commitFile(fx.project, "export.ts", "export const rows = []\n")
    git(fx.project, "push", "--quiet", "origin", `${head}:refs/heads/feature/x`)
    git(fx.project, "checkout", "--quiet", "-B", "main", "origin/main")
    data = { base, head }
    templateData.set("branch", data)
    templates.set("branch", fx)
  }
  const fx = copyGitFixture(templates.get("branch")!, "dev-rover-pull-branch-")
  const cli = new GitCli({ repoDir: () => fx.project, worktreeRoot: path.join(fx.root, "worktrees") })
  return { fx, cli, base: data.base, head: data.head }
}

/**
 * A head the project has never fetched: committed in another clone and pushed only under the pull
 * ref, so a later force-push leaves the forge's old sha unreachable from this repository too.
 */
function remoteHeadSetup() {
  let data = templateData.get("remote")
  if (!data) {
    const fx = gitFixture()
    const base = fx.remoteMain()
    const author = fx.clone("author")
    git(author, "fetch", "--quiet", "origin")
    git(author, "checkout", "--quiet", "-B", "feature/x", "origin/main")
    const head = commitFile(author, "export.ts", "export const rows = []\n")
    git(author, "push", "--quiet", "origin", `${head}:refs/pull/7/head`)
    data = { base, head }
    templateData.set("remote", data)
    templates.set("remote", fx)
  }
  const fx = copyGitFixture(templates.get("remote")!, "dev-rover-pull-remote-")
  const cli = new GitCli({ repoDir: () => fx.project, worktreeRoot: path.join(fx.root, "worktrees") })
  return { fx, cli, base: data.base, head: data.head, author: path.join(fx.root, "author") }
}

/** What the review asks the git port for: the number, the base branch and the forge's head. */
function request(input: { number?: number; headSha: string; headRef?: string; fork?: boolean }) {
  return {
    number: input.number ?? 7,
    repo: ".",
    mainBranch: "main",
    headSha: input.headSha,
    headRef: input.headRef ?? "pr-branch",
    fork: input.fork ?? false,
  }
}

function devRoverRefs(fx: { project: string }): string {
  return git(fx.project, "for-each-ref", "--format=%(refname)", "refs/dev-rover")
}

describe("git adapter — a pull request head", { concurrency: true }, () => {
  it("fetches a head reachable only as refs/pull/<n>/head and starts at the merge-base", async () => {
    const { fx, cli, base, head } = pullSetup()
    // Main moves on after the fork: the pull request's change is only what its head brought.
    const advanced = fx.pushToMain("CHANGELOG.md", "next\n")
    assert.notEqual(advanced, base)

    const checkout = await cli.fetchPull(request({ headSha: head }))

    assert.equal(checkout.workspace.path, path.join(fx.root, "worktrees", "pr-7", "repo"))
    assert.equal(checkout.workspace.baseSha, base, "the fork point, not the advanced base branch")
    assert.equal(git(checkout.workspace.path, "rev-parse", "HEAD"), head)
    assert.equal(git(checkout.workspace.path, "branch", "--show-current"), "", "the head is checked out detached")
    assert.equal(git(checkout.workspace.path, "diff", "--name-only", checkout.workspace.baseSha), "export.ts")
    assert.deepEqual(checkout.refs, ["refs/dev-rover/pulls/7/pull"])
  })

  it("checks out the forge's head from its branch when origin serves no pull ref", async () => {
    const { fx, cli, base, head } = branchSetup()

    const checkout = await cli.fetchPull(request({ number: 8, headSha: head, headRef: "feature/x" }))

    assert.equal(checkout.workspace.path, path.join(fx.root, "worktrees", "pr-8", "repo"))
    assert.equal(checkout.workspace.baseSha, base, "the fork point of the source branch")
    assert.equal(git(checkout.workspace.path, "rev-parse", "HEAD"), head, "exactly the sha the forge read named")
    assert.equal(git(checkout.workspace.path, "branch", "--show-current"), "", "the head is checked out detached")
    assert.equal(git(checkout.workspace.path, "diff", "--name-only", checkout.workspace.baseSha), "export.ts")
    assert.deepEqual(checkout.refs, ["refs/dev-rover/pulls/8/branch"])
  })

  it("keeps the GitHub fork path working from the pull ref", async () => {
    const { cli, head } = pullSetup()

    const checkout = await cli.fetchPull(request({ headSha: head, fork: true }))

    assert.equal(git(checkout.workspace.path, "rev-parse", "HEAD"), head)
    assert.equal(git(checkout.workspace.path, "branch", "--show-current"), "")
    assert.equal(existsSync(checkout.workspace.path), true)
    assert.deepEqual(checkout.refs, ["refs/dev-rover/pulls/7/pull"], "the pull ref materialises a fork's head")
  })

  it("refuses a pull ref that now serves another commit, naming the ref, both shas and no checkout", async () => {
    const { fx, cli, author, head } = remoteHeadSetup()
    // An unrelated force-push moved the pull ref on before the fetch, and the forge's old head is gone.
    git(author, "checkout", "--quiet", "--orphan", "moved")
    const moved = commitFile(author, "moved.txt", "moved\n")
    git(author, "push", "--quiet", "--force", "origin", `${moved}:refs/pull/7/head`)
    // The forge's old head is now unreachable on origin too: nothing can serve it any more.
    git(fx.origin, "gc", "--prune=now", "--quiet")

    await assert.rejects(cli.fetchPull(request({ headSha: head })), (error: Error) => {
      assert.match(error.message, /the head moved since the read/)
      assert.match(error.message, /`refs\/pull\/7\/head`/)
      assert.ok(error.message.includes(moved.slice(0, 7)), error.message)
      assert.ok(error.message.includes(head.slice(0, 7)), error.message)
      assert.doesNotMatch(error.message, /fatal:/)
      return true
    })
    assert.equal(existsSync(path.join(fx.root, "worktrees", "pr-7")), false, "no worktree is added")
    assert.equal(devRoverRefs(fx), "", "the refs the attempt wrote are deleted")
  })

  it("tries the source branch after a moved pull ref, checks out the forge's head and releases every ref", async () => {
    const { fx, cli, head } = pullSetup()
    // The pull ref moved on, while the source branch still serves the head the forge read.
    git(fx.project, "push", "--quiet", "origin", `${head}:refs/heads/pr-branch`)
    git(fx.project, "checkout", "--quiet", "--orphan", "moved")
    const moved = commitFile(fx.project, "moved.txt", "moved\n")
    git(fx.project, "push", "--quiet", "--force", "origin", `${moved}:refs/pull/7/head`)
    git(fx.project, "checkout", "--quiet", "-B", "main", "origin/main")

    const checkout = await cli.fetchPull(request({ headSha: head }))

    assert.equal(git(checkout.workspace.path, "rev-parse", "HEAD"), head, "the first exact match wins")
    assert.deepEqual(checkout.refs, ["refs/dev-rover/pulls/7/pull", "refs/dev-rover/pulls/7/branch"])
    await cli.releasePull(checkout)
    assert.equal(existsSync(checkout.workspace.path), false)
    assert.equal(devRoverRefs(fx), "", "every ref the attempt wrote is deleted")
  })

  it("removes the worktree and the refs on request, and a second removal is harmless", async () => {
    const { fx, cli, head } = pullSetup()
    const checkout = await cli.fetchPull(request({ headSha: head }))
    assert.equal(existsSync(checkout.workspace.path), true)

    await cli.releasePull(checkout)

    assert.equal(existsSync(checkout.workspace.path), false)
    assert.equal(git(fx.project, "worktree", "list").includes("pr-7"), false)
    assert.equal(devRoverRefs(fx), "")
    await cli.releasePull(checkout)
  })

  it("refuses in one line, with no raw git stderr, when no candidate resolves", async () => {
    const { fx, cli } = pullSetup()
    const missing = "f".repeat(40)

    await assert.rejects(cli.fetchPull(request({ number: 8, headSha: missing, headRef: "feature/x" })), (error: Error) => {
      assert.equal(
        error.message,
        "origin served neither `refs/pull/8/head`, nor `refs/heads/feature/x`, nor the head commit `fffffff`. "
          + "Check that the source branch still exists and that origin is reachable, then run `/dev-rover pr 8` again.",
      )
      assert.doesNotMatch(error.message, /fatal:|couldn't find|not our ref/i)
      return true
    })
    assert.equal(devRoverRefs(fx), "", "no ref is left behind")
    assert.equal(existsSync(path.join(fx.root, "worktrees", "pr-8")), false, "no worktree is added")
  })

  it("never matches a fork's head against a same-named branch of the base repository", async () => {
    const { cli, author, base } = remoteHeadSetup()
    // A base branch with the source branch's name, serving another commit than the fork's head.
    git(author, "push", "--quiet", "origin", `${base}:refs/heads/feature/x`)
    git(author, "checkout", "--quiet", "-B", "feature/x", "origin/main")
    const localOnly = commitFile(author, "only-local.ts", "export const local = true\n")

    await assert.rejects(cli.fetchPull(request({ number: 8, headSha: localOnly, headRef: "feature/x", fork: true })), (error: Error) => {
      assert.match(error.message, /`refs\/pull\/8\/head`/)
      assert.ok(error.message.includes(localOnly.slice(0, 7)), error.message)
      assert.doesNotMatch(error.message, /refs\/heads\/feature\/x/, "a fork's head is never matched against the base branch")
      return true
    })
    // The same remote, read as not-a-fork, does try that branch: the candidate exists.
    await assert.rejects(cli.fetchPull(request({ number: 8, headSha: localOnly, headRef: "feature/x" })), /`refs\/heads\/feature\/x` now serves/)
  })

  it("tells whether a previous review head is still reachable", async () => {
    const { cli, base, head } = pullSetup()
    const checkout = await cli.fetchPull(request({ headSha: head }))

    assert.equal(await cli.contains(checkout.workspace, head), true)
    assert.equal(await cli.contains(checkout.workspace, base), true)
    assert.equal(await cli.contains(checkout.workspace, "f".repeat(40)), false, "a commit dropped by a force-push")
    assert.equal(await cli.contains(checkout.workspace, "--output=elsewhere"), false, "a recorded head is never an option")
  })

  it("reuses a leftover worktree of the same head instead of adding a second one", async () => {
    const { cli, head } = pullSetup()
    const first = await cli.fetchPull(request({ headSha: head }))
    const second = await cli.fetchPull(request({ headSha: head }))

    assert.equal(second.workspace.path, first.workspace.path)
    assert.equal(existsSync(second.workspace.path), true)
    await cli.releasePull(second)
    assert.equal(existsSync(first.workspace.path), false)
  })
})
