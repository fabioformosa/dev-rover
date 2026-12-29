import type { CheckConfig, DevRoverConfig, Drive, DriveLayer, LogicalState, ModelRef, RunSettings, WorktreeConfig } from "../config/index.ts"
import type { GreenLedger, Greens } from "./ledger.ts"
import type { DescriptionFormat, Leg } from "../template/index.ts"

export type { Leg }

export interface Task {
  id: string
  title: string
  /** Work item type as the tracker names it (Story, Bug, Epic…); selects the template. */
  type?: string
  /** State as the tracker names it. */
  status: string
  url?: string
  description: string
  acceptanceCriteria: string[]
  /** The work item that holds this one, if any. */
  parent?: string
  /** Work items that must be done before this one can be developed. */
  blockedBy?: string[]
}

export type Marker =
  | "Explored"
  | "Planned"
  | "Plan amendment"
  | "Started"
  | "Reviews"
  | "Change request"
  | "Review report"
  | "Merge ready"
  | "Merged"
  | "Post-merge fix"
  | "Leg done"
  | "Stopped"
  | "Closed"

export const MARKERS: readonly Marker[] = [
  "Explored", "Planned", "Plan amendment", "Started", "Reviews", "Change request", "Review report", "Merge ready",
  "Merged", "Post-merge fix", "Leg done", "Stopped", "Closed",
]

export interface MarkerComment {
  marker: Marker
  body: string
  /** Machine-readable payload: the adapter stores it with the comment, out of the reader's way. */
  data?: Record<string, unknown>
  url?: string
}

/**
 * What a tracker's `create` receives. Besides the values the engine builds, it carries one answer
 * per capture field the preset declares, under the field's own key (`sprint`, `assignee`…).
 */
export interface CreateInput {
  type?: string
  title: string
  description: string
  parent?: string
  [key: string]: string | undefined
}

/** A created work item. Warnings report a capture field that did not happen although the item exists. */
export interface CreatedItem {
  id: string
  status: string
  url?: string
  warnings?: string[]
}

export interface TrackerPort {
  /**
   * The format this tracker writes work item descriptions in. Absent means Markdown, so a coded
   * adapter that does not set it keeps the behavior it had. The reader accepts both formats.
   */
  descriptionFormat?: DescriptionFormat
  fetch(id: string): Promise<Task>
  /** The work items whose parent is `id`. */
  children(id: string): Promise<Task[]>
  /** Creates a work item in the tracker's initial state. `description` is in `descriptionFormat`. */
  create(input: CreateInput): Promise<CreatedItem>
  /** Optional, idempotent storage normalization to apply before previewing a description. */
  normalizeDescription?(description: string): string | Promise<string>
  /** Replaces title and description, and the parent when given. `description` is in `descriptionFormat`. */
  update(id: string, input: { title: string; description: string; parent?: string }): Promise<void>
  /** `from` must be done before `to` can be developed. */
  link(from: string, to: string, kind: "blocks"): Promise<void>
  /** `state` is the tracker's own state name, already mapped from the logical state. */
  transition(id: string, state: string): Promise<void>
  comment(id: string, marker: Marker, body: string, data?: Record<string, unknown>): Promise<{ url?: string }>
  /** dev-rover's marker comments on the work item, oldest first. */
  markers(id: string): Promise<MarkerComment[]>
}

/** The repository of a work item without a route: the one the run resolves (topology A, or the repository discovery found). */
export const DEFAULT_REPO = "."

/** A repository a work item may name: its canonical name (the origin slug) and the names it answers to. */
export interface RepoRef {
  name: string
  /** Folder name and configured aliases: what the matcher accepts besides the canonical name. */
  names?: string[]
}

export interface Workspace {
  /** Catalog key of the repository, or DEFAULT_REPO. */
  repo: string
  path: string
  branch: string
  /** Commit of the main branch the work started from. */
  baseSha: string
}

export type MergeResult =
  /** `base`: the target branch on the remote when the merge was prepared; what the push lands on top of. */
  | { kind: "fast-forward" | "merge-commit"; sha: string; base?: string }
  /** `base`: the remote main the failed merge was prepared on, the diff base of the narrowed review. */
  | { kind: "conflict"; files: string[]; base?: string }

/** A commit the run landed on the target branch. */
export interface Commit {
  sha: string
  subject: string
}

export type PushResult = { ok: true } | { ok: false; reason: "main-moved" | "rejected" | "hook"; detail: string }

/** The repository's pre-push hook refused a push: its output is in the message. Never bypassed. */
export class HookRejected extends Error {
  readonly detail: string
  constructor(detail: string) {
    super(`the pre-push hook refused the push: ${detail}`)
    this.name = "HookRejected"
    this.detail = detail
  }
}

