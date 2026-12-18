import assert from "node:assert/strict"
import { describe, it } from "node:test"
import { reviewPull } from "../../src/engine/pull-review.ts"
import type { ForgePull, PullRecord, PullReview } from "../../src/engine/types.ts"
import { FakeGit, findings, MemoryStore, mustFix, note, ScriptedWorker, testConfig } from "../support/fakes.ts"
import type { ReviewerKind } from "../../src/config/index.ts"

const sha = "a".repeat(40)
const next = "b".repeat(40)

function pull(edit: Partial<ForgePull> = {}): ForgePull {
  return {
    number: 7,
    url: "https://github.com/acme/app/pull/7",
    title: "Export invoices as CSV",
    description: "Users need a CSV export of the invoice list.",
    author: "octocat",
    state: "open",
    merged: false,
    draft: false,
    base: "main",
    headSha: sha,
    headRef: "46-export",
    headRepo: "acme/app",
    fork: false,
    commits: [{ sha, subject: "Add the button", author: "octocat" }],
    files: [{ path: "src/export.ts", status: "modified", additions: 12, deletions: 3, patch: "@@ -1 +1 @@" }],
    filesTruncated: false,
    comments: [],
    ...edit,
  }
}

function record(edit: Partial<PullRecord> = {}): PullRecord {
  return {
    repository: "acme/app",
    number: 7,
    url: "https://github.com/acme/app/pull/7",
    headSha: sha,
    commentIds: [],
    seenAt: "2026-01-01T00:00:00.000Z",
    lastExplainedHead: sha,
    nextAction: "review",
    chosenAt: "2026-01-02T00:00:00.000Z",
    ...edit,
  }
}

function harness(options: { reviewers?: ReviewerKind[]; record?: Partial<PullRecord>; pull?: Partial<ForgePull>; repo?: string } = {}) {
  const config = testConfig((draft) => { draft.run.reviewers = options.reviewers ?? ["code", "security", "test"] })
  const live = pull(options.pull)
  const repo = options.repo ?? "."
  const git = new FakeGit([])
  // The worktree the fetch materialises holds the head the pull names: a test moves one without the other.
  git.heads[repo] = live.headSha
  const worker = new ScriptedWorker([])
  const store = new MemoryStore()
  const seeded = record({ headSha: live.headSha, ...options.record })
  store.pulls.set("acme/app/7", structuredClone(seeded))
  const deps = { config, git, worker, store, directory: "/project", now: () => new Date("2026-02-01T00:00:00.000Z") }
  const run = () => reviewPull(deps, { pull: live, record: seeded, repo })
  const runRedo = () => reviewPull(deps, { pull: live, record: seeded, repo, redo: true })
  const stored = () => store.pulls.get("acme/app/7")
  return { deps, git, worker, store, live, seeded, run, runRedo, stored }
}

/** The diff of one touched file, in the format `changedPaths` reads. */
function diffOf(file: string): string {
  return [
    `diff --git a/${file} b/${file}`,
    "index 1234567..89abcde 100644",
    `--- a/${file}`,
    `+++ b/${file}`,
    "@@ -1 +1 @@",
    "+const exported = true",
  ].join("\n")
}

