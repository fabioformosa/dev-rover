import type { Finding, ForgeCommit, ForgeFile, ForgePull, PullNextAction, PullRecord, PullRoleVerdict } from "./types.ts"
import { describeFinding, describeTally } from "./findings.ts"

export type PullAction = PullNextAction

/** One action an explanation offers: its key and the fixed English label shown in every language. */
export interface PullActionChoice {
  key: PullAction
  label: string
}

/**
 * The four actions an explanation offers, in the order to offer them: an intent recorded against the
 * pull request, never executed. The labels are fixed English text, the same in every language.
 */
export const PULL_ACTION_TABLE = [
  { key: "comment", label: "Comment" },
  { key: "review", label: "Go on with the reviewers" },
  { key: "accept", label: "Accept" },
  { key: "reject", label: "Reject" },
] as const satisfies readonly PullActionChoice[]

/** The keys of the four actions, in the order they are offered. */
export const PULL_ACTIONS: readonly PullAction[] = PULL_ACTION_TABLE.map((action) => action.key)

/** The fixed English label of one explanation action. */
export function pullActionLabel(action: PullAction): string {
  const found = PULL_ACTION_TABLE.find((entry) => entry.key === action)
  if (found === undefined) throw new Error(`Unknown pull action: ${action}`)
  return found.label
}

/**
 * Resolves the action a human or a model named: its key or its exact English label, with surrounding
 * whitespace ignored and case folded. Anything else does not name one of the four.
 */
export function resolvePullAction(value: string): PullAction | undefined {
  const wanted = value.trim().toLowerCase()
  if (wanted === "") return undefined
  const found = PULL_ACTION_TABLE.find((entry) => entry.key === wanted || entry.label.toLowerCase() === wanted)
  return found?.key
}

/** The completed steps of `/dev-rover pr`, each ending with its own action table. */
export type PullStep = "explain" | "review" | "publish" | "reply" | "address" | "decide"

/** Every action a completed step may offer: the four explanation intents, execution and redo actions. */
export type PullStepAction =
  | PullAction
  | "redo-explain"
  | "publish"
  | "decide"
  | "reply"
  | "address"
  | "redo-review"
  | "redo-publish"
  | "redo-reply"
  | "redo-address"
  | "redo-decide"

/** One action a completed step offers: its key and the fixed English label shown in every language. */
export interface PullStepActionChoice {
  key: PullStepAction
  label: string
}

/**
 * Every step action, in the order the steps first offer them, with its fixed English label. The
 * labels are the same in every language; only the state decides which subset a step offers.
 */
export const PULL_STEP_ACTION_TABLE = [
  { key: "comment", label: "Comment" },
  { key: "review", label: "Go on with the reviewers" },
  { key: "accept", label: "Accept" },
  { key: "reject", label: "Reject" },
  { key: "redo-explain", label: "Redo the explanation" },
  { key: "publish", label: "Publish the findings" },
  { key: "decide", label: "Decide" },
  { key: "reply", label: "Reply" },
  { key: "address", label: "Address" },
  { key: "redo-review", label: "Redo the review" },
  { key: "redo-publish", label: "Redo the publish" },
  { key: "redo-reply", label: "Redo the reply" },
  { key: "redo-address", label: "Redo the address" },
  { key: "redo-decide", label: "Redo the decision" },
] as const satisfies readonly PullStepActionChoice[]

/** The keys of every step action, in table order. */
export const PULL_STEP_ACTIONS: readonly PullStepAction[] = PULL_STEP_ACTION_TABLE.map((action) => action.key)

/** The fixed English label of one step action. */
export function pullStepActionLabel(action: PullStepAction): string {
  const found = PULL_STEP_ACTION_TABLE.find((entry) => entry.key === action)
  if (found === undefined) throw new Error(`Unknown pull step action: ${action}`)
  return found.label
}

/**
 * Resolves any step action by its key or exact fixed English label, with surrounding whitespace
 * ignored and case folded. Anything else names no step action.
 */
export function resolvePullStepAction(value: string): PullStepAction | undefined {
  const wanted = value.trim().toLowerCase()
  if (wanted === "") return undefined
  const found = PULL_STEP_ACTION_TABLE.find((entry) => entry.key === wanted || entry.label.toLowerCase() === wanted)
  return found?.key
}

/** The MUST-FIX findings a review of exactly this head kept. */
export function pullPublishableMustFix(record: PullRecord | undefined, headSha: string): Finding[] {
  if (record === undefined || record.lastReviewedHead !== headSha || record.review?.headSha !== headSha) return []
  return record.review.findings.filter((finding) => finding.severity === "MUST-FIX")
}

