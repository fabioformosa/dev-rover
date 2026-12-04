/**
 * The run flags, as one source for the parser and the contextual help. Values are validated by the
 * config schema, like any other layer; the descriptions and accepted values here are the ones the
 * help shows.
 */
export type FlagKind = "string" | "integer" | "list"

export interface FlagValueHelp {
  value: string
  description: string
}

export interface RunFlagDefinition {
  /** Dotted config path the flag overrides. */
  path: string
  kind: FlagKind
  description: string
  /** Finite set of accepted values, when the flag has one. */
  values?: readonly FlagValueHelp[]
  /** A format hint for a free value, such as an integer range. */
  format?: string
}

/** Run flags: kebab-case config keys. */
export const RUN_FLAGS: Record<string, RunFlagDefinition> = {
  "--drive-mode": {
    path: "drive_mode.default",
    kind: "string",
    description: "The highest drive mode the router may use.",
    values: [
      { value: "manual", description: "The session's model for every role; no router." },
      { value: "eco", description: "Router picks the lightest adequate model (default)." },
      { value: "cruise", description: "Router may use the cruise layer and below." },
      { value: "expedition", description: "Router may use every mapped layer." },
    ],
  },
  "--human-review-point": {
    path: "run.human_review_point",
    kind: "string",
    description: "When the run pauses for your approval.",
    values: [
      { value: "before-merge", description: "Ask before merging into the target branch (default)." },
      { value: "before-push", description: "Ask after the local merge, before pushing to origin." },
      { value: "never", description: "Do not ask." },
    ],
  },
  "--legs": {
    path: "run.legs",
    kind: "string",
    description: "How a route of several legs asks for approval.",
    values: [
      { value: "halt", description: "Ask at every leg (default)." },
      { value: "nonstop", description: "Ask only at the first leg; that answer covers the route." },
    ],
  },
  "--review-gate": {
    path: "run.review_gate",
    kind: "string",
    description: "Which reviewer findings send the change back for rework.",
    values: [
      { value: "must-fix", description: "Only must-fix findings (default)." },
      { value: "all", description: "Every finding." },
      { value: "none", description: "No reviewer finding triggers rework." },
    ],
  },
  "--reviewers": {
    path: "run.reviewers",
    kind: "list",
    description: "Which reviewer roles run, as a comma-separated list.",
    values: [
      { value: "code", description: "Correctness and readability." },
      { value: "security", description: "Security and hardening." },
      { value: "test", description: "Test coverage and quality." },
      { value: "none", description: "No independent reviewer." },
    ],
  },
  "--max-dev-turns": {
    path: "run.max_dev_turns",
    kind: "integer",
    description: "Caps charged development turns, including the first: review-driven rework and red branch CI count. An alignment with main is a development turn too, but does not charge this budget.",
    format: "Integer 1–10.",
  },
  "--turn-idle-timeout": {
    path: "run.turn_idle_timeout",
    kind: "string",
    description: "A worker turn that produces nothing for this long is stopped as stalled. A running command is work, however silent.",
    format: "Duration, such as 15m or 1h.",
  },
  "--turn-ceiling": {
    path: "run.turn_ceiling",
    kind: "string",
    description: "A worker turn that runs this long is stopped even while it works, so an agent busy doing nothing cannot run forever.",
    format: "Duration, such as 6h.",
  },
  "--max-check-fixes": {
    path: "run.max_check_fixes",
    kind: "integer",
    description: "Check-fixer attempts on red local checks before the run stops.",
    format: "Integer 0-10.",
  },
  "--local-checks": {
    path: "run.local_checks",
    kind: "string",
    description: "Local checks before the push and after the merge; off leaves CI as the only verification.",
    values: [
      { value: "on", description: "Run the local checks (default)." },
      { value: "off", description: "No local checks before the push nor after the merge." },
    ],
  },
  "--check-timeout": {
    path: "run.check_timeout",
    kind: "string",
    description: "The ceiling of every local check of this run, overriding checks[].timeout and run.check_timeout.",
    format: "Positive duration, such as 30m or 2h.",
  },
  "--max-fix-turns": {
    path: "run.ci.max_fix_turns",
    kind: "integer",
    description: "Caps fix-forward attempts after CI fails on the target branch.",
    format: "Integer 0–10.",
  },
  "--on-red-main": {
    path: "run.ci.on_red_main",
    kind: "string",
    description: "What to do when CI fails on the target branch.",
    values: [
      { value: "fix-forward", description: "Attempt a fix (default)." },
      { value: "stop", description: "Stop the run." },
      { value: "revert", description: "Accepted; currently stops without reverting." },
    ],
  },
  "--parallel-work-items": {
    path: "run.parallel.work_items",
    kind: "integer",
    description: "How many eligible work items of a container run at once.",
    format: "Integer 1–10.",
  },
  "--parallel-legs": {
    path: "run.parallel.legs",
    kind: "integer",
    description: "How many independent legs of a route run at once.",
    format: "Integer 1–10.",
  },
  "--parallel-repos": {
    path: "run.parallel.repos",
    kind: "integer",
    description: "How many repositories of a leg get separate development sessions at once.",
    format: "Integer 1–10.",
  },
}

/**
 * `--release.<name>=<value>`: a parameter for the release logic. dev-rover does not know the names:
 * the value is handed over as a string, untouched.
 */
export const RELEASE_FLAG = "--release."
export const PARAM_NAME = /^[a-z0-9][a-z0-9_-]*$/