export interface GitPort {
  /**
   * The branch the remote's HEAD names: the target branch of a repository whose configuration does
   * not set `vcs.main_branch`, so that both the historical `master` and today's `main` work.
   */
  defaultBranch(repo: string): Promise<string>
  createWorkspace(input: { taskId: string; repo: string; branch: string; mainBranch: string }): Promise<Workspace>
  /** Reuses the local worktree of the branch, or recreates it from the branch on the remote (resume on another machine). */
  restoreWorkspace(workspace: Workspace, mainBranch: string, integratedSha?: string): Promise<Workspace>
  /** Pushes the task branch (never the target branch) and returns the exact pushed SHA. */
  publish(workspace: Workspace, mainBranch?: string): Promise<string>
  /** Unified diff of the workspace (committed and uncommitted) against `fromSha`. */
  diff(workspace: Workspace, fromSha: string): Promise<string>
  /** The commit the workspace has checked out: the base of the next review's delta. */
  head(workspace: Workspace): Promise<string>
  /**
   * Integrates the task branch with the latest remote main, leaving the result checked out in the workspace.
   * Idempotent: when main already contains the branch, it returns the current main as a fast-forward.
   */
  merge(workspace: Workspace, mainBranch: string, expectedHead?: string): Promise<MergeResult>
  push(workspace: Workspace, sha: string, mainBranch: string): Promise<PushResult>
  cleanup(workspace: Workspace, what: string[]): Promise<void>
  /**
   * Rewrites one file of the task branch and commits only it, when `update` changes it. `update`
   * receives the current text, undefined when the file does not exist.
   */
  commitFile(workspace: Workspace, file: string, update: (current: string | undefined) => string, message: string): Promise<void>
  /** The content a check sees in the workspace, committed or not: equal fingerprints, equal results. */
  fingerprint(workspace: Workspace): Promise<string>
  /**
   * The commits `to` brings on top of `from`, oldest first. Without `from`: the commits a merge commit
   * brought in, or `to` alone.
   */
  log(workspace: Workspace, to: string, from?: string): Promise<Commit[]>
  /**
   * Materialises a pull request's head in a throw-away worktree. Candidates are tried in order: the
   * forge's `refs/pull/<number>/head`, the source branch `refs/heads/<headRef>` when the head is not a
   * fork, and the `headSha` itself. Each is fetched into a ref of its own and checked against the
   * forge's `headSha` before anything is checked out; only an exact match is. The returned merge-base
   * is of the base branch and that head, so `git diff baseSha` is exactly the pull request's change.
   */
  fetchPull(input: { number: number; repo: string; mainBranch: string; headSha: string; headRef: string; fork: boolean }): Promise<PullCheckout>
  /** Removes the throw-away worktree of a pull request and every ref the fetch left; never throws for one already gone. */
  releasePull(checkout: PullCheckout): Promise<void>
  /** Whether `sha` is an ancestor of the commit checked out in the workspace: a previous review's base is still readable. */
  contains(workspace: Workspace, sha: string): Promise<boolean>
  /**
   * The current commit of `branch` on the configured remote, without touching the local refs: the
   * target tip a pull request is opened on, recorded so a merge's landing commit can be found later.
   */
  remoteTip(repo: string, branch: string): Promise<string>
  /**
   * The commit the target branch landed for a reviewed head, read from the local repository when the
   * forge reported a merge without naming it: the head itself for a fast-forward, the merge commit
   * whose second parent is exactly the head, or the single squash commit whose patch matches the
   * reviewed range. Zero, several or a moved head throw one actionable line and land nothing.
   */
  integratedCommit(input: { repo: string; mainBranch: string; baseSha: string; headSha: string }): Promise<string>
}

export interface CheckResult {
  id: string
  ok: boolean
  blocking: boolean
  /** Last lines of the output; the full log stays in `logPath`. */
  tail?: string
  logPath?: string
  /** Set by the engine when the work item spans several repositories. */
  repo?: string
  /** Not run: it already passed on exactly this content. */
  reused?: true
  /** How long the command ran, in milliseconds. */
  durationMs?: number
  /** The check was killed at its ceiling: a red check, reported as a timeout. */
  timedOut?: true
  /** The ceiling this run resolved for the check, in milliseconds. */
  timeoutMs?: number
}

export type WorktreeHookEvent = "prepare" | "cleanup"

/** The documented JSON context handed to a repository worktree hook on stdin. */
export interface WorktreeHookContext {
  worktree: string
  mainWorktree: string
  repo: string
  baseSha: string
  branch: string
  mainBranch: string
}

export interface WorktreeHookFailure {
  ok: false
  exitCode: number
  /** Last lines of the hook output. */
  tail: string
  /** Full output written under the temporary check-log directory. */
  logPath: string
  timedOut?: boolean
  timeoutMs?: number
  durationMs?: number
  /** Cleanup of the hook's process unit could not be confirmed. */
  cleanupFailed?: boolean
  /** Diagnostic of an unconfirmed cleanup, naming the hook command's original exit code. */
  cleanupDiagnostic?: string
}

export type WorktreeHookResult = { ok: true; logPath?: string; durationMs?: number } | WorktreeHookFailure

/** Runs a repository worktree hook and remembers its last successful preparation. */
export interface WorktreeHookPort {
  /** Prepare unconditionally: after creation or restoration, for example. */
  prepare(config: WorktreeConfig, context: WorktreeHookContext, options?: { signal?: AbortSignal }): Promise<WorktreeHookResult>
  /** Prepare only when no success exists or the watched files changed since the last success. */
  ensurePrepared(config: WorktreeConfig, context: WorktreeHookContext, options?: { signal?: AbortSignal }): Promise<WorktreeHookResult>
  /** Run the cleanup event before removing a worktree. */
  cleanup(config: WorktreeConfig, context: WorktreeHookContext, options?: { signal?: AbortSignal }): Promise<WorktreeHookResult>
  /** Forget the remembered preparation of a removed worktree. */
  forget(worktree: string): void
}

/** The hook configuration and context of one task worktree of a worker turn. */
export interface TaskWorktreeHook {
  config: WorktreeConfig
  context: WorktreeHookContext
}

export interface ChecksPort {
  /** `timeouts`: per check id, the ceiling in milliseconds this run resolved (flag, check, run default). */
  run(workspace: Workspace, checks: CheckConfig[], timeouts?: Readonly<Record<string, number>>): Promise<CheckResult[]>
}

export interface CiResult {
  result: "success" | "failure" | "cancelled" | "timeout" | "unknown"
  url?: string
  logTail?: string
}

/** A pipeline run the CI found for the commit, while it is still going. */
export interface CiRun {
  name?: string
  url?: string
}

export interface CiPort {
  /** Finds the run for exactly this commit of the repository and waits for it. No model is involved while waiting. */
  /** `pipelines`: the ones resolved at launch; without it, the adapter's own configuration. */
  /** `onRun`: told once for every run found, as soon as it is found, so the human can follow it. */
  waitFor(input: { repo: string; sha: string; branch: string; requireSha?: boolean; pipelines?: string[]; onRun?: (run: CiRun) => void }): Promise<CiResult>
}

export interface PullRequest {
  number: number
  url: string
}

