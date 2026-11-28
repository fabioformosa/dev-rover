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
    path: "policy.human_review_point",
    kind: "string",
    description: "When the run pauses for your approval.",
    values: [
      { value: "before-merge", description: "Ask before merging into the target branch (default)." },
      { value: "before-push", description: "Ask after the local merge, before pushing to origin." },
      { value: "never", description: "Do not ask." },
    ],
  },
  "--legs": {
    path: "policy.legs",
    kind: "string",
    description: "How a route of several legs asks for approval.",
    values: [
      { value: "halt", description: "Ask at every leg (default)." },
      { value: "nonstop", description: "Ask only at the first leg; that answer covers the route." },
    ],
  },
  "--review-gate": {
    path: "policy.review_gate",
    kind: "string",
    description: "Which reviewer findings send the change back for rework.",
    values: [
      { value: "must-fix", description: "Only must-fix findings (default)." },
      { value: "all", description: "Every finding." },
      { value: "none", description: "No reviewer finding triggers rework." },
    ],
  },
  "--reviewers": {
    path: "policy.reviewers",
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
    path: "policy.max_dev_turns",
    kind: "integer",
    description: "Caps development turns, including the first, before review can no longer send the change back.",
    format: "Integer 1–10.",
  },
  "--max-fix-turns": {
    path: "policy.ci.max_fix_turns",
    kind: "integer",
    description: "Caps fix-forward attempts after CI fails on the target branch.",
    format: "Integer 0–10.",
  },
  "--on-red-main": {
    path: "policy.ci.on_red_main",
    kind: "string",
    description: "What to do when CI fails on the target branch.",
    values: [
      { value: "fix-forward", description: "Attempt a fix (default)." },
      { value: "stop", description: "Stop the run." },
      { value: "revert", description: "Accepted; currently stops without reverting." },
    ],
  },
  "--parallel-work-items": {
    path: "policy.parallel.work_items",
    kind: "integer",
    description: "How many eligible work items of a container run at once.",
    format: "Integer 1–10.",
  },
  "--parallel-legs": {
    path: "policy.parallel.legs",
    kind: "integer",
    description: "How many independent legs of a route run at once.",
    format: "Integer 1–10.",
  },
  "--parallel-repos": {
    path: "policy.parallel.repos",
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
