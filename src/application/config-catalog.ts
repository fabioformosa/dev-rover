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
  /** Changing this property can change commands, hooks or adapters that dev-rover runs. */
  commandInfluencing?: boolean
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

type CatalogExtra = Pick<
  PresentationMetadata,
  "allowedValues" | "examples" | "deprecated" | "deprecationNote" | "workflow" | "conditional" | "collection" | "commandInfluencing"
>

type Payload = Omit<PresentationMetadata, "group">
type EntryBuilder = (label: string, description: string, consequences: string, extra?: CatalogExtra) => Payload

function entry(control: ConfigControl): EntryBuilder {
  return (label, description, consequences, extra = {}) => ({ label, control, description, consequences, ...extra })
}

const textMeta = entry("text")
const numberMeta = entry("number")
const booleanMeta = entry("boolean")
const selectMeta = entry("select")
const multiSelectMeta = entry("multi-select")
const listMeta = entry("list")
const mapMeta = entry("map")
const objectMeta = entry("object")
const durationMeta = entry("duration")
const jsonMeta = entry("json")

const GROUP_EXCEPTIONS: Record<string, string> = {
  chat: "chat-pr",
  pr: "chat-pr",
  explore: "plan-explore",
  plan: "plan-explore",
  drive_mode: "models",
  escalation: "models",
  router: "models",
  directions_group: "repos",
}

function groupFor(path: string): string {
  const root = path.split(".")[0] ?? path
  const base = root.split("[")[0] ?? root
  return GROUP_EXCEPTIONS[base] ?? base
}

function attachGroup(rows: Record<string, Payload>): Record<string, PresentationMetadata> {
  const out: Record<string, PresentationMetadata> = {}
  for (const [path, row] of Object.entries(rows)) out[path] = { ...row, group: groupFor(path) }
  return out
}

