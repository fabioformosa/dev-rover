import assert from "node:assert/strict"
import { describe, it } from "node:test"
import { blockedReviewLine, closedPullLine, nextPullRecord, noReviewersLine, PULL_ACTION_TABLE, PULL_ACTIONS, PULL_STEP_ACTION_TABLE, PULL_STEP_ACTIONS, pullActionLabel, pullDelta, pullExplainBrief, pullNextStep, pullReport, pullReviewReport, pullStage, pullStepActionLabel, pullStepActions, pullStepBrief, resolvePullAction, resolvePullStepAction, skippedReviewLine } from "../../src/engine/pull.ts"
import type { ForgePull, PullRecord } from "../../src/engine/types.ts"

const sha = "a".repeat(40)
const next = "b".repeat(40)
const offeredActions = [
  { key: "comment", label: "Comment" },
  { key: "review", label: "Go on with the reviewers" },
  { key: "accept", label: "Accept" },
  { key: "reject", label: "Reject" },
]
const offeredExplainActions = [
  ...offeredActions,
  { key: "redo-explain", label: "Redo the explanation" },
]

function pull(edit: Partial<ForgePull> = {}): ForgePull {
  return {
    number: 7,
    url: "https://github.com/acme/app/pull/7",
    title: "Export invoices as CSV",
    author: "octocat",
    state: "open",
    merged: false,
    draft: false,
    base: "main",
    headSha: sha,
    headRef: "dev-rover/46-export",
    headRepo: "acme/app",
    fork: false,
    description: "Adds an export endpoint and a button that downloads the invoices as CSV.",
    commits: [
      { sha: "1111111" + "1".repeat(33), subject: "Add the export endpoint", author: "octocat" },
      { sha, subject: "Add the button", author: "octocat" },
    ],
    files: [
      { path: "src/export.ts", status: "modified", additions: 12, deletions: 3, patch: "@@ -1 +1 @@" },
      { path: "docs/export.md", status: "added", additions: 40, deletions: 0, patch: "@@ -0,0 +1 @@" },
    ],
    filesTruncated: false,
    comments: ["issue:1", "review:2"],
    ...edit,
  }
}

function record(edit: Partial<PullRecord> = {}): PullRecord {
  return {
    repository: "acme/app",
    number: 7,
    url: "https://github.com/acme/app/pull/7",
    headSha: sha,
    commentIds: ["issue:1", "review:2"],
    seenAt: "2026-01-01T00:00:00.000Z",
    ...edit,
  }
}

describe("pull stage", () => {
  it("reads a record that only exists as identified, with explained as the next step", () => {
    assert.equal(pullStage(record()), "identified")
    assert.equal(pullNextStep("identified"), "explained")
  })

  it("raises the stage when the explanation and then the review covered the live head", () => {
    assert.equal(pullStage(record({ lastExplainedHead: sha })), "explained")
    assert.equal(pullNextStep("explained"), "reviewed")
    assert.equal(pullStage(record({ lastExplainedHead: sha, lastReviewedHead: sha })), "reviewed")
    assert.equal(pullNextStep("reviewed"), "findings agreed")
  })

  it("falls back to identified when the head moved past what the explanation covered", () => {
    assert.equal(pullStage(record({ lastExplainedHead: next, lastReviewedHead: next })), "identified")
    assert.equal(pullStage(record({ lastExplainedHead: sha, lastReviewedHead: next })), "explained")
  })

  it("let every later-slice field raise the stage along the fixed order", () => {
    assert.equal(pullStage(record({ lastExplainedHead: sha, lastReviewedHead: sha, agreed: { headSha: sha, findings: [] } })), "findings agreed")
    assert.equal(pullNextStep("findings agreed"), "published")
    assert.equal(pullStage(record({ agreed: { headSha: sha, findings: [] }, postedReviewId: 12, postedHead: sha })), "published")
    assert.equal(pullNextStep("published"), "decided")
    assert.equal(pullStage(record({ agreed: { headSha: sha, findings: [] }, postedReviewId: 12, postedHead: sha, verdict: { action: "approve", headSha: sha, at: "2026-01-02T00:00:00.000Z" } })), "decided")
    assert.equal(pullNextStep("decided"), "nothing left")
  })

  it("keeps the highest stage whose evidence holds", () => {
    assert.equal(pullStage(record({ verdict: { action: "approve", headSha: sha, at: "2026-01-02T00:00:00.000Z" } })), "decided")
    assert.equal(pullStage(record({ postedReviewId: 3, postedHead: sha })), "published")
  })

  it("holds a publication and an agreement only on the head they were made for", () => {
    assert.equal(pullStage(record({ postedReviewId: 3, postedHead: next })), "identified")
    assert.equal(pullStage(record({ agreed: { headSha: next, findings: [] } })), "identified")
    // After a force-push and a new review the old evidence no longer describes this content.
    assert.equal(pullStage(record({
      headSha: next,
      lastReviewedHead: next,
      review: { headSha: next, at: "2026-01-02T00:00:00.000Z", verdict: "NO-GO", roles: [], findings: [] },
      agreed: { headSha: sha, findings: [] },
      postedReviewId: 3,
      postedHead: sha,
    })), "reviewed")
  })

  it("does not count a verdict on an earlier head as a decision on this one", () => {
    assert.equal(pullStage(record({ verdict: { action: "approve", headSha: next, at: "2026-01-02T00:00:00.000Z" } })), "identified")
    assert.equal(pullStage(record({ lastReviewedHead: sha, verdict: { action: "comment", headSha: next, at: "2026-01-02T00:00:00.000Z" } })), "reviewed")
  })
})

