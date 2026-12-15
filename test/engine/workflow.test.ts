import assert from "node:assert/strict"
import { it } from "node:test"
import { startRun, resumeRun } from "../../src/engine/engine.ts"
import { HookRejected } from "../../src/engine/types.ts"
import { harness, testConfig } from "../support/fakes.ts"

const branch = "dev-rover/ABC-1-export-invoices-as-csv"

it("fixes red branch CI before merging and then verifies the target SHA", async () => {
  const h = harness({ config: testConfig((c) => { c.run.ci.run_on = ["branch", "main"] }) })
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
  const h = harness({ config: testConfig((c) => { c.run.ci.run_on = ["branch", "main"] }) })
  h.ci.queue.push({ result: "timeout" })
  const state = await startRun(h.deps, "ABC-1")
  assert.equal(state.status, "stopped")
  assert.match(state.stopReason ?? "", /branch CI.*vcs\.branch/)
  assert.deepEqual(h.git.pushes, [])
  assert.equal(h.worker.callsOf("dev").length, 1)
})

it("stops on a failing branch CI query without merging or pushing", async () => {
  const h = harness({ config: testConfig((c) => { c.run.ci.run_on = ["branch", "main"] }) })
  const error = 'operation "find": ECONNRESET while reading the build'
  const deps = { ...h.deps, ci: { async waitFor() { throw new Error(error) } } }

  const state = await startRun(deps, "ABC-1")

  assert.equal(state.status, "stopped")
  assert.match(state.stopReason ?? "", /branch CI check failed for/)
  assert.match(state.stopReason ?? "", new RegExp(branch))
  assert.match(state.stopReason ?? "", /Check the CI connection/)
  assert.match(state.stopReason ?? "", /ECONNRESET while reading the build/)
  assert.deepEqual(h.git.merges, [])
  assert.deepEqual(h.git.pushes, [])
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
      if (mode === "branch") c.run.ci.run_on = ["branch", "main"]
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
    async actions() { return [] as const },
    async open(input: { head: string; base: string }) {
      assert.equal(input.head, branch)
      assert.equal(input.base, "main")
      opened++
      return { number: 42, url: link }
    },
    async read() {
      return merged ? { status: "merged" as const, headSha: head, mergeSha: "squash1" } : { status: "open" as const, headSha: head }
    },
    async verdict() { throw new Error("the fake gives no verdict") },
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
  assert.deepEqual(other.git.integratedCalls, [], "a forge that names the merge commit is not resolved from git")
})

it("lands the merge a forge reports without a merge commit, from the base tip recorded at open", async () => {
  const config = testConfig((c) => {
    c.vcs.merge.mode = "pull-request"
    c.forge.adapter = "atlassian-bitbucket"
  })
  const h = harness({ config })
  const link = "https://bitbucket.org/acme/app/pull-requests/42"
  h.git.publish = async () => "task1"
  h.git.remoteTips["."] = "base-tip"
  h.git.integrated = ["landed1"]
  let opened = 0
  let merged = false
  const forgeFor = () => ({
    async actions() { return [] as const },
    async open() { opened++; return { number: 42, url: link } },
    async read() { return merged ? { status: "merged" as const } : { status: "open" as const, headSha: "task1" } },
    async verdict() { throw new Error("the fake gives no verdict") },
  })

  const stopped = await startRun({ ...h.deps, forgeFor }, "ABC-1")

  assert.equal(stopped.status, "stopped")
  assert.match(stopped.stopReason ?? "", /waiting for a manual pull request merge/)
  assert.equal(opened, 1)
  assert.deepEqual(h.git.remoteTipCalls, [{ repo: ".", branch: "main" }], "the target tip is recorded at open")
  assert.deepEqual(h.git.integratedCalls, [], "nothing is resolved before the forge reports the merge")

  merged = true
  const other = harness({ config, tracker: h.tracker })
  other.git.integrated = ["landed1"]
  const done = await resumeRun({ ...other.deps, forgeFor }, "ABC-1")

  assert.equal(done.status, "done")
  assert.deepEqual(other.git.integratedCalls, [{ repo: ".", mainBranch: "main", baseSha: "base-tip", headSha: "task1" }])
  assert.deepEqual(other.ci.calls, ["landed1"], "the run follows main CI on the commit it landed")
  assert.deepEqual(other.git.pushes, [], "the merge is never pushed: the human landed it")
})

