import assert from "node:assert/strict"
import { describe, it } from "node:test"
import { toCheckpoint } from "../../src/engine/checkpoint.ts"
import {
  answerOnlyLines, developPull, newComments, parseSplit, pullConfirmation, pullProposal, resolveOwnedPull, workItemOf,
  type PullDevelopDeps,
} from "../../src/engine/pull-develop.ts"
import type {
  ForgeComment, ForgeConversation, ForgePort, ForgePull, PullRecord, RunState,
} from "../../src/engine/types.ts"
import { FakeChecks, FakeCi, FakeGate, FakeGit, FakeTracker, MemoryStore, ScriptedWorker, testConfig, testTask } from "../support/fakes.ts"

/**
 * The development turn driven by a pull request's comments, against recording fakes: the forge, the
 * tracker checkpoint and git are the real contracts, and no network, `gh` or model is involved.
 */

const sha = "a".repeat(40)
const pushed = "b".repeat(40)
const again = "c".repeat(40)
const branch = "dev-rover/ABC-1-export-invoices-as-csv"
const url = "https://github.com/acme/app/pull/7"
const login = "dev-rover-bot"

function comment(id: number, author: string, body: string, createdAt: string): ForgeComment {
  return { id, author, body, createdAt }
}

/** Two new human comments, a resolved thread, an own comment and a bot's. */
function conversation(edit: Partial<ForgeConversation> = {}): ForgeConversation {
  return {
    login,
    threads: [
      {
        id: "T1", resolved: false, path: "src/export.ts", line: 12, comments: [
          comment(11, "octocat", "Please add the header row before the first record.", "2026-01-02T00:00:00.000Z"),
          comment(12, "alice", "Does the export handle an empty list?", "2026-01-02T01:00:00.000Z"),
        ],
      },
      {
        id: "T2", resolved: true, path: "src/export.ts", line: 20, comments: [
          comment(13, "bob", "This thread is resolved already.", "2026-01-03T00:00:00.000Z"),
        ],
      },
      {
        id: "T3", resolved: false, path: "src/export.ts", line: 30, comments: [
          comment(14, login, "A comment by the posting account, without a marker.", "2026-01-04T00:00:00.000Z"),
        ],
      },
      {
        id: "T4", resolved: false, path: "src/export.ts", line: 40, comments: [
          comment(15, "dependabot[bot]", "Bump the dependency.", "2026-01-05T00:00:00.000Z"),
        ],
      },
    ],
    general: [comment(16, "carol", "One general remark.", "2026-01-06T00:00:00.000Z")],
    ...edit,
  }
}

/** The pull request `forge.open` would have reported for the run. */
function pull(edit: Partial<ForgePull> = {}): ForgePull {
  return {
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
    ...edit,
  }
}

function record(edit: Partial<PullRecord> = {}): PullRecord {
  return {
    repository: "acme/app",
    number: 7,
    url,
    headSha: sha,
    commentIds: [],
    seenAt: "2026-01-01T00:00:00.000Z",
    ...edit,
  }
}

/** The checkpoint a run stopped at `pullRequest` leaves: one leg, one repository, the pull request recorded. */
function state(edit: Partial<RunState> = {}): RunState {
  return {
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
          workspace: { repo: ".", path: "/worktrees/ABC-1", branch, baseSha: "base0" },
          prHeadSha: sha,
          pullRequest: { number: 7, url, headSha: sha },
        },
      },
    }],
    releaseParams: {},
    workflows: { ".": { pushBranch: true, mergeMode: "pull-request", mainBranch: "main", ciAdapter: "none", ciTargets: [] } },
    changeRequest: [],
    integrity: [],
    ...edit,
  }
}

interface HarnessOptions {
  answer?: string
  pull?: Partial<ForgePull>
  record?: Partial<PullRecord>
  state?: Partial<RunState>
  conversation?: ForgeConversation
  /** The heads each publish returns, in order; the last one is reused once the queue is spent. */
  pushes?: string[]
  /** The checkpoint's frozen policy, when it differs from this machine's configuration. */
  policy?: (config: ReturnType<typeof testConfig>) => void
  config?: (config: ReturnType<typeof testConfig>) => void
  gateAnswer?: boolean
}

