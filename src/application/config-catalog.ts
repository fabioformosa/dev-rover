import configSchema from "../../schema/config.schema.json" with { type: "json" }
import repoSchema from "../../schema/repo.schema.json" with { type: "json" }
import { defaults } from "../config/defaults.ts"
import { isPlainObject } from "../config/jsonc.ts"

export type ConfigControl =
  | "text"
  | "number"
  | "boolean"
  | "select"
  | "multi-select"
  | "list"
  | "map"
  | "object"
  | "duration"
  | "json"

export interface ConfigConditional {
  /** Whether the property is visible for the effective configuration. */
  visible(config: Record<string, unknown>): boolean
  /** Human explanation shown when the property is hidden. */
  reason: string
}

export interface PresentationMetadata {
  label: string
  group: string
  description: string
  consequences: string
  control: ConfigControl
  /** Allowed values for adapter fields whose schema is a generic option map. */
  allowedValues?: unknown[]
  examples?: string[]
  deprecated?: boolean
  deprecationNote?: string
  /** Workflow elements this setting influences. */
  workflow?: string[]
  conditional?: ConfigConditional
  /** Dynamic collection shape, when the property holds configured map/list entries. */
  collection?: { kind: "map" | "list"; dynamic: boolean }
}

export interface ConfigGroup {
  id: string
  label: string
}

export const CONFIG_GROUPS: readonly ConfigGroup[] = [
  { id: "tracker", label: "Task tracker" },
  { id: "chat-pr", label: "Chat and pull requests" },
  { id: "vcs", label: "Version control" },
  { id: "repos", label: "Repositories" },
  { id: "plan-explore", label: "Plan and explore" },
  { id: "run", label: "Run and review" },
  { id: "ci", label: "Continuous integration" },
  { id: "release", label: "Release" },
  { id: "forge", label: "Pull-request forge" },
  { id: "checks", label: "Checks" },
  { id: "worktree", label: "Worktree hook" },
  { id: "models", label: "Models and drive modes" },
  { id: "limits", label: "Team limits" },
  { id: "adapters", label: "Adapters" },
]

function get(config: Record<string, unknown>, dotted: string): unknown {
  let current: unknown = config
  for (const key of dotted.split(".")) {
    if (!isPlainObject(current)) return undefined
    current = current[key]
  }
  return current
}

const whenNotManual: ConfigConditional = {
  visible: (config) => get(config, "drive_mode.default") !== "manual",
  reason: "Shown when drive_mode.default is not manual; manual uses every session's own model.",
}

const whenCiEnabled: ConfigConditional = {
  visible: (config) => get(config, "ci.adapter") !== "none",
  reason: "Shown when a CI adapter other than none is configured.",
}

const logicalStates = ["draft", "ready", "in_progress", "in_review", "done", "blocked"]