/** One commit of a pull request, as the forge lists it: `subject` is the first line of its message. */
export interface ForgeCommit {
  sha: string
  subject: string
  author: string
}

/** One file of a pull request. `patch` is absent when the forge omits it, which is not an empty diff. */
export interface ForgeFile {
  path: string
  status: string
  additions: number
  deletions: number
  patch?: string
}

/** One existing conversation thread of a read: its id and, for an inline one, the line it answers. */
export interface ForgeThread {
  /** `comment:<id>`, the same id the read lists in `comments`. */
  id: string
  /** The file and the line on the reviewed head's right side; absent for a general comment. */
  anchor?: { path: string; line: number }
}

/**
 * A pull request as the forge reports it, whoever opened it and wherever its head branch lives: a
 * fork is read through the base repository, which names the head repository.
 */
export interface ForgePull {
  number: number
  url: string
  title: string
  /** The pull request description (its body), empty when it has none: the requirement the reviewers read. */
  description?: string
  author: string
  state: "open" | "closed"
  merged: boolean
  draft: boolean
  base: string
  headSha: string
  headRef: string
  /** `owner/name` of the head repository; absent when the forge reports it deleted. */
  headRepo?: string
  /** The head repository is not the base one: a fork. */
  fork: boolean
  commits: ForgeCommit[]
  files: ForgeFile[]
  /** The changed-file list stops at the forge's cap. */
  filesTruncated: boolean
  /** `issue:<id>`, `review:<id>` or `comment:<id>`, sorted: the sets collide by id. */
  comments: string[]
  /** The existing threads, with the anchor of an inline one: the conversation the read found. */
  threads?: ForgeThread[]
}

/** A decision a human can take on a pull request. The adapter declares which of them it performs. */
export type VerdictAction = "approve" | "request-changes" | "comment" | "merge" | "close"

/** How a forge records a merge when it performs one. */
export type MergeMethod = "merge" | "squash" | "rebase"

/** The decision a human confirmed on one head of a pull request. */
export interface VerdictRecord {
  action: VerdictAction
  /** The head the human confirmed: a verdict on one content is not a verdict on another. */
  headSha: string
  /** When the forge accepted it, ISO 8601. */
  at: string
  /** Where the verdict landed, when the forge reports a link. */
  url?: string
}

/** One confirmed verdict, exactly as the adapter performs it. */
export interface ForgeVerdictInput {
  number: number
  action: VerdictAction
  /** The confirmed head, which a merge is pinned to. */
  headSha: string
  /** The human's own words: required for comment and request changes, optional for approve. */
  text?: string
  /** The merge method, for merge alone. */
  mergeMethod?: MergeMethod
}

/**
 * The part of a compound verdict a forge applied before a later step failed: on Bitbucket an approval
 * stands though the merge did not happen. The engine records it, so the record claims nothing that
 * was not done and a blind retry cannot approve twice.
 */
export class ForgePartialVerdictError extends Error {
  /** The step that was applied, with where it landed when the forge reported it. */
  readonly applied: { action: VerdictAction; url?: string }

  constructor(message: string, applied: { action: VerdictAction; url?: string }) {
    super(message)
    this.name = "ForgePartialVerdictError"
    this.applied = applied
  }
}

/** One inline comment of a review: a single line of the reviewed head, never a range. */
export interface ForgeReviewComment {
  /** A file of the change, exactly as the forge names it. */
  path: string
  /** The line on the reviewed head's right side: GitHub refuses one outside the diff. */
  line: number
  body: string
}

/** One review to publish: the head it addresses, its summary body and its inline comments. */
export interface ForgeReviewInput {
  number: number
  /** The confirmed head: `commit_id`, so the review never lands on a later one. */
  headSha: string
  body: string
  comments: ForgeReviewComment[]
}

/** The review the forge created, with the ids of the comments it holds. */
export interface ForgeReview {
  reviewId: number
  commentIds: number[]
  url?: string
}

/** One comment of a pull request's conversation, as the forge reports it. */
export interface ForgeComment {
  id: number
  author: string
  body: string
  /** When it was written, ISO 8601: the conversation is read oldest first. */
  createdAt: string
  /** The comment this one replies to, when the forge reports it. */
  replyToId?: number
  /** The forge says the author is a bot: a machine's comment never becomes work or a reply. */
  bot?: boolean
}

/** One review thread of a pull request: its comments in order, and whether the thread is resolved. */
export interface ForgeReviewThread {
  /** The thread's own identity, when the forge reports one. */
  id?: string | number
  resolved: boolean
  /** The file of the thread, when the forge reports one. */
  path?: string
  /** The line on the head's right side, or the original line of an outdated thread. */
  line?: number
  comments: ForgeComment[]
}

/**
 * The conversation of one pull request: the review threads, the general comments, and the login the
 * read authenticated as — the account a reply is posted on behalf of.
 */
export interface ForgeConversation {
  login: string
  threads: ForgeReviewThread[]
  general: ForgeComment[]
}

/** Where one reply goes: back into a review thread, or as a general comment of the pull request. */
export type ForgeReplyForm = "thread" | "general"

/** One reply the human confirmed, exactly as the adapter posts it. */
export interface ForgeReplyInput {
  number: number
  /** The comment the reply answers. */
  commentId: number
  form: ForgeReplyForm
  /** The exact text to post, marker and on-behalf header included. */
  body: string
}

/** The comment a reply created. */
export interface ForgeReply {
  commentId: number
  url?: string
}

/**
 * What `read` answers: the pull request's state, and the commits a merge landed when the forge
 * reports them. A preset that reports state only (Bitbucket through Atlassian's server) omits both
 * SHAs; the engine then reads the landing commit from the local repository.
 */
export type ForgeReadResult =
  | { status: "open" | "closed"; headSha?: string }
  | { status: "merged"; headSha?: string; mergeSha?: string }

