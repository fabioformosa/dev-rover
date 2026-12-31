import assert from "node:assert/strict"
import { describe, it } from "node:test"
import type { Brief, WorkerRole } from "../../src/engine/types.ts"
import { SessionWorker, type WorkerNotice } from "../../src/plugin/worker.ts"

const workspace = { repo: ".", path: "/work", branch: "dev-rover/76", baseSha: "base0" }

type WorkerContext = ConstructorParameters<typeof SessionWorker>[0]

function scripted(role: WorkerRole, responses: string[]) {
  const prompts: string[] = []
  const notices: WorkerNotice[] = []
  const messages: Array<{ type: string; content: Array<{ type: string; text: string }> }> = []
  let index = 0
  const child = { id: "ses_child", parentID: "ses_main", location: { directory: workspace.path }, metadata: {} }
  const session = {
    async get({ sessionID }: { sessionID: string }) {
      return sessionID === "ses_main" ? { id: "ses_main" } : child
    },
    async create(input: Record<string, unknown>) {
      return { ...child, ...input }
    },
    async move() {},
    async interrupt() {},
    instructions: { entry: { async put() {} } },
    async prompt({ text }: { sessionID: string; text: string }) {
      prompts.push(text)
      const answer = responses[index++] ?? ""
      messages.push({ type: "assistant", content: [{ type: "text", text: answer }] })
    },
    async wait() {},
    async context() {
      return messages
    },
  }
  const skill = { list: async () => ({ data: [] }) }
  const worker = new SessionWorker({ session, skill } as unknown as WorkerContext, {
    mainSessionID: "ses_main",
    notice: (notice) => notices.push(notice),
  })
  const brief: Brief = {
    role,
    task: { id: "76", title: "Report validation", description: "test", acceptanceCriteria: ["one"] },
    turn: 1,
    phase: "pre-merge",
    changeRequest: [],
    repos: [workspace],
  }
  const run = () => worker.run({
    role,
    model: { providerID: "provider", id: "model" },
    workspaces: [workspace],
    brief,
    limits: { idle: 60_000, ceiling: 600_000 },
  })
  return { run, prompts, notices }
}

/** A worker context that records accepted prompts and answers with one JSON report per prompt. */
function releaseWorker(hooks: { watch: (...args: never[]) => () => void }) {
  const child = { id: "ses_release", parentID: "ses_main", location: { directory: workspace.path }, metadata: {} }
  const prompts: string[] = []
  let assistant = "{}"
  const session = {
    async get({ sessionID }: { sessionID: string }) {
      return sessionID === "ses_main" ? { id: "ses_main" } : child
    },
    async create(input: Record<string, unknown>) {
      return { ...child, ...input }
    },
    async move() {},
    async interrupt() {},
    instructions: { entry: { async put() {} } },
    async prompt({ text }: { sessionID: string; text: string }) {
      prompts.push(text)
    },
    async wait() {},
    async context() {
      return [{ type: "assistant", content: [{ type: "text", text: assistant }] }]
    },
  }
  const worker = new SessionWorker({ session, skill: { list: async () => ({ data: [] }) } } as unknown as WorkerContext, {
    mainSessionID: "ses_main",
    hooks: hooks as never,
  })
  return {
    prompts,
    runSkill: (operation: "check" | "preview" | "publish") => worker.runSkill({
      skill: "fixture-release",
      operation,
      directory: workspace.path,
      input: { taskId: "76", repo: ".", leg: 1, mainBranch: "main", params: {} },
      timeout: 60_000,
      title: `dev-rover · 76 · release ${operation}`,
    }),
    setAnswer: (value: unknown) => { assistant = JSON.stringify(value) },
  }
}

const workDone = (extra: Record<string, unknown> = {}) => JSON.stringify({ status: "DONE", summary: "ok", ...extra })
const reviewDone = (extra: Record<string, unknown> = {}) => JSON.stringify({ status: "DONE", summary: "ok", verdict: "GO", findings: [], ...extra })
const badAnswer = () => workDone({ answers: [{ source: "src/export.ts", addressed: true, what: "fixed a file" }] })
const badFindings = () => JSON.stringify({ status: "DONE", summary: "ok", verdict: "GO" })