/** Whether the live head still has MUST-FIX findings to publish: reviewed here and not already posted here. */
function hasPublishableMustFix(record: PullRecord | undefined, headSha: string): boolean {
  if (record === undefined) return false
  if (record.postedReviewId !== undefined && record.postedHead === headSha) return false
  return pullPublishableMustFix(record, headSha).length > 0
}

function stepChoices(keys: readonly PullStepAction[]): PullStepActionChoice[] {
  return keys.map((key) => ({ key, label: pullStepActionLabel(key) }))
}

/**
 * The actions one completed step offers for the pull request's state: moving forward, the step's
 * own execution actions, and redoing the step just run. A closed or merged pull request offers no
 * action at all, and publishing only appears while the live head's review kept publishable MUST-FIX.
 */
export function pullStepActions(
  step: PullStep,
  pull: Pick<ForgePull, "state" | "merged" | "draft" | "headSha">,
  record?: PullRecord,
): PullStepActionChoice[] {
  if (pull.merged || pull.state === "closed") return []
  const publish = hasPublishableMustFix(record, pull.headSha) ? (["publish"] as const) : ([] as const)
  switch (step) {
    case "explain":
      return stepChoices(["comment", "review", "accept", "reject", "redo-explain"])
    case "review":
      return stepChoices([...publish, "decide", "reply", "address", "redo-review"])
    case "publish":
      return stepChoices(["decide", "reply", "address", "redo-publish"])
    case "reply":
      return stepChoices([...publish, "decide", "address", "redo-reply"])
    case "address":
      return stepChoices([...publish, "decide", "reply", "redo-address"])
    case "decide":
      return stepChoices(["redo-decide"])
  }
}

/** The engine-built brief of the restricted action turn after a completed step: actions and state only. */
export interface PullStepBrief {
  step: PullStep
  pull: { number: number; headSha: string; state: "open" | "draft" | "closed" | "merged" }
  actions: PullStepActionChoice[]
}

export function pullStepBrief({ step, pull, record }: {
  step: PullStep
  pull: Pick<ForgePull, "number" | "state" | "merged" | "draft" | "headSha">
  record?: PullRecord
}): PullStepBrief {
  return {
    step,
    pull: { number: pull.number, headSha: pull.headSha, state: state(pull) },
    actions: pullStepActions(step, pull, record),
  }
}

/** How many lines of patch `/dev-rover pr` hands the explanation when `forge.options.explain_max_patch_lines` is absent. */
export const EXPLAIN_MAX_PATCH_LINES = 4000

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
  // A publication and an agreement speak about the head they were made on: after a force-push the
  // record falls back to the evidence that still holds, never to a claim about another content.
  if (record.postedReviewId !== undefined && record.postedHead === record.headSha) return "published"
  if (record.agreed !== undefined && record.agreed.headSha === record.headSha) return "findings agreed"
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
 * One file of the explanation's brief: how the explanation knows it. `diff` carries the patch the
 * budget allowed, `counts` knows only its status and counts, `omitted` is a file whose patch the
 * forge did not send at all.
 */
export interface PullExplainFile {
  path: string
  status: string
  additions: number
  deletions: number
  read: "diff" | "counts" | "omitted"
  patch?: string
}

/** The pull request as the explanation reads it: everything the forge said, nothing summarized. */
export interface PullExplainPull {
  number: number
  url: string
  title: string
  description: string
  author: string
  state: "open" | "closed"
  merged: boolean
  draft: boolean
  base: string
  headSha: string
  headRef: string
  headRepo?: string
  fork: boolean
}

/**
 * What `/dev-rover pr` hands the explanation turn: the read's facts, the patches the budget allowed,
 * the changed-head line when the head moved, and the actions the human may choose. `unchanged` is a
 * head the last explanation covered: the brief then carries no commits and no patch, so the turn
 * offers the actions without repeating the seven parts.
 */
export interface PullExplainBrief {
  mode: "explain" | "unchanged"
  pull: PullExplainPull
  commits: ForgeCommit[]
  files: PullExplainFile[]
  filesTruncated: boolean
  /** The head the last explanation covered, when this one follows it. */
  previousHead?: string
  /**
   * One line naming the commits added since `previousHead`, then the files the pull request changes now;
   * only when the head moved.
   */
  changedSince?: string
  /** The four actions, in the order to offer them; empty when the pull request is closed or merged. */
  actions: PullActionChoice[]
  /** Why no action is offered, when `actions` is empty. */
  noAction?: string
}