export const PRESENTATION: Record<string, PresentationMetadata> = {
  tracker: {
    label: "Task tracker",
    group: "tracker",
    control: "object",
    description: "Where dev-rover reads and updates work items.",
    consequences: "Changes how capture, explore, plan and run read, create and transition work items.",
    workflow: ["Capture", "Explore", "Plan", "Run"],
  },
  "tracker.adapter": {
    label: "Tracker adapter",
    group: "tracker",
    control: "text",
    description: "The work item backend: local-md, jira, github-issues or a custom preset.",
    consequences: "Selects the adapter that reads, creates and transitions work items; switching adapters drops options, states and finished states of the previous adapter.",
    examples: ["local-md", "jira", "github-issues"],
    workflow: ["Capture", "Explore", "Plan", "Run"],
  },
  "tracker.options": {
    label: "Tracker options",
    group: "tracker",
    control: "map",
    description: "Adapter-specific tracker settings, such as the Markdown folder or the Jira site and project.",
    consequences: "Changes how the configured tracker adapter connects and where it stores work items.",
    collection: { kind: "map", dynamic: true },
    workflow: ["Capture", "Explore", "Plan", "Run"],
  },
  "tracker.states": {
    label: "Tracker states",
    group: "tracker",
    control: "map",
    description: "Logical dev-rover state to tracker state. null means do not transition, comment only.",
    consequences: "Controls which tracker status each phase moves a work item to; null leaves the tracker status unchanged.",
    collection: { kind: "map", dynamic: false },
    workflow: ["Explore", "Plan", "Run"],
  },
  "tracker.states.draft": {
    label: "Draft state",
    group: "tracker",
    control: "text",
    description: "Tracker state for items that are drafted but not planned; null disables the transition.",
    consequences: "Sets the status explore or plan writes for drafted items; null comments without transitioning.",
  },
  "tracker.states.ready": {
    label: "Ready state",
    group: "tracker",
    control: "text",
    description: "Tracker state for items ready to be implemented; null disables the transition.",
    consequences: "Sets the status plan writes for planned items; null comments without transitioning.",
  },
  "tracker.states.in_progress": {
    label: "In progress state",
    group: "tracker",
    control: "text",
    description: "Tracker state while a run is developing a work item; null disables the transition.",
    consequences: "Sets the status a run writes when work starts; null comments without transitioning.",
  },
  "tracker.states.in_review": {
    label: "In review state",
    group: "tracker",
    control: "text",
    description: "Tracker state while a change is under review; null disables the transition.",
    consequences: "Sets the status a run writes during review; null comments without transitioning.",
  },
  "tracker.states.done": {
    label: "Done state",
    group: "tracker",
    control: "text",
    description: "Tracker state when a run finishes; null disables the transition and relies on finished_states.",
    consequences: "Sets the status a run writes on completion and counts as finished for dependencies; null removes that implicit finished state.",
  },
  "tracker.states.blocked": {
    label: "Blocked state",
    group: "tracker",
    control: "text",
    description: "Tracker state when a work item needs attention; null disables the transition.",
    consequences: "Sets the status a stopped run writes; null comments without transitioning.",
  },
  "tracker.finished_states": {
    label: "Finished states",
    group: "tracker",
    control: "list",
    description: "Tracker state names that count as finished when dev-rover checks dependencies.",
    consequences: "A blocker or container child in one of these states counts as done; states.done is always included.",
    examples: ["[\"Accepted\", \"Closed\"]"],
  },
  "tracker.entry_states": {
    label: "Entry states",
    group: "tracker",
    control: "multi-select",
    description: "Logical states a run accepts a work item in.",
    consequences: "A run refuses work items outside these states; plan.target_state must be one of them.",
  },
  "tracker.require_acceptance_criteria": {
    label: "Require acceptance criteria",
    group: "tracker",
    control: "boolean",
    description: "Whether planned items must list acceptance criteria.",
    consequences: "Plan validation refuses a work item without acceptance criteria when true.",
  },
  "tracker.comments": {
    label: "Tracker comments",
    group: "tracker",
    control: "select",
    description: "How much of a run's progress dev-rover writes back as tracker comments.",
    consequences: "full writes detailed stage comments, summary writes the closing summary, none writes no progress comments.",
  },
  "tracker.language": {
    label: "Tracker language",
    group: "tracker",
    control: "text",
    description: "Language of work item titles, descriptions and tracker content.",
    consequences: "Changes the language dev-rover writes into the tracker; it does not affect chat or pull-request prose.",
    examples: ["en", "it"],
  },
  "tracker.dev-rover-signature": {
    label: "Tracker signature",
    group: "tracker",
    control: "text",
    description: "Name that signs dev-rover tracker marker comments and headers.",
    consequences: "Shown as **[<signature>] <Marker>** in every tracker comment dev-rover writes.",
    examples: ["dev-rover"],
  },
  "tracker.hierarchy": {
    label: "Tracker hierarchy",
    group: "tracker",
    control: "object",
    description: "How container work items are recognised in the tracker.",
    consequences: "Controls which work item types hold children and are never developed directly.",
  },
  "tracker.hierarchy.container_types": {
    label: "Container work item types",
    group: "tracker",
    control: "list",
    description: "Work item types that hold other items and are never developed; the first is what explore creates.",
    consequences: "A work item of these types is treated as a container; changing the first changes the container explore creates.",
    examples: ["[\"epic\"]"],
  },
  chat: {
    label: "Chat",
    group: "chat-pr",
    control: "object",
    description: "The language of dev-rover's conversational replies.",
    consequences: "Does not change tracker content or pull-request prose.",
  },
  "chat.language": {
    label: "Chat language",
    group: "chat-pr",
    control: "text",
    description: "Language of conversational replies in plan, explore, bot and commands; auto infers it.",
    consequences: "Changes the language of dev-rover's chat replies only; tracker language and pull-request prose keep their own settings.",
    examples: ["auto", "it", "en"],
  },
  pr: {
    label: "Pull-request prose",
    group: "chat-pr",
    control: "object",
    description: "What dev-rover writes on someone's pull request.",
    consequences: "Changes the language and signature of dev-rover's pull-request summaries, findings and confirmations.",
  },
  "pr.language": {
    label: "Pull-request language",
    group: "chat-pr",
    control: "text",
    description: "Language of the sentences dev-rover composes on a pull request: en or it.",
    consequences: "Changes dev-rover's own pull-request prose; reviewer findings keep their own words.",
    examples: ["en", "it"],
  },
  "pr.dev-rover-signature": {
    label: "Pull-request signature",
    group: "chat-pr",
    control: "text",
    description: "Name that signs pull-request review, finding and reply headers.",
    consequences: "Shown as **<signature>** · automated review and **<signature>** · on behalf of @<login>.",
    examples: ["dev-rover"],
  },
  vcs: {
    label: "Version control",
    group: "vcs",
    control: "object",
    description: "Branch naming, commit message, merge rules and worktree location.",
    consequences: "Changes how each task branch is created, merged and cleaned up.",
    workflow: ["Develop", "Merge"],
  },
  "vcs.branch": {
    label: "Task branch pattern",
    group: "vcs",
    control: "text",
    description: "Pattern of the branch created for each task; {id} and {slug} are substituted.",
    consequences: "Changes the branch name created for every task and matched by branch CI.",
    examples: ["dev-rover/{id}-{slug}"],
    workflow: ["Develop", "Merge"],
  },
  "vcs.push_branch": {
    label: "Publish task branch",
    group: "vcs",
    control: "boolean",
    description: "Whether the task branch is pushed to origin.",
    consequences: "False is incompatible with branch CI and pull requests.",
    workflow: ["Merge", "CI"],
  },
  "vcs.commit_message": {
    label: "Commit message pattern",
    group: "vcs",
    control: "text",
    description: "Pattern of commits dev-rover writes; {type}, {id} and {summary} are substituted.",
    consequences: "Changes the message of every commit dev-rover creates.",
    examples: ["{type}({id}): {summary}"],
  },
  "vcs.merge": {
    label: "Merge",
    group: "vcs",
    control: "object",
    description: "How finished work reaches the target branch.",
    consequences: "Changes whether dev-rover merges locally or opens a pull request, and how commits are recorded.",
    workflow: ["Merge"],
  },
  "vcs.merge.mode": {
    label: "Merge mode",
    group: "vcs",
    control: "select",
    description: "How finished changes reach the target branch: local-merge or pull-request.",
    consequences: "pull-request requires a configured forge and waits for a person to merge; local-push is deprecated.",
    workflow: ["Merge"],
  },
  "vcs.merge.strategy": {
    label: "Merge strategy",
    group: "vcs",
    control: "select",
    description: "How Git records a finished task: ff-or-merge, squash or rebase.",
    consequences: "Changes the commit history left on the target branch.",
    workflow: ["Merge"],
  },
  "vcs.cleanup": {
    label: "Cleanup after merge",
    group: "vcs",
    control: "multi-select",
    description: "What dev-rover removes after merging: worktree, local-branch and remote-branch.",
    consequences: "Selects which task resources are deleted after a successful merge.",
    workflow: ["Merge"],
  },
  "vcs.worktrees": {
    label: "Worktree directory",
    group: "vcs",
    control: "text",
    description: "Directory of task worktrees, relative to the project: <worktrees>/<task>/<repository>.",
    consequences: "Changes where separate Git checkouts for each task are created.",
    examples: ["../worktrees"],
  },
  "vcs.main_branch": {
    label: "Main branch",
    group: "vcs",
    control: "text",
    description: "Repository-only: the branch a task merges into. When unset, origin's HEAD names it.",
    consequences: "Changes the target branch of merges, pushes and main CI for this repository.",
    examples: ["main"],
    workflow: ["Merge", "CI"],
  },
  repos: {
    label: "Repositories",
    group: "repos",
    control: "object",
    description: "How dev-rover discovers repositories and maps mentions to them.",
    consequences: "Changes which checkouts are found for this project and how work items name them.",
  },
  "repos.discovery": {
    label: "Repository discovery",
    group: "repos",
    control: "object",
    description: "How dev-rover finds repositories on disk; work items name the origin slug, never a path.",
    consequences: "Changes which repositories and nested clones are discovered under the project.",
  },
  "repos.discovery.roots": {
    label: "Discovery roots",
    group: "repos",
    control: "list",
    description: "Directories searched for repositories, relative to the project.",
    consequences: "Limits or widens where repositories are found.",
    examples: ["[\".\"]"],
  },
  "repos.discovery.depth": {
    label: "Discovery depth",
    group: "repos",
    control: "number",
    description: "Levels below each root searched for repositories.",
    consequences: "Deeper values find more nested clones and cost more directory reads.",
    examples: ["8"],
  },
  "repos.discovery.skip": {
    label: "Skipped directories",
    group: "repos",
    control: "list",
    description: "Directory names never searched.",
    consequences: "Prevents discovery from entering these directory names.",
    examples: ["[\"node_modules\", \"dist\"]"],
  },
  "repos.discovery.exclude": {
    label: "Excluded repository globs",
    group: "repos",
    control: "list",
    description: "Globs of repository paths, relative to the project, that are not part of the project.",
    consequences: "Hides matching checkouts from discovery and repository selectors.",
  },
  "repos.discovery.descend_into_repos": {
    label: "Descend into repositories",
    group: "repos",
    control: "boolean",
    description: "Whether discovery looks inside repositories for nested clones.",
    consequences: "False keeps the walk cheap; true can find clones nested inside other clones.",
  },
  "repos.discovery.aliases": {
    label: "Repository aliases",
    group: "repos",
    control: "map",
    description: "Mention to repository name, for prose that cannot match a name.",
    consequences: "Lets work items refer to a repository by an alias in addition to its name and origin slug.",
    examples: ["{\"the portal\": \"web-portal-ui\"}"],
    collection: { kind: "map", dynamic: true },
  },
  "repos.catalog": {
    label: "Repository catalog (deprecated)",
    group: "repos",
    control: "map",
    description: "Deprecated: ignored. Repository paths come from discovery.",
    consequences: "No effect on current versions; remove it and let discovery find repositories.",
    deprecated: true,
    deprecationNote: "Ignored since repositories are discovered automatically; remove it during setup migration.",
    collection: { kind: "map", dynamic: true },
  },
  "repos.resolve": {
    label: "Repository resolution rules (deprecated)",
    group: "repos",
    control: "list",
    description: "Deprecated: ignored, and never implemented.",
    consequences: "No effect on current versions; remove it.",
    deprecated: true,
    deprecationNote: "Never implemented; remove it during setup migration.",
  },
  "repos.resolve[].from": {
    label: "Resolve from (deprecated)",
    group: "repos",
    control: "select",
    description: "Deprecated repository resolution source: field, label or infer.",
    consequences: "No effect on current versions; remove it.",
    deprecated: true,
    deprecationNote: "Never implemented; remove it during setup migration.",
  },
  "repos.resolve[].field": {
    label: "Resolve field (deprecated)",
    group: "repos",
    control: "text",
    description: "Deprecated field used by a repository resolution rule.",
    consequences: "No effect on current versions; remove it.",
    deprecated: true,
    deprecationNote: "Never implemented; remove it during setup migration.",
  },
  "repos.resolve[].prefix": {
    label: "Resolve prefix (deprecated)",
    group: "repos",
    control: "text",
    description: "Deprecated prefix used by a repository resolution rule.",
    consequences: "No effect on current versions; remove it.",
    deprecated: true,
    deprecationNote: "Never implemented; remove it during setup migration.",
  },
  "explore": {
    label: "Explore",
    group: "plan-explore",
    control: "object",
    description: "Templates and target state of the explore phase.",
    consequences: "Changes how an explored idea is broken into work items.",
    workflow: ["Explore"],
  },
  "explore.templates": {
    label: "Explore templates",
    group: "plan-explore",
    control: "object",
    description: "Templates of the container and of each item explore creates.",
    consequences: "Changes the sections required for explored containers and drafts.",
    workflow: ["Explore"],
  },
  "explore.templates.container": {
    label: "Explore container template",
    group: "plan-explore",
    control: "text",
    description: "Built-in name or path under .dev-rover/ for the item that holds the others.",
    consequences: "Changes the sections written for explore containers.",
    examples: ["builtin:initiative"],
    workflow: ["Explore"],
  },
  "explore.templates.item": {
    label: "Explore item template",
    group: "plan-explore",
    control: "text",
    description: "Built-in name or path under .dev-rover/ for work items sketched by explore.",
    consequences: "Changes the sections written for explore drafts.",
    examples: ["builtin:draft"],
    workflow: ["Explore", "Plan"],
  },
  "explore.target_state": {
    label: "Explore target state",
    group: "plan-explore",
    control: "select",
    description: "Logical state explore leaves its work items in; must be one of plan.entry_states.",
    consequences: "A value outside plan.entry_states makes plan refuse every explored work item.",
    workflow: ["Explore", "Plan"],
  },
  plan: {
    label: "Plan",
    group: "plan-explore",
    control: "object",
    description: "Templates and states of the plan phase.",
    consequences: "Changes how work item types map to templates and which states plan accepts.",
    workflow: ["Plan"],
  },
  "plan.templates": {
    label: "Plan templates",
    group: "plan-explore",
    control: "map",
    description: "Work item type to template; * is the default for types without their own entry.",
    consequences: "Changes the sections plan writes for matching work item types; a * entry is required.",
    examples: ["{\"*\": \"builtin:work-item\"}"],
    collection: { kind: "map", dynamic: true },
    workflow: ["Plan"],
  },
  "plan.entry_states": {
    label: "Plan entry states",
    group: "plan-explore",
    control: "multi-select",
    description: "Logical states plan accepts a work item in.",
    consequences: "Plan refuses work items outside these states.",
    workflow: ["Plan"],
  },
  "plan.target_state": {
    label: "Plan target state",
    group: "plan-explore",
    control: "select",
    description: "Logical state a planned item is left in; must be one of tracker.entry_states.",
    consequences: "A value outside tracker.entry_states makes run refuse every planned work item.",
    workflow: ["Plan", "Run"],
  },
  run: {
    label: "Run and review",
    group: "run",
    control: "object",
    description: "Gates, attempts, parallelism and local check rules of a run.",
    consequences: "Changes how a run pauses, retries, verifies and merges.",
    workflow: ["Develop", "Checks", "Review", "Merge"],
  },
  "run.human_review_point": {
    label: "Human review point",
    group: "run",
    control: "select",
    description: "Where dev-rover pauses for a human before changing the target branch or pushing.",
    consequences: "Controls the merge or push gate a run waits for.",
    workflow: ["Merge", "Approval"],
  },
  "run.legs": {
    label: "Multi-leg approval",
    group: "run",
    control: "select",
    description: "Whether a multi-leg route waits for a human at every leg or only the first.",
    consequences: "halt pauses each leg; nonstop lets the first approval cover the route.",
    workflow: ["Approval", "Merge"],
  },
  "run.review_gate": {
    label: "Automated review gate",
    group: "run",
    control: "select",
    description: "Which reviewer findings block merging: must-fix, all or none.",
    consequences: "Controls whether a run fixes findings or stops before merging.",
    workflow: ["Review", "Merge"],
  },
  "run.reviewers": {
    label: "Independent reviewers",
    group: "run",
    control: "multi-select",
    description: "Which separate reviewer roles inspect each change: code, security and test.",
    consequences: "Adds or removes review roles and their findings before merging.",
    workflow: ["Review"],
  },
  "run.max_dev_turns": {
    label: "Max development turns",
    group: "run",
    control: "number",
    description: "Maximum development turns, including review-driven rework, before the run stops.",
    consequences: "Higher values allow more fix attempts; the run stops at this limit for a human to investigate.",
    workflow: ["Develop", "Review"],
  },
  "run.turn_idle_timeout": {
    label: "Stalled turn timeout",
    group: "run",
    control: "duration",
    description: "A worker turn that produces nothing for this long is stopped as stalled.",
    consequences: "Shorter values stop idle sessions sooner; running commands still count as work.",
    examples: ["15m"],
  },
  "run.turn_ceiling": {
    label: "Turn ceiling",
    group: "run",
    control: "duration",
    description: "Hard limit on one worker turn even while it is working.",
    consequences: "Stops a turn that never ends; keep it well above a normal turn.",
    examples: ["6h"],
  },
  "run.max_check_fixes": {
    label: "Max check fixes",
    group: "run",
    control: "number",
    description: "Check-fixer attempts on red local checks before the run stops.",
    consequences: "Higher values allow more automated repair attempts.",
    workflow: ["Checks"],
  },
  "run.check_timeout": {
    label: "Default check timeout",
    group: "run",
    control: "duration",
    description: "The ceiling of every local check that declares none.",
    consequences: "Kills a check that runs longer than this ceiling; a check's own timeout wins.",
    examples: ["30m"],
    workflow: ["Checks"],
  },
  "run.local_checks": {
    label: "Local checks",
    group: "run",
    control: "select",
    description: "Whether local checks run before pushing and after merging.",
    consequences: "off makes CI, when configured, the only verification.",
    workflow: ["Checks", "Merge"],
  },
  "run.parallel": {
    label: "Parallel work",
    group: "run",
    control: "object",
    description: "How many work items, legs and repositories run at the same time.",
    consequences: "Higher values overlap independent work but use more sessions and machine resources.",
    workflow: ["Run"],
  },
  "run.parallel.work_items": {
    label: "Parallel work items",
    group: "run",
    control: "number",
    description: "Work items of a container developed together following their blocks.",
    consequences: "Higher values develop more independent children at once.",
  },
  "run.parallel.legs": {
    label: "Parallel legs",
    group: "run",
    control: "number",
    description: "Legs of a route developed together when they do not depend on each other.",
    consequences: "Higher values overlap independent route legs.",
  },
  "run.parallel.repos": {
    label: "Parallel repositories",
    group: "run",
    control: "number",
    description: "Repositories of one leg developed by separate dev sessions.",
    consequences: "Higher values develop repositories in parallel and review them together.",
  },
  "run.ci": {
    label: "Run CI behaviour",
    group: "run",
    control: "object",
    description: "When and how a run waits for remote CI after a push.",
    consequences: "Changes which CI builds are watched and what happens when the target branch turns red.",
    conditional: whenCiEnabled,
    workflow: ["CI", "Merge"],
  },
  "run.ci.run_on": {
    label: "CI targets",
    group: "run",
    control: "multi-select",
    description: "Which branches a run watches for green CI: branch and/or main.",
    consequences: "Selects whether CI blocks before merge, after merge, or both.",
    conditional: whenCiEnabled,
    workflow: ["CI"],
  },
  "run.ci.on_red_main": {
    label: "When CI fails on main",
    group: "run",
    control: "select",
    description: "What dev-rover does when the target branch build turns red.",
    consequences: "fix-forward attempts a repair, revert reverts, stop leaves the diagnosis to a human.",
    conditional: whenCiEnabled,
    workflow: ["CI", "Merge"],
  },
  "run.ci.max_fix_turns": {
    label: "Max CI fix turns",
    group: "run",
    control: "number",
    description: "Maximum fix attempts for a red target-branch build.",
    consequences: "Higher values allow more automated CI repairs.",
    conditional: whenCiEnabled,
    workflow: ["CI"],
  },
  "run.ci.queue_timeout": {
    label: "CI queue timeout",
    group: "run",
    control: "duration",
    description: "How long to wait for a remote build of the pushed commit to appear.",
    consequences: "Stops waiting for a build that never starts.",
    examples: ["10m"],
    conditional: whenCiEnabled,
    workflow: ["CI"],
  },
  "run.ci.run_timeout": {
    label: "CI run timeout",
    group: "run",
    control: "duration",
    description: "How long to wait for a discovered remote build to finish.",
    consequences: "Stops waiting for a build that never completes.",
    examples: ["60m"],
    conditional: whenCiEnabled,
    workflow: ["CI"],
  },
  ci: {
    label: "Continuous integration",
    group: "ci",
    control: "object",
    description: "Whether dev-rover waits for a remote CI service after a push.",
    consequences: "Enables or disables remote CI monitoring and its options.",
    workflow: ["CI"],
  },
  "ci.adapter": {
    label: "CI adapter",
    group: "ci",
    control: "text",
    description: "The remote CI adapter: none, github-actions, jenkins or a custom preset.",
    consequences: "Selects which CI service is watched; none keeps only local checks.",
    examples: ["none", "github-actions", "jenkins"],
    workflow: ["CI"],
  },
  "ci.options": {
    label: "CI options",
    group: "ci",
    control: "map",
    description: "Adapter-specific CI settings, such as the MCP server and pipelines.",
    consequences: "Changes how the configured CI adapter finds builds.",
    collection: { kind: "map", dynamic: true },
    workflow: ["CI"],
  },
  release: {
    label: "Release",
    group: "release",
    control: "object",
    description: "Publishes repositories of a leg marked [release] for later legs.",
    consequences: "Enables or disables publication of release-marked legs and its options.",
    workflow: ["Release"],
  },
  "release.adapter": {
    label: "Release adapter",
    group: "release",
    control: "text",
    description: "The release adapter: none, command, skill or a custom preset.",
    consequences: "Selects how [release] legs publish; none disables publication.",
    examples: ["none", "command", "skill"],
    workflow: ["Release"],
  },
  "release.options": {
    label: "Release options",
    group: "release",
    control: "map",
    description: "Adapter-specific release settings, such as the publish command or skill name.",
    consequences: "Changes what the configured release adapter runs.",
    collection: { kind: "map", dynamic: true },
    workflow: ["Release"],
  },
  "release.params": {
    label: "Release parameters",
    group: "release",
    control: "map",
    description: "Parameters handed to the release adapter as they are, such as kind: snapshot or release.",
    consequences: "Changes the release inputs the adapter receives; --release.<name> can override them for one run.",
    collection: { kind: "map", dynamic: true },
    workflow: ["Release"],
  },
  forge: {
    label: "Pull-request forge",
    group: "forge",
    control: "object",
    description: "The forge that opens and tracks pull requests. Dev-rover does not merge them.",
    consequences: "Enables or disables pull requests and their forge settings.",
    workflow: ["Merge", "Review"],
  },
  "forge.adapter": {
    label: "Forge adapter",
    group: "forge",
    control: "text",
    description: "The pull-request forge: none, github, gitlab, atlassian-bitbucket, bitbucket-community or a preset.",
    consequences: "Selects which forge operates pull requests; none disables them.",
    examples: ["none", "github"],
    workflow: ["Merge"],
  },
  "forge.options": {
    label: "Forge options",
    group: "forge",
    control: "map",
    description: "Adapter-specific forge settings, such as the MCP server and operation map.",
    consequences: "Changes how the configured forge reads, reviews and comments on pull requests.",
    collection: { kind: "map", dynamic: true },
    workflow: ["Merge", "Review"],
  },
  checks: {
    label: "Checks",
    group: "checks",
    control: "list",
    description: "Repository checks run locally before merging; derived from build files or set in repo.jsonc.",
    consequences: "Changes the commands that verify each change and can block merging.",
    examples: ["[{ \"id\": \"test\", \"run\": \"npm test\" }]"],
    workflow: ["Checks"],
  },
  "checks[].id": {
    label: "Check id",
    group: "checks",
    control: "text",
    description: "Short lowercase identifier of the check.",
    consequences: "Names the check in logs, sources and limit errors.",
    workflow: ["Checks"],
  },
  "checks[].run": {
    label: "Check command",
    group: "checks",
    control: "text",
    description: "Shell command run for the check.",
    consequences: "Runs this command during local verification and its timeout ceiling.",
    workflow: ["Checks"],
  },
  "checks[].targeted": {
    label: "Targeted command",
    group: "checks",
    control: "text",
    description: "Optional faster command run for a targeted verification.",
    consequences: "Changes the command used when only part of the change needs checking.",
    workflow: ["Checks"],
  },
  "checks[].when": {
    label: "When to run",
    group: "checks",
    control: "select",
    description: "Whether the check runs always or only before merge.",
    consequences: "before-merge skips the check until the merge gate.",
    workflow: ["Checks", "Merge"],
  },
  "checks[].blocking": {
    label: "Blocking",
    group: "checks",
    control: "boolean",
    description: "Whether a failing check blocks the run.",
    consequences: "A non-blocking failing check is reported without stopping the merge.",
    workflow: ["Checks", "Merge"],
  },
  "checks[].timeout": {
    label: "Check timeout",
    group: "checks",
    control: "duration",
    description: "Ceiling for this check alone, as a positive duration; the command is killed after it.",
    consequences: "Overrides run.check_timeout for this check; a value above a project limit is refused.",
    examples: ["45m"],
    workflow: ["Checks"],
  },
  worktree: {
    label: "Worktree hook",
    group: "worktree",
    control: "object",
    description: "Repository-only: a hook that prepares and cleans up the repository's task worktrees.",
    consequences: "Runs the repository hook before and after dev, check-fixer and ci-fixer sessions.",
  },
  "worktree.run": {
    label: "Hook command",
    group: "worktree",
    control: "text",
    description: "Shell command run in the worktree with the hook context as JSON on stdin.",
    consequences: "Runs when a task worktree is prepared or cleaned up; failing blocks the session.",
  },
  "worktree.watch": {
    label: "Hook watch globs",
    group: "worktree",
    control: "list",
    description: "Repository-relative globs whose content changes re-trigger prepare; empty or absent never re-triggers.",
    consequences: "Changes when the prepare hook runs again after files change.",
  },
  "worktree.timeout": {
    label: "Hook timeout",
    group: "worktree",
    control: "duration",
    description: "Positive duration after which the hook process tree is killed; default 30m.",
    consequences: "Bounds how long the worktree hook may run before it counts as failed.",
    examples: ["30m"],
  },
  directions_group: {
    label: "Directions group",
    group: "repos",
    control: "text",
    description: "Repository-only: optional directions group the repository belongs to.",
    consequences: "Links this repository to .dev-rover/directions/groups/<group>.md.",
  },
  drive_mode: {
    label: "Drive modes",
    group: "models",
    control: "object",
    description: "The default drive mode and the model each layer is worth.",
    consequences: "Sets the highest model tier a run may use; manual skips routing.",
    workflow: ["Develop", "Review"],
  },
  "drive_mode.default": {
    label: "Default drive mode",
    group: "models",
    control: "select",
    description: "Drive mode of a run that does not choose one with --drive-mode.",
    consequences: "manual uses the session model; eco, cruise and expedition bound the model tiers a router may pick.",
    examples: ["eco"],
    workflow: ["Develop", "Review"],
  },
  "drive_mode.eco": {
    label: "Eco model",
    group: "models",
    control: "text",
    description: "The model of the eco layer: provider/model with optional #effort.",
    consequences: "The cheapest tier a run may use; the router picks among mapped layers up to the drive mode.",
    examples: ["github-copilot/claude-haiku-4.5#low"],
    conditional: whenNotManual,
    workflow: ["Develop", "Review"],
  },
  "drive_mode.cruise": {
    label: "Cruise model",
    group: "models",
    control: "text",
    description: "The model of the cruise layer: provider/model with optional #effort.",
    consequences: "The middle tier a run may use when allowed by the drive mode.",
    examples: ["github-copilot/claude-sonnet-4.5#medium"],
    conditional: whenNotManual,
    workflow: ["Develop", "Review"],
  },
  "drive_mode.expedition": {
    label: "Expedition model",
    group: "models",
    control: "text",
    description: "The model of the expedition layer: provider/model with optional #effort.",
    consequences: "The highest tier a run may use when allowed by the drive mode.",
    examples: ["github-copilot/claude-opus-4.5#high"],
    conditional: whenNotManual,
    workflow: ["Develop", "Review"],
  },
  escalation: {
    label: "Escalation",
    group: "models",
    control: "object",
    description: "After failed turns a role climbs one layer at a time, never above the run's drive mode.",
    consequences: "Changes whether and how quickly a struggling role gets a stronger model.",
    workflow: ["Develop", "Review"],
  },
  "escalation.enabled": {
    label: "Escalation enabled",
    group: "models",
    control: "boolean",
    description: "Whether a role climbs to a stronger layer after failed turns.",
    consequences: "False keeps every role on the router's first choice for the whole run.",
    workflow: ["Develop", "Review"],
  },
  "escalation.after_failed_turns": {
    label: "Failed turns before escalation",
    group: "models",
    control: "number",
    description: "How many failed turns trigger one layer climb.",
    consequences: "Lower values escalate sooner.",
    workflow: ["Develop", "Review"],
  },
  router: {
    label: "Router",
    group: "models",
    control: "object",
    description: "The classifier that picks the model of each assignment when the drive mode is not manual.",
    consequences: "Changes which model handles each coding or review assignment.",
    workflow: ["Develop", "Review"],
  },
  "router.model": {
    label: "Router model",
    group: "models",
    control: "text",
    description: "The classifier's model: provider/model, inherit or absent for the lowest mapped layer.",
    consequences: "Changes which model chooses the tier of each assignment.",
    examples: ["inherit"],
    conditional: whenNotManual,
    workflow: ["Develop", "Review"],
  },
  limits: {
    label: "Team limits",
    group: "limits",
    control: "map",
    description: "Project-only: allowed values for run and other keys, by dotted path, as allowlists or duration/number bounds.",
    consequences: "A value outside its limit is refused, never clamped, regardless of which layer set it.",
    collection: { kind: "map", dynamic: true },
    workflow: ["Run", "Merge"],
  },
  adapters: {
    label: "Adapter locations",
    group: "adapters",
    control: "list",
    description: "Extra adapter or preset locations: relative directories or npm packages.",
    consequences: "Lets dev-rover resolve adapters defined in those directories or packages.",
  },
}

