import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { mkdirSync, existsSync, rmSync, writeFileSync } from "node:fs"
import path from "node:path"
import { describe, it } from "node:test"
import { GitCli } from "../../src/adapters/git.ts"
import { commitFile, git, gitFixture } from "../support/git.ts"

/** A commit under an explicit identity and date, as a machine that sets them does. */
function commitAs(dir: string, file: string, content: string, message: string, date: string): string {
  const env = {
    ...process.env,
    GIT_AUTHOR_NAME: "Ada Lovelace", GIT_AUTHOR_EMAIL: "ada@example.test", GIT_AUTHOR_DATE: date,
    GIT_COMMITTER_NAME: "Ada Lovelace", GIT_COMMITTER_EMAIL: "ada@example.test", GIT_COMMITTER_DATE: date,
  }
  writeFileSync(path.join(dir, file), content)
  git(dir, "add", ".")
  execFileSync("git", ["commit", "--quiet", "--no-verify", "-m", message], { cwd: dir, env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] })
  return git(dir, "rev-parse", "HEAD")
}

/** The message of a commit, read from the object itself: no log configuration can add to it. */
function messageOf(dir: string, sha: string): string {
  return git(dir, "cat-file", "commit", sha).split("\n\n").slice(1).join("\n\n")
}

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

  it("reports conflicting files and leaves the branch as it was", async () => {
    const { fx, cli, workspace } = setup()
    const ws = await workspace()
    const head = commitFile(ws.path, "README.md", "# mine\n")
    fx.pushToMain("README.md", "# theirs\n")

    const merged = await cli.merge(ws, "main")

    assert.deepEqual(merged, { kind: "conflict", files: ["README.md"] })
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

describe("git adapter — publishing a rewritten branch", { concurrency: true }, () => {
  const message = "[DR-1] Story: export the invoices"

  it("leases the task branch when a reword replaced commits already on the remote", async () => {
    const { fx, cli, workspace } = setup()
    const ws = await workspace()
    const unshaped = commitFile(ws.path, "a.txt", "a\n", "first: add a")
    assert.equal(await cli.publish(ws), unshaped)
    const shaped = await cli.reword(ws, message, "main")
    assert.notEqual(shaped, unshaped)

    const pushed = await cli.publish(ws)

    assert.equal(pushed, shaped)
    assert.equal(git(fx.origin, "rev-parse", ws.branch), shaped)
  })

  it("leaves the remote untouched when the branch moved after its head was read", async () => {
    const { fx, cli, workspace } = setup()
    const ws = await workspace()
    const unshaped = commitFile(ws.path, "a.txt", "a\n", "first")
    await cli.publish(ws)
    const shaped = await cli.reword(ws, message, "main")
    // Another machine moves the task branch after dev-rover read its head.
    const other = fx.clone("other-machine")
    git(other, "fetch", "--quiet", "origin", ws.branch)
    git(other, "checkout", "--quiet", "-B", ws.branch, `origin/${ws.branch}`)
    const moved = commitFile(other, "z.txt", "z\n", "someone else's work")
    git(other, "push", "--quiet", "origin", `${moved}:refs/heads/${ws.branch}`)
    // The read the lease relies on still names the old head: the remote is the newer `moved`.
    const adapter = cli as unknown as { remoteHead(cwd: string, branch: string): Promise<string | undefined> }
    adapter.remoteHead = async () => unshaped

    await assert.rejects(cli.publish(ws), /moved after dev-rover read .*refusing to overwrite/)

    assert.equal(git(fx.origin, "rev-parse", ws.branch), moved)
    assert.equal(git(ws.path, "rev-parse", "HEAD"), shaped)
  })
})

describe("git adapter — reword", { concurrency: true }, () => {
  const message = "[DR-1] Story: export the invoices"

  it("gives every commit of the branch the message, with the original in the body and every tree unchanged", async () => {
    const { cli, workspace } = setup()
    const ws = await workspace()
    const before = [
      commitFile(ws.path, "a.txt", "a\n", "first: add a"),
      commitFile(ws.path, "b.txt", "b\n", "second: add b\n\nWhy b exists."),
      commitFile(ws.path, "c.txt", "c\n", "third: add c"),
    ]
    const trees = before.map((sha) => git(ws.path, "rev-parse", `${sha}^{tree}`))

    const head = await cli.reword(ws, message, "main")

    const commits = git(ws.path, "rev-list", "--reverse", `${ws.baseSha}..HEAD`).split("\n")
    assert.equal(commits.length, 3)
    assert.equal(head, commits.at(-1))
    assert.deepEqual(commits.map((sha) => git(ws.path, "show", "-s", "--format=%s", sha)), [message, message, message])
    const bodies = commits.map((sha) => git(ws.path, "show", "-s", "--format=%B", sha))
    assert.ok(bodies[0]!.startsWith(`${message}\n\nfirst: add a`))
    assert.ok(bodies[1]!.startsWith(`${message}\n\nsecond: add b\n\nWhy b exists.`))
    assert.ok(bodies[2]!.startsWith(`${message}\n\nthird: add c`))
    assert.deepEqual(commits.map((sha) => git(ws.path, "rev-parse", `${sha}^{tree}`)), trees)
    assert.equal(git(ws.path, "status", "--porcelain"), "")
  })

  it("keeps the author and committer name, email and date of every rewritten commit", async () => {
    const { cli, workspace } = setup()
    const ws = await workspace()
    const before = commitAs(ws.path, "a.txt", "a\n", "first: add a", "2020-01-02T03:04:05+02:00")
    const identity = (sha: string) => git(ws.path, "show", "-s", "--format=%an|%ae|%aI|%cn|%ce|%cI", sha)

    const head = await cli.reword(ws, message, "main")

    assert.notEqual(head, before)
    assert.equal(identity(head), identity(before))
    assert.match(identity(head), /^Ada Lovelace\|ada@example\.test\|2020-01-02T03:04:05\+02:00\|/)
  })

  it("keeps a message holding the old record separators intact", async () => {
    const { cli, workspace } = setup()
    const ws = await workspace()
    const original = "awkward \u001e and \u001f text\n\nbody with \u001e\u001f both"
    commitFile(ws.path, "a.txt", "a\n", original)

    const head = await cli.reword(ws, message, "main")

    assert.equal(messageOf(ws.path, head), `${message}\n\n${original}`)
  })

  it("is not turned into a no-op by log.showSignature", async () => {
    const { cli, workspace } = setup()
    const ws = await workspace()
    git(ws.path, "config", "log.showSignature", "true")
    const before = commitFile(ws.path, "a.txt", "a\n", "first")

    const head = await cli.reword(ws, message, "main")

    assert.notEqual(head, before)
    assert.equal(messageOf(ws.path, head), `${message}\n\nfirst`)
    assert.equal(await cli.reword(ws, message, "main"), head)
  })

  it("reads the target branch before deciding which commits it already holds", async () => {
    const { fx, cli, workspace } = setup()
    const ws = await workspace()
    commitFile(ws.path, "a.txt", "a\n", "branch: add a")
    const theirs = fx.pushToMain("b.txt", "b\n")
    git(ws.path, "fetch", "--quiet", "origin", "main")
    git(ws.path, "merge", "--quiet", "--no-ff", "-m", `Merge ${ws.branch}`, "origin/main")
    const mergeBefore = git(ws.path, "rev-parse", "HEAD")
    // The worktree has not fetched since: the tracking ref still names main before the colleague's commit.
    git(ws.path, "update-ref", "refs/remotes/origin/main", ws.baseSha)

    const head = await cli.reword(ws, message, "main")

    // Main's commit is not the branch's work, though the stale tracking ref did not hold it.
    assert.equal(git(ws.path, "rev-parse", `${head}^2`), theirs)
    assert.equal(git(ws.path, "show", "-s", "--format=%s", theirs), "change b.txt")
    // The merge commit was recreated because its first parent moved, and kept its own subject.
    assert.notEqual(head, mergeBefore)
    assert.equal(git(ws.path, "show", "-s", "--format=%s", head), `Merge ${ws.branch}`)
    assert.equal(messageOf(ws.path, head), `Merge ${ws.branch}`)
    // The branch's own commit on the first parent does carry the rendered subject.
    assert.equal(git(ws.path, "show", "-s", "--format=%s", `${head}^1`), message)
  })

  it("refuses a task branch that names the target branch", async () => {
    const { cli, workspace } = setup()
    const ws = await workspace()

    await assert.rejects(cli.reword({ ...ws, branch: "main" }, message, "main"), /must differ from the target branch/)
  })

  it("leaves the commits before the base and the merge commit as they are", async () => {
    const { fx, cli, workspace } = setup()
    const ws = await workspace()
    commitFile(ws.path, "a.txt", "a\n", "first")
    await cli.reword(ws, message, "main")
    fx.pushToMain("b.txt", "b\n")
    const merged = await cli.merge(ws, "main")
    assert.equal(merged.kind, "merge-commit")
    const mergeSha = (merged as { sha: string }).sha
    commitFile(ws.path, "c.txt", "c\n", "unshaped fix")

    const head = await cli.reword(ws, message, "main")

    assert.notEqual(head, mergeSha)
    assert.equal(git(ws.path, "rev-parse", `${head}^`), mergeSha)
    assert.equal(git(ws.path, "show", "-s", "--format=%s", mergeSha), `Merge ${ws.branch}`)
    assert.equal(git(ws.path, "show", "-s", "--format=%s", ws.baseSha), "init")
    assert.equal(git(ws.path, "show", "-s", "--format=%s", head), message)
    assert.ok(git(ws.path, "show", "-s", "--format=%B", head).startsWith(`${message}\n\nunshaped fix`))
  })

  it("rewords again without changing a sha on an unchanged branch", async () => {
    const { cli, workspace } = setup()
    const ws = await workspace()
    commitFile(ws.path, "a.txt", "a\n", "first")

    const first = await cli.reword(ws, message, "main")
    const second = await cli.reword(ws, message, "main")

    assert.equal(second, first)
    assert.equal(git(ws.path, "rev-parse", "HEAD"), first)
  })

  it("publishes between two rewrites: a commit made after the push is reworded and the next push fast-forwards", async () => {
    const { fx, cli, workspace } = setup()
    const ws = await workspace()
    commitFile(ws.path, "a.txt", "a\n", "first: add a")
    const first = await cli.reword(ws, message, "main")
    assert.equal(await cli.publish(ws), first)
    commitFile(ws.path, "b.txt", "b\n", "a fix after the push")

    const second = await cli.reword(ws, message, "main")

    assert.notEqual(second, first)
    assert.equal(git(ws.path, "rev-parse", `${second}^`), first, "the fix commit is rewritten on top of the published head")
    assert.ok(git(ws.path, "show", "-s", "--format=%B", second).startsWith(`${message}\n\na fix after the push`))
    assert.equal(await cli.publish(ws), second)
    assert.equal(git(fx.origin, "rev-parse", "dev-rover/DR-1-x"), second, "the second push carries the reworded head")
  })

  it("commits pending work before rewording, so nothing escapes the rewrite", async () => {
    const { cli, workspace } = setup()
    const ws = await workspace()
    writeFileSync(path.join(ws.path, "a.txt"), "a\n")

    const head = await cli.reword(ws, message, "main")

    assert.equal(git(ws.path, "status", "--porcelain"), "")
    assert.equal(git(ws.path, "show", "-s", "--format=%s", head), message)
    assert.match(git(ws.path, "show", "-s", "--format=%B", head), /dev-rover: work in progress on dev-rover\/DR-1-x/)
  })

  it("leaves main's own commits alone when the branch merged main into itself", async () => {
    const { fx, cli, workspace } = setup()
    const ws = await workspace()
    const own = commitFile(ws.path, "a.txt", "a\n", "branch: add a")
    // A colleague pushes to main, and the dev session brings the branch up to date with it: a merge
    // whose parents are the branch tip and main, in that order.
    const theirs = fx.pushToMain("b.txt", "b\n")
    git(ws.path, "fetch", "--quiet", "origin", "main")
    git(ws.path, "merge", "--quiet", "--no-ff", "--no-edit", "origin/main")
    commitFile(ws.path, "c.txt", "c\n", "branch: add c")
    const trees = git(ws.path, "rev-list", "--reverse", "--no-merges", `${ws.baseSha}..HEAD`, "--not", "refs/remotes/origin/main")
      .split("\n").map((sha) => git(ws.path, "rev-parse", `${sha}^{tree}`))

    const head = await cli.reword(ws, message, "main")

    // Main's commit keeps its subject and its SHA: it is not the branch's work.
    assert.equal(git(ws.path, "show", "-s", "--format=%s", theirs), "change b.txt")
    // The branch's commits on either side of the merge carry the message, with their original text.
    const branchWork = git(ws.path, "rev-list", "--reverse", "--no-merges", `${ws.baseSha}..${head}`, "--not", "refs/remotes/origin/main").split("\n")
    assert.equal(branchWork.length, 2)
    assert.deepEqual(branchWork.map((sha) => git(ws.path, "show", "-s", "--format=%s", sha)), [message, message])
    assert.ok(git(ws.path, "show", "-s", "--format=%B", branchWork[0]!).startsWith(`${message}\n\nbranch: add a`))
    assert.ok(git(ws.path, "show", "-s", "--format=%B", branchWork[1]!).startsWith(`${message}\n\nbranch: add c`))
    assert.deepEqual(branchWork.map((sha) => git(ws.path, "rev-parse", `${sha}^{tree}`)), trees)
    // Same trees, same order, no commit lost, and a second call keeps every SHA.
    assert.equal(await cli.reword(ws, message, "main"), head)
    assert.equal(git(ws.path, "rev-parse", "HEAD"), head)
    assert.equal(git(ws.path, "status", "--porcelain"), "")
  })
})

describe("git adapter — cleanup", () => {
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
