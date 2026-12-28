import assert from "node:assert/strict"
import { chmodSync, mkdirSync, writeFileSync } from "node:fs"
import path from "node:path"
import { describe, it } from "node:test"
import { GitCli } from "../../src/adapters/git.ts"
import { compareHook, describeOverlap, hookCommands, prePushHook } from "../../src/adapters/hooks.ts"
import { HookRejected } from "../../src/engine/types.ts"
import { commitFile, git, gitFixture } from "../support/git.ts"

const REFUSING = "#!/bin/sh\necho 'tests failed: 2' >&2\nexit 1\n"

describe("pre-push hooks", { concurrency: true }, () => {
  it("reads the commands of a hook, without comments, loaders and shell plumbing", () => {
    const script = `#!/usr/bin/env sh\n. "$(dirname -- "$0")/_/husky.sh"\n# run the tests\nset -e\nnpm run lint && npm test || exit 1\nCI=true npx gitleaks protect\ngitleaks protect --staged\n`

    assert.deepEqual(hookCommands(script), ["npm run lint", "npm test", "gitleaks protect --staged"])
  })

  it("finds the hook git runs: core.hooksPath first, husky's shim followed to .husky/pre-push", async () => {
    const { project } = gitFixture("app")
    assert.equal(await prePushHook(project), undefined)

    writeFileSync(path.join(project, ".git", "hooks", "pre-push"), "#!/bin/sh\nnpm test\n")
    assert.deepEqual(await prePushHook(project), { file: ".git/hooks/pre-push", commands: ["npm test"] })

    mkdirSync(path.join(project, ".husky", "_"), { recursive: true })
    writeFileSync(path.join(project, ".husky", "_", "pre-push"), `#!/usr/bin/env sh\n. "$(dirname "$0")/h"\n`)
    writeFileSync(path.join(project, ".husky", "pre-push"), "npm run typecheck\ngitleaks protect\n")
    git(project, "config", "core.hooksPath", ".husky/_")
    assert.deepEqual(await prePushHook(project), { file: ".husky/pre-push", commands: ["npm run typecheck", "gitleaks protect"] })
  })

  it("compares the hook with the checks: what runs twice, what only the hook covers", () => {
    const hook = { file: ".husky/pre-push", commands: ["npm run test", "gitleaks protect"] }
    const overlap = compareHook(hook, [{ id: "test", run: "npm test" }, { id: "typecheck", run: "npm run typecheck" }])

    assert.deepEqual(overlap, { repeated: [{ command: "npm run test", check: "test" }], hookOnly: ["gitleaks protect"] })
    assert.match(describeOverlap("billing", hook, overlap)!, /pre-push hook of billing \(\.husky\/pre-push\) repeats `npm run test` \(check test\)[\s\S]+never bypasses[\s\S]+`gitleaks protect`/)
    assert.equal(describeOverlap("billing", hook, compareHook(hook, [])), undefined)
  })

  it("tells a push the hook refused from one the remote refused, and never bypasses the hook", async () => {
    const fx = gitFixture("app")
    const cli = new GitCli({ repoDir: () => fx.project, worktreeRoot: path.join(fx.root, "worktrees") })
    const ws = await cli.createWorkspace({ taskId: "DR-1", repo: ".", branch: "dev-rover/DR-1-x", mainBranch: "main" })
    const sha = commitFile(ws.path, "a.txt", "a\n")
    const hook = path.join(fx.project, ".git", "hooks", "pre-push")
    writeFileSync(hook, REFUSING)
    chmodSync(hook, 0o755)

    await assert.rejects(cli.publish(ws), (error: unknown) => error instanceof HookRejected && /tests failed: 2/.test(error.detail))
    const pushed = await cli.push(ws, sha, "main")
    assert.equal(pushed.ok, false)
    assert.equal(!pushed.ok && pushed.reason, "hook")
    assert.equal(fx.remoteMain(), git(fx.project, "rev-parse", "origin/main"), "nothing reached the remote")

    writeFileSync(hook, "#!/bin/sh\nexit 0\n")
    assert.equal(await cli.publish(ws), sha)
  })
})