export interface AdapterFieldMetadata extends PresentationMetadata {
  key: string
  defaultValue?: unknown
}

/** Known adapter options from the shared adapter/preset metadata, keyed by `${port}:${adapter}`. */
export const ADAPTER_FIELDS: Record<string, readonly AdapterFieldMetadata[]> = {
  "tracker:local-md": [
    { key: "dir", label: "Markdown directory", group: "tracker", control: "text", description: "Dev-rover reads and writes one Markdown file per task here; a relative path starts at the project root.", consequences: "Changes where local Markdown work items are stored.", examples: ["docs/work-items"], defaultValue: "tasks" },
    { key: "prefix", label: "Work item ID prefix", group: "tracker", control: "text", description: "The prefix makes IDs recognizable in commands and Git branches.", consequences: "Changes the prefix of IDs created by capture and explore.", examples: ["APP"], defaultValue: "DR" },
    { key: "initial_status", label: "Initial status", group: "tracker", control: "text", description: "Status a newly created Markdown task gets.", consequences: "Changes the initial status of new work items.", examples: ["new"], defaultValue: "new" },
  ],
  "tracker:jira": [
    { key: "server", label: "Atlassian MCP server", group: "tracker", control: "text", description: "The OpenCode connection used to talk to Jira.", consequences: "Changes which MCP server dev-rover calls for Jira.", defaultValue: "atlassian-jira" },
    { key: "cloudId", label: "Jira site", group: "tracker", control: "text", description: "Jira Cloud site hostname, URL or cloud ID.", consequences: "Points tracker operations at this Jira site.", examples: ["acme.atlassian.net"] },
    { key: "project", label: "Jira project key", group: "tracker", control: "text", description: "Project where explore creates issues.", consequences: "Changes the Jira project new work items are created in.", examples: ["APP"] },
    { key: "issue_type", label: "New Jira issue type", group: "tracker", control: "text", description: "Jira issue type used when none is provided.", consequences: "Changes the type of work items dev-rover creates.", defaultValue: "Story" },
    { key: "description_format", label: "Description format", group: "tracker", control: "select", allowedValues: ["markdown", "html"], description: "Format of work item descriptions: markdown or html.", consequences: "html preserves Jira panels, task lists and other rich content.", defaultValue: "markdown" },
    { key: "board", label: "Default Scrum board", group: "tracker", control: "text", description: "Optional default board name or numeric ID for sprint placement.", consequences: "Applies when a capture answer or creation input names no board." },
  ],
  "tracker:github-issues": [
    { key: "server", label: "GitHub MCP server", group: "tracker", control: "text", description: "OpenCode connection for GitHub Issues with issue_dependencies enabled.", consequences: "Changes which MCP server dev-rover calls for issues.", defaultValue: "github" },
    { key: "owner", label: "GitHub owner", group: "tracker", control: "text", description: "The owner part of the repository whose issues are read.", consequences: "Points issue operations at this owner's repository." },
    { key: "repo", label: "GitHub repository", group: "tracker", control: "text", description: "The repository whose issues dev-rover reads and creates.", consequences: "Changes which repository issues are created in." },
    { key: "milestones", label: "Milestones", group: "tracker", control: "map", description: "Milestone titles mapped to the numbers issue_write wants.", consequences: "Allows capture answers to place issues into these milestones." },
    { key: "state_labels", label: "State labels", group: "tracker", control: "map", description: "Logical state to GitHub label name.", consequences: "Changes which labels represent each workflow state." },
    { key: "capture", label: "Capture fields", group: "tracker", control: "json", description: "Placement questions asked before creating an issue.", consequences: "Changes the form fields a capture answer may fill." },
  ],
  "tracker:mcp": [
    { key: "server", label: "MCP server", group: "tracker", control: "text", description: "OpenCode MCP connection used by this tracker adapter.", consequences: "Points tracker operations at this server." },
    { key: "operations", label: "Operations", group: "tracker", control: "json", description: "Maps tracker operations to MCP tools, arguments and result projections.", consequences: "Changes every tracker call this adapter makes." },
  ],
  "tracker:command": [
    { key: "operations", label: "Operations", group: "tracker", control: "json", description: "Maps tracker operations to shell commands and templates.", consequences: "Changes every tracker call this adapter makes." },
  ],
  "forge:github": [
    { key: "operations", label: "Operations", group: "forge", control: "json", description: "Maps pull-request actions to GitHub CLI or forge operations.", consequences: "Changes every pull-request operation this forge performs." },
    { key: "server", label: "MCP server", group: "forge", control: "text", description: "OpenCode MCP connection used by the forge.", consequences: "Points forge operations at this server." },
  ],
  "forge:atlassian-bitbucket": [
    { key: "server", label: "Atlassian MCP server", group: "forge", control: "text", description: "OpenCode MCP connection for Bitbucket Cloud.", consequences: "Points forge operations at this server." },
    { key: "site", label: "Bitbucket site", group: "forge", control: "text", description: "Site hostname used to build links and calls.", consequences: "Changes the Bitbucket site targeted." },
    { key: "operations", label: "Operations", group: "forge", control: "json", description: "Maps pull-request actions to MCP tools and arguments.", consequences: "Changes every pull-request operation this forge performs." },
  ],
  "forge:bitbucket-community": [
    { key: "server", label: "MCP server", group: "forge", control: "text", description: "OpenCode MCP connection for the Bitbucket community server.", consequences: "Points forge operations at this server." },
    { key: "operations", label: "Operations", group: "forge", control: "json", description: "Maps pull-request actions to MCP tools and arguments.", consequences: "Changes every pull-request operation this forge performs." },
  ],
  "forge:gitlab": [
    { key: "server", label: "GitLab MCP server", group: "forge", control: "text", description: "OpenCode MCP connection for GitLab.com merge requests.", consequences: "Points forge operations at this server." },
    { key: "operations", label: "Operations", group: "forge", control: "json", description: "Maps pull-request actions to MCP tools and arguments.", consequences: "Changes every merge-request operation this forge performs." },
  ],
  "forge:mcp": [
    { key: "server", label: "MCP server", group: "forge", control: "text", description: "OpenCode MCP connection used by the forge.", consequences: "Points forge operations at this server." },
    { key: "operations", label: "Operations", group: "forge", control: "json", description: "Maps pull-request actions to MCP tools and arguments.", consequences: "Changes every pull-request operation this forge performs." },
  ],
  "ci:github-actions": [
    { key: "server", label: "GitHub MCP server", group: "ci", control: "text", description: "OpenCode connection for GitHub Actions.", consequences: "Changes which MCP server dev-rover calls for workflow runs.", defaultValue: "github" },
    { key: "pipelines", label: "Workflows to wait for", group: "ci", control: "text", description: "triggered waits for every workflow run the push starts, or a list of workflow files.", consequences: "Changes which workflow runs must be green; every one listed must pass.", defaultValue: "triggered" },
    { key: "poll", label: "Poll interval", group: "ci", control: "number", description: "Seconds between two looks at workflow runs.", consequences: "Lower values notice results sooner and call the server more often.", defaultValue: 30 },
    { key: "operations", label: "Operations", group: "ci", control: "json", description: "Maps CI operations to MCP tools and arguments.", consequences: "Changes how builds, status and logs are read." },
  ],
  "ci:jenkins": [
    { key: "server", label: "Jenkins MCP server", group: "ci", control: "text", description: "OpenCode connection for Jenkins.", consequences: "Changes which MCP server dev-rover calls for builds.", defaultValue: "jenkins" },
    { key: "pipelines", label: "Jenkins jobs", group: "ci", control: "list", description: "Multibranch jobs or rules with {repo} and {owner} placeholders.", consequences: "Changes which jobs must be green for each repository." },
    { key: "search_if_no_match", label: "Search jobs off the rule", group: "ci", control: "boolean", description: "Look for the multibranch job building the repository origin when the rule does not match.", consequences: "True can offer a job outside the configured rule.", defaultValue: false },
    { key: "poll", label: "Poll interval", group: "ci", control: "number", description: "Seconds between two looks at builds.", consequences: "Lower values notice results sooner and call the server more often.", defaultValue: 60 },
    { key: "operations", label: "Operations", group: "ci", control: "json", description: "Maps CI operations to MCP tools and arguments.", consequences: "Changes how builds, status and logs are read." },
  ],
  "ci:mcp": [
    { key: "server", label: "MCP server", group: "ci", control: "text", description: "OpenCode MCP connection used by the CI adapter.", consequences: "Points CI operations at this server." },
    { key: "operations", label: "Operations", group: "ci", control: "json", description: "Maps CI operations to MCP tools and arguments.", consequences: "Changes how builds, status and logs are read." },
  ],
  "ci:command": [
    { key: "operations", label: "Operations", group: "ci", control: "json", description: "Maps CI operations to shell commands.", consequences: "Changes how builds, status and logs are read." },
  ],
  "release:command": [
    { key: "publish", label: "Publish command", group: "release", control: "text", description: "Command run to publish an approved release; reports JSON to dev-rover.", consequences: "Runs this command when a [release] leg publishes.", examples: ["npm run release:publish"] },
    { key: "check", label: "Release check command", group: "release", control: "text", description: "Optional preflight command that verifies the release can proceed.", consequences: "Runs before publishing; exit code 0 means it can proceed." },
    { key: "preview", label: "Release preview command", group: "release", control: "text", description: "Optional command that prints what would be published.", consequences: "Shows the preview before approval; it should not publish anything." },
  ],
  "release:skill": [
    { key: "skill", label: "Release skill", group: "release", control: "text", description: "Name of the installed OpenCode skill that publishes a release.", consequences: "Runs this skill when a [release] leg publishes." },
  ],
  "release:mcp": [
    { key: "server", label: "MCP server", group: "release", control: "text", description: "OpenCode MCP connection used by the release adapter.", consequences: "Points release operations at this server." },
  ],
  "release:script": [
    { key: "module", label: "Adapter module", group: "release", control: "text", description: "Path or package exporting the release adapter implementation.", consequences: "Loads this module to publish [release] legs." },
  ],
}

