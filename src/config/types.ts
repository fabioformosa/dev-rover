export type LogicalState = "draft" | "ready" | "in_progress" | "in_review" | "done" | "blocked"
export type Drive = "manual" | "eco" | "cruise" | "expedition"
export type ReviewerKind = "code" | "security" | "test"
export type Role = "dev" | "check-fixer" | `reviewer.${ReviewerKind}` | "coordinator" | "ci-fixer"
export type HumanReviewPoint = "never" | "before-merge" | "before-push"
export type ReviewGate = "must-fix" | "all" | "none"
/** On a route of several legs: a human gate at every leg, or only at the first one. */
export type LegsPolicy = "halt" | "nonstop"

export interface PortConfig {
  adapter: string
  options: Record<string, unknown>
}

export interface ReleaseConfig extends PortConfig {
  /**
   * Handed to the release adapter as they are: their names and meaning belong to the release logic
   * of each technology (snapshot or release, version bump…), not to dev-rover.
   */
  params: Record<string, unknown>
}

export interface TrackerConfig extends PortConfig {
  states: Partial<Record<LogicalState, string>>
  /** Logical states a run starts from. */
  entry_states: LogicalState[]
  require_acceptance_criteria: boolean
  comments: "full" | "summary" | "none"
  language: string
  hierarchy: {
    /** Work item types that hold other work items and are never developed (case-insensitive). */
    container_types: string[]
  }
}

export interface CheckConfig {
  id: string
  run: string
  targeted?: string
  when?: "always" | "before-merge"
  blocking?: boolean
}

export interface PolicyConfig {
  drive: Drive
  human_review_point: HumanReviewPoint
  legs: LegsPolicy
  review_gate: ReviewGate
  reviewers: ReviewerKind[]
  max_dev_turns: number
  ci: {
    run_on: Array<"branch" | "main">
    on_red_main: "fix-forward" | "revert" | "stop"
    max_fix_turns: number
    queue_timeout: string
    run_timeout: string
  }
}

export interface PlanConfig {
  /**
   * Work item type -> template: "builtin:<name>" or a path relative to <project>/.dev-rover/.
   * "*" is the template of every type without its own entry. Types match case-insensitively.
   */
  templates: Record<string, string>
  /** Logical states a plan accepts a work item in. */
  entry_states: LogicalState[]
  /** Logical state a planned work item is left in. Must be one of tracker.entry_states. */
  target_state: LogicalState
}

export interface ExploreConfig {
  templates: {
    /** The work item that holds the others: objective, decisions, capability map. */
    container: string
    /** A work item sketched by explore, to be refined by plan. */
    item: string
  }
  /** Logical state the work items written by explore are left in. Must be one of plan.entry_states. */
  target_state: LogicalState
}

export type LimitRule = unknown[] | { min?: number; max?: number }

export type DriveModes = Partial<Record<Drive, Record<string, string>>>

export interface DevRoverConfig {
  tracker: TrackerConfig
  forge: PortConfig
  ci: PortConfig
  release: ReleaseConfig
  repos?: {
    catalog?: Record<string, { path: string }>
    resolve?: Array<{ from: "field" | "label" | "infer"; field?: string; prefix?: string }>
  }
  vcs: {
    main_branch?: string
    branch: string
    commit_message: string
    merge: { mode: "local-push" | "pull-request"; strategy: "ff-or-merge" | "squash" | "rebase" }
    cleanup: Array<"worktree" | "local-branch" | "remote-branch">
    /** Directory of the task worktrees, relative to the project. */
    worktrees: string
  }
  checks: CheckConfig[]
  explore: ExploreConfig
  plan: PlanConfig
  policy: PolicyConfig
  limits: Record<string, LimitRule>
  drive_modes: DriveModes
  escalation: { enabled: boolean; after_failed_turns: number; ceiling: Drive }
  adapters: string[]
}

/** Dotted config path -> label of the layer that set it ("default", a file, or "flag --x"). */
export type Sources = Record<string, string>

export interface ConfigOverride {
  path: string
  value: unknown
  source: string
}