const PRESENTATION_ROWS: Record<string, Payload> = {
  "tracker": objectMeta("Task tracker", "Where dev-rover reads and updates work items.", "Changes how capture, explore, plan and run read, create and transition work items.", { workflow: ["Capture", "Explore", "Plan", "Run"] }),
  "tracker.adapter": textMeta("Tracker adapter", "The work item backend: local-md, jira, github-issues or a custom preset.", "Selects the adapter that reads, creates and transitions work items; switching adapters drops options, states and finished states of the previous adapter.", { examples: ["local-md", "jira", "github-issues"], workflow: ["Capture", "Explore", "Plan", "Run"], commandInfluencing: true }),
  "tracker.options": mapMeta("Tracker options", "Adapter-specific tracker settings, such as the Markdown folder or the Jira site and project.", "Changes how the configured tracker adapter connects and where it stores work items.", { collection: { kind: "map", dynamic: true }, workflow: ["Capture", "Explore", "Plan", "Run"], commandInfluencing: true }),
  "tracker.states": mapMeta("Tracker states", "Logical dev-rover state to tracker state. null means do not transition, comment only.", "Controls which tracker status each phase moves a work item to; null leaves the tracker status unchanged.", { collection: { kind: "map", dynamic: false }, workflow: ["Explore", "Plan", "Run"] }),
  "tracker.states.draft": textMeta("Draft state", "Tracker state for items that are drafted but not planned; null disables the transition.", "Sets the status explore or plan writes for drafted items; null comments without transitioning."),
  "tracker.states.ready": textMeta("Ready state", "Tracker state for items ready to be implemented; null disables the transition.", "Sets the status plan writes for planned items; null comments without transitioning."),
  "tracker.states.in_progress": textMeta("In progress state", "Tracker state while a run is developing a work item; null disables the transition.", "Sets the status a run writes when work starts; null comments without transitioning."),
  "tracker.states.in_review": textMeta("In review state", "Tracker state while a change is under review; null disables the transition.", "Sets the status a run writes during review; null comments without transitioning."),
  "tracker.states.done": textMeta("Done state", "Tracker state when a run finishes; null disables the transition and relies on finished_states.", "Sets the status a run writes on completion and counts as finished for dependencies; null removes that implicit finished state."),
  "tracker.states.blocked": textMeta("Blocked state", "Tracker state when a work item needs attention; null disables the transition.", "Sets the status a stopped run writes; null comments without transitioning."),
  "tracker.finished_states": listMeta("Finished states", "Tracker state names that count as finished when dev-rover checks dependencies.", "A blocker or container child in one of these states counts as done; states.done is always included.", { examples: ["[\"Accepted\", \"Closed\"]"] }),
  "tracker.entry_states": multiSelectMeta("Entry states", "Logical states a run accepts a work item in.", "A run refuses work items outside these states; plan.target_state must be one of them."),
  "tracker.require_acceptance_criteria": booleanMeta("Require acceptance criteria", "Whether planned items must list acceptance criteria.", "Plan validation refuses a work item without acceptance criteria when true."),
  "tracker.comments": selectMeta("Tracker comments", "How much of a run's progress dev-rover writes back as tracker comments.", "full writes detailed stage comments, summary writes the closing summary, none writes no progress comments."),
  "tracker.language": textMeta("Tracker language", "Language of work item titles, descriptions and tracker content.", "Changes the language dev-rover writes into the tracker; it does not affect chat or pull-request prose.", { examples: ["en", "it"] }),
  "tracker.dev-rover-signature": textMeta("Tracker signature", "Name that signs dev-rover tracker marker comments and headers.", "Shown as **[<signature>] <Marker>** in every tracker comment dev-rover writes.", { examples: ["dev-rover"] }),
  "tracker.hierarchy": objectMeta("Tracker hierarchy", "How container work items are recognised in the tracker.", "Controls which work item types hold children and are never developed directly."),
  "tracker.hierarchy.container_types": listMeta("Container work item types", "Work item types that hold other items and are never developed; the first is what explore creates.", "A work item of these types is treated as a container; changing the first changes the container explore creates.", { examples: ["[\"epic\"]"] }),
  "chat": objectMeta("Chat", "The language of dev-rover's conversational replies.", "Does not change tracker content or pull-request prose."),
  "chat.language": textMeta("Chat language", "Language of conversational replies in plan, explore, bot and commands; auto infers it.", "Changes the language of dev-rover's chat replies only; tracker language and pull-request prose keep their own settings.", { examples: ["auto", "it", "en"] }),
  "pr": objectMeta("Pull-request prose", "What dev-rover writes on someone's pull request.", "Changes the language and signature of dev-rover's pull-request summaries, findings and confirmations."),
  "pr.language": textMeta("Pull-request language", "Language of the sentences dev-rover composes on a pull request: en or it.", "Changes dev-rover's own pull-request prose; reviewer findings keep their own words.", { examples: ["en", "it"] }),
  "pr.dev-rover-signature": textMeta("Pull-request signature", "Name that signs pull-request review, finding and reply headers.", "Shown as **<signature>** · automated review and **<signature>** · on behalf of @<login>.", { examples: ["dev-rover"] }),
  "vcs": objectMeta("Version control", "Branch naming, commit message, merge rules and worktree location.", "Changes how each task branch is created, merged and cleaned up.", { workflow: ["Develop", "Merge"] }),
  "vcs.branch": textMeta("Task branch pattern", "Pattern of the branch created for each task; {id} and {slug} are substituted.", "Changes the branch name created for every task and matched by branch CI.", { examples: ["dev-rover/{id}-{slug}"], workflow: ["Develop", "Merge"] }),
  "vcs.push_branch": booleanMeta("Publish task branch", "Whether the task branch is pushed to origin.", "False is incompatible with branch CI and pull requests.", { workflow: ["Merge", "CI"] }),
  "vcs.commit_message": textMeta("Commit message pattern", "Pattern of commits dev-rover writes; {type}, {id} and {summary} are substituted.", "Changes the message of every commit dev-rover creates.", { examples: ["{type}({id}): {summary}"] }),
  "vcs.merge": objectMeta("Merge", "How finished work reaches the target branch.", "Changes whether dev-rover merges locally or opens a pull request, and how commits are recorded.", { workflow: ["Merge"] }),
  "vcs.merge.mode": selectMeta("Merge mode", "How finished changes reach the target branch: local-merge or pull-request.", "pull-request requires a configured forge and waits for a person to merge; local-push is deprecated.", { workflow: ["Merge"] }),
  "vcs.merge.strategy": selectMeta("Merge strategy", "How Git records a finished task: ff-or-merge, squash or rebase.", "Changes the commit history left on the target branch.", { workflow: ["Merge"] }),
  "vcs.cleanup": multiSelectMeta("Cleanup after merge", "What dev-rover removes after merging: worktree, local-branch and remote-branch.", "Selects which task resources are deleted after a successful merge.", { workflow: ["Merge"] }),
  "vcs.worktrees": textMeta("Worktree directory", "Directory of task worktrees, relative to the project: <worktrees>/<task>/<repository>.", "Changes where separate Git checkouts for each task are created.", { examples: ["../worktrees"] }),
  "vcs.main_branch": textMeta("Main branch", "Repository-only: the branch a task merges into. When unset, origin's HEAD names it.", "Changes the target branch of merges, pushes and main CI for this repository.", { examples: ["main"], workflow: ["Merge", "CI"] }),
  "repos": objectMeta("Repositories", "How dev-rover discovers repositories and maps mentions to them.", "Changes which checkouts are found for this project and how work items name them."),
  "repos.discovery": objectMeta("Repository discovery", "How dev-rover finds repositories on disk; work items name the origin slug, never a path.", "Changes which repositories and nested clones are discovered under the project."),
  "repos.discovery.roots": listMeta("Discovery roots", "Directories searched for repositories, relative to the project.", "Limits or widens where repositories are found.", { examples: ["[\".\"]"] }),
  "repos.discovery.depth": numberMeta("Discovery depth", "Levels below each root searched for repositories.", "Deeper values find more nested clones and cost more directory reads.", { examples: ["8"] }),
  "repos.discovery.skip": listMeta("Skipped directories", "Directory names never searched.", "Prevents discovery from entering these directory names.", { examples: ["[\"node_modules\", \"dist\"]"] }),
  "repos.discovery.exclude": listMeta("Excluded repository globs", "Globs of repository paths, relative to the project, that are not part of the project.", "Hides matching checkouts from discovery and repository selectors."),
  "repos.discovery.descend_into_repos": booleanMeta("Descend into repositories", "Whether discovery looks inside repositories for nested clones.", "False keeps the walk cheap; true can find clones nested inside other clones."),
  "repos.discovery.aliases": mapMeta("Repository aliases", "Mention to repository name, for prose that cannot match a name.", "Lets work items refer to a repository by an alias in addition to its name and origin slug.", { examples: ["{\"the portal\": \"web-portal-ui\"}"], collection: { kind: "map", dynamic: true } }),
  "repos.catalog": mapMeta("Repository catalog (deprecated)", "Deprecated: ignored. Repository paths come from discovery.", "No effect on current versions; remove it and let discovery find repositories.", { deprecated: true, deprecationNote: "Ignored since repositories are discovered automatically; remove it during setup migration.", collection: { kind: "map", dynamic: true } }),
  "repos.resolve": listMeta("Repository resolution rules (deprecated)", "Deprecated: ignored, and never implemented.", "No effect on current versions; remove it.", { deprecated: true, deprecationNote: "Never implemented; remove it during setup migration." }),
  "repos.resolve[].from": selectMeta("Resolve from (deprecated)", "Deprecated repository resolution source: field, label or infer.", "No effect on current versions; remove it.", { deprecated: true, deprecationNote: "Never implemented; remove it during setup migration." }),
  "repos.resolve[].field": textMeta("Resolve field (deprecated)", "Deprecated field used by a repository resolution rule.", "No effect on current versions; remove it.", { deprecated: true, deprecationNote: "Never implemented; remove it during setup migration." }),
  "repos.resolve[].prefix": textMeta("Resolve prefix (deprecated)", "Deprecated prefix used by a repository resolution rule.", "No effect on current versions; remove it.", { deprecated: true, deprecationNote: "Never implemented; remove it during setup migration." }),
  "explore": objectMeta("Explore", "Templates and target state of the explore phase.", "Changes how an explored idea is broken into work items.", { workflow: ["Explore"] }),
  "explore.templates": objectMeta("Explore templates", "Templates of the container and of each item explore creates.", "Changes the sections required for explored containers and drafts.", { workflow: ["Explore"] }),
  "explore.templates.container": textMeta("Explore container template", "Built-in name or path under .dev-rover/ for the item that holds the others.", "Changes the sections written for explore containers.", { examples: ["builtin:initiative"], workflow: ["Explore"] }),
  "explore.templates.item": textMeta("Explore item template", "Built-in name or path under .dev-rover/ for work items sketched by explore.", "Changes the sections written for explore drafts.", { examples: ["builtin:draft"], workflow: ["Explore", "Plan"] }),
  "explore.target_state": selectMeta("Explore target state", "Logical state explore leaves its work items in; must be one of plan.entry_states.", "A value outside plan.entry_states makes plan refuse every explored work item.", { workflow: ["Explore", "Plan"] }),
  "plan": objectMeta("Plan", "Templates and states of the plan phase.", "Changes how work item types map to templates and which states plan accepts.", { workflow: ["Plan"] }),
  "plan.templates": mapMeta("Plan templates", "Work item type to template; * is the default for types without their own entry.", "Changes the sections plan writes for matching work item types; a * entry is required.", { examples: ["{\"*\": \"builtin:work-item\"}"], collection: { kind: "map", dynamic: true }, workflow: ["Plan"] }),
  "plan.entry_states": multiSelectMeta("Plan entry states", "Logical states plan accepts a work item in.", "Plan refuses work items outside these states.", { workflow: ["Plan"] }),
  "plan.target_state": selectMeta("Plan target state", "Logical state a planned item is left in; must be one of tracker.entry_states.", "A value outside tracker.entry_states makes run refuse every planned work item.", { workflow: ["Plan", "Run"] }),
  "run": objectMeta("Run and review", "Gates, attempts, parallelism and local check rules of a run.", "Changes how a run pauses, retries, verifies and merges.", { workflow: ["Develop", "Checks", "Review", "Merge"] }),
  "run.human_review_point": selectMeta("Human review point", "Where dev-rover pauses for a human before changing the target branch or pushing.", "Controls the merge or push gate a run waits for.", { workflow: ["Merge", "Approval"] }),
  "run.legs": selectMeta("Multi-leg approval", "Whether a multi-leg route waits for a human at every leg or only the first.", "halt pauses each leg; nonstop lets the first approval cover the route.", { workflow: ["Approval", "Merge"] }),
  "run.review_gate": selectMeta("Automated review gate", "Which reviewer findings block merging: must-fix, all or none.", "Controls whether a run fixes findings or stops before merging.", { workflow: ["Review", "Merge"] }),
  "run.reviewers": multiSelectMeta("Independent reviewers", "Which separate reviewer roles inspect each change: code, security and test.", "Adds or removes review roles and their findings before merging.", { workflow: ["Review"] }),
  "run.max_dev_turns": numberMeta("Max development turns", "Maximum development turns, including review-driven rework, before the run stops.", "Higher values allow more fix attempts; the run stops at this limit for a human to investigate.", { workflow: ["Develop", "Review"] }),
  "run.turn_idle_timeout": durationMeta("Stalled turn timeout", "A worker turn that produces nothing for this long is stopped as stalled.", "Shorter values stop idle sessions sooner; running commands still count as work.", { examples: ["15m"] }),
  "run.turn_ceiling": durationMeta("Turn ceiling", "Hard limit on one worker turn even while it is working.", "Stops a turn that never ends; keep it well above a normal turn.", { examples: ["6h"] }),
  "run.max_check_fixes": numberMeta("Max check fixes", "Check-fixer attempts on red local checks before the run stops.", "Higher values allow more automated repair attempts.", { workflow: ["Checks"] }),
  "run.check_timeout": durationMeta("Default check timeout", "The ceiling of every local check that declares none.", "Kills a check that runs longer than this ceiling; a check's own timeout wins.", { examples: ["30m"], workflow: ["Checks"] }),
  "run.local_checks": selectMeta("Local checks", "Whether local checks run before pushing and after merging.", "off makes CI, when configured, the only verification.", { workflow: ["Checks", "Merge"] }),
  "run.parallel": objectMeta("Parallel work", "How many work items, legs and repositories run at the same time.", "Higher values overlap independent work but use more sessions and machine resources.", { workflow: ["Run"] }),
  "run.parallel.work_items": numberMeta("Parallel work items", "Work items of a container developed together following their blocks.", "Higher values develop more independent children at once."),
  "run.parallel.legs": numberMeta("Parallel legs", "Legs of a route developed together when they do not depend on each other.", "Higher values overlap independent route legs."),
  "run.parallel.repos": numberMeta("Parallel repositories", "Repositories of one leg developed by separate dev sessions.", "Higher values develop repositories in parallel and review them together."),
  "run.ci": objectMeta("Run CI behaviour", "When and how a run waits for remote CI after a push.", "Changes which CI builds are watched and what happens when the target branch turns red.", { conditional: whenCiEnabled, workflow: ["CI", "Merge"] }),
  "run.ci.run_on": multiSelectMeta("CI targets", "Which branches a run watches for green CI: branch and/or main.", "Selects whether CI blocks before merge, after merge, or both.", { conditional: whenCiEnabled, workflow: ["CI"] }),
  "run.ci.on_red_main": selectMeta("When CI fails on main", "What dev-rover does when the target branch build turns red.", "fix-forward attempts a repair, revert reverts, stop leaves the diagnosis to a human.", { conditional: whenCiEnabled, workflow: ["CI", "Merge"] }),
  "run.ci.max_fix_turns": numberMeta("Max CI fix turns", "Maximum fix attempts for a red target-branch build.", "Higher values allow more automated CI repairs.", { conditional: whenCiEnabled, workflow: ["CI"] }),
  "run.ci.queue_timeout": durationMeta("CI queue timeout", "How long to wait for a remote build of the pushed commit to appear.", "Stops waiting for a build that never starts.", { examples: ["10m"], conditional: whenCiEnabled, workflow: ["CI"] }),
  "run.ci.run_timeout": durationMeta("CI run timeout", "How long to wait for a discovered remote build to finish.", "Stops waiting for a build that never completes.", { examples: ["60m"], conditional: whenCiEnabled, workflow: ["CI"] }),
  "ci": objectMeta("Continuous integration", "Whether dev-rover waits for a remote CI service after a push.", "Enables or disables remote CI monitoring and its options.", { workflow: ["CI"] }),
  "ci.adapter": textMeta("CI adapter", "The remote CI adapter: none, github-actions, jenkins or a custom preset.", "Selects which CI service is watched; none keeps only local checks.", { examples: ["none", "github-actions", "jenkins"], workflow: ["CI"], commandInfluencing: true }),
  "ci.options": mapMeta("CI options", "Adapter-specific CI settings, such as the MCP server and pipelines.", "Changes how the configured CI adapter finds builds.", { collection: { kind: "map", dynamic: true }, workflow: ["CI"], commandInfluencing: true }),
  "release": objectMeta("Release", "Publishes repositories of a leg marked [release] for later legs.", "Enables or disables publication of release-marked legs and its options.", { workflow: ["Release"] }),
  "release.adapter": textMeta("Release adapter", "The release adapter: none, command, skill or a custom preset.", "Selects how [release] legs publish; none disables publication.", { examples: ["none", "command", "skill"], workflow: ["Release"], commandInfluencing: true }),
  "release.options": mapMeta("Release options", "Adapter-specific release settings, such as the publish command or skill name.", "Changes what the configured release adapter runs.", { collection: { kind: "map", dynamic: true }, workflow: ["Release"], commandInfluencing: true }),
  "release.params": mapMeta("Release parameters", "Parameters handed to the release adapter as they are, such as kind: snapshot or release.", "Changes the release inputs the adapter receives; --release.<name> can override them for one run.", { collection: { kind: "map", dynamic: true }, workflow: ["Release"], commandInfluencing: true }),
  "forge": objectMeta("Pull-request forge", "The forge that opens and tracks pull requests. Dev-rover does not merge them.", "Enables or disables pull requests and their forge settings.", { workflow: ["Merge", "Review"] }),
  "forge.adapter": textMeta("Forge adapter", "The pull-request forge: none, github, gitlab, atlassian-bitbucket, bitbucket-community or a preset.", "Selects which forge operates pull requests; none disables them.", { examples: ["none", "github"], workflow: ["Merge"], commandInfluencing: true }),
  "forge.options": mapMeta("Forge options", "Adapter-specific forge settings, such as the MCP server and operation map.", "Changes how the configured forge reads, reviews and comments on pull requests.", { collection: { kind: "map", dynamic: true }, workflow: ["Merge", "Review"], commandInfluencing: true }),
  "checks_mode": selectMeta("Checks mode", "Repository-only: replace (default) makes explicit repository checks the complete list; merge keeps per-id merging with derived and hub checks.", "Replace drops derived and hub checks when repo.jsonc declares checks; merge keeps them and applies the repository's checks by id.", { examples: ["replace", "merge"], workflow: ["Checks"], commandInfluencing: true }),
  "checks": listMeta("Checks", "Repository checks run locally before merging; derived from build files or set in repo.jsonc.", "Changes the commands that verify each change and can block merging.", { examples: ["[{ \"id\": \"test\", \"run\": \"npm test\" }]"], workflow: ["Checks"], commandInfluencing: true }),
  "checks[].id": textMeta("Check id", "Short lowercase identifier of the check.", "Names the check in logs, sources and limit errors.", { workflow: ["Checks"] }),
  "checks[].run": textMeta("Check command", "Shell command run for the check.", "Runs this command during local verification and its timeout ceiling.", { workflow: ["Checks"], commandInfluencing: true }),
  "checks[].targeted": textMeta("Targeted command", "Optional faster command run for a targeted verification.", "Changes the command used when only part of the change needs checking.", { workflow: ["Checks"], commandInfluencing: true }),
  "checks[].when": selectMeta("When to run", "Whether the check runs always or only before merge.", "before-merge skips the check until the merge gate.", { workflow: ["Checks", "Merge"] }),
  "checks[].blocking": booleanMeta("Blocking", "Whether a failing check blocks the run.", "A non-blocking failing check is reported without stopping the merge.", { workflow: ["Checks", "Merge"] }),
  "checks[].timeout": durationMeta("Check timeout", "Ceiling for this check alone, as a positive duration; the command is killed after it.", "Overrides run.check_timeout for this check; a value above a project limit is refused.", { examples: ["45m"], workflow: ["Checks"] }),
  "worktree": objectMeta("Worktree hook", "Repository-only: a hook that prepares and cleans up the repository's task worktrees.", "Runs the repository hook before and after dev, check-fixer and ci-fixer sessions.", { commandInfluencing: true }),
  "worktree.run": textMeta("Hook command", "Shell command run in the worktree with the hook context as JSON on stdin.", "Runs when a task worktree is prepared or cleaned up; failing blocks the session.", { commandInfluencing: true }),
  "worktree.watch": listMeta("Hook watch globs", "Repository-relative globs whose content changes re-trigger prepare; empty or absent never re-triggers.", "Changes when the prepare hook runs again after files change.", { commandInfluencing: true }),
  "worktree.timeout": durationMeta("Hook timeout", "Positive duration after which the hook process tree is killed; default 30m.", "Bounds how long the worktree hook may run before it counts as failed.", { examples: ["30m"], commandInfluencing: true }),
  "directions_group": textMeta("Directions group", "Repository-only: optional directions group the repository belongs to.", "Links this repository to .dev-rover/directions/groups/<group>.md."),
  "drive_mode": objectMeta("Drive modes", "The default drive mode and the model each layer is worth.", "Sets the highest model tier a run may use; manual skips routing.", { workflow: ["Develop", "Review"] }),
  "drive_mode.default": selectMeta("Default drive mode", "Drive mode of a run that does not choose one with --drive-mode.", "manual uses the session model; eco, cruise and expedition bound the model tiers a router may pick.", { examples: ["eco"], workflow: ["Develop", "Review"] }),
  "drive_mode.eco": textMeta("Eco model", "The model of the eco layer: provider/model with optional #effort.", "The cheapest tier a run may use; the router picks among mapped layers up to the drive mode.", { examples: ["github-copilot/claude-haiku-4.5#low"], conditional: whenNotManual, workflow: ["Develop", "Review"] }),
  "drive_mode.cruise": textMeta("Cruise model", "The model of the cruise layer: provider/model with optional #effort.", "The middle tier a run may use when allowed by the drive mode.", { examples: ["github-copilot/claude-sonnet-4.5#medium"], conditional: whenNotManual, workflow: ["Develop", "Review"] }),
  "drive_mode.expedition": textMeta("Expedition model", "The model of the expedition layer: provider/model with optional #effort.", "The highest tier a run may use when allowed by the drive mode.", { examples: ["github-copilot/claude-opus-4.5#high"], conditional: whenNotManual, workflow: ["Develop", "Review"] }),
  "escalation": objectMeta("Escalation", "After failed turns a role climbs one layer at a time, never above the run's drive mode.", "Changes whether and how quickly a struggling role gets a stronger model.", { workflow: ["Develop", "Review"] }),
  "escalation.enabled": booleanMeta("Escalation enabled", "Whether a role climbs to a stronger layer after failed turns.", "False keeps every role on the router's first choice for the whole run.", { workflow: ["Develop", "Review"] }),
  "escalation.after_failed_turns": numberMeta("Failed turns before escalation", "How many failed turns trigger one layer climb.", "Lower values escalate sooner.", { workflow: ["Develop", "Review"] }),
  "router": objectMeta("Router", "The classifier that picks the model of each assignment when the drive mode is not manual.", "Changes which model handles each coding or review assignment.", { workflow: ["Develop", "Review"] }),
  "router.model": textMeta("Router model", "The classifier's model: provider/model, inherit or absent for the lowest mapped layer.", "Changes which model chooses the tier of each assignment.", { examples: ["inherit"], conditional: whenNotManual, workflow: ["Develop", "Review"] }),
  "limits": mapMeta("Team limits", "Project-only: allowed values for run and other keys, by dotted path, as allowlists or duration/number bounds.", "A value outside its limit is refused, never clamped, regardless of which layer set it.", { collection: { kind: "map", dynamic: true }, workflow: ["Run", "Merge"] }),
  "adapters": listMeta("Adapter locations", "Extra adapter or preset locations: relative directories or npm packages.", "Lets dev-rover resolve adapters defined in those directories or packages.", { commandInfluencing: true }),
}