const schemaTypes = new Map<string, unknown>()
const schemaRequired = new Map<string, boolean>()

interface SchemaNode {
  $ref?: string
  type?: string | string[]
  enum?: unknown[]
  items?: SchemaNode
  properties?: Record<string, SchemaNode>
  additionalProperties?: boolean | SchemaNode
  required?: string[]
  minimum?: number
  maximum?: number
  minLength?: number
  maxLength?: number
  pattern?: string
  uniqueItems?: boolean
  default?: unknown
  oneOf?: SchemaNode[]
  anyOf?: SchemaNode[]
  description?: string
}

const configDoc = configSchema as unknown as SchemaNode & { definitions?: Record<string, SchemaNode> }
const repoDoc = repoSchema as unknown as SchemaNode

function resolveRef(node: SchemaNode, doc: SchemaNode & { definitions?: Record<string, SchemaNode> }): SchemaNode {
  let current = node
  let currentDoc = doc
  for (let guard = 0; guard < 20 && current.$ref; guard++) {
    const ref = current.$ref
    const [file, pointer] = ref.includes("#") ? ref.split("#", 2) : ["", ref]
    const targetDoc = file === "config.schema.json" ? configDoc : currentDoc
    const segments = (pointer ?? "").split("/").filter(Boolean).map((part) => part.replaceAll("~1", "/").replaceAll("~0", "~"))
    let resolved: unknown = targetDoc
    for (const segment of segments) resolved = isPlainObject(resolved) ? resolved[segment] : undefined
    if (!isPlainObject(resolved)) return current
    current = resolved as SchemaNode
    currentDoc = targetDoc
  }
  return current
}

