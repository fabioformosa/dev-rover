import assert from "node:assert/strict"
import { mkdirSync, existsSync, rmSync, writeFileSync } from "node:fs"
import path from "node:path"
import { describe, it } from "node:test"
import { GitCli } from "../../src/adapters/git.ts"
import { commitFile, git, gitFixture } from "../support/git.ts"

function setup() {
  const fx = gitFixture()
  const cli = new GitCli({ repoDir: () => fx.project, worktreeRoot: path.join(fx.root, "worktrees") })
  const workspace = () => cli.createWorkspace({ taskId: "DR-1", repo: ".", branch: "dev-rover/DR-1-x", mainBranch: "main" })
  return { fx, cli, workspace }
}

describe("git adapter — workspaces", { concurrency: true }, () => {
  it("reads the default branch from the remote, both main and the historical master", async () => {
    const { fx, cli } = setup()
    assert.equal(await cli.defaultBranch("."), "main")

    // A repository that still calls its default branch master: both names exist, HEAD decides.
    git(fx.project, "branch", "master", "main")
    git(fx.project, "push", "--quiet", "origin", "master")
    git(fx.origin, "symbolic-ref", "HEAD", "refs/heads/master")

    assert.equal(await cli.defaultBranch("."), "master")

    // And a workspace can start from it: exactly the path that used to fail on `fetch origin main`.
    const ws = await cli.createWorkspace({ taskId: "DR-1", repo: ".", branch: "dev-rover/DR-1-x", mainBranch: "master" })
    assert.equal(ws.baseSha, git(fx.origin, "rev-parse", "master"))
  })

  it("refuses to guess the default branch of a repository without origin", async () => {
    const { fx, cli } = setup()
    git(fx.project, "remote", "remove", "origin")

    await assert.rejects(cli.defaultBranch("."), /has no remote "origin"/)
  })

  it("falls back to the only name a default branch has had when the remote's HEAD is dangling", async () => {
    const { fx, cli } = setup()
    git(fx.origin, "symbolic-ref", "HEAD", "refs/heads/gone")

    assert.equal(await cli.defaultBranch("."), "main")
  })

  it("asks instead of choosing when both main and master exist and the remote's HEAD names neither", async () => {
    const { fx, cli } = setup()
    git(fx.project, "branch", "master", "main")
    git(fx.project, "push", "--quiet", "origin", "master")
    git(fx.origin, "symbolic-ref", "HEAD", "refs/heads/gone")

    await assert.rejects(cli.defaultBranch("."), /both main and master.*set vcs\.main_branch/)
  })

  it("creates the worktrees of runs going at the same time on one repository", async () => {
    const { fx, cli } = setup()

    const created = await Promise.all([1, 2, 3, 4].map((n) => cli.createWorkspace({ taskId: `DR-${n}`, repo: ".", branch: `dev-rover/DR-${n}-x`, mainBranch: "main" })))
    await Promise.all(created.map((ws, n) => {
      writeFileSync(path.join(ws.path, `f${n}.txt`), "x\n")
      return cli.publish(ws)
    }))

    assert.deepEqual(created.map((ws) => git(ws.path, "branch", "--show-current")), ["dev-rover/DR-1-x", "dev-rover/DR-2-x", "dev-rover/DR-3-x", "dev-rover/DR-4-x"])
    assert.equal(git(fx.origin, "branch", "--list", "dev-rover/*").split("\n").length, 4)
  })

  it("creates a worktree on a new branch from the remote main", async () => {
    const { fx, workspace } = setup()

    const ws = await workspace()

    assert.equal(ws.path, path.join(fx.root, "worktrees", "DR-1", "repo"))
    assert.equal(git(ws.path, "branch", "--show-current"), "dev-rover/DR-1-x")
    assert.equal(ws.baseSha, fx.remoteMain())
  })

  it("reuses the worktree when it exists", async () => {
    const { workspace } = setup()
    const first = await workspace()

    const second = await workspace()

    assert.equal(second.path, first.path)
  })

  it("reports the commit the worktree has checked out", async () => {
    const { cli, workspace } = setup()
    const ws = await workspace()

    assert.equal(await cli.head(ws), git(ws.path, "rev-parse", "HEAD"))
  })

  it("refuses a repository without the remote it merges through", async () => {
    const { fx, cli } = setup()
    git(fx.project, "remote", "remove", "origin")

    await assert.rejects(cli.createWorkspace({ taskId: "DR-1", repo: ".", branch: "b", mainBranch: "main" }), /has no remote "origin"/)
  })

  it("never takes over a folder that is not its worktree, even inside a repository", async () => {
    const fx = gitFixture()
    // The worktree root inside the project: every folder there is "inside a work tree".
    const cli = new GitCli({ repoDir: () => fx.project, worktreeRoot: path.join(fx.project, "wt") })
    mkdirSync(path.join(fx.project, "wt", "DR-1", "repo"), { recursive: true })
    writeFileSync(path.join(fx.project, "wt", "DR-1", "repo", "keep.txt"), "mine\n")

    await assert.rejects(cli.createWorkspace({ taskId: "DR-1", repo: ".", branch: "dev-rover/DR-1-x", mainBranch: "main" }), /already exists/)
    await assert.rejects(cli.merge({ repo: ".", path: path.join(fx.project, "wt", "DR-1", "repo"), branch: "dev-rover/DR-1-x", baseSha: "x" }, "main"), /not a worktree of \./)
    assert.equal(git(fx.project, "branch", "--show-current"), "main")
  })

  it("gives repositories with the same folder name worktrees of their own", async () => {
    const a = gitFixture("api")
    const b = gitFixture("api")
    const root = path.join(a.root, "worktrees")
    const cli = new GitCli({ repoDir: (repo) => (repo === "billing-api" ? a.project : b.project), worktreeRoot: root })

    const first = await cli.createWorkspace({ taskId: "DR-1", repo: "billing-api", branch: "dev-rover/DR-1-x", mainBranch: "main" })
    const second = await cli.createWorkspace({ taskId: "DR-1", repo: "ledger-api", branch: "dev-rover/DR-1-x", mainBranch: "main" })

    assert.notEqual(first.path, second.path)
    assert.equal(path.basename(second.path), "ledger-api")
  })

  it("refuses a branch name git would read as something else", async () => {
    const { cli } = setup()

    await assert.rejects(cli.createWorkspace({ taskId: "DR-1", repo: ".", branch: "--upload-pack=x", mainBranch: "main" }), /not a valid branch name/)
    await assert.rejects(cli.createWorkspace({ taskId: "DR-1", repo: ".", branch: "a..b", mainBranch: "main" }), /not a valid branch name/)
  })

  it("refuses a main branch git would read as an option, chosen by the remote or by the config", async () => {
    const { fx, cli, workspace } = setup()
    // A ref may begin with "-": a remote can publish it and name it HEAD, and the next fetch of it
    // would hand the payload to git as an option (--upload-pack runs a command).
    git(fx.project, "push", "--quiet", "origin", "HEAD:refs/heads/--upload-pack=payload")
    git(fx.origin, "symbolic-ref", "HEAD", "refs/heads/--upload-pack=payload")

    await assert.rejects(cli.defaultBranch("."), /is not a valid main branch name/)

    await assert.rejects(
      cli.createWorkspace({ taskId: "DR-1", repo: ".", branch: "dev-rover/DR-1-x", mainBranch: "--upload-pack=payload" }),
      /is not a valid main branch name/,
    )

    const ws = await workspace()
    await assert.rejects(cli.merge(ws, "--upload-pack=payload"), /is not a valid main branch name/)
    await assert.rejects(cli.restoreWorkspace(ws, "--upload-pack=payload", "0".repeat(40)), /is not a valid main branch name/)
  })

  it("publishes what the stop must record, though the run is already stopped", async () => {
    const fx = gitFixture()
    const stopped = new AbortController()
    const cli = new GitCli({ repoDir: () => fx.project, worktreeRoot: path.join(fx.root, "worktrees"), signal: stopped.signal })
    const ws = await cli.createWorkspace({ taskId: "DR-1", repo: ".", branch: "dev-rover/DR-1-x", mainBranch: "main" })
    writeFileSync(path.join(ws.path, "a.txt"), "a\n")

    // `/dev-rover stop` aborts the run before the engine records the stop: that recording still needs git.
    stopped.abort()
    const published = await cli.publish(ws)

    assert.equal(published, git(fx.origin, "rev-parse", "dev-rover/DR-1-x"))
  })

  it("starts from main when a branch with the same name was left behind after its merge", async () => {
    const { fx, cli, workspace } = setup()
    const ws = await workspace()
    const head = commitFile(ws.path, "a.txt", "a\n")
    await cli.merge(ws, "main")
    await cli.push(ws, head, "main")
    await cli.cleanup(ws, ["worktree"])
    const moved = fx.pushToMain("b.txt", "b\n")

    const again = await workspace()

    assert.equal(again.baseSha, moved)
    assert.equal(git(again.path, "rev-parse", "HEAD"), moved)
  })

  it("publishes the branch, committing what the worker left", async () => {
    const { fx, cli, workspace } = setup()
    const ws = await workspace()
    writeFileSync(path.join(ws.path, "a.txt"), "a\n")

    const published = await cli.publish(ws)

    assert.equal(published, git(fx.origin, "rev-parse", "dev-rover/DR-1-x"))
    assert.equal(published, git(ws.path, "rev-parse", "HEAD"))
    assert.equal(git(ws.path, "status", "--porcelain"), "")
  })

  it("says which branch the worktree is on when publishing finds another one", async () => {
    const { cli, workspace } = setup()
    const ws = await workspace()
    git(ws.path, "checkout", "--quiet", "-b", "something-else")

    await assert.rejects(cli.publish(ws), /expected task branch dev-rover\/DR-1-x in .*: the worktree is on something-else/)
  })

  it("reports a failed fetch instead of denying that the branch exists", async () => {
    const { fx, cli, workspace } = setup()
    const ws = await workspace()
    await cli.publish(ws)
    const otherProject = fx.clone("other-machine")
    git(otherProject, "remote", "set-url", "origin", "file:///no/such/remote.git")
    const other = new GitCli({ repoDir: () => otherProject, worktreeRoot: path.join(fx.root, "worktrees-b") })

    // The branch is on origin: an unreachable remote must not be read as "no such branch here".
    await assert.rejects(other.restoreWorkspace({ ...ws, path: path.join(fx.root, "gone", "DR-1", "repo") }, "main"), /git fetch failed/)
  })

  it("restores the worktree from the remote branch on another machine", async () => {
    const { fx, cli, workspace } = setup()
    const ws = await workspace()
    const head = commitFile(ws.path, "a.txt", "a\n")
    await cli.publish(ws)
    const otherProject = fx.clone("other-machine")
    const other = new GitCli({ repoDir: () => otherProject, worktreeRoot: path.join(fx.root, "worktrees-b") })

    const restored = await other.restoreWorkspace({ ...ws, path: path.join(fx.root, "gone", "DR-1", "repo") }, "main")

    assert.equal(restored.path, path.join(fx.root, "worktrees-b", "DR-1", "other-machine"))
    assert.equal(git(restored.path, "rev-parse", "HEAD"), head)
  })

  it("restores a deleted worktree from the local branch, keeping commits not yet published", async () => {
    const { cli, workspace } = setup()
    const ws = await workspace()
    commitFile(ws.path, "a.txt", "a\n")
    await cli.publish(ws)
    const unpublished = commitFile(ws.path, "b.txt", "b\n")
    rmSync(ws.path, { recursive: true, force: true })

    const restored = await cli.restoreWorkspace(ws, "main")

    assert.equal(git(restored.path, "rev-parse", "HEAD"), unpublished)
  })

  it("restores the actual squash commit from main after a human deletes the task branch", async () => {
    const { fx, cli, workspace } = setup()
    const ws = await workspace()
    const original = commitFile(ws.path, "a.txt", "a\n")
    await cli.publish(ws)
    const reviewer = fx.clone("reviewer")
    git(reviewer, "merge", "--squash", `origin/${ws.branch}`)
    git(reviewer, "commit", "-m", "Squashed by a reviewer")
    const squashed = git(reviewer, "rev-parse", "HEAD")
    git(reviewer, "push", "origin", "main")
    git(reviewer, "push", "origin", "--delete", ws.branch)
    const clone = fx.clone("following-machine")
    const other = new GitCli({ repoDir: () => clone, worktreeRoot: path.join(fx.root, "following-worktrees") })
    const restored = await other.restoreWorkspace(ws, "main", squashed)
    assert.notEqual(squashed, original)
    assert.equal(git(restored.path, "rev-parse", "HEAD"), squashed)
  })

  it("restores from a checkpoint written on Windows to the same task folder", async () => {
    const { fx, cli, workspace } = setup()
    const ws = await workspace()
    await cli.publish(ws)
    rmSync(ws.path, { recursive: true, force: true })

    const restored = await cli.restoreWorkspace({ ...ws, path: "C:\\worktrees\\DR-1\\repo" }, "main")

    assert.equal(restored.path, path.join(fx.root, "worktrees", "DR-1", "repo"))
  })

  it("shows uncommitted and untracked changes in the diff, in the format the guard reads", async () => {
    const { fx, cli, workspace } = setup()
    git(fx.project, "config", "diff.noprefix", "true")
    git(fx.project, "config", "color.ui", "always")
    const ws = await workspace()
    writeFileSync(path.join(ws.path, "new.test.ts"), "it.skip('x', () => {})\n")

    const diff = await cli.diff(ws, ws.baseSha)

    assert.match(diff, /diff --git a\/new\.test\.ts b\/new\.test\.ts/)
    assert.match(diff, /\+it\.skip/)
  })
})

