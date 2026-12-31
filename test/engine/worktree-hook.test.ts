import assert from "node:assert/strict"
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import path from "node:path"
import { describe, it } from "node:test"
import { WorktreeHooks } from "../../src/adapters/worktree-hook.ts"
import { toCheckpoint } from "../../src/engine/checkpoint.ts"
import { resumeRun, startRun } from "../../src/engine/engine.ts"
import { developPull, type PullDevelopDeps } from "../../src/engine/pull-develop.ts"
import { reviewPull } from "../../src/engine/pull-review.ts"
import type { ForgeConversation, ForgePort, ForgePull, PullRecord, RunState, WorkerInput, WorktreeHookContext } from "../../src/engine/types.ts"
import { FakeChecks, FakeCi, FakeGate, FakeGit, FakeTracker, MemoryStore, ScriptedWorker, done, harness, testConfig, testTask } from "../support/fakes.ts"
import { tempDir } from "../support/temp.ts"

interface Fixture {
  root: string
  main: string
  events: string
  control: string
  script: string
  hooks: WorktreeHooks
  logDir: string
  config: ReturnType<typeof testConfig>
  records: () => Array<WorktreeHookContext & { event: string; cwd: string }>
  setControl: (control: { prepareFail?: boolean; cleanupFail?: boolean; exitCode?: number }) => void
  harness: (options?: Parameters<typeof harness>[0]) => ReturnType<typeof harness>
}