describe("pull review — first review", () => {
  it("runs the selected reviewers in parallel, then the coordinator, and writes the record once", async () => {
    const h = harness()
    h.worker.script("reviewer.code", { status: "DONE", summary: "one bug", verdict: "NO-GO", findings: [{ severity: "MUST-FIX", title: "The header row is missing", location: "src/export.ts:12", detail: "The first row holds data." }] })
    h.worker.script("reviewer.test", findings(note("The empty invoice list has no test")))
    h.worker.script("coordinator", { status: "DONE", summary: "The export works; one MUST-FIX stands.", verdict: "NO-GO", findings: [{ severity: "MUST-FIX", title: "The header row is missing", location: "src/export.ts:12", detail: "The first row holds data." }, note("The empty invoice list has no test")] })

    const result = await h.run()

    assert.equal(result.wrote, true)
    assert.deepEqual(h.worker.roles(), ["reviewer.code", "reviewer.security", "reviewer.test", "coordinator"])
    assert.deepEqual(h.worker.calls.map((call) => call.name), ["reviewer.code PR #7", "reviewer.security PR #7", "reviewer.test PR #7", "coordinator PR #7"])
    assert.deepEqual(h.git.pullCheckouts, [{ number: 7, repo: ".", mainBranch: "main", headSha: sha, headRef: "46-export", fork: false }])
    assert.equal(h.git.released.length, 1, "the throw-away worktree is removed")

    const brief = h.worker.calls[0]!.brief
    assert.equal(h.worker.calls[0]!.directory, "/project", "the reviewer runs in the project, not the untrusted head")
    assert.equal(brief.task.title, "Export invoices as CSV")
    assert.equal(brief.task.description, "Users need a CSV export of the invoice list.")
    assert.deepEqual(brief.task.acceptanceCriteria, [], "the pull request is the requirement: it has no acceptance criteria")
    assert.deepEqual(brief.verified, [], "no local check runs on an inbound pull request")
    assert.deepEqual(brief.pull, { number: 7, url: "https://github.com/acme/app/pull/7", base: "main", headRepo: "acme/app" })
    assert.deepEqual(brief.repos, [{ repo: ".", path: "/worktrees/pr-7/repo", branch: "pull/7/head", baseSha: "base0" }], "a first review has no delta")
    assert.equal(brief.previousReview, undefined)
    const coordinator = h.worker.calls.at(-1)!
    assert.equal(coordinator.brief.reviews?.length, 3, "the coordinator receives the reviewers' reports")

    const saved = h.stored()!
    assert.equal(saved.lastReviewedHead, sha)
    const review = saved.review as PullReview
    assert.equal(review.headSha, sha)
    assert.equal(review.at, "2026-02-01T00:00:00.000Z")
    assert.equal(review.verdict, "NO-GO")
    assert.deepEqual(review.roles.map((role) => [role.role, role.verdict, role.mustFix, role.notes]), [
      ["reviewer.code", "NO-GO", 1, 0],
      ["reviewer.security", "GO", 0, 0],
      ["reviewer.test", "GO", 0, 1],
    ])
    assert.deepEqual(review.findings.map((finding) => [finding.severity, finding.title, finding.location]), [
      ["MUST-FIX", "The header row is missing", "src/export.ts:12"],
      ["NOTE-SMALL", "The empty invoice list has no test", "src/export.ts:20"],
    ])
    assert.match(result.text, /^\*\*Review of pull request #7\*\* — head `a{7}`$/m)
    assert.match(result.text, /^\*\*MUST-FIX\*\* \(1\)$/m)
    assert.match(result.text, /^- \[MUST-FIX\] The header row is missing — src\/export\.ts:12$/m)
    assert.match(result.text, /^ {3}The first row holds data\.$/m)
    assert.match(result.text, /^No local check ran on this content/m)
  })

  it("keeps a reviewer's MUST-FIX the coordinator lowered to a note, and computes NO-GO", async () => {
    const h = harness()
    h.worker.script("reviewer.code", findings(mustFix("The header row is missing")))
    h.worker.script("coordinator", findings(note("The header row is missing")))

    const result = await h.run()

    assert.equal(result.wrote, true)
    const review = h.stored()!.review as PullReview
    assert.deepEqual(review.findings.map((finding) => finding.severity), ["NOTE-SMALL", "MUST-FIX"])
    assert.equal(review.verdict, "NO-GO", "a MUST-FIX the coordinator lowered still blocks")
  })

  it("demotes a re-opened note when the delta did not touch its file", async () => {
    const accepted: PullRecord = record({
      lastReviewedHead: "1".repeat(40),
      review: { headSha: "1".repeat(40), at: "2026-01-03T00:00:00.000Z", verdict: "GO", roles: [], findings: [{ severity: "NOTE-SMALL", title: "Rename variable", location: "src/export.ts:20" }] },
    })
    const h = harness({ record: accepted, pull: { headSha: next } })
    h.git.reachable = ["1".repeat(40)]
    h.git.diffText = diffOf("src/other.ts")
    h.worker.script("reviewer.code", findings({ severity: "MUST-FIX", title: "Rename  variable", location: "src/export.ts:12" }))
    h.worker.script("coordinator", findings({ severity: "MUST-FIX", title: "Rename  variable", location: "src/export.ts:12" }))

    const result = await h.run()

    assert.equal(result.wrote, true)
    const review = h.stored()!.review as PullReview
    assert.deepEqual(review.findings.map((finding) => finding.severity), ["NOTE-SMALL"])
    assert.equal(review.verdict, "GO", "the note's severity stands, so nothing blocks")
  })
})

describe("pull review — the head and the delta", () => {
  it("skips a head already reviewed without a worktree, a worker turn or a write", async () => {
    const reviewed = record({
      lastReviewedHead: sha,
      review: { headSha: sha, at: "2026-01-15T09:00:00.000Z", verdict: "GO", roles: [], findings: [] },
    })
    const h = harness({ record: reviewed })
    const before = structuredClone(h.stored())

    const result = await h.run()

    assert.equal(result.wrote, false)
    assert.match(result.text, /^\*\*Review skipped\*\* — head `a{7}` was already reviewed on 2026-01-15T09:00:00\.000Z: no reviewer ran and nothing was written\.$/)
    assert.equal(h.worker.calls.length, 0)
    assert.deepEqual(h.git.pullCheckouts, [])
    assert.deepEqual(h.git.released, [])
    assert.deepEqual(h.stored(), before)
  })

  it("reads a moved head as the delta from the head it reviewed before", async () => {
    const previous: PullRecord = record({
      headSha: next,
      lastExplainedHead: next,
      lastReviewedHead: sha,
      review: { headSha: sha, at: "2026-01-15T09:00:00.000Z", verdict: "GO", roles: [], findings: [note("The empty invoice list has no test")] },
    })
    const h = harness({ record: previous, pull: { headSha: next } })
    h.git.reachable = [sha]

    const result = await h.run()

    assert.equal(result.wrote, true)
    const brief = h.worker.calls[0]!.brief
    assert.equal(brief.repos[0]!.baseSha, "base0")
    assert.equal(brief.repos[0]!.reviewFrom, sha, "the delta starts at the previous head")
    assert.deepEqual(brief.previousReview, { heads: { ".": sha }, findings: [note("The empty invoice list has no test")] })
    assert.ok(h.git.diffQueries.some((query) => query.from === sha), "the touched files come from the delta")
    assert.doesNotMatch(result.text, /full review/)
  })

  it("fetches the head of the resolved checkout and names it in the brief and the previous-review heads", async () => {
    const previous: PullRecord = record({
      headSha: next,
      lastExplainedHead: next,
      lastReviewedHead: sha,
      review: { headSha: sha, at: "2026-01-15T09:00:00.000Z", verdict: "GO", roles: [], findings: [note("The empty invoice list has no test")] },
    })
    const h = harness({ record: previous, pull: { headSha: next }, repo: "billing-service" })
    h.git.reachable = [sha]

    const result = await h.run()

    assert.equal(result.wrote, true)
    assert.deepEqual(h.git.pullCheckouts, [{ number: 7, repo: "billing-service", mainBranch: "main", headSha: next, headRef: "46-export", fork: false }], "the head is fetched from the checkout the read resolved")
    const brief = h.worker.calls[0]!.brief
    assert.equal(brief.repos[0]!.repo, "billing-service")
    assert.equal(brief.repos[0]!.path, "/worktrees/pr-7/billing-service", "the worktree is named by the catalog name")
    assert.deepEqual(brief.previousReview?.heads, { "billing-service": sha })
    assert.equal((h.stored()!.review as PullReview).headSha, next)
  })

  it("passes the live head's sha, branch and fork to the fetch", async () => {
    const h = harness({ pull: { headRef: "feature/export", fork: true, headRepo: "fork/app" } })

    const result = await h.run()

    assert.equal(result.wrote, true)
    assert.deepEqual(h.git.pullCheckouts, [{ number: 7, repo: ".", mainBranch: "main", headSha: sha, headRef: "feature/export", fork: true }])
  })

  it("reads a force-pushed head in full, and says so", async () => {
    const previous: PullRecord = record({
      headSha: next,
      lastExplainedHead: next,
      lastReviewedHead: sha,
      review: { headSha: sha, at: "2026-01-15T09:00:00.000Z", verdict: "NO-GO", roles: [], findings: [mustFix("The header row is missing")] },
    })
    const h = harness({ record: previous, pull: { headSha: next } })
    h.git.reachable = []

    const result = await h.run()

    assert.equal(result.wrote, true)
    const brief = h.worker.calls[0]!.brief
    assert.equal(brief.repos[0]!.reviewFrom, undefined, "the dropped head cannot be the delta")
    assert.deepEqual(brief.previousReview?.findings.map((finding) => finding.title), ["The header row is missing"], "the MUST-FIX to verify is still named")
    assert.match(result.text, /^The previously reviewed head `a{7}` is gone \(the branch was rewritten\): this is a full review, not a delta\.$/m)
  })

  it("stops before any turn when the fetch checked out a commit other than the pull's head", async () => {
    const h = harness()
    // The forge read named `sha`; the pull ref moved on before the fetch, or the forge lied about it.
    h.git.heads["."] = next
    const before = structuredClone(h.stored())

    const result = await h.run()

    assert.equal(result.wrote, false)
    assert.match(result.text, /^Pull request #7 could not be read as a git change: the fetch checked out `b{7}`, not the pull request head `a{7}`: run the command again$/m)
    assert.equal(h.worker.calls.length, 0, "no reviewer reads a commit the forge did not name")
    assert.deepEqual(h.stored(), before, "nothing is attested to a head that was not read")
    assert.equal(h.git.released.length, 1, "the worktree is removed on this path too")
  })
})

describe("pull review — what stops it", () => {
  it("reports a blocked reviewer's blocker and action, writing nothing", async () => {
    const h = harness()
    h.worker.script("reviewer.security", { status: "BLOCKED", summary: "no access", blocker: "the worktree is missing", action: "check the repository", findings: [] })
    const before = structuredClone(h.stored())

    const result = await h.run()

    assert.equal(result.wrote, false)
    assert.equal(result.text, "**Review blocked** — the worktree is missing\n\n**Next** check the repository")
    assert.equal(h.worker.callsOf("coordinator").length, 0, "the coordinator is not asked when a reviewer is blocked")
    assert.deepEqual(h.stored(), before)
    assert.equal(h.git.released.length, 1, "the worktree is removed on the failed path too")
  })

  it("writes nothing when the coordinator is blocked", async () => {
    const h = harness()
    h.worker.script("coordinator", { status: "BLOCKED", summary: "no decision", blocker: "the requirement is unclear", action: "write the pull request description", findings: [] })
    const before = structuredClone(h.stored())

    const result = await h.run()

    assert.equal(result.wrote, false)
    assert.match(result.text, /^\*\*Review blocked\*\* — the requirement is unclear$/m)
    assert.deepEqual(h.stored(), before)
  })

  it("leaves the record untouched when a worker fails, and still removes the worktree", async () => {
    const h = harness()
    h.worker.script("reviewer.code", () => { throw new Error("the model went away") })
    const before = structuredClone(h.stored())

    const result = await h.run()

    assert.equal(result.wrote, false)
    assert.match(result.text, /could not be read as a git change: the model went away/)
    assert.deepEqual(h.stored(), before)
    assert.equal(h.git.released.length, 1)
  })

  it("says one line for a closed or merged pull request, starting nothing", async () => {
    const h = harness({ pull: { state: "closed", merged: true } })

    const result = await h.run()

    assert.equal(result.text, "Pull request #7 is merged: there is nothing to review.")
    assert.equal(result.wrote, false)
    assert.equal(h.git.pullCheckouts.length, 0)
    assert.equal(h.worker.calls.length, 0)
  })

  it("says one line for a closed, unmerged pull request, starting nothing", async () => {
    const h = harness({ pull: { state: "closed", merged: false } })

    const result = await h.run()

    assert.equal(result.text, "Pull request #7 is closed: there is nothing to review.")
    assert.equal(result.wrote, false)
    assert.equal(h.git.pullCheckouts.length, 0)
    assert.equal(h.worker.calls.length, 0)
    assert.deepEqual(h.store.pullSaves, [])
  })

  it("starts no turn when the head cannot be fetched", async () => {
    const h = harness()
    h.git.pullFailure = "git fetch failed: couldn't find remote ref refs/pull/7/head"

    const result = await h.run()

    assert.equal(result.wrote, false)
    assert.match(result.text, /^Pull request #7 could not be read as a git change: git fetch failed/)
    assert.equal(h.worker.calls.length, 0)
    assert.deepEqual(h.git.released, [])
    assert.deepEqual(h.store.pullSaves, [], "no review record is written when the head cannot be fetched")
  })
})

describe("pull review — the selected reviewers", () => {
  it("runs only the reviewers the configuration selects", async () => {
    const h = harness({ reviewers: ["test"] })

    const result = await h.run()

    assert.equal(result.wrote, true)
    assert.deepEqual(h.worker.roles(), ["reviewer.test", "coordinator"])
    assert.match(result.text, /^- reviewer\.test: GO · 0 MUST-FIX · 0 notes$/m)
    assert.doesNotMatch(result.text, /reviewer\.code|reviewer\.security/)
  })

  it("says one line and starts no turn when no reviewer is selected", async () => {
    const h = harness({ reviewers: [] })
    const before = structuredClone(h.stored())

    const result = await h.run()

    assert.equal(result.text, "No reviewers are selected in `run.reviewers`: nothing was reviewed.")
    assert.equal(result.wrote, false)
    assert.equal(result.skipped, "no-reviewers", "a configured skip is reported, so a caller never reads it as a failed review")
    assert.equal(h.worker.calls.length, 0)
    assert.equal(h.git.pullCheckouts.length, 0)
    assert.deepEqual(h.stored(), before, "the record is never written by the review")
  })
})

describe("pull review — a finished review", () => {
  it("answers GO when the coordinator has no MUST-FIX, and records the coordinator's summary in the report", async () => {
    const h = harness()
    h.worker.script("coordinator", { status: "DONE", summary: "The change is sound.", verdict: "GO", findings: [note("Rename the variable")] })

    const result = await h.run()

    const review = h.stored()!.review as PullReview
    assert.equal(review.verdict, "GO")
    assert.match(result.text, /^\*\*Verdict\*\* GO$/m)
    assert.match(result.text, /^The change is sound\.$/m)
    assert.match(result.text, /^\*\*Next\*\* agreeing the findings$/m)
  })
})

describe("pull review - redo", () => {
  it("runs the reviewers again on an already reviewed head and overwrites the review only on success", async () => {
    const previousReview: PullReview = {
      headSha: sha, at: "2026-01-15T09:00:00.000Z", verdict: "GO", roles: [], findings: [note("Old note")],
    }
    const h = harness({ record: record({ lastReviewedHead: sha, review: previousReview }) })
    h.worker.script("reviewer.code", findings(mustFix("The header row is missing")))
    h.worker.script("coordinator", findings(mustFix("The header row is missing")))

    const result = await h.runRedo()

    assert.equal(result.wrote, true)
    assert.equal(result.completed, true)
    assert.deepEqual(h.worker.roles(), ["reviewer.code", "reviewer.security", "reviewer.test", "coordinator"])
    assert.equal(h.git.pullCheckouts.length, 1, "a redo materialises the head again")
    const saved = h.stored()!
    assert.equal(saved.lastReviewedHead, sha)
    assert.equal(saved.review?.at, "2026-02-01T00:00:00.000Z")
    assert.equal(saved.review?.verdict, "NO-GO")
    assert.deepEqual(saved.review?.findings.map((finding) => finding.title), ["The header row is missing"])
    assert.equal(saved.nextAction, "review", "a redo adds no stored action value")
  })

  it("leaves the previous review intact when a redo is blocked or fails", async () => {
    const previousReview: PullReview = {
      headSha: sha, at: "2026-01-15T09:00:00.000Z", verdict: "GO", roles: [], findings: [note("Old note")],
    }
    const h = harness({ record: record({ lastReviewedHead: sha, review: previousReview }) })
    h.worker.script("reviewer.code", { status: "BLOCKED", summary: "cannot review", blocker: "the diff is missing", action: "restore the branch", findings: [] })

    const blocked = await h.runRedo()

    assert.equal(blocked.wrote, false)
    assert.equal(blocked.completed, false)
    assert.match(blocked.text, /\*\*Review blocked\*\* — the diff is missing/)
    assert.deepEqual(h.stored(), h.seeded)
    assert.equal(h.git.pullCheckouts.length, 1, "the worktree is still removed")
    assert.equal(h.git.released.length, 1)
  })

  it("marks a normal skipped review as completed and a no-reviewer skip as not", async () => {
    const reviewed = record({
      lastReviewedHead: sha,
      review: { headSha: sha, at: "2026-01-15T09:00:00.000Z", verdict: "GO", roles: [], findings: [] },
    })
    const skipped = harness({ record: reviewed })
    const result = await skipped.run()
    assert.equal(result.completed, true)
    assert.equal(result.wrote, false)

    const none = harness({ reviewers: [] })
    const empty = await none.run()
    assert.equal(empty.completed, false)
    assert.equal(empty.skipped, "no-reviewers")
  })
})
