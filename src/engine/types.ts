import type { CheckConfig, LogicalState, PolicyConfig } from "../config/index.ts"
import type { ModelRef } from "../config/index.ts"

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
  | "Stopped"
  | "Closed"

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

export interface Workspace {
  path: string
  branch: string
  /** Commit of the main branch the work started from. */
  baseSha: string
}

export type MergeResult =
  | { kind: "fast-forward" | "merge-commit"; sha: string }
  | { kind: "conflict"; files: string[] }

export type PushResult = { ok: true } | { ok: false; reason: "main-moved" | "rejected"; detail: string }

export interface GitPort {
  createWorkspace(input: { taskId: string; branch: string; mainBranch: string }): Promise<Workspace>
  /** Reuses the local worktree of the branch, or recreates it from the branch on the remote (resume on another machine). */
  restoreWorkspace(workspace: Workspace, mainBranch: string): Promise<Workspace>
  /** Pushes the task branch (never main) so that another machine can restore it. */
  publish(workspace: Workspace): Promise<void>
  /** Unified diff of the workspace (committed and uncommitted) against `fromSha`. */
  diff(workspace: Workspace, fromSha: string): Promise<string>
  /**
   * Integrates the task branch with the latest remote main, leaving the result checked out in the workspace.
   * Idempotent: when main already contains the branch, it returns the current main as a fast-forward.
   */
  merge(workspace: Workspace, mainBranch: string): Promise<MergeResult>
  push(workspace: Workspace, sha: string, mainBranch: string): Promise<PushResult>
  cleanup(workspace: Workspace, what: string[]): Promise<void>
}

export interface CheckResult {
  id: string
  ok: boolean
  blocking: boolean
  /** Last lines of the output; the full log stays in `logPath`. */
  tail?: string
  logPath?: string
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
  /** Finds the run for exactly this commit and waits for it. No model is involved while waiting. */
  waitFor(input: { sha: string; branch: string }): Promise<CiResult>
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
  baseSha: string
}

export interface WorkerInput {
  role: WorkerRole
  model: ModelRef | "inherit"
  workspace: Workspace
  brief: Brief
}

export interface WorkerPort {
  /** Returns the raw report; the engine validates it. */
  run(input: WorkerInput): Promise<unknown>
}


export type GateAction = "explore" | "plan" | "merge" | "push"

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

export type Step = "setup" | "dev" | "checks" | "review" | "merge" | "push" | "ci" | "close"
export type Phase = "pre-merge" | "post-merge"

export interface WorkReport {
  status: "DONE" | "BLOCKED"
  summary: string
  blocker?: string
}

export interface ReviewReport extends WorkReport {
  verdict?: "GO" | "NO-GO"
  findings: Finding[]
}

export interface RunState {
  taskId: string
  task: Task
  status: "active" | "done" | "stopped"
  step: Step
  phase: Phase
  /** Development turns used before the merge (1 = first implementation). */
  devTurn: number
  /** Fix turns used after a red CI on main. */
  fixTurns: number
  mergeAttempts: number
  /** Checkpoints written to the tracker. A local copy is current only while it matches the tracker's latest. */
  seq: number
  workspace?: Workspace
  changeRequest: Finding[]
  integrity: Finding[]
  mergedSha?: string
  pushedSha?: string
  stopReason?: string
  /** True when the run stopped with main red: the one stop that leaves something broken. */
  mainRed?: boolean
}

/** The part of the run state each run marker carries on the tracker. */
export interface Checkpoint {
  v: 1
  seq: number
  status: RunState["status"]
  step: Step
  phase: Phase
  devTurn: number
  fixTurns: number
  mergeAttempts: number
  workspace?: Workspace
  changeRequest: Finding[]
  integrity: Finding[]
  mergedSha?: string
  pushedSha?: string
  /** The policy frozen when the run started. */
  policy: PolicyConfig
}

export type RunEvent =
  | { type: "step"; step: Step; turn: number; phase: Phase }
  | { type: "transition"; to: LogicalState; state: string }
  | { type: "comment"; marker: Marker; url?: string }
  | { type: "worker"; role: WorkerRole; model: ModelRef | "inherit"; status: string }
  | { type: "checks"; results: CheckResult[] }
  | { type: "gate"; action: GateAction; approved: boolean }
  | { type: "merge"; result: MergeResult }
  | { type: "push"; sha: string; ok: boolean }
  | { type: "ci"; result: CiResult }
  | { type: "resumed"; from: "local" | "tracker"; step: Step }
  | { type: "warning"; message: string }
  | { type: "stopped"; reason: string; mainRed: boolean }
  | { type: "done" }

export type PlanEvent =
  | { type: "transition"; id: string; to: LogicalState; state: string }
  | { type: "comment"; id: string; marker: Marker; url?: string }
  | { type: "gate"; action: GateAction; approved: boolean }
  | { type: "planned"; id: string; amendment: boolean }
  | { type: "explored"; root?: string; items: string[]; discarded: boolean }