export interface ForgePort {
  /** The verdict actions this forge can perform, in presentation order: the engine offers exactly these. */
  actions(): Promise<readonly VerdictAction[]>
  /**
   * The merge method this forge will record for the merge action, when the forge itself decides it
   * (Bitbucket follows `vcs.merge.strategy`): the confirmation shows this instead of `forge.options`.
   */
  mergeMethod?(): MergeMethod
  /** Opens or recovers a PR for this branch, base, and reviewed SHA. */
  open(input: { head: string; base: string; sha: string; title: string; body: string }): Promise<PullRequest>
  read(input: { number: number; url: string; head: string; base: string }): Promise<ForgeReadResult>
  /**
   * Reads one pull request of the configured repository: whoever opened it, wherever the head branch
   * lives. Absent on a forge that cannot read them.
   */
  pull?(input: { number: number }): Promise<ForgePull>
  /** Performs exactly the one confirmed verdict. One call: a failure is reported, never retried. */
  verdict(input: ForgeVerdictInput): Promise<{ url?: string }>
  /**
   * Publishes one review on `headSha` and returns its id with the ids of the comments it created.
   * Absent on a forge that cannot publish reviews.
   */
  publishReview?(input: ForgeReviewInput): Promise<ForgeReview>
  /**
   * Reads one pull request's conversation and the login the call authenticated as. Absent on a forge
   * that cannot read conversations.
   */
  conversation?(input: { number: number }): Promise<ForgeConversation>
  /** Posts one confirmed reply and returns the comment it created. Absent on a forge that cannot reply. */
  reply?(input: ForgeReplyInput): Promise<ForgeReply>
}

/**
 * What dev-rover remembers about one pull request: the evidence of the last read, plus the fields the
 * later slices of the pull-request work fill. The stage is derived from these fields and never
 * stored, so a record cannot disagree with itself.
 */
export interface PullRecord {
  /** `owner/name` of the repository the pull request belongs to. */
  repository: string
  number: number
  url: string
  /** The head commit the last read saw. */
  headSha: string
  /** The comment ids of the last read, as `<source>:<id>`, sorted. */
  commentIds: string[]
  /** When the last read happened, ISO 8601. */
  seenAt: string
  /** The head the explanation covered: present once that slice has explained this pull request. */
  lastExplainedHead?: string
  /** What the human chose after the explanation: an intent, not something written to the forge. */
  nextAction?: PullNextAction
  /** When the human chose `nextAction`, ISO 8601. */
  chosenAt?: string
  /** The head the review covered: present once that slice has reviewed it. */
  lastReviewedHead?: string
  /** What the last completed review of this pull request left: written once, on success only. */
  review?: PullReview
  /** The findings the human agreed and published, with the head they were agreed for. */
  agreed?: PullAgreement
  /** The id of the review the publishing slice posted. */
  postedReviewId?: string | number
  /** The ids of the inline comments of that review, read back from the forge. */
  postedCommentIds?: number[]
  /** The head the publication belongs to: the `published` stage holds only while it is the live one. */
  postedHead?: string
  /** The decision the human confirmed, with the head it answered. */
  verdict?: VerdictRecord
  /** What the conversation slice remembers about the comments of this pull request. */
  conversed?: PullConversation
  /** What a development turn on this pull request left: its work item and the comments it consumed. */
  development?: PullDevelopment
}

/** One answer the developer gave to a change-request finding, keyed by the finding's source. */
export interface PullAnswer {
  /** Whether the comment was addressed in code. */
  addressed: boolean
  /** What changed, or why the comment was deliberately left alone. */
  what: string
}

/** What a development turn of this pull request consumed: the comments it addressed and the head it pushed. */
export interface PullDevTurn {
  commentIds: number[]
  /** The branch head the turn pushed: the next ownership check compares the live head with it. */
  headSha: string
}

/**
 * What dev-rover remembers of the development turns driven by human comments on one pull request.
 * The owning work item is recomputed from the tracker checkpoint when it is missing or disagrees.
 */
export interface PullDevelopment {
  /** The work item whose run opened this pull request. */
  workItem: string
  /** One entry per development turn: the comments it consumed and the head it pushed. */
  turns: PullDevTurn[]
  /** The latest answer per `comment:<id>` source, kept for the reply draft of the conversation slice. */
  answers?: Record<string, PullAnswer>
}

/**
 * What dev-rover remembers of the comments it answered: the reply it posted to each, and the entries
 * the human dismissed. Reading the conversation again never reports what these two hold.
 */
export interface PullConversation {
  /** Comment id -> the id of the reply that answered it. */
  answered?: Record<string, number>
  /** The dismissed comment ids: an entry comes back only with a new comment in its thread. */
  dismissed?: number[]
  /**
   * Comment id -> the highest id its thread held, from another author, when the entry was dismissed.
   * A later comment in the thread is what brings the entry back; an own reply or another entry left
   * unanswered does not.
   */
  dismissedAt?: Record<string, number>
}

/** One finding as it was published: its final text and the anchor it went to. */
export interface AgreedFinding {
  severity: Finding["severity"]
  title: string
  detail?: string
  location?: string
  /** The exact text published, marker and header included. */
  text: string
  /** `inline <path>:<line>`, or `summary` for a finding the review body carries. */
  anchor: string
}

/** What a publication left in the record, on the head it was agreed for. */
export interface PullAgreement {
  headSha?: string
  findings: AgreedFinding[]
}

/** The four next actions the explanation offers; `review` is the one this slice executes. */
export type PullNextAction = "comment" | "review" | "accept" | "reject"

/** One reviewer's verdict on the pull request head, as the record keeps it. */
export interface PullRoleVerdict {
  role: WorkerRole
  verdict: "GO" | "NO-GO"
  mustFix: number
  notes: number
}

/** What a completed pull-request review left in the record: written once, when every role answered. */
export interface PullReview {
  /** The head the reviewers and the coordinator read. */
  headSha: string
  /** When the review completed, ISO 8601. */
  at: string
  /** The engine's verdict: GO only when no MUST-FIX survived. */
  verdict: "GO" | "NO-GO"
  /** The selected reviewers' own verdicts, counted. */
  roles: PullRoleVerdict[]
  /** The kept findings, verbatim as the coordinator left them. */
  findings: Finding[]
}