function traverse(node: SchemaNode, doc: SchemaNode & { definitions?: Record<string, SchemaNode> }, prefix: string): void {
  const resolved = resolveRef(node, doc)
  for (const [key, child] of Object.entries(resolved.properties ?? {})) {
    if (key === "$schema") continue
    const at = prefix ? `${prefix}.${key}` : key
    const childResolved = resolveRef(child, doc)
    schemaTypes.set(at, childResolved)
    schemaRequired.set(at, (resolved.required ?? []).includes(key))
    traverse(childResolved, doc, at)
    if (childResolved.items) {
      const itemResolved = resolveRef(childResolved.items, doc)
      const itemPrefix = `${at}[]`
      for (const [itemKey, itemChild] of Object.entries(itemResolved.properties ?? {})) {
        const itemAt = `${itemPrefix}.${itemKey}`
        const itemChildResolved = resolveRef(itemChild, doc)
        schemaTypes.set(itemAt, itemChildResolved)
        schemaRequired.set(itemAt, (itemResolved.required ?? []).includes(itemKey))
        traverse(itemChildResolved, doc, itemAt)
      }
    }
  }
}

traverse(configDoc, configDoc, "")
traverse(repoDoc, configDoc, "")

/** Every static property path in both schemas, including array item properties (`checks[].run`). */
export function staticSchemaPaths(): string[] {
  return [...schemaTypes.keys()].sort((left, right) => left.localeCompare(right))
}