/**
 * The brief of one explanation. The patches enter file by file in the forge's order until the budget
 * (`forge.options.explain_max_patch_lines`, 4 000 when absent) is spent; a file the budget cannot hold
 * is kept for its counts. Nothing else is compacted: the explanation reads what the forge said.
 */
export function pullExplainBrief({ pull, previous, options, redo }: {
  pull: ForgePull
  previous?: PullRecord
  options?: Record<string, unknown>
  /** Re-doing the explanation never takes the unchanged short-circuit and omits `changedSince` on the same head. */
  redo?: boolean
}): PullExplainBrief {
  const previousHead = previous?.lastExplainedHead
  const identity: PullExplainPull = {
    number: pull.number,
    url: pull.url,
    title: pull.title,
    description: pull.description ?? "",
    author: pull.author,
    state: pull.state,
    merged: pull.merged,
    draft: pull.draft,
    base: pull.base,
    headSha: pull.headSha,
    headRef: pull.headRef,
    ...(pull.headRepo !== undefined ? { headRepo: pull.headRepo } : {}),
    fork: pull.fork,
  }
  const current = state(pull)
  const actions: PullActionChoice[] = current === "open" || current === "draft"
    ? pullStepActions("explain", pull, previous).map(({ key, label }) => ({ key: key as PullAction, label }))
    : []
  const noAction = actions.length > 0 ? undefined : noActionLine(pull)
  if (!redo && previousHead !== undefined && previousHead === pull.headSha) {
    return {
      mode: "unchanged",
      pull: identity,
      commits: [],
      files: [],
      filesTruncated: false,
      previousHead,
      actions,
      ...(noAction !== undefined ? { noAction } : {}),
    }
  }
  const changedSince = previousHead !== undefined && previousHead !== pull.headSha ? changedSinceLine(pull, previousHead) : undefined
  return {
    mode: "explain",
    pull: identity,
    commits: pull.commits,
    files: explainFiles(pull.files, explainMaxPatchLines(options)),
    filesTruncated: pull.filesTruncated,
    ...(previousHead !== undefined ? { previousHead } : {}),
    ...(changedSince !== undefined ? { changedSince } : {}),
    actions,
    ...(noAction !== undefined ? { noAction } : {}),
  }
}

/** The patch budget: a non-negative whole number, or the 4 000-line default. */
function explainMaxPatchLines(options: Record<string, unknown> | undefined): number {
  const value = options?.["explain_max_patch_lines"]
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : EXPLAIN_MAX_PATCH_LINES
}

/** The files with the patches the budget could hold, in the forge's order. */
function explainFiles(files: ForgeFile[], budget: number): PullExplainFile[] {
  let remaining = budget
  return files.map((file) => {
    const counts = { path: file.path, status: file.status, additions: file.additions, deletions: file.deletions }
    if (file.patch === undefined) return { ...counts, read: "omitted" as const }
    const lines = patchLines(file.patch)
    if (lines > remaining) return { ...counts, read: "counts" as const }
    remaining -= lines
    return { ...counts, read: "diff" as const, patch: file.patch }
  })
}

/** A patch's lines: an empty patch is no line, not one empty one. */
function patchLines(patch: string): number {
  return patch === "" ? 0 : patch.split("\n").length
}

/** The one line that opens a moved head's explanation: what arrived since the last one. */
function changedSinceLine(pull: ForgePull, previousHead: string): string {
  const commits = newCommitsLine(commitsAfter(pull, previousHead))
  return `Since the last explanation (head \`${previousHead.slice(0, 7)}\`): ${commits}. The pull request now changes ${filesNowLine(pull.files)}.`
}

function newCommitsLine(after: ForgeCommit[] | undefined): string {
  if (after === undefined) return "the commits since the last explanation cannot be counted: the head it covered is no longer in the forge's list"
  if (after.length === 0) return "no commit after the one the last explanation covered"
  return `${count(after.length, "new commit")} (${after.map(commitName).join(", ")})`
}

/** The current change set: the brief cannot tell which of these files the new commits touched, so it claims no arrival. */
function filesNowLine(files: ForgeFile[]): string {
  return files.length === 0 ? "no file" : `${count(files.length, "file")} in all (${fileNames(files)})`
}

function commitName(commit: ForgeCommit): string {
  return `\`${inline(commit.sha.slice(0, 7))}\` ${inline(commit.subject)}`
}

/** The file paths in forge order, capped so one line stays readable. */
function fileNames(files: ForgeFile[]): string {
  const named = files.slice(0, 12).map((file) => `\`${inline(file.path)}\``)
  const more = files.length > named.length ? ` and ${files.length - named.length} more` : ""
  return `${named.join(", ")}${more}`
}

