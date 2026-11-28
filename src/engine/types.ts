import type { CheckConfig, Drive, DriveLayer, LogicalState, RunSettings } from "../config/index.ts"
import type { GreenLedger, Greens } from "./ledger.ts"
import type { ModelRef } from "../config/index.ts"
import type { Leg } from "../template/index.ts"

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
  | "Change request"
  | "Review report"
  | "Merge ready"
  | "Merged"
  | "Post-merge fix"
  | "Leg done"
  | "Stopped"
  | "Closed"

export const MARKERS: readonly Marker[] = [
  "Explored", "Planned", "Plan amendment", "Started", "Change request", "Review report", "Merge ready", "Merged",
  "Post-merge fix", "Leg done", "Stopped", "Closed",
]

export interface MarkerComment {
  marker: Marker
  body: string
  /** Machine-readable payload: the adapter stores it with the comment, out of the reader's way. */
  data?: Record<string, unknown>
  url?: string
}

export interface TrackerPort {
  fetch(id: string): Promise<Task>
  /** The work items whose parent is `id`. */
  children(id: string): Promise<Task[]>
  /** Creates a work item in the tracker's initial state. `description` is markdown. */
  create(input: { type?: string; title: string; description: string; parent?: string }): Promise<{ id: string; status: string; url?: string }>
  /** Replaces title and description, and the parent when given. `description` is markdown. */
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
  | { kind: "fast-forward" | "merge-commit"; sha: string }
  | { kind: "conflict"; files: string[] }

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
  /**
   * Commits pending work, then gives every commit of `base..HEAD` that is the branch's own the same
   * subject: `message`, with the original message kept in the body below a blank line. Merge commits
   * and commits main already holds keep their message. Idempotent: an unchanged branch keeps every SHA.
   */
  reword(workspace: Workspace, message: string, mainBranch: string): Promise<string>
  /** Unified diff of the workspace (committed and uncommitted) against `fromSha`. */
  diff(workspace: Workspace, fromSha: string): Promise<string>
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
}

export interface ChecksPort {
  run(workspace: Workspace, checks: CheckConfig[]): Promise<CheckResult[]>
}

export interface CiResult {
  result: "success" | "failure" | "cancelled" | "timeout" | "unknown"
  url?: string
  logTail?: string
}

export interface CiPort {
  /** Finds the run for exactly this commit of the repository and waits for it. No model is involved while waiting. */
  /** `pipelines`: the ones resolved at launch; without it, the adapter's own configuration. */
  waitFor(input: { repo: string; sha: string; branch: string; requireSha?: boolean; pipelines?: string[] }): Promise<CiResult>
}

export interface PullRequest {
  number: number
  url: string
}