/**
 * The throw-away worktree of a pull request head: checked out detached, at the merge-base of the
 * base branch and the head, so `git diff baseSha` is exactly the pull request's change.
 */
export interface PullCheckout {
  workspace: Workspace
  /** Every local ref the fetch wrote; deleted with the worktree. */
  refs: string[]
}

/** What a release adapter receives. dev-rover knows nothing of the technology behind it. */
export interface ReleaseInput {
  taskId: string
  repo: string
  /** 1-based position of the leg in the route. */
  leg: number
  workspace: Workspace
  mainBranch: string
  /** Handed over as they are, frozen when the run started: their names and meaning belong to the release logic. */
  params: Record<string, unknown>
}

export interface Artifact {
  name: string
  version: string
  /** Anything else the next legs need to consume it: coordinate, registry, tag… */
  [key: string]: unknown
}

export interface Publication {
  status: "published" | "failed"
  summary: string
  /** What the next legs build against: the dev worker of a later leg receives them. */
  artifacts: Artifact[]
  url?: string
  /** Relayed in the closing comment, e.g. dependencies left on a snapshot to be released later. */
  notes?: string
}

/**
 * Publishes the repositories of a leg marked [release], so the legs after it can build against
 * them. Every technology releases its own way: the logic is outside dev-rover, which only calls it.
 */
export interface ReleasePort {
  /** Before anything starts: why this repository cannot be released with these params, if it cannot. */
  check?(input: Omit<ReleaseInput, "workspace">): Promise<string | undefined>
  /** Read-only, at the leg's gate: what the release will be (version, changelog…). Empty when there is nothing to show. */
  preview?(input: ReleaseInput): Promise<string>
  /**
   * Publishes `sha`, already pushed to main and green. Must be idempotent for the same repository
   * and sha: a publication that already exists is returned, never repeated.
   */
  publish(input: ReleaseInput & { sha: string }): Promise<Publication>
}

export type WorkerRole = "recon" | "dev" | "check-fixer" | "reviewer.code" | "reviewer.security" | "reviewer.test" | "coordinator" | "ci-fixer"

export interface Finding {
  severity: "MUST-FIX" | "NOTE-SMALL" | "NOTE-LARGE"
  title: string
  detail?: string
  location?: string
  /** Who raised it: a reviewer role, "integrity-guard", "merge", "ci". */
  source?: string
  /**
   * The finding points at content identical to main after a realignment: kept as a non-blocking
   * follow-up for a human, never as a defect of this work item.
   */
  fromMain?: true
  /**
   * The id or the command line of the check this finding needs, as `.dev-rover/repo.jsonc`
   * writes it, or a command the repository does not declare. The reviewer may name any check and
   * never runs it itself: a declared check runs with the next development turn, while for an
   * undeclared command the coordinator decides whether to ask the developer to collect that
   * evidence or to drop the finding with a reason.
   */
  needsCheck?: string
}

/**
 * One-off evidence the developer collected for a change-request finding, typically by running a
 * command not declared in `.dev-rover/repo.jsonc`: the finding it answers, the command run and what
 * it showed, with the output lines that answer the finding.
 */
export interface Evidence {
  finding: string
  command: string
  result: string
}

/**
 * What proves one acceptance criterion: the test and the mutation that makes it fail, or `none`
 * with the reason no test can prove it. Indexed by the criterion's 1-based position.
 */
export type Proof =
  | { criterion: number; test: string; mutation: string }
  | { criterion: number; none: string }

/** A criterion the developer declared no proof for, as every reviewer brief reads it. */
export interface MissingProof {
  criterion: number
  missing: true
}

/** One entry of the coordinator's ledger: a reviewer MUST-FIX it dropped, and why. */
export interface DroppedFinding {
  role: string
  title: string
  reason: string
}

/**
 * A declared check already green on exactly the content a reviewer reads: the evidence a review
 * relies on instead of running the check again.
 */
export interface VerifiedCheck {
  repo: string
  /** The check's id in the repository's `.dev-rover/repo.jsonc`. */
  check: string
  command: string
  /** The content the green is keyed on: what the ledger recorded. */
  fingerprint: string
  /** The commit under review, when git could tell. */
  head?: string
  /** When the check passed. */
  at: string
  /** Last lines of its output. */
  tail?: string
  /** The full log of that run, when the checkpoint knows it. */
  logPath?: string
}

export interface Brief {
  role: WorkerRole
  task: Pick<Task, "id" | "title" | "description" | "acceptanceCriteria">
  turn: number
  phase: Phase
  /** What this turn must address: review findings, merge conflicts or a red CI. */
  changeRequest: Finding[]
  failingChecks?: CheckResult[]
  /**
   * The declared checks already green on the content under review: reviewer.* and coordinator briefs
   * only. Empty when no declared check has run on this content.
   */
  verified?: VerifiedCheck[]
  /**
   * One entry per acceptance criterion, in order: the developer's declared proof, or
   * `{ criterion: n, missing: true }` meaning no proof was declared. Reviewer.* and coordinator
   * briefs only: the coordinator judges a proof finding on the same ledger the reviewers saw.
   */
  proofs?: Array<Proof | MissingProof>
  /**
   * What the latest development turn reported it ran for its change request. Reviewer.* and
   * coordinator briefs only, always a list (empty when the development turn reported none).
   */
  evidence?: Evidence[]
  /** Reviewer reports, for the coordinator only. Reviewers never see each other's reports. */
  reviews?: Array<{ role: WorkerRole; report: ReviewReport }>
  /** The review that opened this turn, for the next review: what to verify and what changed since. */
  previousReview?: LastReview
  /** The repositories this turn works in, each with the commit its diff starts from. */
  repos: Array<{
    repo: string
    path: string
    branch: string
    baseSha: string
    reviewFrom?: string
    /** The open realignment after a merge conflict: the review reads `git diff <main>` from it. */
    alignment?: { main: string; files: string[] }
  }>
  /** On a route of several legs: the leg of this turn. The other legs are not its work. */
  leg?: { number: number; of: number; summary: string; release: boolean }
  /** An inbound pull request: its identity, when the task is the pull request and not a work item. */
  pull?: { number: number; url: string; base: string; headRepo?: string }
  /** What the earlier legs delivered: the commits on main and the artifacts to build against. */
  upstream?: Array<{ leg: number; repo: string; sha?: string; artifacts: Artifact[] }>
  /** The other repositories of the leg, developed at the same time by other sessions. */
  parallel?: { repos: string[] }
  /** The repositories discovery found, for the `recon` role: it names what the change modifies. */
  catalog?: string[]
  /** Role-specific notes the worker must follow in its report, such as omitting inapplicable fields. */
  reportNotes?: string[]
}