export function schemaNode(path: string): SchemaNode | undefined {
  return schemaTypes.get(path) as SchemaNode | undefined
}

export function schemaRequiredAt(path: string): boolean {
  return schemaRequired.get(path) === true
}

export interface ConfigConstraints {
  required?: boolean
  min?: number
  max?: number
  minLength?: number
  maxLength?: number
  pattern?: string
  allowedValues?: unknown[]
  uniqueItems?: boolean
  itemType?: string
  valueType?: string
}

export interface CatalogProperty {
  path: string
  metadata: PresentationMetadata
  schema?: SchemaNode
  type: string
  constraints: ConfigConstraints
  defaultValue: unknown
  hasDefault: boolean
}

function resolveNode(node: SchemaNode, doc: SchemaNode & { definitions?: Record<string, SchemaNode> }): SchemaNode {
  return resolveRef(node, doc)
}

function typeOf(node: SchemaNode | undefined, doc: SchemaNode & { definitions?: Record<string, SchemaNode> } = configDoc): string {
  if (!node) return "any"
  const resolved = resolveNode(node, doc)
  if (resolved.enum) return "enum"
  const type = Array.isArray(resolved.type) ? resolved.type.join(" | ") : resolved.type
  if (type === "array") {
    const item = resolved.items ? resolveNode(resolved.items, doc) : undefined
    if (item) return `array<${typeOf(item, doc)}>`
    return "array"
  }
  if (type) return type
  if (resolved.properties || resolved.additionalProperties) return "object"
  if (resolved.oneOf) return "union"
  if (resolved.anyOf) return "union"
  if (resolved.items) return `array<${typeOf(resolved.items, doc)}>`
  return "any"
}

