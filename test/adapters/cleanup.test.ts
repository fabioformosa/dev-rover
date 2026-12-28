import assert from "node:assert/strict"
import { existsSync } from "node:fs"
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

describe("git adapter - cleanup", { concurrency: true }, () => {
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