export interface WorkerInput {
  role: WorkerRole
  /** The turn as the human reads it: "dev turn #2", "check-fixer turn #1", "ci-fixer fix turn 1". Defaults to "<role> turn #<turn>". */
  name?: string
  model: ModelRef | "inherit"
  workspaces: Workspace[]
  /** The directory of the turn; the `recon` role has no worktree and works in the project root. */
  directory?: string
  brief: Brief
  /** Silence tolerated and ceiling of the turn, from `run.turn_idle_timeout` and `run.turn_ceiling`. */
  limits?: { idle: number; ceiling: number }
  /** The checks already green: a worker that runs one again on the same content gets the result instead. */
  ledger?: GreenLedger
  /** Task worktrees whose hook guards shell calls in dev, check-fixer and ci-fixer turns. */
  worktreeHooks?: TaskWorktreeHook[]
}

export interface WorkerPort {
  /** Returns the raw report; the engine validates it. */
  run(input: WorkerInput): Promise<unknown>
}

/** A layer of the drive mode a router may pick, with its model. */
export interface RouteLayer {
  layer: DriveLayer
  model: ModelRef
}

/** One assignment to classify: which layer's model is the lowest adequate for it. */
export interface RouteRequest {
  role: WorkerRole
  /** The turn the model is picked for, as the human reads it. */
  name?: string
  /** From the lowest to the highest; the router picks one of them. */
  layers: RouteLayer[]
  brief: Brief
  /** Lines added or removed so far in the repositories of the turn. */
  diffLines: number
}

export interface RouteDecision {
  layer: Drive
  reason: string
  /** The router's session, where the decision and its reason stay. */
  session?: string
}

/**
 * Picks the model of each assignment by how complex it is, within the drive mode: the drive mode is
 * the ceiling, the router chooses up to it.
 */
export interface RouterPort {
  route(request: RouteRequest): Promise<RouteDecision>
}


export type GateAction = "capture" | "explore" | "plan" | "directions" | "run" | "pr" | "publish" | "reply" | "merge" | "push"

export interface GatePort {
  /** `taskId` is absent when explore creates the first work item. */
  approve(input: { action: GateAction; taskId?: string; summary: string }): Promise<boolean>
}

/**
 * A session hosts one phase only: an exploration, a plan, a run or the bot conversation. Each phase
 * starts from what the previous one wrote in the tracker, not from the conversation that wrote it.
 * The bot is the exception that proves the rule: it only reads the installed package, and no work
 * moves into its session either. The first phase started in a session binds it.
 */
export type SessionKind = "explore" | "plan" | "run" | "bot"

export type ExploreSource = { kind: "work-item"; id: string } | { kind: "idea"; idea?: string }

/** What an exploration has already written, so that a retry after a failure does not duplicate it. */
export interface ExploreProgress {
  root?: string
  items: Record<string, string>
  links: string[]
  settled: string[]
}

export interface SessionRecord {
  sessionId: string
  kind: SessionKind
  /** The plan being written in this session, until it is written to the tracker. */
  activePlan?: { id: string; task: Task; amending: boolean }
  /** The exploration in progress in this session, until it is written to the tracker. */
  activeExplore?: { source: ExploreSource; task?: Task; progress: ExploreProgress }
}

export interface StorePort {
  load(taskId: string): Promise<RunState | undefined>
  save(state: RunState): Promise<void>
  loadSession(sessionId: string): Promise<SessionRecord | undefined>
  saveSession(record: SessionRecord): Promise<void>
  /** The record of one pull request of the project, keyed by its repository and number. */
  loadPull(repository: string, number: number): Promise<PullRecord | undefined>
  savePull(record: PullRecord): Promise<void>
}

export type Step = "setup" | "dev" | "checks" | "review" | "merge" | "pullRequest" | "push" | "ci" | "release" | "arrive" | "close"
export type Phase = "pre-merge" | "post-merge"

export interface WorkReport {
  status: "DONE" | "BLOCKED"
  summary: string
  blocker?: string
  /** What the human must do to unblock the run, said to them: the card shows it instead of a guess. */
  action?: string
  /** The `recon` role's answer: the repositories the work item must modify. */
  repos?: string[]
  /**
   * One proof per acceptance criterion the developer declared: the test and the mutation that makes
   * it fail, or `none` with a reason. Absent changes nothing: a report without proofs is accepted.
   */
  proofs?: Proof[]
  /**
   * On a development turn driven by pull-request comments: one answer per change-request finding,
   * keyed by its `comment:<id>` source, saying whether the comment was addressed and what changed.
   */
  answers?: Array<{ source: string; addressed: boolean; what: string }>
  /**
   * One-off evidence for change-request findings, typically from a command not declared in
   * `.dev-rover/repo.jsonc`. Parsed leniently like `answers`; absent changes nothing.
   */
  evidence?: Evidence[]
  /** Dropped or ignored parts of the report the engine accepted; present only when non-empty. */
  warnings?: string[]
}

