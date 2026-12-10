import assert from "node:assert/strict"
import { writeFileSync } from "node:fs"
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