function harness(options: HarnessOptions = {}) {
  const apply = (value: ReturnType<typeof testConfig>) => {
    value.run.reviewers = ["code"]
    options.config?.(value)
  }
  const config = testConfig(apply)
  const policyConfig = testConfig((value) => { apply(value); options.policy?.(value) })
  const journal: string[] = []
  const tracker = new FakeTracker(testTask(), journal)
  const store = new MemoryStore()
  const git = new FakeGit(journal)
  const checks = new FakeChecks(journal)
  const ci = new FakeCi(journal)
  const gate = new FakeGate(journal)
  const worker = new ScriptedWorker(journal)
  const seeded = state(options.state)
  tracker.log.set("ABC-1", [{ marker: "Stopped", body: "**[dev-rover] Stopped**", data: toCheckpoint(seeded, policyConfig) as unknown as Record<string, unknown> }])

  const live = pull(options.pull)
  // Every publish moves the live head: the forge read after the push sees exactly what git pushed.
  const pushes = options.pushes ?? [pushed]
  let next = 0
  git.publish = async () => {
    const head = pushes[Math.min(next++, pushes.length - 1)]!
    live.headSha = head
    git.heads["."] = head
    git.published++
    journal.push("publish")
    return head
  }

  // The worktree a restore hands back is checked out at the branch head the checkpoint recorded.
  git.heads["."] = live.headSha

  const calls = { pull: 0, open: 0, reply: 0, publishReview: 0 }
  const forge: ForgePort = {
    async actions() { return [] },
    async open() { calls.open++; throw new Error("a pull request is never opened by this step") },
    async read() { throw new Error("unused") },
    async verdict() { throw new Error("unused") },
    async pull() { calls.pull++; return structuredClone(live) },
    async conversation() { return structuredClone(options.conversation ?? conversation()) },
    async reply() { calls.reply++; throw new Error("this step never posts a reply") },
    async publishReview() { calls.publishReview++; throw new Error("this step never publishes a review") },
  }
  const deps: PullDevelopDeps = { config, tracker, git, checks, worker, store, gate, forge, ci, directory: "/project" }
  const rec = record(options.record)
  const run = (answer = options.answer ?? "") => developPull(deps, {
    pull: structuredClone(live), record: rec, conversation: options.conversation ?? conversation(), answer,
  })
  const latest = () => tracker.comments.filter((entry) => entry.data !== undefined).at(-1)?.data ?? {}
  const stored = () => store.pulls.get("acme/app/7")
  gate.answers = options.gateAnswer === undefined ? [] : [options.gateAnswer]
  return { config, deps, journal, tracker, store, git, checks, ci, gate, worker, forge, calls, live, rec, run, latest, stored }
}

const answered = (overrides: Record<string, unknown> = {}) => ({
  status: "DONE",
  summary: "the comments are addressed",
  answers: [{ source: "comment:11", addressed: true, what: "added the header row in src/export.ts" }],
  ...overrides,
})

const WOULD_FIX = { status: "DONE", summary: "one bug", verdict: "NO-GO", findings: [{ severity: "MUST-FIX", title: "The header row is missing", location: "src/export.ts:12" }] }

