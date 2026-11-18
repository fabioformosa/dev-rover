import type { CheckConfig, LogicalState } from "../config/index.ts"
import type { ModelRef } from "../config/index.ts"

export interface Task {
  id: string
  title: string
  /** State as the tracker names it. */
  status: string
  url?: string
  description: string
  acceptanceCriteria: string[]
}

export type Marker =
  | "Started"
  | "Change request"
  | "Review report"
  | "Merge ready"
  | "Post-merge fix"
  | "Stopped"
  | "Closed"

export interface TrackerPort {
  fetch(id: string): Promise<Task>
  /** `state` is the tracker's own state name, already mapped from the logical state. */
  transition(id: string, state: string): Promise<void>
  comment(id: string, marker: Marker, body: string): Promise<{ url?: string }>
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
  /** Unified diff of the workspace (committed and uncommitted) against `fromSha`. */
  diff(workspace: Workspace, fromSha: string): Promise<string>
  /** Integrates the task branch with the latest remote main, leaving the result checked out in the workspace. */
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

export type GateAction = "merge" | "push"

export interface GatePort {
  approve(input: { action: GateAction; taskId: string; summary: string }): Promise<boolean>
}

export interface StorePort {
  load(taskId: string): Promise<RunState | undefined>
  save(state: RunState): Promise<void>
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
  workspace?: Workspace
  changeRequest: Finding[]
  integrity: Finding[]
  mergedSha?: string
  pushedSha?: string
  stopReason?: string
  /** True when the run stopped with main red: the one stop that leaves something broken. */
  mainRed?: boolean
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
  | { type: "warning"; message: string }
  | { type: "stopped"; reason: string; mainRed: boolean }
  | { type: "done" }