describe("git adapter — merge and push", { concurrency: true }, () => {
  it("fast-forwards when main has not moved, and pushes that commit to main", async () => {
    const { fx, cli, workspace } = setup()
    const ws = await workspace()
    const head = commitFile(ws.path, "a.txt", "a\n")

    const merged = await cli.merge(ws, "main")
    const pushed = await cli.push(ws, head, "main")

    assert.deepEqual(merged, { kind: "fast-forward", sha: head, base: ws.baseSha })
    assert.deepEqual(pushed, { ok: true })
    assert.equal(fx.remoteMain(), head)
    assert.deepEqual((await cli.log(ws, head, ws.baseSha)).map((c) => c.sha), [head])
  })

  it("makes a merge commit with main as first parent when main has moved, and keeps the branch on it", async () => {
    const { fx, cli, workspace } = setup()
    const ws = await workspace()
    const mine = commitFile(ws.path, "a.txt", "a\n")
    const moved = fx.pushToMain("b.txt", "b\n")

    const merged = await cli.merge(ws, "main")

    assert.equal(merged.kind, "merge-commit")
    const sha = (merged as { sha: string }).sha
    assert.equal((merged as { base?: string }).base, moved)
    assert.equal(git(ws.path, "rev-parse", `${sha}^1`), moved)
    assert.equal(git(ws.path, "branch", "--show-current"), "dev-rover/DR-1-x")
    assert.equal(git(ws.path, "rev-parse", "HEAD"), sha)
    assert.deepEqual(await cli.push(ws, sha, "main"), { ok: true })
    // What landed: this run's commit and its merge, never the commit that moved main meanwhile.
    const landed = await cli.log(ws, sha, moved)
    assert.deepEqual(landed.map((c) => c.sha), [mine, sha])
    assert.equal(landed[1]!.subject, "Merge dev-rover/DR-1-x")
    assert.deepEqual((await cli.log(ws, sha)).map((c) => c.sha), [mine, sha], "a merge commit without a base: what its branch brought")
    assert.deepEqual((await cli.log(ws, mine)).map((c) => c.sha), [mine], "any other commit: itself")
  })

  it("reports conflicting files and the main commit they conflict with, and leaves the branch as it was", async () => {
    const { fx, cli, workspace } = setup()
    const ws = await workspace()
    const head = commitFile(ws.path, "README.md", "# mine\n")
    const moved = fx.pushToMain("README.md", "# theirs\n")

    const merged = await cli.merge(ws, "main")

    assert.deepEqual(merged, { kind: "conflict", files: ["README.md"], base: moved })
    assert.equal(git(ws.path, "branch", "--show-current"), "dev-rover/DR-1-x")
    assert.equal(git(ws.path, "rev-parse", "HEAD"), head)
    assert.equal(git(ws.path, "status", "--porcelain"), "")
  })

  it("tells a main that moved after the merge from a refused push", async () => {
    const { fx, cli, workspace } = setup()
    const ws = await workspace()
    const head = commitFile(ws.path, "a.txt", "a\n")
    await cli.merge(ws, "main")
    fx.pushToMain("b.txt", "b\n")

    const pushed = await cli.push(ws, head, "main")

    assert.equal(pushed.ok, false)
    assert.equal(!pushed.ok && pushed.reason, "main-moved")
  })

  it("returns main as it is when main already contains the branch", async () => {
    const { fx, cli, workspace } = setup()
    const ws = await workspace()
    const head = commitFile(ws.path, "a.txt", "a\n")
    await cli.merge(ws, "main")
    await cli.push(ws, head, "main")
    const moved = fx.pushToMain("b.txt", "b\n")

    assert.deepEqual(await cli.merge(ws, "main"), { kind: "fast-forward", sha: moved, base: moved })
  })

  it("merges an empty change as main itself", async () => {
    const { fx, cli, workspace } = setup()
    const ws = await workspace()

    const merged = await cli.merge(ws, "main")

    assert.deepEqual(merged, { kind: "fast-forward", sha: fx.remoteMain(), base: fx.remoteMain() })
    assert.deepEqual(await cli.push(ws, fx.remoteMain(), "main"), { ok: true })
  })
})

describe("git adapter - cleanup", () => {
  it("removes the worktree and both branches", async () => {
    const { fx, cli, workspace } = setup()
    const ws = await workspace()
    commitFile(ws.path, "a.txt", "a\n")
    await cli.publish(ws)

    await cli.cleanup(ws, ["worktree", "local-branch", "remote-branch"])

    assert.equal(existsSync(ws.path), false)
    assert.equal(git(fx.project, "branch", "--list", "dev-rover/DR-1-x"), "")
    assert.equal(git(fx.origin, "branch", "--list", "dev-rover/DR-1-x"), "")
  })
})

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
