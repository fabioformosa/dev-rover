export type LogicalState = "ready" | "in_progress" | "in_review" | "done" | "blocked"
export type Drive = "manual" | "eco" | "cruise" | "expedition"
export type ReviewerKind = "code" | "security" | "test"
export type Role = "dev" | "check-fixer" | `reviewer.${ReviewerKind}` | "coordinator" | "ci-fixer"
export type HumanReviewPoint = "never" | "before-merge" | "before-push"
export type ReviewGate = "must-fix" | "all" | "none"

export interface PortConfig {
  adapter: string
  options: Record<string, unknown>
}

export interface TrackerConfig extends PortConfig {
  states: Partial<Record<LogicalState, string>>
  entry_states: LogicalState[]
  require_acceptance_criteria: boolean
  comments: "full" | "summary" | "none"
  language: string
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

export type LimitRule = unknown[] | { min?: number; max?: number }

export type DriveModes = Partial<Record<Drive, Record<string, string>>>

export interface DevRoverConfig {
  tracker: TrackerConfig
  forge: PortConfig
  ci: PortConfig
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
  }
  checks: CheckConfig[]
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