export const PRESENTATION: Record<string, PresentationMetadata> = attachGroup(PRESENTATION_ROWS)

export interface AdapterFieldMetadata extends PresentationMetadata {
  key: string
  defaultValue?: unknown
}

type AdapterExtra = CatalogExtra & Pick<AdapterFieldMetadata, "defaultValue">
type AdapterPayload = Omit<AdapterFieldMetadata, "group">

type AdapterFieldBuilder = (key: string, label: string, description: string, consequences: string, extra?: AdapterExtra) => AdapterPayload

function fieldEntry(control: ConfigControl): AdapterFieldBuilder {
  return (key, label, description, consequences, extra = {}) => ({ key, label, control, description, consequences, ...extra })
}

const textField = fieldEntry("text")
const numberField = fieldEntry("number")
const booleanField = fieldEntry("boolean")
const selectField = fieldEntry("select")
const listField = fieldEntry("list")
const mapField = fieldEntry("map")
const jsonField = fieldEntry("json")

const ADAPTER_ROWS: Record<string, readonly AdapterPayload[]> = {
  "tracker:local-md": [
    textField("dir", "Markdown directory", "Dev-rover reads and writes one Markdown file per task here; a relative path starts at the project root.", "Changes where local Markdown work items are stored.", { examples: ["docs/work-items"], defaultValue: "tasks" }),
    textField("prefix", "Work item ID prefix", "The prefix makes IDs recognizable in commands and Git branches.", "Changes the prefix of IDs created by capture and explore.", { examples: ["APP"], defaultValue: "DR" }),
    textField("initial_status", "Initial status", "Status a newly created Markdown task gets.", "Changes the initial status of new work items.", { examples: ["new"], defaultValue: "new" }),
  ],
  "tracker:jira": [
    textField("server", "Atlassian MCP server", "The OpenCode connection used to talk to Jira.", "Changes which MCP server dev-rover calls for Jira.", { defaultValue: "atlassian-jira" }),
    textField("cloudId", "Jira site", "Jira Cloud site hostname, URL or cloud ID.", "Points tracker operations at this Jira site.", { examples: ["acme.atlassian.net"] }),
    textField("project", "Jira project key", "Project where explore creates issues.", "Changes the Jira project new work items are created in.", { examples: ["APP"] }),
    textField("issue_type", "New Jira issue type", "Jira issue type used when none is provided.", "Changes the type of work items dev-rover creates.", { defaultValue: "Story" }),
    selectField("description_format", "Description format", "Format of work item descriptions: markdown or html.", "html preserves Jira panels, task lists and other rich content.", { allowedValues: ["markdown", "html"], defaultValue: "markdown" }),
    textField("board", "Default Scrum board", "Optional default board name or numeric ID for sprint placement.", "Applies when a capture answer or creation input names no board."),
  ],
  "tracker:github-issues": [
    textField("server", "GitHub MCP server", "OpenCode connection for GitHub Issues with issue_dependencies enabled.", "Changes which MCP server dev-rover calls for issues.", { defaultValue: "github" }),
    textField("owner", "GitHub owner", "The owner part of the repository whose issues are read.", "Points issue operations at this owner's repository."),
    textField("repo", "GitHub repository", "The repository whose issues dev-rover reads and creates.", "Changes which repository issues are created in."),
    mapField("milestones", "Milestones", "Milestone titles mapped to the numbers issue_write wants.", "Allows capture answers to place issues into these milestones."),
    mapField("state_labels", "State labels", "Logical state to GitHub label name.", "Changes which labels represent each workflow state."),
    jsonField("capture", "Capture fields", "Placement questions asked before creating an issue.", "Changes the form fields a capture answer may fill."),
  ],
  "tracker:mcp": [
    textField("server", "MCP server", "OpenCode MCP connection used by this tracker adapter.", "Points tracker operations at this server."),
    jsonField("operations", "Operations", "Maps tracker operations to MCP tools, arguments and result projections.", "Changes every tracker call this adapter makes."),
  ],
  "tracker:command": [
    jsonField("operations", "Operations", "Maps tracker operations to shell commands and templates.", "Changes every tracker call this adapter makes."),
  ],
  "forge:github": [
    jsonField("operations", "Operations", "Maps pull-request actions to GitHub CLI or forge operations.", "Changes every pull-request operation this forge performs."),
    textField("server", "MCP server", "OpenCode MCP connection used by the forge.", "Points forge operations at this server."),
  ],
  "forge:atlassian-bitbucket": [
    textField("server", "Atlassian MCP server", "OpenCode MCP connection for Bitbucket Cloud.", "Points forge operations at this server."),
    textField("site", "Bitbucket site", "Site hostname used to build links and calls.", "Changes the Bitbucket site targeted."),
    jsonField("operations", "Operations", "Maps pull-request actions to MCP tools and arguments.", "Changes every pull-request operation this forge performs."),
  ],
  "forge:bitbucket-community": [
    textField("server", "MCP server", "OpenCode MCP connection for the Bitbucket community server.", "Points forge operations at this server."),
    jsonField("operations", "Operations", "Maps pull-request actions to MCP tools and arguments.", "Changes every pull-request operation this forge performs."),
  ],
  "forge:gitlab": [
    textField("server", "GitLab MCP server", "OpenCode MCP connection for GitLab.com merge requests.", "Points forge operations at this server."),
    jsonField("operations", "Operations", "Maps pull-request actions to MCP tools and arguments.", "Changes every merge-request operation this forge performs."),
  ],
  "forge:mcp": [
    textField("server", "MCP server", "OpenCode MCP connection used by the forge.", "Points forge operations at this server."),
    jsonField("operations", "Operations", "Maps pull-request actions to MCP tools and arguments.", "Changes every pull-request operation this forge performs."),
  ],
  "ci:github-actions": [
    textField("server", "GitHub MCP server", "OpenCode connection for GitHub Actions.", "Changes which MCP server dev-rover calls for workflow runs.", { defaultValue: "github" }),
    textField("pipelines", "Workflows to wait for", "triggered waits for every workflow run the push starts, or a list of workflow files.", "Changes which workflow runs must be green; every one listed must pass.", { defaultValue: "triggered" }),
    numberField("poll", "Poll interval", "Seconds between two looks at workflow runs.", "Lower values notice results sooner and call the server more often.", { defaultValue: 30 }),
    jsonField("operations", "Operations", "Maps CI operations to MCP tools and arguments.", "Changes how builds, status and logs are read."),
  ],
  "ci:jenkins": [
    textField("server", "Jenkins MCP server", "OpenCode connection for Jenkins.", "Changes which MCP server dev-rover calls for builds.", { defaultValue: "jenkins" }),
    listField("pipelines", "Jenkins jobs", "Multibranch jobs or rules with {repo} and {owner} placeholders.", "Changes which jobs must be green for each repository."),
    booleanField("search_if_no_match", "Search jobs off the rule", "Look for the multibranch job building the repository origin when the rule does not match.", "True can offer a job outside the configured rule.", { defaultValue: false }),
    numberField("poll", "Poll interval", "Seconds between two looks at builds.", "Lower values notice results sooner and call the server more often.", { defaultValue: 60 }),
    jsonField("operations", "Operations", "Maps CI operations to MCP tools and arguments.", "Changes how builds, status and logs are read."),
  ],
  "ci:mcp": [
    textField("server", "MCP server", "OpenCode MCP connection used by the CI adapter.", "Points CI operations at this server."),
    jsonField("operations", "Operations", "Maps CI operations to MCP tools and arguments.", "Changes how builds, status and logs are read."),
  ],
  "ci:command": [
    jsonField("operations", "Operations", "Maps CI operations to shell commands.", "Changes how builds, status and logs are read."),
  ],
  "release:command": [
    textField("publish", "Publish command", "Command run to publish an approved release; reports JSON to dev-rover.", "Runs this command when a [release] leg publishes.", { examples: ["npm run release:publish"] }),
    textField("check", "Release check command", "Optional preflight command that verifies the release can proceed.", "Runs before publishing; exit code 0 means it can proceed."),
    textField("preview", "Release preview command", "Optional command that prints what would be published.", "Shows the preview before approval; it should not publish anything."),
  ],
  "release:skill": [
    textField("skill", "Release skill", "Name of the installed OpenCode skill that publishes a release.", "Runs this skill when a [release] leg publishes."),
  ],
  "release:mcp": [
    textField("server", "MCP server", "OpenCode MCP connection used by the release adapter.", "Points release operations at this server."),
  ],
  "release:script": [
    textField("module", "Adapter module", "Path or package exporting the release adapter implementation.", "Loads this module to publish [release] legs."),
  ],
}