describe("pull record", () => {
  it("keys on the live head and the sorted comment set, and only seenAt moves on a quiet re-read", () => {
    const first = nextPullRecord(undefined, pull(), "acme/app", "2026-01-01T00:00:00.000Z")
    const second = nextPullRecord(first, pull({ comments: ["review:2", "issue:1"] }), "acme/app", "2026-01-02T00:00:00.000Z")
    assert.deepEqual(second, { ...first, seenAt: "2026-01-02T00:00:00.000Z" })
  })

  it("keeps the fields a later slice wrote when the head has not moved", () => {
    const previous = record({ lastExplainedHead: sha, agreed: { findings: [] } })
    const saved = nextPullRecord(previous, pull(), "acme/app", "2026-01-02T00:00:00.000Z")
    assert.equal(saved.lastExplainedHead, sha)
    assert.deepEqual(saved.agreed, { findings: [] })
  })
})

describe("pull delta", () => {
  it("counts the commits on top of the recorded head and the comments that arrived", () => {
    const delta = pullDelta(record({ headSha: "1".repeat(40) }), pull({ comments: ["issue:1", "review:2", "issue:3"] }))
    assert.equal(delta.headMoved, true)
    assert.equal(delta.newCommits, 1)
    assert.equal(delta.newComments, 1)
  })

  it("counts only the commits after the recorded head when it is still in the list", () => {
    const first = "1".repeat(40)
    const second = "2".repeat(40)
    const third = "3".repeat(40)
    const live = pull({
      headSha: third,
      commits: [
        { sha: first, subject: "Add the export endpoint", author: "octocat" },
        { sha: second, subject: "Add the button", author: "octocat" },
        { sha: third, subject: "Rework the export", author: "octocat" },
      ],
    })
    assert.equal(pullDelta(record({ headSha: first }), live).newCommits, 2)
  })

  it("leaves the count out when the recorded head is no longer in the list", () => {
    const live = pull({ headSha: "f".repeat(40), commits: [{ sha: "f".repeat(40), subject: "Rewritten", author: "octocat" }] })
    assert.equal(pullDelta(record({ headSha: "e".repeat(40) }), live).newCommits, undefined)
  })

  it("says nothing changed when the head and the comment set are equal", () => {
    assert.deepEqual(pullDelta(record(), pull()), { headMoved: false, newComments: 0 })
  })
})