describe("owned pull — the three checks", () => {
  it("resolves the run of the work item the body names, with the frozen settings and the recorded head", async () => {
    const h = harness({ policy: (config) => { config.run.max_dev_turns = 5 } })

    const ownership = await resolveOwnedPull(h.deps, h.live, h.rec)

    assert.equal(ownership.kind, "owned")
    if (ownership.kind !== "owned") return
    assert.equal(ownership.owned.workItem, "ABC-1")
    assert.equal(ownership.owned.repo, ".")
    assert.equal(ownership.owned.leg, 0)
    assert.equal(ownership.owned.recordedHead, sha)
    assert.equal(ownership.owned.workspace.branch, branch)
    assert.equal(ownership.owned.config.run.max_dev_turns, 5, "the checkpoint's frozen setting wins over this machine's")
  })

  it("refuses a fork or a deleted head repository, naming the check and starting nothing", async () => {
    for (const [edit, expected] of [
      [{ fork: true, headRepo: "someone/app" }, /fork or a branch of another repository is read-only/],
      [{ headRepo: undefined }, /head repository was deleted/],
    ] as const) {
      const h = harness({ pull: edit })
      const result = await h.run("1")
      assert.match(result.text, expected)
      assert.equal(result.wrote, false)
      assert.deepEqual(h.gate.calls, [])
      assert.deepEqual(h.worker.calls, [])
      assert.equal(h.git.published, 0)
    }
  })

  it("refuses a pull request whose body names no work item, or whose work item has no checkpoint", async () => {
    const handOpened = harness({ pull: { description: "Just a change, no marker." } })
    assert.match((await handOpened.run("1")).text, /no "Work item: <id>" line/)
    assert.deepEqual(handOpened.gate.calls, [])

    const unknown = harness({ pull: { description: "Work item: NEW-9" } })
    const result = await unknown.run("1")
    assert.match(result.text, /the work item NEW-9 has no run checkpoint/)
    assert.equal(result.wrote, false)
    assert.deepEqual(unknown.worker.calls, [])
  })

  it("refuses a pull request no run recorded: another number, another url or another branch", async () => {
    for (const edit of [{ number: 8 }, { url: "https://github.com/acme/app/pull/99" }, { headRef: "hand-made" }] as const) {
      const h = harness({ pull: edit })
      const result = await h.run("1")
      assert.match(result.text, /no run of ABC-1 recorded it/)
      assert.equal(result.wrote, false)
      assert.deepEqual(h.worker.calls, [])
    }
  })

  it("refuses a merged or closed pull request and a run that is done", async () => {
    const merged = harness({ pull: { merged: true } })
    assert.match((await merged.run("1")).text, /is merged: there is nothing left to develop/)
    const closed = harness({ pull: { state: "closed" } })
    assert.match((await closed.run("1")).text, /is closed: there is nothing left to develop/)
    const done = harness({ state: { status: "done" } })
    assert.match((await done.run("1")).text, /the run of ABC-1 is done/)
    for (const h of [merged, closed, done]) {
      assert.equal(h.git.published, 0)
      assert.deepEqual(h.worker.calls, [])
    }
  })

  it("refuses a head dev-rover did not write, naming both commits", async () => {
    const h = harness({ pull: { headSha: "d".repeat(40) } })

    const result = await h.run("1")

    assert.match(result.text, /is at head `ddddddd`, but the run of ABC-1 recorded `aaaaaaa`/)
    assert.match(result.text, /A head dev-rover did not write/)
    assert.equal(result.wrote, false)
    assert.deepEqual(h.gate.calls, [])
    assert.deepEqual(h.worker.calls, [])
    assert.equal(h.git.published, 0)
  })

  it("refuses a run that is not waiting at the pull request", async () => {
    const h = harness({ state: { step: "merge" } })
    assert.match((await h.run("1")).text, /is at step "merge", not waiting at "pullRequest"/)
    assert.deepEqual(h.worker.calls, [])
  })

  it("resolves a parallel-leg run from the step of the leg that owns the pull request", async () => {
    const h = harness({
      state: {
        step: "setup",
        legs: [{
          status: "active",
          run: { step: "pullRequest", phase: "pre-merge", devTurn: 1, turnNo: 1, fixTurns: 0, mergeAttempts: 0, changeRequest: [], integrity: [] },
          repos: {
            ".": {
              workspace: { repo: ".", path: "/worktrees/ABC-1", branch, baseSha: "base0" },
              prHeadSha: sha,
              pullRequest: { number: 7, url, headSha: sha },
            },
          },
        }],
      },
    })

    const ownership = await resolveOwnedPull(h.deps, h.live, h.rec)

    assert.equal(ownership.kind, "owned", "only the leg's own step decides the pull-request wait")
  })
})