function fixture(edit?: (config: ReturnType<typeof testConfig>) => void): Fixture {
  const root = tempDir("dev-rover-engine-hook-")
  const main = path.join(root, "main")
  const logDir = path.join(root, "logs")
  mkdirSync(main, { recursive: true })
  const events = path.join(root, "hook-events.jsonl")
  const control = path.join(main, "hook-control.json")
  const script = path.join(root, "hook.cjs")
  writeFileSync(script, `
const fs = require("node:fs");
const path = require("node:path");
let input = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => { input += chunk; });
process.stdin.on("end", () => {
  const context = JSON.parse(input);
  fs.appendFileSync(${JSON.stringify(events)}, JSON.stringify({ ...context, cwd: process.cwd() }) + "\\n");
  let control = {};
  try { control = JSON.parse(fs.readFileSync(path.join(context.mainWorktree, "hook-control.json"), "utf8")); } catch {}
  const failing = (context.event === "prepare" && control.prepareFail) || (context.event === "cleanup" && control.cleanupFail);
  if (failing) {
    process.stdout.write("hook-output-marker\\n");
    process.stderr.write("hook-tail-marker\\n");
    process.exit(control.exitCode ?? 9);
  }
  process.stdout.write("hook " + context.event + " ok\\n");
});
`)
  const config = testConfig((draft) => {
    draft.worktree = { run: `node --jitless ${JSON.stringify(script)}`, watch: ["watched.txt"], timeout: "30s" }
    edit?.(draft)
  })
  const hooks = new WorktreeHooks({ logDir })
  const workspaceRoot = path.join(root, "worktrees")
  const runHarness = (options: Parameters<typeof harness>[0] = {}) => harness({
    config,
    workspaceRoot,
    mainWorktree: () => main,
    worktreeHooks: hooks,
    ...options,
  })
  return {
    root, main, events, control, script, hooks, logDir, config,
    records: () => existsSync(events)
      ? readFileSync(events, "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line) as WorktreeHookContext & { event: string; cwd: string })
      : [],
    setControl: (value) => writeFileSync(control, JSON.stringify(value)),
    harness: runHarness,
  }
}

function normalized(file: string): string {
  return path.resolve(file).toLowerCase()
}

describe("engine - worktree hook lifecycle", { concurrency: true }, () => {
  it("runs prepare after creation and after restoration with the documented context", async () => {
    const f = fixture()
    const first = f.harness({ sessionId: "ses_first" })
    first.gate.answers = [false]
    const stopped = await startRun(first.deps, "ABC-1")
    assert.equal(stopped.status, "stopped")

    const second = f.harness({ sessionId: "ses_second", tracker: first.tracker })
    const resumed = await resumeRun(second.deps, "ABC-1")

    assert.equal(resumed.status, "done", resumed.stopReason ?? "")
    const prepares = f.records().filter((record) => record.event === "prepare")
    assert.equal(prepares.length, 2, JSON.stringify(prepares))
    const branch = "dev-rover/ABC-1-export-invoices-as-csv"
    for (const [index, prepare] of prepares.entries()) {
      assert.equal(prepare.repo, ".")
      assert.equal(prepare.baseSha, "base0")
      assert.equal(prepare.branch, branch)
      assert.equal(prepare.mainBranch, "main")
      assert.equal(normalized(prepare.mainWorktree), normalized(f.main))
      assert.equal(normalized(prepare.cwd), normalized(prepare.worktree))
      assert.ok(path.isAbsolute(prepare.worktree))
      if (index === 0) assert.match(prepare.worktree, /ABC-1/)
      else assert.match(prepare.worktree, /restored/)
    }
    assert.ok(second.git.restored.length === 1)
  })

  it("hands the hook to ci-fixer turns and reuses preparation while watched files stay unchanged", async () => {
    const f = fixture()
    const h = f.harness()
    h.ci.queue = [{ result: "failure", url: "https://ci.test/1", logTail: "ci-red-marker" }]
    h.worker.script("ci-fixer", done())

    const state = await startRun(h.deps, "ABC-1")

    assert.equal(state.status, "done", state.stopReason ?? "")
    const fix = h.worker.callsOf("ci-fixer")[0]!
    assert.equal(fix.worktreeHooks?.length, 1)
    assert.equal(fix.worktreeHooks![0]!.context.worktree, fix.workspaces[0]!.path)
    assert.equal(f.records().filter((record) => record.event === "prepare").length, 1, "creation prepared once; checks and ci-fixer reused the unchanged fingerprint")
    assert.equal(f.records().filter((record) => record.event === "cleanup").length, 1)
  })

  it("passes hook descriptors to dev, check-fixer and ci-fixer turns, never to reviewers", async () => {
    const f = fixture()
    const h = f.harness()
    h.git.mergeQueue = [{ kind: "merge-commit", sha: "mc1" }, { kind: "fast-forward", sha: "merged1" }]
    h.ci.queue = [{ result: "failure", url: "https://ci.test/1", logTail: "ci-red-marker" }]
    f.setControl({ prepareFail: true })
    h.worker.script("check-fixer", () => {
      f.setControl({})
      return done()
    })

    const state = await startRun(h.deps, "ABC-1")

    assert.equal(state.status, "done", state.stopReason ?? "")
    assert.equal(h.worker.callsOf("dev")[0]!.worktreeHooks?.length, 1)
    assert.equal(h.worker.callsOf("check-fixer")[0]!.worktreeHooks?.length, 1)
    assert.equal(h.worker.callsOf("ci-fixer")[0]!.worktreeHooks?.length, 1)
    assert.equal(h.worker.callsOf("dev")[0]!.worktreeHooks![0]!.context.baseSha, "base0")
    for (const call of [...h.worker.callsOf("reviewer.code"), ...h.worker.callsOf("coordinator")]) {
      assert.equal(call.worktreeHooks, undefined)
    }
  })

  it("skips prepare before checks when watched files are unchanged and reruns when one changes", async () => {
    const unchanged = fixture()
    const first = unchanged.harness()
    const firstState = await startRun(first.deps, "ABC-1")
    assert.equal(firstState.status, "done", firstState.stopReason ?? "")
    assert.equal(unchanged.records().filter((record) => record.event === "prepare").length, 1, "creation prepared once; checks reused it")

    const changed = fixture()
    const second = changed.harness()
    second.worker.script("dev", (input: WorkerInput) => {
      writeFileSync(path.join(input.workspaces[0]!.path, "watched.txt"), "changed")
      return done()
    })
    const secondState = await startRun(second.deps, "ABC-1")
    assert.equal(secondState.status, "done", secondState.stopReason ?? "")
    assert.equal(changed.records().filter((record) => record.event === "prepare").length, 2, "the change re-triggered prepare before checks")
  })

  it("routes a failing preparation through the check-fixer loop as blocking check worktree-hook, running no local check first", async () => {
    const f = fixture()
    const h = f.harness()
    f.setControl({ prepareFail: true })
    let fixed = false
    h.worker.script("check-fixer", () => {
      if (!fixed) {
        fixed = true
        f.setControl({})
      }
      return done()
    })

    const state = await startRun(h.deps, "ABC-1")

    assert.equal(state.status, "done", state.stopReason ?? "")
    assert.equal(h.checks.calls, 1, "the local check ran only after preparation succeeded")
    const fix = h.worker.callsOf("check-fixer")[0]!
    const failing = fix.brief.failingChecks![0]!
    assert.equal(failing.id, "worktree-hook")
    assert.equal(failing.blocking, true)
    assert.ok(failing.logPath && existsSync(failing.logPath), "the full log exists")
    assert.match(failing.tail!, /hook-output-marker/)
    assert.match(failing.tail!, /hook-tail-marker/)
    assert.match(failing.tail!, /exit code 9/)
    assert.ok(failing.tail!.includes(failing.logPath!))
    const checkRuns = h.events.filter((event) => event.type === "checks-run")
    assert.equal(checkRuns.length, 1, "no local check was announced before preparation succeeded")
  })

  it("stops with the hook failure and log path when check-fixer attempts are exhausted", async () => {
    const f = fixture()
    const h = f.harness()
    f.setControl({ prepareFail: true, exitCode: 9 })
    h.deps.config.run.max_check_fixes = 2

    const state = await startRun(h.deps, "ABC-1")

    assert.equal(state.status, "stopped")
    assert.equal(h.checks.calls, 0, "no local check ran while preparation failed")
    assert.equal(h.worker.callsOf("check-fixer").length, 2)
    const checks = h.events.filter((event) => event.type === "checks").flatMap((event) => event.results)
    const hookResult = checks.filter((result) => result.id === "worktree-hook").at(-1)!
    const logPath = hookResult.logPath ?? ""
    assert.ok(logPath && existsSync(logPath))
    assert.match(state.stopReason!, /worktree-hook/)
    assert.match(state.stopReason!, /exit code 9/)
    assert.ok(state.stopReason!.includes(logPath), state.stopReason ?? "")
  })

  it("routes a failing preparation on a merge-commit check through the check-fixer loop as worktree-hook", async () => {
    const f = fixture()
    const h = f.harness()
    h.git.mergeQueue = [{ kind: "merge-commit", sha: "mc1" }]
    const runChecks = h.checks.run.bind(h.checks)
    let localChecksRun = 0
    h.checks.run = async (workspace, checks, timeouts) => {
      const results = await runChecks(workspace, checks, timeouts)
      if (++localChecksRun === 1) {
        writeFileSync(path.join(workspace.path, "watched.txt"), "changed-by-merge")
        f.setControl({ prepareFail: true })
      }
      return results
    }
    h.worker.script("check-fixer", () => {
      f.setControl({})
      return done()
    })

    const state = await startRun(h.deps, "ABC-1")

    assert.equal(state.status, "done", state.stopReason ?? "")
    const fix = h.worker.callsOf("check-fixer")[0]!
    const failing = fix.brief.failingChecks![0]!
    assert.equal(failing.id, "worktree-hook")
    assert.equal(failing.blocking, true)
    assert.ok(failing.logPath && existsSync(failing.logPath), "the full log exists")
    assert.match(failing.tail!, /hook-output-marker/)
    assert.match(failing.tail!, /hook-tail-marker/)
    assert.match(failing.tail!, /exit code 9/)
    assert.ok(failing.tail!.includes(failing.logPath!))
    assert.equal(h.checks.calls, 2, "the local check ran before the merge and only after the merge hook was fixed")
    assert.equal(h.git.pushes.at(-1), "mc1")
  })

  it("pushes the head the check-fixer advanced after a merge-commit check", async () => {
    const f = fixture()
    const h = f.harness()
    h.git.mergeQueue = [{ kind: "merge-commit", sha: "mc1" }]
    h.checks.failing = [[], ["test"]]
    h.worker.script("check-fixer", () => {
      h.git.heads["."] = "fixed1"
      return done()
    })

    const state = await startRun(h.deps, "ABC-1")

    assert.equal(state.status, "done", state.stopReason ?? "")
    assert.equal(h.worker.callsOf("check-fixer").length, 1)
    assert.equal(h.git.pushes.at(-1), "fixed1", "the push carries the check-fixer commit past the merge commit")
  })

  it("stops with the hook failure and log path when the check-fixer reports BLOCKED", async () => {
    const f = fixture()
    const h = f.harness()
    f.setControl({ prepareFail: true })
    h.worker.script("check-fixer", { status: "BLOCKED", summary: "cannot prepare", blocker: "the hook script is broken", action: "repair the hook script" })

    const state = await startRun(h.deps, "ABC-1")

    assert.equal(state.status, "stopped")
    assert.equal(h.checks.calls, 0)
    assert.match(state.stopReason!, /worktree-hook/)
    assert.match(state.stopReason!, /the hook script is broken/)
    assert.match(state.stopReason!, /full log: /)
    assert.equal(state.stopAction, "repair the hook script")
  })

  it("runs cleanup before removal, and on failure leaves the worktree alone and reports the reason and log path", async () => {
    const success = fixture()
    const first = success.harness()
    const doneState = await startRun(first.deps, "ABC-1")
    assert.equal(doneState.status, "done", doneState.stopReason ?? "")
    assert.deepEqual(success.records().filter((record) => record.event === "cleanup").length, 1)
    assert.equal(first.git.cleanups.length, 1)
    assert.deepEqual(first.git.cleanups[0], ["worktree", "local-branch", "remote-branch"])

    const failure = fixture()
    const second = failure.harness()
    failure.setControl({ cleanupFail: true, exitCode: 4 })
    const worktree = path.join(failure.root, "worktrees", "ABC-1", "app")
    const stoppedState = await startRun(second.deps, "ABC-1")

    assert.equal(stoppedState.status, "done", stoppedState.stopReason ?? "")
    assert.deepEqual(second.git.cleanups, [], "the failure skipped removal of this workspace")
    assert.equal(existsSync(worktree), true, "the worktree is left in place")
    const warning = second.events.find((event) => event.type === "warning" && event.message.includes("cleanup hook failed"))
    assert.ok(warning && warning.type === "warning", JSON.stringify(second.events))
    assert.match(warning.message, /cleanup hook failed for the project/)
    assert.match(warning.message, /hook-output-marker/)
    assert.match(warning.message, /hook-tail-marker/)
    assert.match(warning.message, /exit code 4/)
    assert.match(warning.message, /full log: /)
    const logPath = /full log: (.+?)\. The worktree/.exec(warning.message)?.[1]
    assert.ok(logPath && existsSync(logPath), warning.message)
  })

  it("never runs the hook during reconnaissance or pull-request review", async () => {
    const f = fixture()
    const h = f.harness({ hub: true, directory: f.main, repos: ["billing-service"] })
    h.worker.script("recon", { status: "DONE", summary: "found it", repos: ["billing-service"] })
    const state = await startRun(h.deps, "ABC-1")
    assert.equal(state.status, "done", state.stopReason ?? "")
    assert.equal(h.worker.callsOf("recon")[0]!.worktreeHooks, undefined)
    assert.ok(f.records().filter((record) => record.event === "prepare").every((record) => record.worktree !== f.main && record.repo === "billing-service"))

    const reviewEvents = path.join(f.root, "review-events.jsonl")
    const reviewScript = path.join(f.root, "review-hook.cjs")
    writeFileSync(reviewScript, `require("node:fs").appendFileSync(${JSON.stringify(reviewEvents)}, "called\\n");`)
    const reviewConfig = testConfig((draft) => {
      draft.worktree = { run: `node ${JSON.stringify(reviewScript)}` }
      draft.run.reviewers = ["code"]
    })
    const sha = "a".repeat(40)
    const git = new FakeGit([])
    git.heads["."] = sha
    const worker = new ScriptedWorker([])
    const store = new MemoryStore()
    const pull = {
      number: 7, url: "https://github.com/acme/app/pull/7", title: "PR", author: "octocat", state: "open" as const, merged: false, draft: false,
      base: "main", headSha: sha, headRef: "46-export", headRepo: "acme/app", fork: false,
      commits: [{ sha, subject: "change", author: "octocat" }], files: [], filesTruncated: false, comments: [],
    }
    const record = {
      repository: "acme/app", number: 7, url: pull.url, headSha: sha, commentIds: [], seenAt: "2026-01-01T00:00:00.000Z",
      lastExplainedHead: sha, nextAction: "review" as const, chosenAt: "2026-01-02T00:00:00.000Z",
    }
    await reviewPull(
      { config: reviewConfig, git, worker, store, directory: f.main },
      { pull, record, repo: "." },
    )
    assert.equal(worker.callsOf("reviewer.code")[0]!.worktreeHooks, undefined)
    assert.equal(existsSync(reviewEvents), false, "PR review never invoked the hook")
  })

  it("never runs the hook or passes hook descriptors during pull-request development", async () => {
    const root = tempDir("dev-rover-pull-develop-hook-")
    const events = path.join(root, "pull-develop-hook-events.jsonl")
    const script = path.join(root, "pull-develop-marker-hook.cjs")
    writeFileSync(script, `require("node:fs").appendFileSync(${JSON.stringify(events)}, "invoked\\n");\n`)
    const config = testConfig((draft) => {
      draft.run.reviewers = ["code"]
      draft.worktree = { run: `node ${JSON.stringify(script)}` }
    })
    const journal: string[] = []
    const tracker = new FakeTracker(testTask(), journal)
    const store = new MemoryStore()
    const git = new FakeGit(journal, { workspaceRoot: path.join(root, "worktrees") })
    const checks = new FakeChecks(journal)
    checks.failing = [["test"]]
    const ci = new FakeCi(journal)
    const gate = new FakeGate(journal)
    const worker = new ScriptedWorker(journal)
    const sha = "a".repeat(40)
    const pushed = "b".repeat(40)
    const branch = "dev-rover/ABC-1-export-invoices-as-csv"
    const url = "https://github.com/acme/app/pull/7"
    const seeded: RunState = {
      taskId: "ABC-1",
      task: testTask(),
      status: "stopped",
      step: "pullRequest",
      phase: "pre-merge",
      devTurn: 1,
      turnNo: 1,
      fixTurns: 0,
      mergeAttempts: 0,
      seq: 3,
      route: [{ repos: ["."], release: false, summary: "the change" }],
      leg: 0,
      legs: [{
        status: "active",
        repos: {
          ".": {
            workspace: { repo: ".", path: path.join(root, "worktrees", "ABC-1"), branch, baseSha: "base0" },
            prHeadSha: sha,
            pullRequest: { number: 7, url, headSha: sha },
          },
        },
      }],
      releaseParams: {},
      workflows: { ".": { pushBranch: true, mergeMode: "pull-request", mainBranch: "main", ciAdapter: "none", ciTargets: [] } },
      changeRequest: [],
      integrity: [],
    }
    tracker.log.set("ABC-1", [{ marker: "Stopped", body: "**[dev-rover] Stopped**", data: toCheckpoint(seeded, config) as unknown as Record<string, unknown> }])
    const live: ForgePull = {
      number: 7,
      url,
      title: "ABC-1: Export invoices as CSV",
      description: "Work item: ABC-1\n\nMerge manually, then run `/dev-rover resume ABC-1`.",
      author: "octocat",
      state: "open",
      merged: false,
      draft: false,
      base: "main",
      headSha: sha,
      headRef: branch,
      headRepo: "acme/app",
      fork: false,
      commits: [{ sha, subject: "the change", author: "octocat" }],
      files: [],
      filesTruncated: false,
      comments: [],
    }
    let published = 0
    git.publish = async () => {
      const head = pushed
      live.headSha = head
      git.heads["."] = head
      git.published++
      published++
      return head
    }
    git.heads["."] = sha
    const conversation: ForgeConversation = {
      login: "dev-rover-bot",
      threads: [{
        id: "T1",
        resolved: false,
        path: "src/export.ts",
        line: 12,
        comments: [{ id: 11, author: "octocat", body: "Please add the header row.", createdAt: "2026-01-02T00:00:00.000Z" }],
      }],
      general: [],
    }
    const record: PullRecord = {
      repository: "acme/app",
      number: 7,
      url,
      headSha: sha,
      commentIds: [],
      seenAt: "2026-01-01T00:00:00.000Z",
    }
    const forge: ForgePort = {
      async actions() { return [] },
      async open() { throw new Error("a pull request is never opened by this step") },
      async read() { throw new Error("unused") },
      async verdict() { throw new Error("unused") },
      async pull() { return structuredClone(live) },
      async conversation() { return structuredClone(conversation) },
      async reply() { throw new Error("this step never posts a reply") },
      async publishReview() { throw new Error("this step never publishes a review") },
    }
    const hooks = new WorktreeHooks({ logDir: path.join(root, "logs") })
    const deps = {
      config, tracker, git, checks, worker, store, gate, forge, ci,
      directory: path.join(root, "main"),
      worktreeHooks: hooks,
      mainWorktree: () => path.join(root, "main"),
    } as unknown as PullDevelopDeps

    const result = await developPull(deps, { pull: structuredClone(live), record, conversation, answer: "1" })

    assert.equal(result.wrote, true, result.text)
    assert.equal(published, 1)
    assert.ok(worker.callsOf("dev").length >= 1, "the development turn ran")
    assert.ok(worker.callsOf("check-fixer").length >= 1, "the check-fixer turn ran")
    for (const call of worker.calls) assert.equal(call.worktreeHooks, undefined)
    assert.equal(existsSync(events), false, "PR development never invoked the worktree hook")
  })
})