export interface ReviewReport extends WorkReport {
  verdict?: "GO" | "NO-GO"
  findings: Finding[]
  /** The coordinator's ledger: the reviewer MUST-FIX it dropped, each with the reason it dropped it. */
  dropped?: DroppedFinding[]
}

/** Progress of one repository within its leg. */
export interface RepoProgress {
  workspace?: Workspace
  mergedSha?: string
  /** The target branch's commit the merge was prepared on: what `mergedSha` lands on top of. */
  mergedOn?: string
  pushedSha?: string
  branchGreenSha?: string
  /** The reviewed SHA saved before contacting the forge, for idempotent PR recovery. */
  prHeadSha?: string
  /**
   * The pull request this run opened: the reviewed head, and the target tip it was opened on, which
   * is where a landing commit is searched from when the forge reports a merge without it.
   */
  pullRequest?: PullRequest & { headSha: string; baseSha?: string }
  /** The CI went green on `pushedSha` (or there is no CI). */
  green?: boolean
  publication?: Publication
  /** The commits this run landed on the target branch, oldest first: the closing card lists them. */
  landed?: Commit[]
  /** The last merge conflict of this repository: progress bounds the alignments that follow it. */
  alignment?: AlignmentProgress
}

/** How the run tells a stalled alignment from one that made progress. */
export interface AlignmentProgress {
  /** Consecutive conflicts that did not advance the branch or saw the same files conflict again. */
  stalled: number
  /** The task branch head when the last conflict was seen, when git could tell. */
  head?: string
  /** The files that conflicted last time. */
  files: string[]
  /**
   * The main commit of the failed merge: the diff base of the narrowed review. Absent on a
   * checkpoint written before it was carried, or when the adapter cannot tell.
   */
  main?: string
}

export interface LegProgress {
  status: "pending" | "active" | "done"
  repos: Record<string, RepoProgress>
  /** With legs in parallel: the leg's own step and counters. One leg at a time keeps them in the run state. */
  run?: LegRun
}

/** Where the loop of one leg is: the run state itself when legs go one at a time. */
export interface LegRun {
  step: Step
  phase: Phase
  /** Development turns charged before the merge (1 = implementation, +1 per review-driven rework). */
  devTurn: number
  /** Every development turn the human sees, alignments included. */
  turnNo: number
  fixTurns: number
  mergeAttempts: number
  /** Check-fixer attempts on a push the pre-push hook refused. */
  hookFixes?: number
  changeRequest: Finding[]
  integrity: Finding[]
  /** What the developer declared per acceptance criterion: the newest entry per criterion. */
  proofs?: Proof[]
  /** The latest development turn's evidence for its change request; absent when it reported none. */
  devEvidence?: Evidence[]
  /** The review of the content under the reviewers: a resume asks only who has not answered yet. */
  reviews?: ReviewRound
  /** The review that opened this turn: the next one verifies it and reads only the delta since. */
  lastReview?: LastReview
}

/**
 * The independent reviewers' reports on one content, keyed by that content and by the declared
 * proofs. Kept in the run state (and so in every checkpoint) from the moment each reviewer answers,
 * so a run stopped or resumed never asks a reviewer again what it has already reviewed. A new commit
 * changes the content, and a declared proof changes the ledger: either one starts a new round. The
 * coordinator is never reused: on the same reviews it can still change its verdict, and its turn is
 * the cheap one.
 */
export interface ReviewRound {
  /** The content reviewed: the fingerprints of the repositories of the turn, or "none". */
  content: string
  /**
   * The declared proofs the reviewers judged, as a stable serialization ordered by criterion: a
   * development turn that adds or replaces a proof reopens the round even with the content unchanged.
   * Absent on a checkpoint written before it was carried: that round is rebuilt once.
   */
  ledger?: string
  /**
   * The development turn's evidence the reviewers judged, as a stable serialization: a development
   * turn that reports new evidence reopens the round even with the content unchanged. Absent on a
   * checkpoint written before it was carried reads as no evidence.
   */
  evidence?: string
  reports: Array<{ role: WorkerRole; report: ReviewReport }>
  /**
   * The evidence under review, per repository: the fingerprint the ledger keys on, the head the
   * reviewers saw and the declared checks resolved from the worktree. Kept in the round, so a resume
   * reuses the same `verified` entries.
   */
  repos?: Record<string, { fingerprint: string; head?: string; checks?: CheckConfig[] }>
}

/**
 * The review that opened the current development turn. The next reviewer receives it: it verifies
 * these findings and reads only what changed since the heads they saw, instead of re-judging the
 * whole branch. Kept in the run state, so every checkpoint (tracker or local) carries it.
 */
export interface LastReview {
  /** Repository -> commit the reviewers saw. Empty when git could not tell: the next review has no delta. */
  heads: Record<string, string>
  /** The review's findings: the actionable ones started the development turn, the notes stay known. */
  findings: Finding[]
}

