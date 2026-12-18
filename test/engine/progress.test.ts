import assert from "node:assert/strict"
import { describe, it } from "node:test"
import { describeTally, tallyOf } from "../../src/engine/findings.ts"
import { resumeRun, startRun } from "../../src/engine/engine.ts"
import type { RunEvent } from "../../src/engine/types.ts"
import { findings, harness, mustFix, note, testConfig } from "../support/fakes.ts"

type Of<T extends RunEvent["type"]> = Extract<RunEvent, { type: T }>

function only<T extends RunEvent["type"]>(events: RunEvent[], type: T): Array<Of<T>> {
  return events.filter((event): event is Of<T> => event.type === type)
}

describe("progress events — what the card is told", () => {
  it("names the worktree and its branch, then what the cleanup removed", async () => {
    const h = harness()

    await startRun(h.deps, "ABC-1")

    assert.deepEqual(only(h.events, "workspace"), [{
      type: "workspace", repo: ".", path: "/worktrees/ABC-1", branch: "dev-rover/ABC-1-export-invoices-as-csv", target: "main", action: "created",
    }])
    const [cleanup] = only(h.events, "cleanup")
    assert.equal(cleanup!.repo, ".")
    assert.ok(cleanup!.removed.some((what) => what === "worktree /worktrees/ABC-1"))
  })

  it("tells every state the work item moves to", async () => {
    const h = harness()

    await startRun(h.deps, "ABC-1")

    assert.deepEqual(only(h.events, "transition").map((event) => event.state), ["In Progress", "In Review", "Done"])
  })

  it("gives every tracker comment its reason", async () => {
    const h = harness()
    h.worker.script("coordinator", findings(mustFix("Missing header row")))

    await startRun(h.deps, "ABC-1")

    const comments = only(h.events, "comment")
    assert.ok(comments.every((comment) => comment.why), "every comment says why")
    assert.match(comments.find((c) => c.marker === "Change request")!.why!, /1 MUST-FIX from the review, for dev turn #2/)
    assert.match(comments.find((c) => c.marker === "Review report")!.why!, /^review NO-GO · 1 MUST-FIX · 0 notes$/)
  })

  it("counts the turns: the bound of the dev turns, and why a second one starts", async () => {
    const h = harness()
    h.worker.script("coordinator", findings(mustFix("Missing header row"), note("Rename x")))

    await startRun(h.deps, "ABC-1")

    const devSteps = only(h.events, "step").filter((step) => step.step === "dev")
    assert.deepEqual(devSteps.map((step) => [step.turn, step.max]), [[1, 3], [2, 3]])
    assert.deepEqual(only(h.events, "review").map(({ verdict, mustFix: must, notes, actionable }) => [verdict, must, notes, actionable]), [["NO-GO", 1, 1, 1], ["GO", 0, 0, 0]])
    assert.deepEqual(only(h.events, "rework"), [{ type: "rework", name: "dev turn #2", turn: 2, max: 3, why: "1 MUST-FIX from the review" }])
  })

  it("gives each reviewer's verdict on its own worker line, and names every turn", async () => {
    const h = harness()
    h.worker.script("reviewer.security", findings(mustFix("SQL injection")))
    h.worker.script("coordinator", {
      status: "DONE", summary: "looks good", verdict: "GO", findings: [],
      dropped: [{ role: "reviewer.security", title: "SQL injection", reason: "the query is parameterized at src/db.ts:40" }],
    })

    await startRun(h.deps, "ABC-1")

    const workers = only(h.events, "worker")
    assert.equal(workers[0]!.name, "dev turn #1")
    const security = workers.find((worker) => worker.role === "reviewer.security")!
    assert.deepEqual(security.review, { verdict: "NO-GO", mustFix: 1, notes: 0 })
    assert.equal(workers.find((worker) => worker.role === "coordinator")!.review, undefined)
    assert.deepEqual(h.worker.calls.map((call) => call.name), ["dev turn #1", "reviewer.code turn #1", "reviewer.security turn #1", "reviewer.test turn #1", "coordinator turn #1"])
  })

  it("announces the checks it runs, and a check-fixer turn with its attempt and the checks it fixes", async () => {
    const h = harness()
    h.checks.failing = [["test"]]

    await startRun(h.deps, "ABC-1")

    assert.deepEqual(only(h.events, "checks-run")[0], { type: "checks-run", repo: ".", commands: ["npm test"], reused: [] })
    assert.deepEqual(only(h.events, "check-fix"), [{ type: "check-fix", repo: ".", attempt: 1, max: h.config.run.max_check_fixes, failing: ["test"] }])
    assert.equal(h.worker.callsOf("check-fixer")[0]!.name, "check-fixer turn #1")
  })

  it("follows the CI: the wait, the pipeline with its link as soon as it is found, the result on its branch", async () => {
    const h = harness()

    await startRun(h.deps, "ABC-1")

    const sha = h.git.pushes[0]!
    const ci = h.events.filter((event) => event.type.startsWith("ci"))
    assert.deepEqual(ci, [
      { type: "ci-wait", repo: ".", branch: "main", sha },
      { type: "ci-run", repo: ".", branch: "main", run: { name: "build", url: `https://ci.test/${sha}` } },
      { type: "ci", repo: ".", branch: "main", result: { result: "success", url: `https://ci.test/${sha}` } },
    ])
  })

  it("names the branch of every push: the task branch with its reason, and the target branch", async () => {
    const h = harness({ config: testConfig((c) => { c.run.ci.run_on = ["branch", "main"] }) })

    await startRun(h.deps, "ABC-1")

    const published = only(h.events, "publish")
    assert.ok(published.some((event) => event.why === "for the branch CI" && event.branch.startsWith("dev-rover/ABC-1")))
    assert.ok(published.some((event) => /checkpoint/.test(event.why)))
    assert.equal(only(h.events, "push")[0]!.branch, "main")
    assert.equal(only(h.events, "ci-wait")[0]!.branch, published.find((event) => event.why === "for the branch CI")!.branch)
  })

  it("records the commits that reached the target branch, from where the merge started", async () => {
    const h = harness()
    h.git.mergeQueue.push({ kind: "merge-commit", sha: "m1", base: "main0" })
    h.git.logAnswers.push([{ sha: "c1", subject: "ABC-1: add the endpoint" }, { sha: "m1", subject: "Merge dev-rover/ABC-1" }])

    const state = await startRun(h.deps, "ABC-1")

    assert.deepEqual(h.git.logQueries, [{ repo: ".", to: "m1", from: "main0" }])
    assert.deepEqual(state.legs[0]!.repos["."]!.landed!.map((c) => c.sha), ["c1", "m1"])
    assert.deepEqual(only(h.events, "landed")[0]!.commits.map((c) => c.subject), ["ABC-1: add the endpoint", "Merge dev-rover/ABC-1"])
  })

  it("keeps going when the commits cannot be read: a warning, and the card lists less", async () => {
    const h = harness()
    h.git.logAnswers.push(new Error("git log failed"))

    const state = await startRun(h.deps, "ABC-1")

    assert.equal(state.status, "done")
    assert.ok(only(h.events, "warning").some((w) => /could not list the commits pushed to main/.test(w.message)))
  })

  it("adds the commits of a fix pushed after a red CI to the ones already landed", async () => {
    const h = harness()
    h.ci.queue = [{ result: "failure", url: "https://ci.test/red" }]

    const state = await startRun(h.deps, "ABC-1")

    assert.equal(state.status, "done")
    assert.equal(state.legs[0]!.repos["."]!.landed!.length, 2)
    const fix = only(h.events, "rework")[0]!
    assert.equal(fix.name, "ci-fixer fix turn 1")
    assert.match(fix.why, /CI is red on main \(https:\/\/ci\.test\/red\)/)
  })

  it("gives a resumed run's frozen settings to the card", async () => {
    const h = harness({ config: testConfig((c) => { c.run.max_dev_turns = 5 }) })
    h.gate.answers = [false]
    await startRun(h.deps, "ABC-1")
    const later = harness({ tracker: h.tracker, store: h.store, config: testConfig() })

    await resumeRun(later.deps, "ABC-1")

    const resumed = only(later.events, "resumed")[0]!
    assert.equal(resumed.config!.run.max_dev_turns, 5)
  })
})

describe("review tally", () => {
  it("counts MUST-FIX apart from the notes, and lets the reviewer's verdict stand", () => {
    assert.deepEqual(tallyOf([mustFix("a"), note("b"), note("c")]), { verdict: "NO-GO", mustFix: 1, notes: 2 })
    assert.deepEqual(tallyOf([note("b")], "GO"), { verdict: "GO", mustFix: 0, notes: 1 })
    assert.equal(describeTally({ verdict: "GO", mustFix: 0, notes: 1 }), "GO · 0 MUST-FIX · 1 note")
  })
})
