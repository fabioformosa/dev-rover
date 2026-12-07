import type { ForgePull, PullRecord } from "./types.ts"

/**
 * The stages a pull request moves through, in order: a record's stage is the highest one its evidence
 * holds, never a stored value. Every pull request starts `identified`, which is correct rather than a
 * placeholder: it says dev-rover has read it and nothing more.
 */
export const PULL_STAGES = ["identified", "explained", "reviewed", "findings agreed", "published", "decided"] as const

export type PullStage = (typeof PULL_STAGES)[number]

/** The step that comes after each stage: a label, not a command, until the slice that implements it ships. */
const NEXT_STEP: Record<PullStage, PullStage | "nothing left"> = {
  identified: "explained",
  explained: "reviewed",
  reviewed: "findings agreed",
  "findings agreed": "published",
  published: "decided",
  decided: "nothing left",
}

export function pullNextStep(stage: PullStage): PullStage | "nothing left" {
  return NEXT_STEP[stage]
}

/**
 * The stage of the record: the highest one whose evidence holds. `explained`, `reviewed` and
 * `decided` speak about the live head, so a head that moved past them falls back to the highest
 * evidence that still holds; a verdict on an earlier head is expired, not a decision on this one.
 */
export function pullStage(record: PullRecord): PullStage {
  if (record.verdict !== undefined && record.verdict.headSha === record.headSha) return "decided"
  if (record.postedReviewId !== undefined) return "published"
  if (record.agreed !== undefined) return "findings agreed"
  if (record.lastReviewedHead !== undefined && record.lastReviewedHead === record.headSha) return "reviewed"
  if (record.lastExplainedHead !== undefined && record.lastExplainedHead === record.headSha) return "explained"
  return "identified"
}

/**
 * The record a successful read leaves: the live head and the comment set are the comparison key, and
 * a quiet re-read changes only `seenAt`. The fields a later slice wrote are carried over untouched.
 */
export function nextPullRecord(previous: PullRecord | undefined, pull: ForgePull, repository: string, seenAt: string): PullRecord {
  return {
    ...previous,
    repository,
    number: pull.number,
    url: pull.url,
    headSha: pull.headSha,
    commentIds: [...pull.comments].sort((a, b) => a.localeCompare(b)),
    seenAt,
  }
}

/** What a read found that the record did not have: the evidence behind the report's change lines. */
export interface PullDelta {
  headMoved: boolean
  /** The commits on top of the recorded head; absent when the live head is not in the list. */
  newCommits?: number
  newComments: number
}

export function pullDelta(previous: PullRecord | undefined, pull: ForgePull): PullDelta {
  if (!previous) return { headMoved: false, newComments: 0 }
  const headMoved = previous.headSha !== pull.headSha
  const commits = headMoved ? commitsSince(pull, previous) : undefined
  const known = new Set(previous.commentIds)
  return {
    headMoved,
    ...(commits !== undefined ? { newCommits: commits } : {}),
    newComments: pull.comments.filter((id) => !known.has(id)).length,
  }
}

/**
 * The markdown block `/dev-rover pr` prints: the pull request, its commits, its files, what changed
 * since the previous read, and the stage with the step it leaves open.
 */
export function pullReport({ pull, record, previous }: { pull: ForgePull; record: PullRecord; previous?: PullRecord }): string {
  const lines = [
    `**Pull request #${pull.number}** — ${inline(pull.url)}`,
    `- **Title** ${inline(pull.title)}`,
    `- **Author** ${inline(pull.author)}`,
    `- **Branches** ${branches(pull)}`,
    `- **State** ${state(pull)}`,
    "",
    `**Commits** (${pull.commits.length})`,
    ...(pull.commits.length > 0 ? pull.commits.map(commitLine) : ["- none"]),
    "",
    `**Files changed** (${pull.files.length})`,
    ...(pull.files.length > 0 ? pull.files.map(fileLine) : ["- none"]),
    ...(pull.filesTruncated ? ["The list stops at GitHub's 3 000-file cap."] : []),
  ]
  const changes = changeLines(pullDelta(previous, pull), previous)
  if (changes.length > 0) lines.push("", ...changes)
  lines.push("", stageLine(pullStage(record)))
  return lines.join("\n")
}

/** `base ← head`, naming the head repository when it is a fork or when it was deleted. */
function branches(pull: ForgePull): string {
  const head = pull.fork && pull.headRepo ? `${inline(pull.headRepo)}:${inline(pull.headRef)}` : inline(pull.headRef)
  const gone = pull.headRepo === undefined ? " (the head repository was deleted)" : ""
  return `\`${inline(pull.base)}\` ← \`${head}\`${gone}`
}

function state(pull: ForgePull): string {
  if (pull.merged) return "merged"
  if (pull.state === "closed") return "closed"
  return pull.draft ? "draft" : "open"
}

function commitLine(commit: ForgePull["commits"][number]): string {
  return `- \`${inline(commit.sha.slice(0, 7))}\` ${inline(commit.subject)} · ${inline(commit.author)}`
}

function fileLine(file: ForgePull["files"][number]): string {
  const patch = file.patch === undefined ? " — the patch is not shown: GitHub omitted it" : ""
  return `- \`${inline(file.path)}\` ${inline(file.status)} · +${file.additions} −${file.deletions}${patch}`
}

/**
 * Forge-controlled text on one line: line breaks become spaces and backticks become apostrophes, so
 * a title, ref or path cannot close a code span or forge a second stage line in dev-rover's report.
 */
function inline(text: string): string {
  return text.replace(/[\r\n]+/g, " ").replaceAll("`", "'")
}

/** The stage and the step it leaves open. */
function stageLine(stage: PullStage): string {
  const next = pullNextStep(stage)
  return next === "nothing left" ? `**Stage** ${stage} · nothing left` : `**Stage** ${stage} · **Next** ${next}`
}

/** What the read changed since the record: nothing, a moved head, new comments, or both. */
function changeLines(delta: PullDelta, previous?: PullRecord): string[] {
  if (!previous) return []
  if (!delta.headMoved && delta.newComments === 0) return [`Nothing changed since the previous read of ${previous.seenAt}.`]
  const lines: string[] = []
  if (delta.headMoved) {
    lines.push(delta.newCommits === undefined
      ? "The head moved since the previous read, and the files changed."
      : `${count(delta.newCommits, "new commit")} since the previous read, and the files changed.`)
  }
  if (delta.newComments > 0) lines.push(`${count(delta.newComments, "new comment")} since the previous read.`)
  return lines
}

/**
 * How many commits arrived since the recorded head: the entries after it in the oldest-first list.
 * Absent when the list does not reach the live head, because then the entries after the recorded
 * head are not necessarily the whole story: the recorded head may be gone (a force-push), or it may
 * still be inside GitHub's 250-commit cap while the live head lies beyond it.
 */
function commitsSince(pull: ForgePull, previous: PullRecord): number | undefined {
  if (pull.commits.at(-1)?.sha !== pull.headSha) return undefined
  const at = pull.commits.findIndex((commit) => commit.sha === previous.headSha)
  return at === -1 ? undefined : pull.commits.length - 1 - at
}

function count(n: number, what: string): string {
  return `${n} ${what}${n === 1 ? "" : "s"}`
}
