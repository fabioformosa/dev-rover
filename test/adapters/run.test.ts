import assert from "node:assert/strict"
import { existsSync, mkdirSync, writeFileSync } from "node:fs"
import path from "node:path"
import { describe, it } from "node:test"
import { startRun } from "../../src/engine/engine.ts"
import type { WorkerInput } from "../../src/engine/types.ts"
import { openProject } from "../../src/plugin/project.ts"
import { done, FakeGate, MemoryStore, ScriptedWorker } from "../support/fakes.ts"
import { git, gitFixture } from "../support/git.ts"

const WORK_ITEM = `## Summary

Say hello.

## Context

A greeting file.

## Acceptance criteria

- hello.txt says hello

## Tasks

- [ ] write hello.txt

## Testability

**Preconditions**: none.

**Steps**
1. read hello.txt

**Cleanup**: nothing to clean.`

async function project(repo: Record<string, unknown> = {}) {
  const fx = gitFixture("app")
  mkdirSync(path.join(fx.project, ".dev-rover"))
  writeFileSync(path.join(fx.project, ".dev-rover", "config.jsonc"), JSON.stringify({
    tracker: { adapter: "local-md", states: { ready: "ready", in_progress: "in progress", in_review: "in review", done: "done" } },
    vcs: { worktrees: "../worktrees" },
    run: { human_review_point: "before-merge", reviewers: ["code"] },
    drive_mode: { default: "manual" },
  }))
  writeFileSync(path.join(fx.project, ".dev-rover", "repo.jsonc"), JSON.stringify({
    checks: [{ id: "node", run: "node --version" }],
    vcs: { main_branch: "main" },
    ...repo,
  }))
  const opened = openProject(fx.project, { userConfigPath: path.join(fx.root, "no-user-config.jsonc") })
  const { id } = await opened.tracker.create({ title: "Say hello", description: WORK_ITEM })
  await opened.tracker.transition(id, "ready")
  await opened.tracker.comment(id, "Planned", "**[dev-rover] Planned**")
  return { fx, opened, id }
}

describe("run with the real adapters", { concurrency: true }, () => {
  it("carries a work item from ready to a commit on the remote main", async () => {
    const { fx, opened, id } = await project()
    const journal: string[] = []
    const worker = new ScriptedWorker(journal).script("dev", (input: WorkerInput) => {
      writeFileSync(path.join(input.workspaces[0]!.path, "hello.txt"), "hello\n")
      return done("wrote hello.txt")
    })
    const gate = new FakeGate(journal)

    const state = await startRun({
      config: opened.config, tracker: opened.tracker, git: opened.git, checks: opened.checks, templates: opened.templates,
      repoConfig: opened.repoConfig, worker, gate, store: new MemoryStore(), sessionId: "ses_1",
    }, id)

    assert.equal(state.status, "done", state.stopReason ?? "")
    assert.equal(git(fx.origin, "show", "main:hello.txt"), "hello")
    assert.equal((await opened.tracker.fetch(id)).status, "done")
    assert.deepEqual((await opened.tracker.markers(id)).map((m) => m.marker), ["Planned", "Started", "Reviews", "Review report", "Merge ready", "Merged", "Closed"])
    assert.deepEqual(gate.calls, ["merge"])
    assert.equal(existsSync(path.join(fx.root, "worktrees", id, "app")), false)
    assert.equal(git(fx.origin, "branch", "--list", "dev-rover/*"), "")
  })

  it("stops on red checks with the evidence, leaving the worktree for the human", async () => {
    const { fx, opened, id } = await project({ checks: [{ id: "lint", run: "node -e \"console.error('bad style'); process.exit(1)\"" }] })
    const journal: string[] = []

    const state = await startRun({
      config: opened.config, tracker: opened.tracker, git: opened.git, checks: opened.checks, templates: opened.templates,
      repoConfig: opened.repoConfig, worker: new ScriptedWorker(journal), gate: new FakeGate(journal), store: new MemoryStore(), sessionId: "ses_1",
    }, id)

    assert.equal(state.status, "stopped")
    assert.match(state.stopReason!, /checks still failing after 3 fix attempts: lint \(bad style\)/)
    assert.ok(existsSync(path.join(fx.root, "worktrees", id, "app")))
    assert.equal((await opened.tracker.markers(id)).at(-1)!.marker, "Stopped")
  })
})