describe("pull report", () => {
  it("prints the pull request, its commits, its files and the first stage", () => {
    const live = pull()
    const report = pullReport({ pull: live, record: nextPullRecord(undefined, live, "acme/app", "2026-01-01T00:00:00.000Z") })
    assert.match(report, /^\*\*Pull request #7\*\* — https:\/\/github\.com\/acme\/app\/pull\/7$/m)
    assert.match(report, /^- \*\*Title\*\* Export invoices as CSV$/m)
    assert.match(report, /^- \*\*Author\*\* octocat$/m)
    assert.match(report, /^- \*\*Branches\*\* `main` ← `dev-rover\/46-export`$/m)
    assert.match(report, /^- \*\*State\*\* open$/m)
    assert.match(report, /^\*\*Commits\*\* \(2\)$/m)
    assert.match(report, /^- `1111111` Add the export endpoint · octocat$/m)
    assert.match(report, /^\*\*Files changed\*\* \(2\)$/m)
    assert.match(report, /^- `src\/export\.ts` modified · \+12 −3$/m)
    assert.match(report, /^- `docs\/export\.md` added · \+40 −0$/m)
    assert.match(report, /^\*\*Stage\*\* identified · \*\*Next\*\* explained$/m)
    assert.doesNotMatch(report, /previous read/)
  })

  it("names the head repository when the head is a fork", () => {
    const live = pull({ headRepo: "someone/app", fork: true, headRef: "46-export" })
    const report = pullReport({ pull: live, record: nextPullRecord(undefined, live, "acme/app", "2026-01-01T00:00:00.000Z") })
    assert.match(report, /^- \*\*Branches\*\* `main` ← `someone\/app:46-export`$/m)
  })

  it("names a deleted head repository instead of inventing one", () => {
    const live = pull({ headRepo: undefined, fork: false })
    const report = pullReport({ pull: live, record: nextPullRecord(undefined, live, "acme/app", "2026-01-01T00:00:00.000Z") })
    assert.match(report, /`main` ← `dev-rover\/46-export` \(the head repository was deleted\)/)
  })

  it("reports an omitted patch as omitted, never as an empty diff", () => {
    const live = pull({ files: [{ path: "assets/logo.png", status: "modified", additions: 0, deletions: 0 }] })
    const report = pullReport({ pull: live, record: nextPullRecord(undefined, live, "acme/app", "2026-01-01T00:00:00.000Z") })
    assert.match(report, /`assets\/logo\.png` modified · \+0 −0 — the patch is not shown: GitHub omitted it/)
  })

  it("says when the file list stops at GitHub's cap", () => {
    const live = pull({ filesTruncated: true })
    const report = pullReport({ pull: live, record: nextPullRecord(undefined, live, "acme/app", "2026-01-01T00:00:00.000Z") })
    assert.match(report, /The list stops at GitHub's 3 000-file cap\./)
  })

  it("reports the state of a draft, a closed and a merged pull request", () => {
    const draft = pull({ draft: true })
    const closed = pull({ state: "closed" })
    const merged = pull({ state: "closed", merged: true })
    const render = (live: ForgePull) => pullReport({ pull: live, record: nextPullRecord(undefined, live, "acme/app", "2026-01-01T00:00:00.000Z") })
    assert.match(render(draft), /^- \*\*State\*\* draft$/m)
    assert.match(render(closed), /^- \*\*State\*\* closed$/m)
    assert.match(render(merged), /^- \*\*State\*\* merged$/m)
  })

  it("says nothing changed since the previous read, and names the next step", () => {
    const previous = record()
    const live = pull()
    const saved = nextPullRecord(previous, live, "acme/app", "2026-01-02T00:00:00.000Z")
    const report = pullReport({ pull: live, record: saved, previous })
    assert.match(report, /Nothing changed since the previous read of 2026-01-01T00:00:00\.000Z\./)
    assert.match(report, /^\*\*Stage\*\* identified · \*\*Next\*\* explained$/m)
  })

  it("says how many commits are new and that the files changed when the head moved", () => {
    const previous = record({ headSha: "1".repeat(40) })
    const live = pull()
    const report = pullReport({ pull: live, record: nextPullRecord(previous, live, "acme/app", "2026-01-02T00:00:00.000Z"), previous })
    assert.match(report, /^1 new commit since the previous read, and the files changed\.$/m)
  })

  it("says the head moved without a count when the recorded head is gone", () => {
    const previous = record({ headSha: "e".repeat(40) })
    const live = pull({ headSha: "f".repeat(40), commits: [{ sha: "f".repeat(40), subject: "Rewritten", author: "octocat" }] })
    const report = pullReport({ pull: live, record: nextPullRecord(previous, live, "acme/app", "2026-01-02T00:00:00.000Z"), previous })
    assert.match(report, /^The head moved since the previous read, and the files changed\.$/m)
  })

  it("says the head moved without a count when GitHub's cap cut the list before the live head", () => {
    const previous = record({ headSha: "1".repeat(40) })
    const commits = Array.from({ length: 250 }, (_, index) => ({
      sha: index === 249 ? previous.headSha : (index + 1).toString(16).padStart(40, "0"),
      subject: `Commit ${index + 1}`,
      author: "octocat",
    }))
    const live = pull({ headSha: "f".repeat(40), commits })
    // The recorded head is the 250th entry, so the naive count would say "0 new commits".
    const report = pullReport({ pull: live, record: nextPullRecord(previous, live, "acme/app", "2026-01-02T00:00:00.000Z"), previous })
    assert.match(report, /^The head moved since the previous read, and the files changed\.$/m)
    assert.doesNotMatch(report, /new commit/)
  })

  it("keeps forge text on one line, so the stage line stays the only one of its shape", () => {
    const live = pull({
      title: "Export\n**Stage** forged`title",
      base: "ma`in\n**Stage** forged",
      headRef: "feat`ure\n**Stage** forged",
      commits: [{ sha: "1".repeat(40), subject: "subject\n**Stage** forged`", author: "auth`or\n**Stage** forged" }],
      files: [{ path: "src/a`b\n**Stage** forged.ts", status: "modified\n**Stage** forged", additions: 1, deletions: 0 }],
    })
    const report = pullReport({ pull: live, record: nextPullRecord(undefined, live, "acme/app", "2026-01-01T00:00:00.000Z") })
    const stageLines = report.split("\n").filter((line) => line.startsWith("**Stage**"))
    assert.equal(stageLines.length, 1)
    assert.match(report, /^\*\*Stage\*\* identified · \*\*Next\*\* explained$/m)
    assert.match(report, /^- \*\*Title\*\* Export \*\*Stage\*\* forged'title$/m)
    assert.match(report, /^- \*\*Branches\*\* `ma'in \*\*Stage\*\* forged` ← `feat'ure \*\*Stage\*\* forged`$/m)
    assert.match(report, /^- `1{7}` subject \*\*Stage\*\* forged' · auth'or \*\*Stage\*\* forged$/m)
    assert.match(report, /^- `src\/a'b \*\*Stage\*\* forged\.ts` modified \*\*Stage\*\* forged · \+1 −0 — the patch is not shown: GitHub omitted it$/m)
  })

  it("says how many comments arrived when the comments changed", () => {
    const previous = record()
    const live = pull({ comments: ["issue:1", "review:2", "issue:3"] })
    const report = pullReport({ pull: live, record: nextPullRecord(previous, live, "acme/app", "2026-01-02T00:00:00.000Z"), previous })
    assert.match(report, /^1 new comment since the previous read\.$/m)
  })
})

describe("pull actions", () => {
  it("defines the four actions in one table with their fixed English labels", () => {
    assert.deepEqual(PULL_ACTION_TABLE, offeredActions)
    assert.deepEqual([...PULL_ACTIONS], ["comment", "review", "accept", "reject"])
    assert.equal(pullActionLabel("review"), "Go on with the reviewers")
  })

  it("resolves a key or its exact English label, trimmed and case-insensitive, never collapsing review into accept", () => {
    assert.equal(resolvePullAction("Go on with the reviewers"), "review")
    assert.equal(resolvePullAction("  go ON with the REVIEWERS  "), "review")
    assert.equal(resolvePullAction("Accept"), "accept")
    assert.equal(resolvePullAction("  aCcEpT\t"), "accept")
    assert.equal(resolvePullAction("comment"), "comment")
    assert.equal(resolvePullAction("REJECT"), "reject")
    assert.equal(resolvePullAction("review"), "review")
    assert.equal(resolvePullAction("Go on with reviewers"), undefined)
    assert.equal(resolvePullAction("go on with the reviewers and accept"), undefined)
    assert.equal(resolvePullAction(""), undefined)
    assert.equal(resolvePullAction("   "), undefined)
  })
})

describe("pull explain brief", () => {
  const budget = (lines: number) => ({ explain_max_patch_lines: lines })
  /** The patch lines the brief actually carries: the budget counts these, not the files. */
  const patchLines = (brief: { files: Array<{ patch?: string }> }) =>
    brief.files.reduce((lines, file) => lines + (file.patch === undefined ? 0 : file.patch.split("\n").length), 0)

  it("carries the read's facts and every patch when the pull request fits the budget", () => {
    const live = pull()
    const brief = pullExplainBrief({ pull: live, options: budget(4000) })
    assert.equal(brief.mode, "explain")
    assert.equal(brief.pull.number, 7)
    assert.equal(brief.pull.url, "https://github.com/acme/app/pull/7")
    assert.equal(brief.pull.title, "Export invoices as CSV")
    assert.equal(brief.pull.description, "Adds an export endpoint and a button that downloads the invoices as CSV.")
    assert.equal(brief.pull.author, "octocat")
    assert.equal(brief.pull.state, "open")
    assert.equal(brief.pull.headSha, sha)
    assert.deepEqual(brief.commits.map((commit) => commit.subject), ["Add the export endpoint", "Add the button"])
    assert.deepEqual(brief.files.map((file) => [file.path, file.read, file.patch]), [
      ["src/export.ts", "diff", "@@ -1 +1 @@"],
      ["docs/export.md", "diff", "@@ -0,0 +1 @@"],
    ])
    assert.deepEqual(brief.actions, offeredExplainActions)
    assert.equal(brief.previousHead, undefined)
    assert.equal(brief.changedSince, undefined)
    assert.equal(brief.noAction, undefined)
  })

  it("stops taking patches at the budget, file by file in the forge's order", () => {
    const files = Array.from({ length: 4001 }, (_, index) => ({
      path: `file-${index}.ts`,
      status: "modified",
      additions: 1,
      deletions: 0,
      patch: "@@ -1 +1 @@",
    }))
    const brief = pullExplainBrief({ pull: pull({ files }), options: budget(4000) })
    assert.equal(brief.files.filter((file) => file.read === "diff").length, 4000)
    assert.equal(brief.files[3999]!.read, "diff")
    assert.equal(brief.files[4000]!.read, "counts")
    assert.equal(brief.files[4000]!.patch, undefined)
    assert.equal(brief.files[4000]!.additions, 1)
  })

  it("defaults the budget to 4 000 lines of patch", () => {
    const files = Array.from({ length: 4001 }, (_, index) => ({
      path: `file-${index}.ts`, status: "modified", additions: 1, deletions: 0, patch: "@@ -1 +1 @@",
    }))
    const brief = pullExplainBrief({ pull: pull({ files }) })
    assert.equal(brief.files.filter((file) => file.read === "diff").length, 4000)
    assert.equal(brief.files[4000]!.read, "counts")
  })

  it("reads the budget from the forge options when it is set", () => {
    const brief = pullExplainBrief({ pull: pull(), options: budget(1) })
    assert.equal(brief.files[0]!.read, "diff")
    assert.equal(brief.files[1]!.read, "counts")
  })

  it("budgets patch lines, not files: a two-line patch spends two lines", () => {
    const files = [
      { path: "a.ts", status: "modified", additions: 2, deletions: 0, patch: "first line\nsecond line" },
      { path: "b.ts", status: "modified", additions: 2, deletions: 0, patch: "first line\nsecond line" },
    ]
    const brief = pullExplainBrief({ pull: pull({ files }), options: budget(3) })
    assert.deepEqual(brief.files.map((file) => [file.path, file.read]), [["a.ts", "diff"], ["b.ts", "counts"]])
    assert.equal(brief.files[1]!.patch, undefined)
    assert.ok(patchLines(brief) <= 3, `the brief spent ${patchLines(brief)} of 3 patch lines`)
  })

  it("spends nothing on a file whose patch is larger than the whole budget", () => {
    const files = [
      { path: "huge.ts", status: "modified", additions: 5, deletions: 0, patch: "1\n2\n3\n4\n5" },
      { path: "small.ts", status: "modified", additions: 1, deletions: 0, patch: "only line" },
    ]
    const brief = pullExplainBrief({ pull: pull({ files }), options: budget(3) })
    assert.equal(brief.files[0]!.read, "counts")
    assert.equal(brief.files[0]!.patch, undefined)
    assert.equal(brief.files[1]!.read, "diff")
    assert.ok(patchLines(brief) <= 3, `the brief spent ${patchLines(brief)} of 3 patch lines`)
  })

  it("marks a file whose patch the forge omitted, never as an empty diff", () => {
    const files = [{ path: "assets/logo.png", status: "modified", additions: 0, deletions: 0 }]
    const brief = pullExplainBrief({ pull: pull({ files }) })
    assert.equal(brief.files[0]!.read, "omitted")
    assert.equal(brief.files[0]!.patch, undefined)
  })

  it("names the head repository of a fork", () => {
    const brief = pullExplainBrief({ pull: pull({ headRepo: "someone/app", fork: true, headRef: "46-export" }) })
    assert.equal(brief.pull.headRepo, "someone/app")
    assert.equal(brief.pull.fork, true)
    assert.equal(brief.pull.headRef, "46-export")
  })

  it("opens a moved head with the new commits and the files the pull request changes now", () => {
    const moved = "b".repeat(40)
    const live = pull({
      headSha: moved,
      commits: [
        { sha: "1".repeat(40), subject: "Add the export endpoint", author: "octocat" },
        { sha, subject: "Add the button", author: "octocat" },
        { sha: moved, subject: "Rework the export", author: "octocat" },
      ],
      // `src/export.ts` was in the pull request before the last explanation: it is current, not new.
      files: [
        { path: "src/export.ts", status: "modified", additions: 12, deletions: 3, patch: "@@ -1 +1 @@" },
        { path: "src/rework.ts", status: "added", additions: 20, deletions: 0, patch: "@@ -0,0 +1 @@" },
      ],
    })
    const brief = pullExplainBrief({ pull: live, previous: record({ lastExplainedHead: sha }) })
    assert.equal(brief.mode, "explain")
    assert.equal(brief.previousHead, sha)
    assert.match(brief.changedSince!, /^Since the last explanation/)
    assert.match(brief.changedSince!, /1 new commit/)
    assert.match(brief.changedSince!, /Rework the export/)
    // The files are named as the pull request's current change set: the unchanged file is not an arrival.
    assert.match(brief.changedSince!, /now changes 2 files in all \(`src\/export\.ts`, `src\/rework\.ts`\)/)
    assert.doesNotMatch(brief.changedSince!, /new files?|files? added/)
    const since = brief.changedSince!.split(". The pull request now changes ")[0]!
    assert.doesNotMatch(since, /src\/export\.ts/, "a file that was already there is not named as an arrival")
  })

  it("says the commits cannot be counted when the list no longer reaches the recorded head", () => {
    const live = pull({ headSha: "f".repeat(40), commits: [{ sha: "f".repeat(40), subject: "Rewritten", author: "octocat" }] })
    const brief = pullExplainBrief({ pull: live, previous: record({ lastExplainedHead: "e".repeat(40) }) })
    assert.match(brief.changedSince!, /cannot be counted/)
  })

  it("does not explain an unchanged head again and carries no patch", () => {
    const live = pull()
    const brief = pullExplainBrief({ pull: live, previous: record({ lastExplainedHead: sha }) })
    assert.equal(brief.mode, "unchanged")
    assert.equal(brief.previousHead, sha)
    assert.deepEqual(brief.commits, [])
    assert.deepEqual(brief.files, [])
    assert.equal(brief.changedSince, undefined)
    assert.deepEqual(brief.actions, offeredExplainActions)
  })

  it("offers no action for a closed or merged pull request", () => {
    const closed = pullExplainBrief({ pull: pull({ state: "closed" }) })
    assert.deepEqual(closed.actions, [])
    assert.match(closed.noAction!, /closed[\s\S]*nothing is left to decide/i)
    const merged = pullExplainBrief({ pull: pull({ state: "closed", merged: true }) })
    assert.deepEqual(merged.actions, [])
    assert.match(merged.noAction!, /merged[\s\S]*nothing is left to decide/i)
  })

  it("keeps the four actions for a draft pull request", () => {
    const brief = pullExplainBrief({ pull: pull({ draft: true }) })
    assert.deepEqual(brief.actions, offeredExplainActions)
    assert.equal(brief.pull.draft, true)
  })
})

describe("pull review report", () => {
  it("prints the verdicts, the findings with their severity, location and detail, and what comes next", () => {
    const report = pullReviewReport({
      pull: pull(),
      verdicts: [
        { role: "reviewer.code", verdict: "NO-GO", mustFix: 1, notes: 1 },
        { role: "reviewer.security", verdict: "GO", mustFix: 0, notes: 0 },
        { role: "reviewer.test", verdict: "GO", mustFix: 0, notes: 0 },
      ],
      findings: [
        { severity: "MUST-FIX", title: "The header row is missing", location: "src/export.ts:12", detail: "Prove it with the `npm test` check on `export.spec.ts`." },
        { severity: "NOTE-SMALL", title: "Rename the variable", location: "src/export.ts:20", detail: "`rows` is clearer." },
      ],
      summary: "The export works but the header is missing.",
      verdict: "NO-GO",
    })

    assert.match(report, /^\*\*Review of pull request #7\*\* — head `a{7}`$/m)
    assert.match(report, /^- reviewer\.code: NO-GO · 1 MUST-FIX · 1 note$/m)
    assert.match(report, /^- reviewer\.security: GO · 0 MUST-FIX · 0 notes$/m)
    assert.match(report, /^\*\*MUST-FIX\*\* \(1\)$/m)
    assert.match(report, /^- \[MUST-FIX\] The header row is missing — src\/export\.ts:12$/m)
    assert.match(report, /^ {3}Prove it with the `npm test` check on `export\.spec\.ts`\.$/m)
    assert.match(report, /^\*\*Notes\*\* \(1\)$/m)
    assert.match(report, /^- \[NOTE-SMALL\] Rename the variable — src\/export\.ts:20$/m)
    assert.match(report, /^\*\*Coordinator\*\*$/m)
    assert.match(report, /^The export works but the header is missing\.$/m)
    assert.match(report, /^\*\*Verdict\*\* NO-GO$/m)
    assert.match(report, /^No local check ran on this content: dev-rover runs no checks on an inbound pull request\.$/m)
    assert.match(report, /^\*\*Next\*\* agreeing the findings$/m)
    assert.doesNotMatch(report, /\/dev-rover/, "the next step is a label, not a command")
  })

  it("prints the check a finding needs, even when its detail does not mention it", () => {
    const report = pullReviewReport({
      pull: pull(),
      verdicts: [{ role: "reviewer.test", verdict: "NO-GO", mustFix: 1, notes: 0 }],
      findings: [
        { severity: "MUST-FIX", title: "Prove the cancel path", location: "src/export.ts:12", detail: "The behaviour is unproven.", needsCheck: "npm run e2e" },
      ],
      summary: "Prove the cancel path.",
      verdict: "NO-GO",
    })

    assert.match(report, /^ {3}The behaviour is unproven\.$/m, "the detail is printed as it is")
    assert.match(report, /^ {3}check: npm run e2e$/m, "the check the finding needs is printed")
  })

  it("says a force-push made it a full review, and prints none as an empty list", () => {
    const report = pullReviewReport({
      pull: pull(),
      verdicts: [{ role: "reviewer.code", verdict: "GO", mustFix: 0, notes: 0 }],
      findings: [],
      summary: "Nothing to fix.",
      verdict: "GO",
      fullReview: { droppedHead: "b".repeat(40) },
    })
    assert.match(report, /^The previously reviewed head `b{7}` is gone \(the branch was rewritten\): this is a full review, not a delta\.$/m)
    assert.match(report, /^\*\*MUST-FIX\*\* \(0\)$/m)
    assert.match(report, /^- none$/m)
  })

  it("names the head and when it was reviewed when the review is skipped", () => {
    const line = skippedReviewLine({ headSha: sha, at: "2026-01-01T00:00:00.000Z" })
    assert.match(line, /^\*\*Review skipped\*\* — head `a{7}` was already reviewed on 2026-01-01T00:00:00\.000Z: no reviewer ran and nothing was written\.$/)
  })

  it("says one line for a closed or merged pull request and for no selected reviewers", () => {
    assert.equal(closedPullLine(pull({ state: "closed" })), "Pull request #7 is closed: there is nothing to review.")
    assert.equal(closedPullLine(pull({ state: "closed", merged: true })), "Pull request #7 is merged: there is nothing to review.")
    assert.equal(noReviewersLine(), "No reviewers are selected in `run.reviewers`: nothing was reviewed.")
  })

  it("shows a blocked review's blocker and the one step the human must take", () => {
    assert.equal(blockedReviewLine("the head could not be read", "check the repository"), "**Review blocked** — the head could not be read\n\n**Next** check the repository")
    assert.equal(blockedReviewLine("the head could not be read"), "**Review blocked** — the head could not be read")
  })
})

describe("pull step action table", () => {
  const reviewOf = (findings: NonNullable<PullRecord["review"]>["findings"]): PullRecord => record({
    lastExplainedHead: sha,
    lastReviewedHead: sha,
    nextAction: "review",
    chosenAt: "2026-01-02T00:00:00.000Z",
    review: { headSha: sha, at: "2026-01-02T00:00:00.000Z", verdict: findings.some((f) => f.severity === "MUST-FIX") ? "NO-GO" : "GO", roles: [], findings },
  })

  it("defines every step action with its fixed English label in one table", () => {
    assert.deepEqual(PULL_STEP_ACTION_TABLE.map((action) => [action.key, action.label]), [
      ["comment", "Comment"],
      ["review", "Go on with the reviewers"],
      ["accept", "Accept"],
      ["reject", "Reject"],
      ["redo-explain", "Redo the explanation"],
      ["publish", "Publish the findings"],
      ["decide", "Decide"],
      ["reply", "Reply"],
      ["address", "Address"],
      ["redo-review", "Redo the review"],
      ["redo-publish", "Redo the publish"],
      ["redo-reply", "Redo the reply"],
      ["redo-address", "Redo the address"],
      ["redo-decide", "Redo the decision"],
    ])
    assert.deepEqual([...PULL_STEP_ACTIONS], PULL_STEP_ACTION_TABLE.map((action) => action.key))
    assert.equal(pullStepActionLabel("publish"), "Publish the findings")
    assert.equal(pullStepActionLabel("redo-decide"), "Redo the decision")
  })

  it("resolves every step action by key or exact fixed label, trimmed and case-insensitive", () => {
    for (const action of PULL_STEP_ACTION_TABLE) {
      assert.equal(resolvePullStepAction(action.key), action.key)
      assert.equal(resolvePullStepAction(`  ${action.label.toUpperCase()}  `), action.key)
    }
    assert.equal(resolvePullStepAction("Redo the reviewer"), undefined)
    assert.equal(resolvePullStepAction(""), undefined)
  })

  it("offers the explanation actions on open and draft pull requests and none when closed or merged", () => {
    assert.deepEqual(pullStepActions("explain", pull()), offeredExplainActions)
    assert.deepEqual(pullStepActions("explain", pull({ draft: true })), offeredExplainActions)
    assert.deepEqual(pullStepActions("explain", pull({ state: "closed" })), [])
    assert.deepEqual(pullStepActions("explain", pull({ state: "closed", merged: true })), [])
  })

  it("offers publish only when the live head review kept publishable MUST-FIX findings", () => {
    const mustFix = reviewOf([{ severity: "MUST-FIX", title: "Missing header", location: "src/export.ts:1" }])
    assert.deepEqual(pullStepActions("review", pull(), mustFix).map((action) => action.key), ["publish", "decide", "reply", "address", "redo-review"])
    const notesOnly = reviewOf([{ severity: "NOTE-SMALL", title: "Rename" }])
    assert.deepEqual(pullStepActions("review", pull(), notesOnly).map((action) => action.key), ["decide", "reply", "address", "redo-review"])
    const goReview = reviewOf([])
    assert.deepEqual(pullStepActions("review", pull(), goReview).map((action) => action.key), ["decide", "reply", "address", "redo-review"])
    const stale = { ...mustFix, lastReviewedHead: next }
    assert.deepEqual(pullStepActions("review", pull(), stale).map((action) => action.key), ["decide", "reply", "address", "redo-review"])
  })

  it("offers the state-valid actions of every completed step", () => {
    const mustFix = reviewOf([{ severity: "MUST-FIX", title: "Missing header", location: "src/export.ts:1" }])
    assert.deepEqual(pullStepActions("publish", pull(), mustFix).map((action) => action.key), ["decide", "reply", "address", "redo-publish"])
    assert.deepEqual(pullStepActions("reply", pull(), mustFix).map((action) => action.key), ["publish", "decide", "address", "redo-reply"])
    assert.deepEqual(pullStepActions("reply", pull(), reviewOf([])).map((action) => action.key), ["decide", "address", "redo-reply"])
    assert.deepEqual(pullStepActions("address", pull(), mustFix).map((action) => action.key), ["publish", "decide", "reply", "redo-address"])
    assert.deepEqual(pullStepActions("address", pull(), reviewOf([])).map((action) => action.key), ["decide", "reply", "redo-address"])
    assert.deepEqual(pullStepActions("decide", pull(), mustFix).map((action) => action.key), ["redo-decide"])
  })

  it("offers no action at all on a closed or merged pull request", () => {
    const closed = pull({ state: "closed" })
    const merged = pull({ state: "closed", merged: true })
    for (const step of ["explain", "review", "publish", "reply", "address", "decide"] as const) {
      assert.deepEqual(pullStepActions(step, closed), [], `${step} closed`)
      assert.deepEqual(pullStepActions(step, merged), [], `${step} merged`)
    }
  })

  it("builds a step brief with only the action table and state", () => {
    const brief = pullStepBrief({
      step: "review",
      pull: pull(),
      record: reviewOf([{ severity: "MUST-FIX", title: "Missing header", location: "src/export.ts:1" }]),
    })
    assert.equal(brief.step, "review")
    assert.deepEqual(brief.pull, { number: 7, headSha: sha, state: "open" })
    assert.deepEqual(brief.actions.map((action) => action.key), ["publish", "decide", "reply", "address", "redo-review"])
    assert.equal(JSON.stringify(brief).includes("Export invoices as CSV"), false)
    assert.equal(JSON.stringify(brief).includes("Adds an export endpoint"), false)
  })

  it("re-explains the live head in full on a redo even when it was already explained", () => {
    const brief = pullExplainBrief({ pull: pull(), previous: record({ lastExplainedHead: sha }), redo: true })
    assert.equal(brief.mode, "explain")
    assert.equal(brief.previousHead, sha)
    assert.equal(brief.changedSince, undefined)
    assert.deepEqual(brief.commits.map((commit) => commit.subject), ["Add the export endpoint", "Add the button"])
    assert.equal(brief.files.length, 2)
    assert.equal(brief.files[0]!.read, "diff")
  })
})
