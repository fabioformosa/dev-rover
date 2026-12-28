import assert from "node:assert/strict"
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import path from "node:path"
import { describe, it } from "node:test"
import { ShellChecks } from "../../src/adapters/checks.ts"
import { CommandInvoker } from "../../src/adapters/invokers.ts"
import { CommandRelease } from "../../src/adapters/release.ts"
import { formatWorktreeHookFailure, runWorktreeHook } from "../../src/adapters/worktree-hook.ts"
import { defaultGhAuthProbe } from "../../src/application/integrations/connection-test.ts"
import type { Workspace } from "../../src/engine/types.ts"
import { tempDir } from "../support/temp.ts"

const FAIL_CLEANUP = "DEV_ROVER_CONTAINMENT_TEST_CLEANUP_FAILURE"

async function withCleanupFailure<T>(run: () => Promise<T>): Promise<T> {
  const previous = process.env[FAIL_CLEANUP]
  process.env[FAIL_CLEANUP] = "1"
  try {
    return await run()
  } finally {
    if (previous === undefined) delete process.env[FAIL_CLEANUP]
    else process.env[FAIL_CLEANUP] = previous
  }
}

describe("shell() callers report unconfirmed cleanup", () => {
  it("ShellChecks reports ok: false and puts the diagnostic in log and tail", async () => {
    const dir = tempDir("dev-rover-caller-checks-")
    writeFileSync(path.join(dir, "ok.mjs"), "console.log('fine')\n")
    const workspace: Workspace = { repo: ".", path: dir, branch: "dev-rover/DR-1-x", baseSha: "base" }
    const checks = new ShellChecks({ logDir: path.join(dir, "logs") })

    const results = await withCleanupFailure(() => checks.run(workspace, [{ id: "build", run: "node ok.mjs" }]))

    assert.equal(results[0]!.ok, false)
    assert.match(results[0]!.tail ?? "", /original exit code 0/)
    assert.match(readFileSync(results[0]!.logPath!, "utf8"), /original exit code 0/)
  })

  it("runWorktreeHook returns a failure carrying the diagnostic", async () => {
    const dir = tempDir("dev-rover-caller-hook-")
    const worktree = path.join(dir, "worktree")
    mkdirSync(worktree)
    writeFileSync(path.join(worktree, "ok.mjs"), "process.stdin.resume(); process.stdin.on('end', () => process.exit(0))\n")
    const context = {
      worktree,
      mainWorktree: path.join(dir, "main"),
      repo: "app",
      baseSha: "base",
      branch: "dev-rover/DR-1-x",
      mainBranch: "main",
    }

    const result = await withCleanupFailure(() =>
      runWorktreeHook("prepare", context, { run: "node ok.mjs" }, { logDir: path.join(dir, "logs") }),
    )

    assert.equal(result.ok, false)
    if (result.ok) return
    assert.equal(result.cleanupFailed, true)
    assert.match(result.cleanupDiagnostic ?? "", /original exit code 0/)
    assert.match(result.tail, /original exit code 0/)
    assert.match(readFileSync(result.logPath, "utf8"), /original exit code 0/)
    assert.match(formatWorktreeHookFailure("prepare", result), /cleanup failed: .*original exit code 0/)
  })

  it("CommandInvoker rejects with the diagnostic", async () => {
    const dir = tempDir("dev-rover-caller-invoker-")
    writeFileSync(path.join(dir, "ok.mjs"), "process.exit(0)\n")
    const invoker = new CommandInvoker(dir)

    await assert.rejects(
      withCleanupFailure(() => invoker.invoke({ run: "node ok.mjs" }, { scope: {} })),
      /cleanup failed: .*original exit code 0/,
    )
  })

  it("CommandRelease reports cleanup failure for check, preview and publish", async () => {
    const dir = tempDir("dev-rover-caller-release-")
    writeFileSync(path.join(dir, "ok.mjs"), 'console.log(JSON.stringify({ status: "published", summary: "done", artifacts: [] }))\n')
    const release = new CommandRelease({ check: "node ok.mjs", preview: "node ok.mjs", publish: "node ok.mjs" }, () => dir)
    const input = { taskId: "DR-1", repo: "lib", leg: 1, mainBranch: "main", params: {} }
    const workspace: Workspace = { repo: "lib", path: dir, branch: "dev-rover/DR-1-x", baseSha: "base" }

    const check = await withCleanupFailure(() => release.check(input))
    assert.match(check ?? "", /original exit code 0/)

    const preview = await withCleanupFailure(() => release.preview({ ...input, workspace }))
    assert.match(preview, /original exit code 0/)

    const publication = await withCleanupFailure(() => release.publish({ ...input, workspace, sha: "abc" }))
    assert.equal(publication.status, "failed")
    assert.match(publication.summary, /original exit code 0/)
  })

  it("connection tests report the diagnostic from a contained shell probe", async () => {
    const dir = tempDir("dev-rover-caller-gh-")
    const bin = path.join(dir, "bin")
    mkdirSync(bin)
    if (process.platform === "win32") {
      writeFileSync(path.join(bin, "gh.cmd"), `@echo off\r\n"${process.execPath}" -e "process.exit(0)"\r\n`)
    } else {
      const executable = path.join(bin, "gh")
      writeFileSync(executable, `#!/bin/sh\nexec "${process.execPath}" -e "process.exit(0)"\n`)
      chmodSync(executable, 0o755)
    }
    const originalPath = process.env.PATH
    process.env.PATH = `${bin}${path.delimiter}${originalPath ?? ""}`
    try {
      if (process.platform === "win32") {
        const status = await withCleanupFailure(() => defaultGhAuthProbe(dir, 10_000))
        assert.equal(status.ok, false)
        assert.match(status.detail ?? "", /original exit code 0/)
      } else {
        const status = await withCleanupFailure(() => defaultGhAuthProbe(dir, 10_000))
        assert.equal(status.ok, true, "the direct gh executable path stays outside containment")
      }
    } finally {
      process.env.PATH = originalPath
    }
  })
})