const COMMAND_OPTION_KEYS = new Set(["operations", "publish", "check", "preview", "skill", "module", "run"])

function attachAdapterGroups(rows: Record<string, readonly AdapterPayload[]>): Record<string, readonly AdapterFieldMetadata[]> {
  const out: Record<string, readonly AdapterFieldMetadata[]> = {}
  for (const [name, fields] of Object.entries(rows)) {
    const group = name.split(":")[0] ?? name
    out[name] = fields.map((field) => ({
      ...field,
      group,
      ...(COMMAND_OPTION_KEYS.has(field.key) ? { commandInfluencing: true } : {}),
    }))
  }
  return out
}

/** Known adapter options from the shared adapter/preset metadata, keyed by `${port}:${adapter}`. */
export const ADAPTER_FIELDS: Record<string, readonly AdapterFieldMetadata[]> = attachAdapterGroups(ADAPTER_ROWS)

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

function schemaDocForFile(file: string, fallback: SchemaNode & { definitions?: Record<string, SchemaNode> }): SchemaNode & { definitions?: Record<string, SchemaNode> } {
  if (file === "config.schema.json") return configDoc
  if (file === "repo.schema.json") return repoDoc
  return fallback
}

function resolvePointer(targetDoc: SchemaNode & { definitions?: Record<string, SchemaNode> }, pointer: string | undefined): SchemaNode | undefined {
  const segments = (pointer ?? "").split("/").filter(Boolean).map((part) => part.replaceAll("~1", "/").replaceAll("~0", "~"))
  let resolved: unknown = targetDoc
  for (const segment of segments) {
    if (!isPlainObject(resolved)) return undefined
    resolved = resolved[segment]
  }
  return isPlainObject(resolved) ? resolved as SchemaNode : undefined
}