export interface ForgePort {
  /** Opens or recovers a PR for this branch, base, and reviewed SHA. No merge operation. */
  open(input: { head: string; base: string; sha: string; title: string; body: string }): Promise<PullRequest>
  read(input: { number: number; url: string; head: string; base: string }): Promise<
    { status: "open" | "closed"; headSha: string } | { status: "merged"; headSha: string; mergeSha: string }
  >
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

export type WorkerRole = "dev" | "check-fixer" | "reviewer.code" | "reviewer.security" | "reviewer.test" | "coordinator" | "ci-fixer"

export interface Finding {
  severity: "MUST-FIX" | "NOTE-SMALL" | "NOTE-LARGE"
  title: string
  detail?: string
  location?: string
  /** Who raised it: a reviewer role, "integrity-guard", "merge", "ci". */
  source?: string
}

export interface Brief {
  role: WorkerRole
  task: Pick<Task, "id" | "title" | "description" | "acceptanceCriteria">
  turn: number
  phase: Phase
  /** What this turn must address: review findings, merge conflicts or a red CI. */
  changeRequest: Finding[]
  failingChecks?: CheckResult[]
  /** Reviewer reports, for the coordinator only. Reviewers never see each other's reports. */
  reviews?: Array<{ role: WorkerRole; report: ReviewReport }>
  /** The repositories this turn works in, each with the commit its diff starts from. */
  repos: Array<{ repo: string; path: string; branch: string; baseSha: string }>
  /** On a route of several legs: the leg of this turn. The other legs are not its work. */
  leg?: { number: number; of: number; summary: string; release: boolean }
  /** What the earlier legs delivered: the commits on main and the artifacts to build against. */
  upstream?: Array<{ leg: number; repo: string; sha?: string; artifacts: Artifact[] }>
  /** The other repositories of the leg, developed at the same time by other sessions. */
  parallel?: { repos: string[] }
  /** For the dev role: the subject `vcs.commit_message` renders for every commit of this turn. */
  commitMessage?: string
}

export interface WorkerInput {
  role: WorkerRole
  model: ModelRef | "inherit"
  workspaces: Workspace[]
  brief: Brief
  /** The checks already green: a worker that runs one again on the same content gets the result instead. */
  ledger?: GreenLedger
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


export type GateAction = "capture" | "explore" | "plan" | "run" | "merge" | "push"

export interface GatePort {
  /** `taskId` is absent when explore creates the first work item. */
  approve(input: { action: GateAction; taskId?: string; summary: string }): Promise<boolean>
}

/**
 * A session hosts one phase only: explorations, plans or runs. Each phase starts from what the
 * previous one wrote in the tracker, not from the conversation that wrote it. The first phase
 * started in a session binds it.
 */
export type SessionKind = "explore" | "plan" | "run"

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
}

export type Step = "setup" | "dev" | "checks" | "review" | "merge" | "pullRequest" | "push" | "ci" | "release" | "arrive" | "close"
export type Phase = "pre-merge" | "post-merge"

export interface WorkReport {
  status: "DONE" | "BLOCKED"
  summary: string
  blocker?: string
  /** What the human must do to unblock the run, said to them: the card shows it instead of a guess. */
  action?: string
}

export interface ReviewReport extends WorkReport {
  verdict?: "GO" | "NO-GO"
  findings: Finding[]
}

/** Progress of one repository within its leg. */
export interface RepoProgress {
  workspace?: Workspace
  mergedSha?: string
  pushedSha?: string
  branchGreenSha?: string
  /** The reviewed SHA saved before contacting the forge, for idempotent PR recovery. */
  prHeadSha?: string
  pullRequest?: PullRequest & { headSha: string }
  /** The CI went green on `pushedSha` (or there is no CI). */
  green?: boolean
  publication?: Publication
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
  devTurn: number
  fixTurns: number
  mergeAttempts: number
  /** Check-fixer attempts on a push the pre-push hook refused. */
  hookFixes?: number
  changeRequest: Finding[]
  integrity: Finding[]
}

export interface RunState {
  taskId: string
  task: Task
  status: "active" | "done" | "stopped"
  step: Step
  phase: Phase
  /** Development turns used before the merge of the current leg (1 = first implementation). */
  devTurn: number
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
  /** `vcs.commit_message` rendered once, so a resume keeps the message the published commits already carry. */
  commitMessage?: string
  /** Repository settings a human gave at launch, because the repository states none: frozen for the run. */
  answers?: Record<string, RepoAnswers>
  /** Answers to commit in the repository's .dev-rover/repo.jsonc on the task branch, until they are. */
  pin?: Record<string, RepoAnswers>
  /** The checks that passed, on which content: not run again on the same one. */
  greens?: Greens
  changeRequest: Finding[]
  integrity: Finding[]
  stopReason?: string
  /** The worker's own "what to do", when the run stopped on its BLOCKED report. */
  stopAction?: string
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
}

export interface RepoWorkflow {
  pushBranch: boolean
  mergeMode: "local-merge" | "local-push" | "pull-request"
  mainBranch: string
  ciAdapter: string
  ciTargets: Array<"branch" | "main">
}

export type Checkpoint = { v: 1; policy: RunSettings; drive_mode?: Drive } & Omit<RunState, "task" | "taskId" | "stopReason" | "stopAction" | "mainRed">

export type RunEvent =
  | { type: "step"; step: Step; turn: number; phase: Phase; leg: number }
  | { type: "transition"; to: LogicalState; state: string }
  | { type: "comment"; marker: Marker; url?: string }
  | { type: "worker"; role: WorkerRole; model: ModelRef | "inherit"; status: string }
  /** The model of an assignment when the drive mode is not manual, and why: the router's reason, or the rule that decided. */
  | { type: "routed"; role: WorkerRole; layer: DriveLayer; model: ModelRef; reason: string; session?: string }
  | { type: "checks"; repo: string; results: CheckResult[] }
  | { type: "gate"; action: GateAction; approved: boolean }
  | { type: "merge"; repo: string; result: MergeResult }
  | { type: "push"; repo: string; sha: string; ok: boolean }
  | { type: "ci"; repo: string; result: CiResult }
  | { type: "release"; repo: string; publication: Publication }
  | { type: "leg"; leg: number; status: "started" | "done" }
  /** The route summary, for the main session: at every leg, gate, stop, resume and at the end. */
  | { type: "board"; text: string }
  | { type: "resumed"; from: "local" | "tracker"; step: Step }
  | { type: "warning"; message: string }
  | { type: "stopped"; reason: string; mainRed: boolean; action?: string }
  | { type: "done" }

export type PlanEvent =
  | { type: "transition"; id: string; to: LogicalState; state: string }
  | { type: "comment"; id: string; marker: Marker; url?: string }
  | { type: "gate"; action: GateAction; approved: boolean }
  | { type: "planned"; id: string; amendment: boolean }
  | { type: "explored"; root?: string; items: string[]; discarded: boolean }
