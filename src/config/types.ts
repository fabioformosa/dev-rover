export type LogicalState = "draft" | "ready" | "in_progress" | "in_review" | "done" | "blocked"
export type Drive = "manual" | "eco" | "cruise" | "expedition"
/** The drive modes that map a model: each is a ceiling, and a run may use it and the ones below. */
export type DriveLayer = Exclude<Drive, "manual">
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
  states: Partial<Record<LogicalState, string | null>>
  /**
   * Tracker state names that count as finished when dev-rover checks dependencies, in the tracker's
   * own vocabulary. Unioned with `states.done`, which is the state a run writes and is always
   * included. Matching ignores letter case and surrounding whitespace.
   */
  finished_states: string[]
  /** Logical states a run starts from. */
  entry_states: LogicalState[]
  require_acceptance_criteria: boolean
  comments: "full" | "summary" | "none"
  language: string
  /** Name that signs tracker marker headers, shown as `**[<signature>] <Marker>**`. Default: "dev-rover". */
  "dev-rover-signature": string
  hierarchy: {
    /** Work item types that hold other work items and are never developed (case-insensitive). */
    container_types: string[]
  }
}

export type ChecksMode = "replace" | "merge"

export interface CheckConfig {
  id: string
  run: string
  targeted?: string
  when?: "always" | "before-merge"
  blocking?: boolean
  /** The ceiling of this check alone, as a positive duration: "45m". */
  timeout?: string
}

/** A repository-owned hook that prepares and cleans up its task worktrees. */
export interface WorktreeConfig {
  /** Shell command run in the worktree with the hook context as JSON on stdin. */
  run: string
  /** Repository-relative globs whose content changes re-trigger `prepare`; empty or absent never re-triggers. */
  watch?: string[]
  /** Positive duration; the hook process tree is killed on expiry. Default: "30m". */
  timeout?: string
}

/** The rules of a run: gates, attempts, parallelism, CI. Formerly `policy`. */
export interface RunSettings {
  human_review_point: HumanReviewPoint
  legs: LegsPolicy
  review_gate: ReviewGate
  reviewers: ReviewerKind[]
  max_dev_turns: number
  /** A worker turn that produces nothing for this long is stopped as stalled: "15m". */
  turn_idle_timeout: string
  /** A worker turn that runs this long is stopped even while it works: "6h". */
  turn_ceiling: string
  /** Check-fixer attempts on red local checks before the run stops. */
  max_check_fixes: number
  /** The ceiling of every local check that declares none, as a positive duration: "30m". */
  check_timeout: string
  /** off: no local checks before the push nor after the merge; CI, if any, is the only verification. */
  local_checks: "on" | "off"
  /** How much runs at the same time; 1 everywhere is one thing after the other. */
  parallel: {
    /** Work items of a container developed together, following their "blocks". */
    work_items: number
    /** Legs of a route developed together, when they do not depend on each other: "3. svc (after 1): …". */
    legs: number
    /** Repositories of one leg developed by separate dev sessions. */
    repos: number
  }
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

/**
 * How dev-rover finds the repositories of the project on disk. The names in work items and routes
 * are the `origin` slugs; paths are never committed.
 */
export interface DiscoveryConfig {
  /** Directories searched, relative to the project. Default: ["."]. */
  roots?: string[]
  /** Levels below each root. Default: 8. A safety valve, not a layout assumption. */
  depth?: number
  /** Directory names never searched. Default: node_modules, build, dist, target, .git… */
  skip?: string[]
  /** Globs of repository paths, relative to the project, that are not part of the project. */
  exclude?: string[]
  /** Find clones nested inside other clones. Default false: it is what keeps the walk cheap. */
  descend_into_repos?: boolean
  /** Explicit mention -> repository name, for prose that cannot match a name ("the portal"). */
  aliases?: Record<string, string>
}

export type LimitRule = unknown[] | { min?: number | string; max?: number | string }

/**
 * The drive mode of a run, and the model each layer is worth: "provider/model#effort", with the
 * model ID of the provider. manual maps nothing: every role gets the model of the session.
 */
export type DriveModeConfig = {
  /** The drive mode of a run that does not choose one with --drive-mode. */
  default: Drive
} & Partial<Record<DriveLayer, string>>

/**
 * What dev-rover writes on someone's pull request. `language` governs the sentences dev-rover
 * composes itself — the summary's opening line, the unanchored list and the confirmation — never the
 * findings, which keep the words of the reviewer or of the human who rewrote them.
 */
export interface PrConfig {
  /** The language of dev-rover's own prose on a pull request: "en" by default, "it" supported. */
  language: string
  /** Name that signs pull-request review, finding and reply headers. Default: "dev-rover". */
  "dev-rover-signature": string
}

/**
 * The language of dev-rover's conversational replies in chat. It never changes tracker content or
 * pull-request prose, which keep `tracker.language` and `pr.language`.
 */
export interface ChatConfig {
  /** "auto" infers it from the conversation; any other value of at least two characters is passed verbatim. */
  language: string
}

export interface DevRoverConfig {
  tracker: TrackerConfig
  chat: ChatConfig
  pr: PrConfig
  forge: PortConfig
  ci: PortConfig
  release: ReleaseConfig
  repos?: {
    discovery?: DiscoveryConfig
    /** Deprecated: paths come from discovery. Still accepted so an existing file loads; doctor reports it. */
    catalog?: Record<string, { path: string }>
    /** Deprecated: never implemented. */
    resolve?: Array<{ from: "field" | "label" | "infer"; field?: string; prefix?: string }>
  }
  vcs: {
    main_branch?: string
    branch: string
    push_branch: boolean
    commit_message: string
    merge: { mode: "local-merge" | "pull-request"; strategy: "ff-or-merge" | "squash" | "rebase" }
    cleanup: Array<"worktree" | "local-branch" | "remote-branch">
    /** Directory of the task worktrees, relative to the project. */
    worktrees: string
  }
  /** Repository files only: whether explicit repository checks replace derived and hub checks (default) or merge by id. */
  checks_mode: ChecksMode
  checks: CheckConfig[]
  /** Repository files only: the hook preparing and cleaning up task worktrees. */
  worktree?: WorktreeConfig
  /** Repository files only: the optional directions group the repository belongs to. */
  directions_group?: string
  explore: ExploreConfig
  plan: PlanConfig
  run: RunSettings
  limits: Record<string, LimitRule>
  drive_mode: DriveModeConfig
  /** After failed turns a role climbs the layers, never above the drive mode of the run. */
  escalation: { enabled: boolean; after_failed_turns: number }
  /**
   * The classifier that picks the model of each assignment when the drive mode is not manual.
   * `model`: "provider/model#effort"; without it, the model of the lowest layer mapped.
   */
  router: { model?: string }
  adapters: string[]
}

/** Dotted config path -> label of the layer that set it ("default", a file, or "flag --x"). */
export type Sources = Record<string, string>

export interface ConfigOverride {
  path: string
  value: unknown
  source: string
}
