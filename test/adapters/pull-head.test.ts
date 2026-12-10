import assert from "node:assert/strict"
import { existsSync } from "node:fs"
import path from "node:path"
import { describe, it } from "node:test"
import { GitCli } from "../../src/adapters/git.ts"
import { commitFile, git, gitFixture } from "../support/git.ts"

/**
 * A pull request head that exists on the origin only as `refs/pull/7/head`: a branch forked from
 * main, its commit pushed under the pull ref, and no branch of that name anywhere.
 */
function pullSetup() {
  const fx = gitFixture()
  const cli = new GitCli({ repoDir: () => fx.project, worktreeRoot: path.join(fx.root, "worktrees") })
  const base = fx.remoteMain()
  git(fx.project, "fetch", "--quiet", "origin", "main")
  git(fx.project, "checkout", "--quiet", "-B", "pr-branch", "origin/main")
  const head = commitFile(fx.project, "export.ts", "export const rows = []\n")
  git(fx.project, "push", "--quiet", "origin", `${head}:refs/pull/7/head`)
  git(fx.project, "checkout", "--quiet", "-B", "main", "origin/main")
  return { fx, cli, base, head }
}

describe("git adapter — a pull request head", { concurrency: true }, () => {
  it("fetches a head reachable only as refs/pull/<n>/head and starts at the merge-base", async () => {
    const { fx, cli, base, head } = pullSetup()
    // Main moves on after the fork: the pull request's change is only what its head brought.
    const advanced = fx.pushToMain("CHANGELOG.md", "next\n")
    assert.notEqual(advanced, base)

    const checkout = await cli.fetchPull({ number: 7, repo: ".", mainBranch: "main" })

    assert.equal(checkout.workspace.path, path.join(fx.root, "worktrees", "pr-7", "repo"))
    assert.equal(checkout.workspace.baseSha, base, "the fork point, not the advanced base branch")
    assert.equal(git(checkout.workspace.path, "rev-parse", "HEAD"), head)
    assert.equal(git(checkout.workspace.path, "branch", "--show-current"), "", "the head is checked out detached")
    assert.equal(git(checkout.workspace.path, "diff", "--name-only", checkout.workspace.baseSha), "export.ts")
  })

  it("checks out the commit the pull ref holds now, not the one a forge read named earlier", async () => {
    const { fx, cli, head } = pullSetup()
    // The forge read named `head`; by the time of the fetch another push moved the pull ref on.
    git(fx.project, "checkout", "--quiet", "pr-branch")
    const moved = commitFile(fx.project, "export.ts", "export const rows = ['a']\n")
    git(fx.project, "push", "--quiet", "origin", `${moved}:refs/pull/7/head`)

    const checkout = await cli.fetchPull({ number: 7, repo: ".", mainBranch: "main" })

    assert.equal(await cli.head(checkout.workspace), moved, "the reviewer reads what the ref holds now")
    assert.notEqual(await cli.head(checkout.workspace), head, "not the sha the forge read before the push")
  })

  it("removes the worktree and the ref on request, and a second removal is harmless", async () => {
    const { fx, cli } = pullSetup()
    const checkout = await cli.fetchPull({ number: 7, repo: ".", mainBranch: "main" })
    assert.equal(existsSync(checkout.workspace.path), true)

    await cli.releasePull(checkout)

    assert.equal(existsSync(checkout.workspace.path), false)
    assert.equal(git(fx.project, "worktree", "list").includes("pr-7"), false)
    assert.equal(git(fx.project, "for-each-ref", "--format=%(refname)", "refs/dev-rover"), "")
    await cli.releasePull(checkout)
  })

  it("fails when the head cannot be fetched", async () => {
    const { cli } = pullSetup()

    await assert.rejects(cli.fetchPull({ number: 8, repo: ".", mainBranch: "main" }), /couldn't find remote ref|not our ref/)
  })

  it("reuses a leftover worktree of the same head instead of adding a second one", async () => {
    const { cli } = pullSetup()
    const first = await cli.fetchPull({ number: 7, repo: ".", mainBranch: "main" })
    const second = await cli.fetchPull({ number: 7, repo: ".", mainBranch: "main" })

    assert.equal(second.workspace.path, first.workspace.path)
    assert.equal(existsSync(second.workspace.path), true)
    await cli.releasePull(second)
    assert.equal(existsSync(first.workspace.path), false)
  })

  it("tells whether a previous review head is still reachable", async () => {
    const { cli, base, head } = pullSetup()
    const checkout = await cli.fetchPull({ number: 7, repo: ".", mainBranch: "main" })

    assert.equal(await cli.contains(checkout.workspace, head), true)
    assert.equal(await cli.contains(checkout.workspace, base), true)
    assert.equal(await cli.contains(checkout.workspace, "f".repeat(40)), false, "a commit dropped by a force-push")
    assert.equal(await cli.contains(checkout.workspace, "--output=elsewhere"), false, "a recorded head is never an option")
  })
})