export interface RunState {
  taskId: string
  task: Task
  status: "active" | "done" | "stopped"
  step: Step
  phase: Phase
  /** Development turns used before the merge of the current leg (1 = first implementation). */
  devTurn: number
  /** The running development turn the human sees: an alignment advances it without charging `devTurn`. */
  turnNo: number
  /** Fix turns used after a red CI on main, in the current leg. */
  fixTurns: number
  mergeAttempts: number
  /** Check-fixer attempts on a push the pre-push hook refused. */
  hookFixes?: number
  /** Checkpoints written to the tracker. A local copy is current only while it matches the tracker's latest. */
  seq: number
  /** The legs of the work item, frozen at the start; one leg on DEFAULT_REPO when it has no route. */
  route: Leg[]
  /** Index of the current leg in `route`. */
  leg: number
  legs: LegProgress[]
  /** Release parameters per repository, frozen at the start like the policy. */
  releaseParams: Record<string, Record<string, unknown>>
  /** A release check could not start; resume must still run preflight before preparing worktrees. */
  releaseCheckPending?: true
  /** Frozen workflow choices; optional for older checkpoints. */
  workflows?: Record<string, RepoWorkflow>
  /** Repository settings a human gave at launch, because the repository states none: frozen for the run. */
  answers?: Record<string, RepoAnswers>
  /** Answers to commit in the repository's .dev-rover/repo.jsonc on the task branch, until they are. */
  pin?: Record<string, RepoAnswers>
  /** The checks that passed, on which content: not run again on the same one. */
  greens?: Greens
  /** The ceiling `--check-timeout` set at the launch: an override that survives resume, above checks[].timeout. */
  check_timeout_flag?: string
  changeRequest: Finding[]
  integrity: Finding[]
  /** What the developer declared per acceptance criterion: the newest entry per criterion. */
  proofs?: Proof[]
  /** The latest development turn's evidence for its change request; absent when it reported none. */
  devEvidence?: Evidence[]
  /** The review of the content under the reviewers of the current turn: kept so a resume reuses it. */
  reviews?: ReviewRound
  /** The review that opened the current development turn: verified by the next one, with its delta base. */
  lastReview?: LastReview
  stopReason?: string
  /** The worker's own "what to do", when the run stopped on its BLOCKED report. */
  stopAction?: string
  /** Each charged development turn used when the stop said the `run.max_dev_turns` budget was spent. */
  devBudgetSpent?: number
  invalidatedPullRequests?: true
  /** True when the run stopped with main red: the one stop that leaves something broken. */
  mainRed?: boolean
}

/** What a human said at launch about a repository that states nothing by itself. */
export interface RepoAnswers {
  /** [] when the repository has no checks. */
  checks?: CheckConfig[]
  /** The CI pipelines to wait for, when the project's rule does not name them. */
  pipelines?: string[]
}

/** What a launch adds to a new run, beyond the work item and the configuration. */
export interface LaunchInput {
  answers?: Record<string, RepoAnswers>
  pin?: Record<string, RepoAnswers>
  /** The value of `--check-timeout` when the launch names it: an override that must survive resume. */
  checkTimeoutFlag?: string
}

export interface RepoWorkflow {
  pushBranch: boolean
  mergeMode: "local-merge" | "local-push" | "pull-request"
  mainBranch: string
  ciAdapter: string
  ciTargets: Array<"branch" | "main">
}

export type Checkpoint = { v: 1; policy: RunSettings; drive_mode?: Drive } & Omit<RunState, "task" | "taskId" | "stopReason" | "stopAction" | "mainRed">

/** A review's outcome in three numbers: what the human reads first. */
export interface ReviewTally {
  verdict: "GO" | "NO-GO"
  mustFix: number
  notes: number
}

export type RunEvent =
  /** `max`: the turns the policy allows for this kind of turn, when it bounds them. */
  | { type: "step"; step: Step; turn: number; phase: Phase; leg: number; max?: number }
  | { type: "transition"; to: LogicalState; state: string }
  /** `why`: the reason of the update, in a few words; the comment itself stays on the tracker. */
  | { type: "comment"; marker: Marker; url?: string; why?: string }
  | { type: "worker"; role: WorkerRole; name?: string; model: ModelRef | "inherit"; status: string; review?: ReviewTally; durationMs?: number }
  /** The model of an assignment when the drive mode is not manual, and why: the router's reason, or the rule that decided. */
  | { type: "routed"; role: WorkerRole; name?: string; layer: DriveLayer; model: ModelRef; reason: string; session?: string }
  /** The checks about to run (`commands`), and the ones answered with an earlier green result (`reused`). */
  | { type: "checks-run"; repo: string; commands: string[]; reused: string[] }
  | { type: "checks"; repo: string; results: CheckResult[]; durationMs?: number }
  /** A check-fixer turn starts: `attempt` of `max`, on these failing checks. */
  | { type: "check-fix"; repo: string; attempt: number; max: number; failing: string[] }
  /** The verdict of the review, once the coordinator has answered; `actionable`: what goes back to development. */
  | ({ type: "review"; actionable: number } & ReviewTally)
  /** Development goes again: the turn, its bound when it has one, and why. */
  | { type: "rework"; name: string; turn: number; max?: number; why: string }
  | { type: "gate"; action: GateAction; approved: boolean }
  | { type: "workspace"; repo: string; path: string; branch: string; target: string; action: "created" | "restored" }
  | { type: "cleanup"; repo: string; removed: string[] }
  /** The task branch pushed to the remote (never the target branch). */
  | { type: "publish"; repo: string; branch: string; sha: string; why: string }
  | { type: "merge"; repo: string; result: MergeResult }
  | { type: "push"; repo: string; branch?: string; sha: string; ok: boolean }
  /** Commits that reached the target branch. */
  | { type: "landed"; repo: string; branch: string; commits: Commit[] }
  /** The engine starts waiting for the CI of a commit; the runs follow as `ci-run`, the result as `ci`. */
  | { type: "ci-wait"; repo: string; branch: string; sha: string }
  | { type: "ci-run"; repo: string; branch: string; run: CiRun }
  | { type: "ci"; repo: string; branch?: string; result: CiResult }
  | { type: "release"; repo: string; publication: Publication }
  | { type: "leg"; leg: number; status: "started" | "done" }
  /** The route summary, for the main session: at every leg, gate, stop, resume and at the end. */
  | { type: "board"; text: string }
  /** `config`: the configuration the run goes on with, its run settings frozen at the launch. */
  | { type: "resumed"; from: "local" | "tracker"; step: Step; config?: Pick<DevRoverConfig, "run" | "drive_mode"> }
  | { type: "warning"; message: string }
  | { type: "stopped"; reason: string; mainRed: boolean; action?: string }
  | { type: "done" }

export type PlanEvent =
  | { type: "transition"; id: string; to: LogicalState; state: string }
  | { type: "comment"; id: string; marker: Marker; url?: string }
  | { type: "gate"; action: GateAction; approved: boolean }
  | { type: "planned"; id: string; amendment: boolean }
  | { type: "explored"; root?: string; items: string[]; discarded: boolean }
