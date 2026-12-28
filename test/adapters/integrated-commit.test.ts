import assert from "node:assert/strict"
import path from "node:path"
import { describe, it } from "node:test"
import { GitCli } from "../../src/adapters/git.ts"
import { commitFile, copyGitFixture, git, gitFixture, headSha } from "../support/git.ts"

/**
 * The landing commit of a merge the forge reported without it, proved from the local repository:
 * fast-forward, merge commit, squash, and the cases that must land nothing. The reviewed head lives
 * in the project's own worktree, as a run creates it before the pull request: the object stays there
 * even when the forge later deletes the source branch.
 */

type Fixture = ReturnType<typeof gitFixture>

function cli(fx: Fixture): GitCli {
  return new GitCli({ repoDir: () => fx.project, worktreeRoot: path.join(fx.root, "worktrees") })
}

const branchTemplates = new Map<string, Promise<{ fixture: Fixture; base: string; head: string; shas: string[] }>>()

/** A branch of the project's own worktree, published as a run does before opening the pull request. */
async function branch(files: Array<[string, string]>) {
  const key = JSON.stringify(files)
  let template = branchTemplates.get(key)
  if (!template) {
    template = (async () => {
      const fixture = gitFixture()
      const gitCli = cli(fixture)
      const base = fixture.remoteMain()
      const workspace = await gitCli.createWorkspace({ taskId: "DR-1", repo: ".", branch: "dev-rover/DR-1", mainBranch: "main" })
      const shas = files.map(([file, content]) => commitFile(workspace.path, file, content))
      await gitCli.publish(workspace, "main")
      return { fixture, base, head: shas[shas.length - 1]!, shas }
    })()
    branchTemplates.set(key, template)
  }
  const prepared = await template
  const fx = copyGitFixture(prepared.fixture, "dev-rover-integrated-")
  const gitCli = cli(fx)
  const workspace = {
    repo: ".",
    path: path.join(fx.root, "worktrees", "DR-1", "repo"),
    branch: "dev-rover/DR-1",
    baseSha: prepared.base,
  }
  return { fx, gitCli, base: prepared.base, head: prepared.head, workspace, shas: prepared.shas }
}

/** Another machine that pushes commits straight to main. */
function mainPusher(fx: Fixture) {
  const dir = fx.clone("main-writer")
  // Origin main is written only by this helper, so the clone's own main branch is already current.
  return (edit: (dir: string) => void): string => {
    edit(dir)
    git(dir, "push", "--quiet", "origin", "HEAD:main")
    return headSha(dir)
  }
}

describe("git adapter — the landing commit a forge omitted", { concurrency: true }, () => {
  it("lands the reviewed head itself for a fast-forward", async () => {
    const { fx, gitCli, base, head } = await branch([["a.txt", "a\n"]])
    mainPusher(fx)((dir) => { git(dir, "merge", "--quiet", "--ff-only", "origin/dev-rover/DR-1") })

    const landed = await gitCli.integratedCommit({ repo: ".", mainBranch: "main", baseSha: base, headSha: head })

    assert.equal(landed, head)
  })

  it("lands the merge commit whose second parent is the reviewed head, even after another push to main", async () => {
    const { fx, gitCli, base, head } = await branch([["a.txt", "a\n"]])
    const push = mainPusher(fx)
    push((dir) => { commitFile(dir, "b.txt", "b\n") })
    const merge = push((dir) => {
      git(dir, "merge", "--quiet", "--no-ff", "-m", "Merge the pull request", "origin/dev-rover/DR-1")
    })
    push((dir) => { commitFile(dir, "c.txt", "c\n") })

    const landed = await gitCli.integratedCommit({ repo: ".", mainBranch: "main", baseSha: base, headSha: head })

    assert.equal(landed, merge)
    assert.equal(git(fx.origin, "rev-parse", `${merge}^2`), head, "the recorded merge is proved by its second parent")
  })

  it("lands the single squash commit whose patch equals the reviewed range", async () => {
    const { fx, gitCli, base, head } = await branch([["s.txt", "s\n"]])
    const squash = mainPusher(fx)((dir) => {
      git(dir, "merge", "--quiet", "--squash", "origin/dev-rover/DR-1")
      git(dir, "commit", "--quiet", "-m", "Squash the pull request")
    })

    const landed = await gitCli.integratedCommit({ repo: ".", mainBranch: "main", baseSha: base, headSha: head })

    assert.equal(landed, squash)
  })

  it("lands nothing when the branch moved after the review", async () => {
    const { fx, gitCli, base, head, workspace } = await branch([["s.txt", "s\n"]])
    commitFile(workspace.path, "t.txt", "t\n", "a later change on the branch")
    await gitCli.publish(workspace, "main")
    mainPusher(fx)((dir) => {
      git(dir, "merge", "--quiet", "--squash", "origin/dev-rover/DR-1")
      git(dir, "commit", "--quiet", "-m", "Squash both changes")
    })

    await assert.rejects(
      gitCli.integratedCommit({ repo: ".", mainBranch: "main", baseSha: base, headSha: head }),
      /no commit on origin\/main after .* carries the change reviewed at .* \(a rebase, or the branch moved\): land nothing and check the pull request/,
    )
  })

  it("lands nothing when the branch was rebased and its commits replay under other SHAs", async () => {
    const { fx, gitCli, base, head } = await branch([["s.txt", "s\n"], ["t.txt", "t\n"]])
    fx.pushToMain("other.txt", "o\n")
    const replay = fx.clone("replay")
    git(replay, "fetch", "--quiet", "origin")
    git(replay, "checkout", "--quiet", "-B", "replayed", "origin/dev-rover/DR-1")
    git(replay, "rebase", "--quiet", "origin/main", "replayed")
    git(replay, "push", "--quiet", "origin", "replayed:main")

    await assert.rejects(
      gitCli.integratedCommit({ repo: ".", mainBranch: "main", baseSha: base, headSha: head }),
      /no commit on origin\/main after .* \(a rebase, or the branch moved\): land nothing/,
    )
  })

  it("lands nothing when two commits carry the same patch as the reviewed range", async () => {
    const { fx, gitCli, base, head } = await branch([["a.txt", "x\n"]])
    const push = mainPusher(fx)
    push((dir) => { commitFile(dir, "a.txt", "x\n", "add a") })
    push((dir) => { git(dir, "rm", "--quiet", "a.txt"); git(dir, "commit", "--quiet", "-m", "remove a") })
    push((dir) => { commitFile(dir, "a.txt", "x\n", "add a again") })

    await assert.rejects(
      gitCli.integratedCommit({ repo: ".", mainBranch: "main", baseSha: base, headSha: head }),
      /2 commits on origin\/main carry the change reviewed at .*: land nothing and record the landing commit by hand/,
    )
  })

  it("refuses a base the target branch no longer contains, and a head that is no commit hash", async () => {
    const { gitCli, head } = await branch([["a.txt", "a\n"]])

    await assert.rejects(
      gitCli.integratedCommit({ repo: ".", mainBranch: "main", baseSha: "f".repeat(40), headSha: head }),
      /no longer contains the recorded base/,
    )
    await assert.rejects(
      gitCli.integratedCommit({ repo: ".", mainBranch: "main", baseSha: head, headSha: "--help" }),
      /not a commit hash/,
    )
  })
})