function constraintsOf(node: SchemaNode | undefined, path: string): ConfigConstraints {
  if (!node) return {}
  const resolved = resolveNode(node, configDoc)
  const constraints: ConfigConstraints = {}
  if (schemaRequiredAt(path)) constraints.required = true
  if (resolved.minimum !== undefined) constraints.min = resolved.minimum
  if (resolved.maximum !== undefined) constraints.max = resolved.maximum
  if (resolved.minLength !== undefined) constraints.minLength = resolved.minLength
  if (resolved.maxLength !== undefined) constraints.maxLength = resolved.maxLength
  if (resolved.pattern !== undefined) constraints.pattern = resolved.pattern
  if (resolved.uniqueItems) constraints.uniqueItems = true
  if (resolved.enum) constraints.allowedValues = [...resolved.enum]
  if (Array.isArray(resolved.type) && resolved.type.includes("null")) constraints.valueType = "nullable"
  if (resolved.type === "array" && resolved.items) {
    const item = resolveNode(resolved.items, configDoc)
    constraints.itemType = typeOf(item)
    if (item.enum) constraints.allowedValues = [...item.enum]
  }
  return constraints
}

function defaultAt(path: string): unknown {
  if (path.includes("[]")) return undefined
  let current: unknown = defaults()
  for (const key of path.split(".")) {
    if (!isPlainObject(current)) return undefined
    current = current[key]
  }
  return current
}