describe("release skill sessions and worktree hooks", () => {
  it("never registers a release skill session in the worktree hook registry", async () => {
    const watched: string[] = []
    const worker = releaseWorker({ watch: (sessionID: string) => { watched.push(sessionID); return () => {} } })
    worker.setAnswer({ ok: true })

    const check = await worker.runSkill("check")
    worker.setAnswer({ preview: "snapshot v0.0.1" })
    const preview = await worker.runSkill("preview")
    worker.setAnswer({ status: "published", summary: "published", artifacts: [] })
    const publish = await worker.runSkill("publish")

    assert.deepEqual(check, { ok: true })
    assert.deepEqual(preview, { preview: "snapshot v0.0.1" })
    assert.deepEqual(publish, { status: "published", summary: "published", artifacts: [] })
    assert.equal(watched.length, 0, "release skill turns receive no worktree hook")
  })
})

describe("worker report settle — strict validation in the retry loop", () => {
  it("nudges a work report with an unusable answer, echoing the exact rejection and full field rules", async () => {
    const script = scripted("dev", [
      workDone({ answers: [{ source: "src/export.ts", addressed: true, what: "fixed a file" }] }),
      workDone({ proofs: [{ criterion: 1, test: "test/a.test.ts:1", mutation: "remove it and this test fails" }] }),
    ])

    const report = await script.run()

    assert.equal(script.prompts.length, 2, "the kickoff and one nudge in the same session")
    const nudge = script.prompts[1]!
    assert.match(nudge, /answers\[0\]\.source must be comment:<id>/, "the parser's exact rejection")
    for (const field of ["status", "summary", "proofs", "criterion", "test", "mutation", "none", "answers", "comment:<id>", "addressed", "what", "evidence", "finding", "command", "result", "blocker", "action", "DONE", "BLOCKED"]) {
      assert.ok(nudge.includes(field), `the nudge names ${field}`)
    }
    assert.match(nudge, /only when the change request names a pull-request comment source "comment:<id>"/, "answers is conditional on a pull-request comment source")
    assert.match(nudge, /omit "answers" otherwise/, "the nudge says to omit answers when no comment source exists")
    assert.ok(!nudge.includes('"repos"'), "dev is not told about the recon-only repos field")
    assert.deepEqual(report, {
      status: "DONE",
      summary: "ok",
      proofs: [{ criterion: 1, test: "test/a.test.ts:1", mutation: "remove it and this test fails" }],
    })
    const nudged = script.notices.filter((notice) => notice.type === "nudged")
    assert.deepEqual(nudged, [{ type: "nudged", name: "dev turn #1", attempt: 1, max: 2 }])
  })

  it("nudges a work report with an unusable evidence entry, echoes the rejection and tells the developer how to collect it", async () => {
    const script = scripted("dev", [
      workDone({ evidence: [{ finding: "Collect the dependency report", command: "", result: "no conflicts" }] }),
      workDone({ evidence: [{ finding: "Collect the dependency report", command: "gradle dependencies", result: "no conflicts" }] }),
    ])

    const report = await script.run()

    assert.equal(script.prompts.length, 2, "the kickoff and one nudge in the same session")
    const nudge = script.prompts[1]!
    assert.match(nudge, /evidence\[0\]\.command must name the command run/, "the parser's exact rejection")
    for (const field of ["evidence", "finding", "command", "result", "not declared", "run it once in the worktree", "do not add it to the repository config", "fix code if it shows a defect"]) {
      assert.ok(nudge.toLowerCase().includes(field.toLowerCase()), `the nudge names ${field}`)
    }
    assert.deepEqual(report, {
      status: "DONE",
      summary: "ok",
      evidence: [{ finding: "Collect the dependency report", command: "gradle dependencies", result: "no conflicts" }],
    })
  })

  it("describes the complete shape for recon and BLOCKED reports", async () => {
    const recon = scripted("recon", [workDone({ repos: "api" }), workDone({ repos: ["api"] })])
    await recon.run()
    const reconNudge = recon.prompts[1]!
    assert.match(reconNudge, /repos must be an array of repository names/)
    assert.match(reconNudge, /"repos": an array of repository names/, "the recon nudge carries the repos field rule itself, not only the echoed rejection")
    for (const field of ["status", "summary", "proofs", "answers", "repos", "blocker", "action"]) {
      assert.ok(reconNudge.includes(field), `the recon nudge names ${field}`)
    }

    const blocked = scripted("dev", [JSON.stringify({ status: "BLOCKED", summary: "red", blocker: 42 }), JSON.stringify({ status: "BLOCKED", summary: "red", blocker: "why", action: "do it" })])
    await blocked.run()
    const blockedNudge = blocked.prompts[1]!
    assert.match(blockedNudge, /blocker must be a string/)
    assert.match(blockedNudge, /"blocker"/)
    assert.match(blockedNudge, /"action"/)
  })

  it("describes the review shape for reviewers and the coordinator", async () => {
    const reviewer = scripted("reviewer.code", [badFindings(), reviewDone()])
    await reviewer.run()
    const reviewerNudge = reviewer.prompts[1]!
    assert.match(reviewerNudge, /findings must be an array/)
    for (const field of ["verdict", "GO", "NO-GO", "findings", "severity", "title", "detail", "location", "needsCheck"]) {
      assert.ok(reviewerNudge.includes(field), `the reviewer nudge names ${field}`)
    }
    assert.ok(!reviewerNudge.includes("dropped"), "a reviewer is not told about the coordinator's dropped list")
    assert.ok(!reviewerNudge.includes('"repos"'), "a reviewer is not told about the recon-only repos field")

    const coordinator = scripted("coordinator", [
      reviewDone({ dropped: "everything" }),
      reviewDone({ dropped: [{ role: "reviewer.code", title: "x", reason: "y" }] }),
    ])
    await coordinator.run()
    const coordinatorNudge = coordinator.prompts[1]!
    assert.match(coordinatorNudge, /dropped must be an array/)
    for (const field of ["verdict", "findings", "dropped", "role", "title", "reason"]) {
      assert.ok(coordinatorNudge.includes(field), `the coordinator nudge names ${field}`)
    }
    assert.ok(!coordinatorNudge.includes('"repos"'), "the coordinator is not told about the recon-only repos field")
  })

  it("validates every role using the nudge with its report kind's parser and accepts a corrected report", async () => {
    const roles: Array<[WorkerRole, string, string, RegExp]> = [
      ["dev", badAnswer(), workDone(), /answers\[0\]\.source must be comment:<id>/],
      ["check-fixer", badAnswer(), workDone(), /answers\[0\]\.source must be comment:<id>/],
      ["ci-fixer", badAnswer(), workDone(), /answers\[0\]\.source must be comment:<id>/],
      ["recon", workDone({ answers: [{ source: "review:1", addressed: true, what: "x" }] }), workDone({ repos: ["."] }), /answers\[0\]\.source must be comment:<id>/],
      ["reviewer.code", badFindings(), reviewDone(), /findings must be an array/],
      ["reviewer.security", badFindings(), reviewDone(), /findings must be an array/],
      ["reviewer.test", badFindings(), reviewDone(), /findings must be an array/],
      ["coordinator", reviewDone({ dropped: "everything" }), reviewDone(), /dropped must be an array/],
    ]
    for (const [role, bad, good, rejection] of roles) {
      const script = scripted(role, [bad, good])
      const report = await script.run()
      assert.equal(script.prompts.length, 2, `${role} was nudged once`)
      assert.match(script.prompts[1]!, rejection, `${role} echoes the parser's rejection`)
      if (role !== "recon") assert.ok(!script.prompts[1]!.includes('"repos"'), `${role} is not told about the recon-only repos field`)
      assert.deepEqual(report, JSON.parse(good), `${role} accepts the corrected report without change`)
      assert.equal(script.notices.filter((notice) => notice.type === "nudged").length, 1, `${role} was nudged once`)
    }
  })

  it("retries at most twice while the strict validation keeps failing", async () => {
    const script = scripted("dev", [badAnswer(), badAnswer(), badAnswer()])

    const report = await script.run()

    assert.equal(script.prompts.length, 3, "the kickoff and two retries")
    assert.match(script.prompts[1]!, /answers\[0\]\.source must be comment:<id>/)
    assert.match(script.prompts[2]!, /answers\[0\]\.source must be comment:<id>/)
    assert.deepEqual(script.notices.filter((notice) => notice.type === "nudged"), [
      { type: "nudged", name: "dev turn #1", attempt: 1, max: 2 },
      { type: "nudged", name: "dev turn #1", attempt: 2, max: 2 },
    ])
    assert.deepEqual(report, JSON.parse(badAnswer()))
  })

  it("keeps the original prose nudge for a turn that ends on prose and recovers", async () => {
    const script = scripted("dev", ["Still running the suite in the background.", workDone()])

    const report = await script.run()

    assert.equal(script.prompts.length, 2)
    assert.match(script.prompts[1]!, /not the JSON report the engine waits for/)
    assert.doesNotMatch(script.prompts[1]!, /proofs|answers/)
    assert.deepEqual(report, { status: "DONE", summary: "ok" })
  })
})