it("stops without landing anything when the landing commit cannot be proved", async () => {
  const config = testConfig((c) => {
    c.vcs.merge.mode = "pull-request"
    c.forge.adapter = "atlassian-bitbucket"
  })
  const h = harness({ config })
  const link = "https://bitbucket.org/acme/app/pull-requests/42"
  h.git.publish = async () => "task1"
  h.git.remoteTips["."] = "base-tip"
  h.git.integrated = [new Error("2 commits on origin/main carry the change reviewed at aaaaaaa: land nothing and record the landing commit by hand")]
  let merged = false
  const forgeFor = () => ({
    async actions() { return [] as const },
    async open() { return { number: 42, url: link } },
    async read() { return merged ? { status: "merged" as const } : { status: "open" as const, headSha: "task1" } },
    async verdict() { throw new Error("the fake gives no verdict") },
  })

  await startRun({ ...h.deps, forgeFor }, "ABC-1")
  merged = true
  const other = harness({ config, tracker: h.tracker })
  other.git.integrated = [new Error("2 commits on origin/main carry the change reviewed at aaaaaaa: land nothing and record the landing commit by hand")]
  const stopped = await resumeRun({ ...other.deps, forgeFor }, "ABC-1")

  assert.equal(stopped.status, "stopped")
  assert.match(stopped.stopReason ?? "", /cannot tell which commit landed the reviewed head/)
  assert.match(stopped.stopReason ?? "", /land nothing and record the landing commit by hand/)
  assert.deepEqual(other.ci.calls, [])
  assert.deepEqual(other.git.pushes, [])
  assert.deepEqual(other.git.restored, [])
})

it("does not push a direct fix for red CI after a manually merged PR", async () => {
  const config = testConfig((c) => {
    c.vcs.merge.mode = "pull-request"
    c.forge.adapter = "github"
  })
  const h = harness({ config })
  h.ci.queue.push({ result: "failure" })
  const forgeFor = () => ({
    async actions() { return [] as const },
    async open() { return { number: 1, url: "https://github.com/acme/app/pull/1" } },
    async read() { return { status: "merged" as const, headSha: "task1", mergeSha: "squash1" } },
    async verdict() { throw new Error("the fake gives no verdict") },
  })
  const state = await startRun({ ...h.deps, forgeFor }, "ABC-1")
  assert.equal(state.mainRed, true)
  assert.match(state.stopReason ?? "", /separate PR/)
  assert.deepEqual(h.git.pushes, [])
  assert.equal(h.worker.callsOf("ci-fixer").length, 0)
})

it("hands a task branch the pre-push hook refuses to the check-fixer, then checks, reviews and pushes again", async () => {
  const h = harness({ config: testConfig((c) => { c.run.ci.run_on = ["branch", "main"] }) })
  // The hook fails while the fix is not there: after the first review, before the check-fixer.
  h.git.publish = async () => {
    if (h.worker.callsOf("coordinator").length === 1 && h.worker.callsOf("check-fixer").length === 0) throw new HookRejected("eslint: 3 problems")
    return "task1"
  }

  const state = await startRun(h.deps, "ABC-1")

  assert.equal(state.status, "done")
  const fixer = h.worker.callsOf("check-fixer")
  assert.equal(fixer.length, 1)
  assert.deepEqual(fixer[0]!.brief.failingChecks, [{ id: "pre-push hook", ok: false, blocking: true, tail: "eslint: 3 problems" }])
  assert.equal(h.worker.callsOf("coordinator").length, 2, "the fixed content is reviewed again")
  assert.ok(h.tracker.log.get("ABC-1")!.some((m) => m.body.includes("was not published with this checkpoint")), "the checkpoint was written without publishing")
})

it("hands a push to main the pre-push hook refuses to the check-fixer, and asks the human again", async () => {
  const h = harness()
  h.git.pushQueue = [{ ok: false, reason: "hook", detail: "gitleaks: 1 leak found" }]

  const state = await startRun(h.deps, "ABC-1")

  assert.equal(state.status, "done")
  assert.equal(h.worker.callsOf("check-fixer")[0]!.brief.failingChecks![0]!.tail, "gitleaks: 1 leak found")
  assert.deepEqual(h.gate.calls, ["merge", "merge"])
  assert.equal(h.git.pushes.length, 1)
})

it("stops when the pre-push hook keeps refusing after the fix attempts, never bypassing it", async () => {
  const h = harness({ config: testConfig((c) => { c.run.max_check_fixes = 1 }) })
  h.git.pushQueue = [{ ok: false, reason: "hook", detail: "tests failed" }, { ok: false, reason: "hook", detail: "tests failed" }]

  const state = await startRun(h.deps, "ABC-1")

  assert.equal(state.status, "stopped")
  assert.match(state.stopReason!, /pre-push hook still refuses the push after 1 fix attempts: tests failed/)
  assert.deepEqual(h.git.pushes, [])
})