/** Builds one catalog entry for a static schema property; the schema supplies type and constraints. */
export function catalogEntry(path: string): CatalogProperty | undefined {
  const metadata = PRESENTATION[path]
  const node = schemaNode(path)
  if (!metadata || !node) return undefined
  const defaultValue = defaultAt(path) ?? (node.default !== undefined ? structuredClone(node.default) : undefined)
  return {
    path,
    metadata,
    schema: node,
    type: typeOf(node),
    constraints: constraintsOf(node, path),
    defaultValue,
    hasDefault: defaultValue !== undefined,
  }
}

/** All static catalog properties in schema order (containers, leaves and array item definitions). */
export function staticCatalogPaths(): string[] {
  return staticSchemaPaths().filter((path) => !path.includes("[]"))
}

/** Presentation metadata for a known adapter option, if the catalog describes it. */
export function adapterOptionMetadata(port: string, adapter: string, key: string): AdapterFieldMetadata | undefined {
  return ADAPTER_FIELDS[`${port}:${adapter}`]?.find((field) => field.key === key)
}

/** Known adapter option fields, in catalog order, for a port and adapter. */
export function adapterOptionFields(port: string, adapter: string): readonly AdapterFieldMetadata[] {
  return ADAPTER_FIELDS[`${port}:${adapter}`] ?? []
}
