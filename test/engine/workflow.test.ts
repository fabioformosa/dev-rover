import assert from "node:assert/strict"
import { it } from "node:test"
import { startRun, resumeRun } from "../../src/engine/engine.ts"
import { harness, testConfig } from "../support/fakes.ts"

const branch = "dev-rover/ABC-1-export-invoices-as-csv"

it("fixes red branch CI before merging and then verifies the target SHA", async () => {
  const h = harness({ config: testConfig((c) => { c.policy.ci.run_on = ["branch", "main"] }) })
  const calls: Array<{ sha: string; branch: string }> = []
  let sha = "task1"
  h.git.publish = async () => sha
  const deps = { ...h.deps, ci: { async waitFor(input: { sha: string; branch: string }) {
    calls.push({ sha: input.sha, branch: input.branch })
    if (calls.length === 1) {
      assert.equal(h.git.merges.length, 0)
      sha = "task2"
      return { result: "failure" as const, logTail: "test failed" }
    }
    return { result: "success" as const }
  } } }
  const state = await startRun(deps, "ABC-1")
  assert.equal(state.status, "done")
  assert.deepEqual(calls, [{ sha: "task1", branch }, { sha: "task2", branch }, { sha: "merged1", branch: "main" }])
  assert.equal(h.worker.callsOf("dev")[1]?.brief.changeRequest[0]?.detail, "test failed")
})

it("stops on missing branch CI without merging or attempting a fix", async () => {
  const h = harness({ config: testConfig((c) => { c.policy.ci.run_on = ["branch", "main"] }) })
  h.ci.queue.push({ result: "timeout" })
  const state = await startRun(h.deps, "ABC-1")
  assert.equal(state.status, "stopped")
  assert.match(state.stopReason ?? "", /branch CI.*vcs\.branch/)
  assert.deepEqual(h.git.pushes, [])
  assert.equal(h.worker.callsOf("dev").length, 1)
})

it("keeps task branches local, including checkpoints and cleanup, while still monitoring main", async () => {
  const config = testConfig((c) => { c.vcs.push_branch = false })
  const h = harness({ config })
  const state = await startRun(h.deps, "ABC-1")
  assert.equal(state.status, "done")
  assert.equal(h.git.published, 0)
  assert.deepEqual(h.git.cleanups, [["worktree", "local-branch"]])
  assert.deepEqual(h.ci.calls, ["merged1"])
})

it("does not publish a stopped local-only run even if publication is enabled before resume", async () => {
  const config = testConfig((c) => { c.vcs.push_branch = false })
  const h = harness({ config })
  h.gate.answers.push(false)
  assert.equal((await startRun(h.deps, "ABC-1")).status, "stopped")
  const other = harness({ tracker: h.tracker })
  await assert.rejects(resumeRun(other.deps, "ABC-1"), /local-only.*machine that started/)
  h.config.vcs.push_branch = true
  assert.equal((await resumeRun(h.deps, "ABC-1")).status, "done")
  assert.equal(h.git.published, 0)
})

it("refuses branch CI and pull requests for a local-only branch before creating a worktree", async () => {
  for (const mode of ["branch", "pull-request"] as const) {
    const h = harness({ config: testConfig((c) => {
      c.vcs.push_branch = false
      if (mode === "branch") c.policy.ci.run_on = ["branch", "main"]
      else c.vcs.merge.mode = "pull-request"
    }) })
    const state = await startRun(h.deps, "ABC-1")
    assert.equal(state.status, "stopped")
    assert.match(state.stopReason ?? "", /vcs\.push_branch/)
    assert.equal(h.git.workspaces, 0)
  }
})

it("opens a PR, waits for a human merge, then resumes using its actual target SHA with no direct push", async () => {
  const config = testConfig((c) => {
    c.vcs.merge.mode = "pull-request"
    c.forge.adapter = "github"
  })
  const h = harness({ config })
  const link = "https://github.com/acme/app/pull/42"
  let opened = 0
  let merged = false
  let head = "task1"
  h.git.publish = async () => "task1"
  const forgeFor = () => ({
    async open(input: { head: string; base: string }) {
      assert.equal(input.head, branch)
      assert.equal(input.base, "main")
      opened++
      return { number: 42, url: link }
    },
    async read() {
      return merged ? { status: "merged" as const, headSha: head, mergeSha: "squash1" } : { status: "open" as const, headSha: head }
    },
  })
  const stopped = await startRun({ ...h.deps, forgeFor }, "ABC-1")
  assert.equal(stopped.status, "stopped")
  assert.ok(stopped.stopReason?.includes(link))
  assert.equal(h.ci.calls.length, 0)
  assert.deepEqual(h.git.merges, [])
  assert.deepEqual(h.git.pushes, [])
  const other = harness({ config, tracker: h.tracker })
  merged = true
  head = "unreviewed"
  const mismatch = await resumeRun({ ...other.deps, forgeFor }, "ABC-1")
  assert.match(mismatch.stopReason ?? "", /head changed/)
  assert.deepEqual(other.ci.calls, [])
  head = "task1"
  const done = await resumeRun({ ...other.deps, forgeFor }, "ABC-1")
  assert.equal(done.status, "done")
  assert.equal(opened, 1)
  assert.deepEqual(other.git.pushes, [])
  assert.deepEqual(other.ci.calls, ["squash1"])
})

it("does not push a direct fix for red CI after a manually merged PR", async () => {
  const config = testConfig((c) => {
    c.vcs.merge.mode = "pull-request"
    c.forge.adapter = "github"
  })
  const h = harness({ config })
  h.ci.queue.push({ result: "failure" })
  const forgeFor = () => ({
    async open() { return { number: 1, url: "https://github.com/acme/app/pull/1" } },
    async read() { return { status: "merged" as const, headSha: "task1", mergeSha: "squash1" } },
  })
  const state = await startRun({ ...h.deps, forgeFor }, "ABC-1")
  assert.equal(state.mainRed, true)
  assert.match(state.stopReason ?? "", /separate PR/)
  assert.deepEqual(h.git.pushes, [])
  assert.equal(h.worker.callsOf("ci-fixer").length, 0)
})