/** The one line that says nothing is left to decide. */
function noActionLine(pull: ForgePull): string {
  return pull.merged
    ? "The pull request is merged: nothing is left to decide."
    : "The pull request is closed: nothing is left to decide."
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

function state(pull: Pick<ForgePull, "state" | "merged" | "draft">): "open" | "draft" | "closed" | "merged" {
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
  return commitsAfter(pull, previous.headSha)?.length
}

/** The commits after `sha` in the oldest-first list, or `undefined` when the list does not reach the live head. */
function commitsAfter(pull: ForgePull, sha: string): ForgeCommit[] | undefined {
  if (pull.commits.at(-1)?.sha !== pull.headSha) return undefined
  const at = pull.commits.findIndex((commit) => commit.sha === sha)
  return at === -1 ? undefined : pull.commits.slice(at + 1)
}

function count(n: number, what: string): string {
  return `${n} ${what}${n === 1 ? "" : "s"}`
}

/** A commit as the report names it: the seven characters a reader recognises. */
export function shortSha(sha: string): string {
  return sha.slice(0, 7)
}

/** The line an invocation on an already-reviewed head prints: the head and when it was reviewed. */
export function skippedReviewLine(reviewed: { headSha: string; at: string }): string {
  return `**Review skipped** — head \`${shortSha(reviewed.headSha)}\` was already reviewed on ${reviewed.at}: no reviewer ran and nothing was written.`
}

/** A closed or merged pull request: one line, nothing to review. */
export function closedPullLine(pull: ForgePull): string {
  return `Pull request #${pull.number} is ${pull.merged ? "merged" : "closed"}: there is nothing to review.`
}

/** A configuration with no reviewer selected: one line, no turn. */
export function noReviewersLine(): string {
  return "No reviewers are selected in `run.reviewers`: nothing was reviewed."
}

/** A reviewer or the coordinator refused to review: its blocker, and the step only the human can take. */
export function blockedReviewLine(blocker: string, action?: string): string {
  return [`**Review blocked** — ${blocker}`, ...(action ? ["", `**Next** ${action}`] : [])].join("\n")
}

/** The head could not be materialised: one actionable line, nothing written. */
export function failedReviewLine(pull: ForgePull, reason: string): string {
  return `Pull request #${pull.number} could not be read as a git change: ${reason}`
}

/** Everything the completed review prints: the verdicts, the findings, the summary and what comes next. */
export interface PullReviewReportInput {
  pull: ForgePull
  /** The selected reviewers' own verdicts, counted. */
  verdicts: PullRoleVerdict[]
  /** The kept findings, verbatim as the coordinator left them. */
  findings: Finding[]
  /** The coordinator's summary. */
  summary: string
  verdict: "GO" | "NO-GO"
  /** Set when the previous head was dropped by a force-push: the review read the whole change. */
  fullReview?: { droppedHead: string }
}

/**
 * The review's chat report: fixed English, the findings verbatim. It names the head, the reviewers'
 * verdicts, the MUST-FIX list and the notes, the coordinator's summary and the verdict, says that no
 * local check ran on this content, and names the next step as a label, never a command.
 */
export function pullReviewReport({ pull, verdicts, findings, summary, verdict, fullReview }: PullReviewReportInput): string {
  const mustFix = findings.filter((finding) => finding.severity === "MUST-FIX")
  const notes = findings.filter((finding) => finding.severity !== "MUST-FIX")
  const lines = [`**Review of pull request #${pull.number}** — head \`${shortSha(pull.headSha)}\``]
  if (fullReview) {
    lines.push("", `The previously reviewed head \`${shortSha(fullReview.droppedHead)}\` is gone (the branch was rewritten): this is a full review, not a delta.`)
  }
  lines.push("", "**Reviewers**", ...(verdicts.length > 0
    ? verdicts.map((entry) => `- ${entry.role}: ${describeTally(entry)}`)
    : ["- none"]))
  lines.push("", `**MUST-FIX** (${mustFix.length})`, ...(mustFix.length > 0 ? mustFix.map((finding) => `- ${describeFinding(finding)}`) : ["- none"]))
  lines.push("", `**Notes** (${notes.length})`, ...(notes.length > 0 ? notes.map((finding) => `- ${describeFinding(finding)}`) : ["- none"]))
  lines.push("", "**Coordinator**", summary)
  lines.push("", `**Verdict** ${verdict}`)
  lines.push("No local check ran on this content: dev-rover runs no checks on an inbound pull request.")
  lines.push("", "**Next** agreeing the findings")
  return lines.join("\n")
}