describe("the proposal and the split", () => {
  it("lists only the new human comments: no own, bot's, resolved thread or consumed comment", async () => {
    const entries = newComments(conversation(), record())
    assert.deepEqual(entries.map((entry) => entry.commentId), [11, 12, 16])

    const consumed = newComments(conversation(), record({
      development: { workItem: "ABC-1", turns: [{ commentIds: [12, 16], headSha: sha }] },
    }))
    assert.deepEqual(consumed.map((entry) => entry.commentId), [11])
  })

  it("proposes every new comment as work in code, numbered", () => {
    const entries = newComments(conversation(), record())
    const text = pullProposal({ pull: pull(), entries })
    assert.match(text, /^\*\*Comments on pull request #7\*\* \(3 new comments\)$/m)
    assert.match(text, /^1\. \*\*@octocat\*\* on `src\/export\.ts:12` · proposed \*\*address in code\*\*$/m)
    assert.match(text, /^2\. \*\*@alice\*\* on `src\/export\.ts:12` · proposed \*\*address in code\*\*$/m)
  })

  it("keeps the proposal's value for everything the correction does not name", () => {
    const entries = newComments(conversation(), record())
    const defaults = parseSplit("", entries)
    assert.equal(defaults.kind, "selected")
    if (defaults.kind !== "selected") return
    assert.deepEqual([...defaults.split.values()], ["address", "address", "address"])

    const corrected = parseSplit("answer only 2\n3: address", entries)
    assert.equal(corrected.kind, "selected")
    if (corrected.kind !== "selected") return
    assert.deepEqual([...corrected.split.values()], ["address", "answer", "address"])
  })

  it("refuses a correction that names no existing entry", () => {
    const entries = newComments(conversation(), record())
    assert.deepEqual(parseSplit("answer only 9", entries), {
      kind: "error",
      message: "Entry 9 does not exist: 3 comments were proposed.",
    })
    assert.match((parseSplit("please fix it", entries) as { message: string }).message, /is not part of the split/)
    assert.match((parseSplit("answer only two", entries) as { message: string }).message, /is not an entry number/)
  })

  it("writes nothing for the proposal: no gate, no turn", async () => {
    const h = harness()

    const result = await h.run("")

    assert.equal(result.wrote, false)
    assert.match(result.text, /Comments on pull request #7/)
    assert.deepEqual(h.gate.calls, [])
    assert.deepEqual(h.worker.calls, [])
    assert.equal(h.stored(), undefined, "the record is untouched by a proposal")
  })

  it("starts no turn when every comment is an answer only", async () => {
    const h = harness()

    const result = await h.run("answer only 1,2,3")

    assert.match(result.text, /No comment was marked \*\*address in code\*\*: 3 comments stay answers only/)
    assert.equal(result.wrote, false)
    assert.deepEqual(h.gate.calls, [])
    assert.deepEqual(h.worker.calls, [])
  })
})

describe("the charged development turn", () => {
  it("confirms every comment with its split, then charges one turn on the pull request's repository", async () => {
    const h = harness({ conversation: conversation({ general: [] }), answer: "answer only 2" })
    h.worker.script("dev", answered())

    const result = await h.run("answer only 2")

    assert.equal(result.wrote, true)
    assert.deepEqual(h.gate.calls, ["run"])
    const summary = h.gate.summaries[0]!
    assert.match(summary, /development turn 2 of 3/)
    assert.match(summary, /- \*\*address in code\*\* — comment `11` by @octocat on `src\/export\.ts:12`/)
    assert.match(summary, /- \*\*answer only\*\* — comment `12` by @alice on `src\/export\.ts:12`/)
    assert.doesNotMatch(summary, /comment `13`|comment `14`|comment `15`/, "no resolved thread, own comment or bot's is proposed")
    assert.match(summary, /Nothing is written on the pull request\./)

    const dev = h.worker.callsOf("dev")
    assert.equal(dev.length, 1)
    assert.equal(dev[0]!.name, "dev turn #2")
    assert.deepEqual(dev[0]!.brief.repos.map((repo) => repo.repo), ["."])
    assert.deepEqual(dev[0]!.brief.changeRequest, [{
      severity: "MUST-FIX",
      title: "comment 11 by @octocat",
      detail: "Please add the header row before the first record.",
      location: "src/export.ts:12",
      source: "comment:11",
    }], "only the comment marked address in code is the change request")

    const checkpoint = h.latest()
    assert.equal(checkpoint.step, "pullRequest", "a GO leaves the run waiting for the manual merge")
    assert.equal(checkpoint.status, "stopped")
    assert.equal(checkpoint.devTurn, 2)
    assert.equal(checkpoint.turnNo, 2)
    const progress = (checkpoint.legs as RunState["legs"])[0]!.repos["."]!
    assert.equal(progress.pullRequest!.headSha, pushed, "the turn adopts the head it pushed")
    assert.equal(progress.prHeadSha, pushed)

    const saved = h.stored()!
    assert.deepEqual(saved.development, {
      workItem: "ABC-1",
      turns: [{ commentIds: [11], headSha: pushed }],
      answers: { "comment:11": { addressed: true, what: "added the header row in src/export.ts" } },
    })
    assert.match(result.text, /- comment `11`: \*\*addressed\*\* — added the header row in src\/export\.ts/)
    assert.match(result.text, /- comment `12`: \*\*answer only\*\* — no development turn\./)
    assert.doesNotMatch(result.text, /\*\*Warning\*\*/)
    assert.match(result.text, /\*\*Pushed\*\* — head `bbbbbbb` on `dev-rover\/ABC-1-export-invoices-as-csv`\./)
    assert.match(result.text, /\*\*Waiting\*\* — the run is stopped at `pullRequest`/)
    assert.equal(h.checks.calls, 1, "the declared checks run")
    assert.deepEqual(h.ci.calls, [], "no branch CI is configured")
    assert.equal(h.calls.open, 0, "the pull request is never re-opened")
    assert.equal(h.calls.reply, 0)
    assert.equal(h.calls.publishReview, 0)
  })

  it("says the budget is spent instead of starting another turn", async () => {
    const h = harness({ state: { devTurn: 3 }, answer: "1" })

    const result = await h.run("1")

    assert.match(result.text, /the development budget is spent: 3 of 3 development turns used on ABC-1/)
    assert.match(result.text, /--max-dev-turns=4/)
    assert.equal(result.wrote, false)
    assert.deepEqual(h.gate.calls, [])
    assert.deepEqual(h.worker.calls, [])
    assert.equal(h.git.published, 0)
  })

  it("does not confirm when the human declines: no turn, no write", async () => {
    const h = harness({ gateAnswer: false })

    const result = await h.run("1")

    assert.match(result.text, /not confirmed/)
    assert.equal(result.wrote, false)
    assert.deepEqual(h.worker.calls, [])
    assert.equal(h.stored(), undefined)
  })

  it("runs no local check when run.local_checks is off, and still publishes", async () => {
    const h = harness({ answer: "1", config: (config) => { config.run.local_checks = "off" } })

    const result = await h.run("1")

    assert.equal(result.wrote, true)
    assert.equal(h.checks.calls, 0)
    assert.equal(h.git.published, 1)
    assert.match(h.gate.summaries[0]!, /runs no local check \(`run.local_checks` is off\)/)
  })

  it("sends a failing check through the check-fixer and publishes only when it is green", async () => {
    const h = harness({ answer: "1" })
    h.checks.failing = [["test"]]

    const result = await h.run("1")

    assert.equal(result.wrote, true)
    assert.deepEqual(h.worker.roles(), ["dev", "check-fixer", "reviewer.code", "coordinator"])
    assert.deepEqual(h.worker.callsOf("check-fixer")[0]!.brief.failingChecks?.map((check) => check.id), ["test"])
    assert.equal(h.checks.calls, 2)
    assert.equal(h.git.published, 1)
  })

  it("stops when a check is still red after the fix attempts, and pushes nothing", async () => {
    const h = harness({ answer: "1", config: (config) => { config.run.max_check_fixes = 1 } })
    h.checks.failing = [["test"], ["test"]]

    const result = await h.run("1")

    assert.equal(result.wrote, true)
    assert.match(result.text, /\*\*Stopped\*\* — checks still failing after 1 fix attempts/)
    assert.equal(h.git.published, 0)
    assert.equal(h.worker.callsOf("dev").length, 1)
    assert.equal(h.worker.callsOf("check-fixer").length, 1)
    assert.equal(h.latest().step, "dev")
  })

  it("stops before the turn when the branch is no longer on origin", async () => {
    const h = harness({ answer: "1" })
    h.git.restoreWorkspace = async () => { throw new Error(`branch ${branch} is neither on this machine nor on origin`) }

    const result = await h.run("1")

    assert.equal(result.wrote, true)
    assert.match(result.text, /could not be restored from origin: branch dev-rover\/ABC-1-export-invoices-as-csv is neither on this machine nor on origin/)
    assert.deepEqual(h.worker.calls, [])
    assert.equal(h.git.published, 0)
  })

  it("stops before the turn when the restored branch is not at the head the run recorded", async () => {
    const h = harness({ answer: "1" })
    h.git.heads["."] = "e".repeat(40)

    const result = await h.run("1")

    assert.equal(result.wrote, true)
    assert.match(result.text, /\*\*Stopped\*\* — the branch `dev-rover\/ABC-1-export-invoices-as-csv` was restored at head `eeeeeee`, but the run of ABC-1 recorded `aaaaaaa`/)
    assert.match(result.text, /A head dev-rover did not write/)
    assert.deepEqual(h.worker.calls, [])
    assert.equal(h.git.published, 0)
  })

  it("develops only the pull request's repository when the leg holds several", async () => {
    const twoRepos = state({
      route: [{ repos: [".", "api"], release: false, summary: "the change" }],
      legs: [{
        status: "active",
        repos: {
          ".": {
            workspace: { repo: ".", path: "/worktrees/ABC-1", branch, baseSha: "base0" },
            prHeadSha: sha,
            pullRequest: { number: 7, url, headSha: sha },
          },
          api: { workspace: { repo: "api", path: "/worktrees/ABC-1/api", branch: "dev-rover/api", baseSha: "base1" } },
        },
      }],
    })
    const h = harness({ answer: "1", state: twoRepos })

    const result = await h.run("1")

    assert.equal(result.wrote, true)
    assert.deepEqual(h.worker.callsOf("dev")[0]!.brief.repos.map((repo) => repo.repo), ["."])
    assert.deepEqual(h.git.restored.map((workspace) => workspace.repo), ["."])
  })

  it("waits for the branch CI when it is configured and adopts a green head", async () => {
    const h = harness({
      answer: "1",
      config: (config) => { config.run.ci.run_on = ["branch"] },
      state: { workflows: { ".": { pushBranch: true, mergeMode: "pull-request", mainBranch: "main", ciAdapter: "fake", ciTargets: ["branch"] } } },
    })

    const result = await h.run("1")

    assert.equal(result.wrote, true)
    assert.deepEqual(h.ci.calls, [pushed])
    assert.equal((h.latest().legs as RunState["legs"])[0]!.repos["."]!.branchGreenSha, pushed)
  })

  it("opens another charged turn on a red branch CI", async () => {
    const h = harness({
      answer: "1",
      pushes: [pushed, again],
      config: (config) => { config.run.ci.run_on = ["branch"] },
      state: { workflows: { ".": { pushBranch: true, mergeMode: "pull-request", mainBranch: "main", ciAdapter: "fake", ciTargets: ["branch"] } } },
    })
    h.ci.queue = [{ result: "failure", url: "https://ci.test/1", logTail: "the build broke" }]

    const result = await h.run("1")

    assert.equal(result.wrote, true)
    assert.deepEqual(h.ci.calls, [pushed, again])
    assert.equal(h.worker.callsOf("dev").length, 2)
    assert.equal(h.worker.callsOf("dev")[1]!.brief.changeRequest[0]!.source, "ci")
    assert.equal(h.latest().devTurn, 3)
    assert.match(result.text, /the branch CI is red, so another turn starts/)
  })
})

describe("the re-review", () => {
  it("opens another charged turn on a blocking finding, and ends at the merge wait on GO", async () => {
    const h = harness({ answer: "1", pushes: [pushed, again] })
    h.worker.script("reviewer.code", WOULD_FIX, { status: "DONE", summary: "green", verdict: "GO", findings: [] })
    h.worker.script("coordinator", WOULD_FIX, { status: "DONE", summary: "green", verdict: "GO", findings: [] })

    const result = await h.run("1")

    assert.equal(result.wrote, true)
    const dev = h.worker.callsOf("dev")
    assert.equal(dev.length, 2)
    assert.equal(dev[1]!.brief.changeRequest[0]!.title, "The header row is missing")
    assert.equal(dev[1]!.brief.changeRequest[0]!.source, undefined, "a review finding is not a comment")
    assert.equal(h.worker.callsOf("reviewer.code").length, 2)
    assert.equal(h.worker.callsOf("coordinator").length, 2)
    assert.equal(h.latest().devTurn, 3)
    assert.equal(h.latest().step, "pullRequest")
    assert.match(result.text, /the review of head `bbbbbbb` still requires changes/)
    assert.equal(h.calls.reply, 0)
    assert.equal(h.calls.publishReview, 0)
  })

  it("does not open a turn for a finding the review gate does not block", async () => {
    const h = harness({ answer: "1", config: (config) => { config.run.review_gate = "none" } })
    h.worker.script("reviewer.code", WOULD_FIX)
    h.worker.script("coordinator", WOULD_FIX)

    const result = await h.run("1")

    assert.equal(result.wrote, true)
    assert.equal(h.worker.callsOf("dev").length, 1)
    assert.equal(h.latest().devTurn, 2)
    assert.equal(h.latest().step, "pullRequest")
  })

  it("stops at the budget instead of opening a second turn on a blocking finding", async () => {
    const h = harness({ answer: "1", state: { devTurn: 1, turnNo: 1 }, config: (config) => { config.run.max_dev_turns = 2 } })
    h.worker.script("reviewer.code", WOULD_FIX)
    h.worker.script("coordinator", WOULD_FIX)

    const result = await h.run("1")

    assert.equal(result.wrote, true)
    assert.equal(h.worker.callsOf("dev").length, 1)
    assert.match(result.text, /the development budget is spent: 2 of 2 development turns used on ABC-1/)
    assert.equal(h.latest().devTurn, 2)
    assert.equal(h.latest().step, "dev")
  })

  it("does not review again when the turn pushed no new head", async () => {
    const h = harness({
      answer: "1",
      pushes: [sha],
      record: { headSha: sha, lastReviewedHead: sha },
    })

    const result = await h.run("1")

    assert.equal(result.wrote, true)
    assert.equal(h.worker.callsOf("reviewer.code").length, 0, "the round is the content already reviewed")
    assert.doesNotMatch(result.text, /Review skipped/, "the new-head guard skips the round before asking it")
    assert.match(result.text, /\*\*Waiting\*\*/)
    assert.equal(h.latest().devTurn, 2)
  })

  it("waits for the merge when no reviewer is selected, since nothing can block", async () => {
    const h = harness({ answer: "1", config: (config) => { config.run.reviewers = [] } })

    const result = await h.run("1")

    assert.equal(result.wrote, true)
    assert.match(result.text, /No reviewers are selected in `run\.reviewers`/)
    assert.match(result.text, /\*\*Waiting\*\*/)
    assert.doesNotMatch(result.text, /\*\*Stopped\*\*/, "a configured skip is not a re-review that failed")
    assert.equal(h.latest().step, "pullRequest", "the run is back at the merge wait")
    assert.equal(h.latest().status, "stopped")
    assert.equal(h.worker.callsOf("dev").length, 1, "no review charges no second turn")
    assert.equal(h.worker.callsOf("reviewer.code").length, 0)
    assert.equal(h.worker.callsOf("coordinator").length, 0)
  })

  it("keeps an earlier head's blocking review out of a round that selected no reviewer", async () => {
    const h = harness({
      answer: "1",
      config: (config) => { config.run.reviewers = [] },
      record: {
        headSha: sha,
        lastReviewedHead: sha,
        review: {
          headSha: sha,
          at: "2026-01-01T00:00:00.000Z",
          verdict: "NO-GO",
          roles: [],
          findings: [{ severity: "MUST-FIX", title: "The header row is missing", location: "src/export.ts:12" }],
        },
      },
    })

    const result = await h.run("1")

    assert.equal(result.wrote, true)
    assert.match(result.text, /\*\*Waiting\*\*/)
    assert.equal(h.latest().step, "pullRequest", "the run is back at the merge wait")
    assert.equal(h.worker.callsOf("dev").length, 1, "an earlier head's review charges no second turn")
  })

  it("adds the omit-answers note only to dev turns whose change request carries no comment source", async () => {
    const h = harness({ answer: "1", pushes: [pushed, again] })
    h.worker.script("reviewer.code", WOULD_FIX, { status: "DONE", summary: "green", verdict: "GO", findings: [] })
    h.worker.script("coordinator", WOULD_FIX, { status: "DONE", summary: "green", verdict: "GO", findings: [] })

    const result = await h.run("1")

    assert.equal(result.wrote, true)
    const dev = h.worker.callsOf("dev")
    assert.equal(dev.length, 2)
    assert.equal(dev[0]!.brief.changeRequest.some((finding) => finding.source === "comment:11"), true)
    assert.equal(dev[0]!.brief.reportNotes, undefined, "the comment-driven turn keeps answers")
    const notes = dev[1]!.brief.reportNotes ?? []
    assert.ok(notes.some((note) => /comment:<id>/.test(note) && /answers.*omitted/.test(note)), `the rework brief carries the omit-answers note: ${JSON.stringify(notes)}`)
  })

  it("stops instead of waiting for the merge when the re-review did not run", async () => {
    const h = harness({ answer: "1" })
    h.worker.script("reviewer.code", { status: "BLOCKED", summary: "no access", blocker: "the worktree is missing", action: "check the repository", findings: [] })

    const result = await h.run("1")

    assert.equal(result.wrote, true)
    assert.match(result.text, /\*\*Stopped\*\* — the review of head `bbbbbbb` did not run/)
    assert.match(result.text, /the worktree is missing/)
    assert.doesNotMatch(result.text, /\*\*Waiting\*\*/, "only a GO may reach the merge wait")
    assert.equal(h.worker.callsOf("dev").length, 1, "a review that did not run charges no second turn")
    assert.notEqual(h.latest().step, "pullRequest")
    assert.equal(h.latest().step, "dev")
  })
})

describe("the report of the turn", () => {
  it("surfaces dropped answers as warnings next to the comment lines and keeps the turn going", async () => {
    const h = harness({ answer: "1" })
    const proofs = [{ criterion: 1, test: "test/a.test.ts:1", mutation: "remove the line and this test fails" }]
    h.worker.script("dev", {
      status: "DONE",
      summary: "done",
      proofs,
      answers: [{ source: "src/export.ts", addressed: true, what: "fixed the export" }],
    })

    const result = await h.run("1")

    assert.equal(result.wrote, true)
    assert.match(result.text, /\*\*Warning\*\* — answers\[0\].*src\/export\.ts.*comment:<id>/)
    assert.match(result.text, /- comment `11`: \*\*not addressed\*\* — the developer reported no answer for it/)
    assert.match(result.text, /\*\*Pushed\*\*/)
    assert.equal(h.git.published, 1)
    assert.equal(h.stored()?.development?.answers, undefined)
  })

  it("surfaces check-fixer warnings in the address reply too", async () => {
    const h = harness({ answer: "1" })
    h.checks.failing = [["test"]]
    h.worker.script("check-fixer", {
      status: "DONE",
      summary: "fixed the test",
      answers: [{ source: "review:1", addressed: true, what: "fixed it" }],
    })

    const result = await h.run("1")

    assert.equal(result.wrote, true)
    assert.match(result.text, /\*\*Warning\*\* — answers\[0\].*comment:<id>/)
  })

  it("stops on a malformed non-answer field from dev", async () => {
    const h = harness({ answer: "1" })
    h.worker.script("dev", { status: "DONE", summary: "done", proofs: "every criterion" })

    const result = await h.run("1")

    assert.equal(result.wrote, true)
    assert.match(result.text, /\*\*Stopped\*\* — malformed report from dev: proofs must be an array/)
    assert.equal(h.git.published, 0)
  })

  it("reads a work item marker with CRLF and trailing text", () => {
    assert.equal(workItemOf("Work item: ABC-1\r\n\r\nMerge manually."), "ABC-1")
    assert.equal(workItemOf("Some text\nWork item: XYZ-9\nmore"), "XYZ-9")
    assert.equal(workItemOf("no marker"), undefined)
  })

  it("renders one line per answer-only comment", () => {
    const entries = newComments(conversation(), record()).slice(0, 2)
    assert.deepEqual(answerOnlyLines(entries), [
      "- comment `11`: **answer only** — no development turn.",
      "- comment `12`: **answer only** — no development turn.",
    ])
  })

  it("renders the confirmation with the work item and the branch", () => {
    const entries = newComments(conversation(), record()).slice(0, 1)
    const text = pullConfirmation({
      pull: pull(), workItem: "ABC-1", turn: 2, max: 3, entries, split: new Map([[1, "address"]]),
      branch, checks: true,
    })
    assert.match(text, /development turn 2 of 3/)
    assert.match(text, /works in `dev-rover\/ABC-1-export-invoices-as-csv` only/)
    assert.match(text, /`run.local_checks` is on/)
  })
})

describe("pull development checkpoint signature", () => {
  it("writes Change request with tracker.dev-rover-signature and keeps the body and checkpoint data", async () => {
    const h = harness({ conversation: conversation({ general: [] }), answer: "answer only 2" })
    h.config.tracker["dev-rover-signature"] = "Acme Bot"
    h.worker.script("dev", answered())

    await h.run("answer only 2")

    const comment = h.tracker.comments.find((entry) => entry.marker === "Change request")
    assert.ok(comment, "a Change request checkpoint was written")
    assert.ok(comment.body.startsWith("**[Acme Bot] Change request**\n\nPull request #7: development turn 2 pushed"), comment.body)
    assert.ok(comment.data !== undefined, "the checkpoint data stays on the comment")
  })
})