function resolveWithDoc(
  node: SchemaNode,
  doc: SchemaNode & { definitions?: Record<string, SchemaNode> },
): { node: SchemaNode; doc: SchemaNode & { definitions?: Record<string, SchemaNode> } } {
  let current = node
  let currentDoc = doc
  for (let guard = 0; guard < 20 && current.$ref; guard++) {
    const ref = current.$ref
    const [file = "", pointer] = ref.includes("#") ? ref.split("#", 2) : ["", ref]
    const targetDoc = schemaDocForFile(file, currentDoc)
    const resolved = resolvePointer(targetDoc, pointer)
    if (!resolved) break
    current = resolved
    currentDoc = targetDoc
  }
  return { node: current, doc: currentDoc }
}

const repoLeafPaths = new Set<string>()

function collectRepoLeaves(
  node: SchemaNode,
  doc: SchemaNode & { definitions?: Record<string, SchemaNode> },
  prefix: string,
): void {
  const resolved = resolveWithDoc(node, doc)
  for (const [key, child] of Object.entries(resolved.node.properties ?? {})) {
    if (key === "$schema") continue
    const at = prefix ? `${prefix}.${key}` : key
    const childResolved = resolveWithDoc(child, resolved.doc)
    const childNode = childResolved.node
    if (childNode.type === "object" && childNode.properties && Object.keys(childNode.properties).length > 0) {
      collectRepoLeaves(childNode, childResolved.doc, at)
      continue
    }
    repoLeafPaths.add(at)
  }
}

collectRepoLeaves(repoDoc, repoDoc, "")

/** Leaf properties accepted by repo.schema.json, including nested vcs/worktree and reference leaves. */
export function repositorySchemaPaths(): string[] {
  return [...repoLeafPaths].sort((left, right) => left.localeCompare(right))
}

export function isRepositorySchemaPath(path: string): boolean {
  return repoLeafPaths.has(path)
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
