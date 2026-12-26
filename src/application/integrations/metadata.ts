import type { IntegrationCondition, IntegrationFieldConstraints, IntegrationAdapterTest, IntegrationControl, IntegrationPort } from "../../ui/contracts/integrations.ts"

/** Curated presentation metadata of one real adapter option key. */
export interface CuratedField {
  readonly key: string
  readonly label: string
  readonly help: string
  readonly control: IntegrationControl
  readonly type: string
  readonly constraints?: IntegrationFieldConstraints
  readonly required?: boolean
  readonly defaultValue?: unknown
  readonly conditional?: IntegrationCondition
  readonly examples?: string[]
}

/** Curated metadata of one built-in adapter or bundled preset. */
export interface CuratedAdapter {
  readonly label: string
  readonly description: string
  readonly fields: readonly CuratedField[]
  readonly test: IntegrationAdapterTest
}

const COMMAND_OPTION_KEYS = new Set(["operations", "publish", "check", "preview", "skill", "module", "run", "model", "timeout"])

/** Options that can change commands or modules dev-rover runs; the save review flags them. */
export function commandInfluencingOption(key: string): boolean {
  return COMMAND_OPTION_KEYS.has(key)
}

interface FieldOptions {
  readonly type?: string
  readonly constraints?: IntegrationFieldConstraints
  readonly required?: boolean
  readonly defaultValue?: unknown
  readonly conditional?: IntegrationCondition
  readonly examples?: string[]
}

function field(key: string, label: string, help: string, control: IntegrationControl, options: FieldOptions = {}): CuratedField {
  const constraints: IntegrationFieldConstraints = {
    ...(options.required ? { required: true } : {}),
    ...(options.constraints ?? {}),
  }
  return {
    key, label, help, control,
    type: options.type ?? controlType(control),
    ...(Object.keys(constraints).length > 0 ? { constraints } : {}),
    ...(options.required ? { required: true } : {}),
    ...(options.defaultValue !== undefined ? { defaultValue: options.defaultValue } : {}),
    ...(options.conditional ? { conditional: options.conditional } : {}),
    ...(options.examples ? { examples: options.examples } : {}),
  }
}

function controlType(control: IntegrationControl): string {
  switch (control) {
    case "number": return "number"
    case "boolean": return "boolean"
    case "select": return "enum"
    case "list": return "array<string>"
    case "map": return "object"
    case "json": return "json"
    default: return "string"
  }
}

function text(key: string, label: string, help: string, options: FieldOptions = {}): CuratedField {
  return field(key, label, help, "text", options)
}

function number(key: string, label: string, help: string, options: FieldOptions = {}): CuratedField {
  return field(key, label, help, "number", options)
}

function boolean(key: string, label: string, help: string, options: FieldOptions = {}): CuratedField {
  return field(key, label, help, "boolean", options)
}

function select(key: string, label: string, help: string, allowed: readonly string[], options: FieldOptions = {}): CuratedField {
  return field(key, label, help, "select", { ...options, constraints: { ...(options.constraints ?? {}), allowedValues: [...allowed] } })
}

function json(key: string, label: string, help: string, options: FieldOptions = {}): CuratedField {
  return field(key, label, help, "json", options)
}

function list(key: string, label: string, help: string, options: FieldOptions = {}): CuratedField {
  return field(key, label, help, "list", options)
}

function map(key: string, label: string, help: string, options: FieldOptions = {}): CuratedField {
  return field(key, label, help, "map", options)
}

const NO_LIVE_TEST: IntegrationAdapterTest = {
  kind: "none",
  supportsWorkItemId: false,
  summary: "Validates adapter resolution and options only; no safe live test is available.",
}

const MCP_TEST: IntegrationAdapterTest = {
  kind: "mcp",
  supportsWorkItemId: false,
  summary: "Checks through discovery that the MCP server is configured, connected and offers the required tools.",
}

const TRACKER_FETCH_TEST: IntegrationAdapterTest = {
  kind: "tracker-fetch",
  supportsWorkItemId: true,
  summary: "Reads one existing work item by ID without changing it.",
}

/** Curated metadata for every built-in adapter, keyed by `${port}:${name}`. */
export const BUILT_IN_METADATA: Record<string, CuratedAdapter> = {
  "tracker:local-md": {
    label: "Local Markdown",
    description: "Store work items as Markdown files in the repository; no external service is required.",
    fields: [
      text("dir", "Markdown directory", "Directory holding one Markdown file per task; a relative path starts at the project root.", { defaultValue: "tasks", examples: ["docs/work-items"] }),
      text("prefix", "Work item ID prefix", "Prefix of new work item IDs, such as APP for APP-1.", { defaultValue: "DR", constraints: { pattern: "^[A-Za-z0-9][A-Za-z0-9_-]*$" }, examples: ["APP"] }),
      text("initial_status", "Initial status", "Status a newly created Markdown work item gets.", { defaultValue: "new", examples: ["new"] }),
      json("capture", "Capture fields", "Local Markdown work items do not support capture placement fields; declaring capture.fields is rejected."),
    ],
    test: { ...TRACKER_FETCH_TEST, summary: "Reads one existing Markdown work item by ID without changing it." },
  },
  "tracker:mcp": {
    label: "Tracker MCP operations",
    description: "Describe tracker operations as tools of an MCP server configured in OpenCode.",
    fields: [
      text("server", "MCP server", "Name of the OpenCode MCP server the tracker operations call.", { required: true }),
      json("operations", "Operations", "Maps tracker operations to MCP tools, arguments and result projections.", { required: true }),
      select("description_format", "Description format", "Format of work item descriptions.", ["markdown", "html"]),
      json("capture", "Capture fields", "Placement questions asked before creating a work item."),
    ],
    test: MCP_TEST,
  },
  "tracker:command": {
    label: "Tracker command operations",
    description: "Describe tracker operations as shell commands and templates.",
    fields: [
      json("operations", "Operations", "Maps tracker operations to shell commands and templates.", { required: true }),
      select("description_format", "Description format", "Format of work item descriptions.", ["markdown", "html"]),
      json("capture", "Capture fields", "Placement questions asked before creating a work item."),
    ],
    test: { ...NO_LIVE_TEST, summary: "Validates adapter resolution and options only; command adapters are never executed during tests." },
  },
  "tracker:script": {
    label: "Tracker script module",
    description: "Load a custom TypeScript or JavaScript module that implements the tracker port.",
    fields: [
      text("module", "Adapter module", "Path or package exporting the tracker implementation.", { required: true }),
      json("capture", "Capture fields", "Placement questions asked before creating a work item."),
    ],
    test: { ...NO_LIVE_TEST, summary: "Validates adapter resolution and options only; custom modules are never loaded during tests." },
  },
  "ci:none": {
    label: "None (disabled)",
    description: "Do not wait for a remote CI build; local checks still run.",
    fields: [],
    test: { ...NO_LIVE_TEST, summary: "CI is disabled; nothing to test." },
  },
  "ci:mcp": {
    label: "CI MCP operations",
    description: "Describe CI operations as tools of an MCP server configured in OpenCode.",
    fields: [
      text("server", "MCP server", "Name of the OpenCode MCP server the CI operations call.", { required: true }),
      json("operations", "Operations", "Maps CI operations to MCP tools and arguments.", { required: true }),
      json("pipelines", "Pipelines to wait for", "Use \"triggered\" for every run the push starts, or a list of pipeline names."),
      number("poll", "Poll interval", "Seconds between two looks at builds.", { constraints: { min: 1 } }),
      text("owner", "Repository owner", "Owner used in pipeline rules and operations; defaults to the repository origin owner."),
      text("repo", "Repository name", "Repository name used in pipeline rules and operations; defaults to the repository origin name."),
      boolean("search_if_no_match", "Search jobs off the rule", "Look for a pipeline whose configuration builds the repository origin when a rule does not match."),
    ],
    test: MCP_TEST,
  },
  "ci:command": {
    label: "CI command operations",
    description: "Describe CI operations as shell commands.",
    fields: [
      json("operations", "Operations", "Maps CI operations to shell commands.", { required: true }),
      json("pipelines", "Pipelines to wait for", "Use \"triggered\" for every run the push starts, or a list of pipeline names."),
      number("poll", "Poll interval", "Seconds between two looks at builds.", { constraints: { min: 1 } }),
      text("owner", "Repository owner", "Owner used in pipeline rules and operations; defaults to the repository origin owner."),
      text("repo", "Repository name", "Repository name used in pipeline rules and operations; defaults to the repository origin name."),
      boolean("search_if_no_match", "Search jobs off the rule", "Look for a pipeline whose configuration builds the repository origin when a rule does not match."),
    ],
    test: { ...NO_LIVE_TEST, summary: "Validates adapter resolution and options only; command adapters are never executed during tests." },
  },
  "ci:script": {
    label: "CI script module",
    description: "Load a custom module that implements the CI port.",
    fields: [
      text("module", "Adapter module", "Path or package exporting the CI implementation.", { required: true }),
    ],
    test: { ...NO_LIVE_TEST, summary: "Validates adapter resolution and options only; custom modules are never loaded during tests." },
  },
  "forge:none": {
    label: "None (disabled)",
    description: "Do not open or track pull requests.",
    fields: [],
    test: { ...NO_LIVE_TEST, summary: "The forge is disabled; nothing to test." },
  },
  "forge:mcp": {
    label: "Forge MCP operations",
    description: "Describe pull-request actions as tools of an MCP server configured in OpenCode.",
    fields: [
      text("server", "MCP server", "Name of the OpenCode MCP server the forge operations call.", { required: true }),
      json("operations", "Operations", "Maps pull-request actions to MCP tools and arguments.", { required: true }),
      text("cloudId", "Atlassian site", "Atlassian site the meta-tools name on every call."),
    ],
    test: MCP_TEST,
  },
  "forge:script": {
    label: "Forge script module",
    description: "Load a custom module that implements the forge port.",
    fields: [
      text("module", "Adapter module", "Path or package exporting the forge implementation.", { required: true }),
    ],
    test: { ...NO_LIVE_TEST, summary: "Validates adapter resolution and options only; custom modules are never loaded during tests." },
  },
  "release:none": {
    label: "None (disabled)",
    description: "Do not publish through dev-rover.",
    fields: [],
    test: { ...NO_LIVE_TEST, summary: "Release is disabled; nothing to test." },
  },
  "release:command": {
    label: "Command",
    description: "Publish an approved release with your existing shell command.",
    fields: [
      text("publish", "Publish command", "Command run to publish an approved release; reports JSON to dev-rover.", { required: true, examples: ["npm run release:publish"] }),
      text("check", "Release check command", "Optional preflight command that verifies the release can proceed.", { examples: ["npm run release:check"] }),
      text("preview", "Release preview command", "Optional command that prints what would be published without publishing.", { examples: ["npm run release:preview"] }),
    ],
    test: { ...NO_LIVE_TEST, summary: "Validates release options only; release commands are never executed during tests." },
  },
  "release:skill": {
    label: "OpenCode skill",
    description: "Use an installed OpenCode skill to publish a release.",
    fields: [
      text("skill", "Release skill", "Name of the installed OpenCode skill that publishes a release.", { required: true, examples: ["publish-library"] }),
      text("model", "Skill model", "Optional model override as provider/model#variant for the release skill session."),
      number("timeout", "Skill timeout", "Minutes before the release skill session times out.", { defaultValue: 60, constraints: { min: 1 } }),
      boolean("check", "Run check", "Whether the release skill runs its check operation before publishing.", { defaultValue: true }),
      boolean("preview", "Run preview", "Whether the release skill runs its preview operation before approval.", { defaultValue: true }),
    ],
    test: { kind: "release-skill", supportsWorkItemId: false, summary: "Checks through discovery that the configured release skill is installed." },
  },
  "release:mcp": {
    label: "Release MCP operations",
    description: "Describe release operations as tools of an MCP server configured in OpenCode.",
    fields: [
      text("server", "MCP server", "Name of the OpenCode MCP server the release operations call.", { required: true }),
      json("operations", "Operations", "Maps release operations to MCP tools and arguments; publish is required.", { required: true }),
    ],
    test: { ...MCP_TEST, summary: "Checks through discovery that the MCP server is connected and offers the required tools; release operations are never run." },
  },
  "release:script": {
    label: "Release script module",
    description: "Load a custom module that implements the release port.",
    fields: [
      text("module", "Adapter module", "Path or package exporting the release implementation.", { required: true }),
    ],
    test: { ...NO_LIVE_TEST, summary: "Validates adapter resolution and options only; custom modules are never loaded during tests." },
  },
}

/** Curated metadata for every bundled preset, keyed by `${port}:${name}`. */
export const BUNDLED_PRESET_METADATA: Record<string, CuratedAdapter> = {
  "tracker:jira": {
    label: "Jira Cloud",
    description: "Jira Cloud issues through the Atlassian MCP server.",
    fields: [
      text("server", "Atlassian MCP server", "Name of the OpenCode connection used to talk to Jira."),
      text("cloudId", "Jira site", "Jira Cloud site hostname, URL or cloud ID.", { required: true, examples: ["acme.atlassian.net"] }),
      text("project", "Jira project key", "Project key where explore creates issues.", { required: true, examples: ["APP"] }),
      text("issue_type", "New Jira issue type", "Jira issue type used when none is provided."),
      select("description_format", "Description format", "Format of work item descriptions.", ["markdown", "html"]),
      text("board", "Default Scrum board", "Optional default board name or numeric ID for sprint placement."),
      json("capture", "Capture fields", "Placement questions asked before creating an issue."),
      json("operations", "Operations", "Maps tracker operations to Atlassian MCP tools and arguments."),
    ],
    test: { ...TRACKER_FETCH_TEST, summary: "Checks the Atlassian MCP server and tools, then reads one existing Jira issue by ID." },
  },
  "tracker:github-issues": {
    label: "GitHub Issues",
    description: "GitHub Issues via the official GitHub MCP server.",
    fields: [
      text("module", "Adapter module", "Bundled GitHub Issues implementation module."),
      text("server", "GitHub MCP server", "OpenCode connection for GitHub Issues with issue_dependencies enabled."),
      text("owner", "GitHub owner", "Owner of the repository whose issues are read and created.", { required: true }),
      text("repo", "GitHub repository", "Repository whose issues are read and created.", { required: true }),
      map("milestones", "Milestones", "Milestone titles mapped to the numbers issue_write wants.", {
        conditional: { key: "capture", operator: "present", reason: "Shown when capture fields are configured; milestones map capture answers." },
      }),
      json("capture", "Capture fields", "Placement questions asked before creating an issue."),
      map("state_labels", "State labels", "Logical workflow state to GitHub label name."),
    ],
    test: { ...TRACKER_FETCH_TEST, summary: "Checks the GitHub MCP server and tools, then reads one existing issue by number." },
  },
  "ci:github-actions": {
    label: "GitHub Actions",
    description: "GitHub Actions workflows via the official GitHub MCP server.",
    fields: [
      text("server", "GitHub MCP server", "OpenCode connection for GitHub Actions."),
      json("pipelines", "Workflows to wait for", "Use \"triggered\" for every workflow run the push starts, or a JSON list of workflow files."),
      number("poll", "Poll interval", "Seconds between two looks at workflow runs.", { constraints: { min: 1 } }),
      json("operations", "Operations", "Maps CI operations to the GitHub MCP tools and arguments."),
    ],
    test: { ...MCP_TEST, summary: "Checks through discovery that the GitHub MCP server is connected and offers the Actions tools used by the workflow operations." },
  },
  "ci:jenkins": {
    label: "Jenkins",
    description: "Jenkins multibranch pipelines via the Jenkins MCP server.",
    fields: [
      text("server", "Jenkins MCP server", "OpenCode connection for Jenkins."),
      json("pipelines", "Jenkins jobs", "Multibranch jobs or rules with {repo} and {owner} placeholders.", { required: true, examples: ["Platform/{repo}"] }),
      boolean("search_if_no_match", "Search jobs off the rule", "Look for the multibranch job building the repository origin when the rule does not match.", {
        conditional: { key: "pipelines", operator: "present", reason: "Shown when Jenkins job rules are configured." },
      }),
      number("poll", "Poll interval", "Seconds between two looks at builds.", { constraints: { min: 1 } }),
      json("operations", "Operations", "Maps CI operations to the Jenkins MCP tools and arguments."),
    ],
    test: { ...MCP_TEST, summary: "Checks through discovery that the Jenkins MCP server is connected and offers the Jenkins tools used by the operations." },
  },
  "forge:github": {
    label: "GitHub",
    description: "Open and track manually merged pull requests on GitHub.com using the authenticated GitHub CLI.",
    fields: [
      text("module", "Adapter module", "Bundled GitHub forge implementation module."),
      select("merge_method", "Merge method", "Method used when merging a pull request through this forge.", ["merge", "squash", "rebase"]),
    ],
    test: { kind: "github-forge", supportsWorkItemId: false, summary: "Validates the GitHub origin and runs gh auth status --hostname github.com." },
  },
  "forge:atlassian-bitbucket": {
    label: "Atlassian Bitbucket Cloud",
    description: "Read, review, comment on and decide Bitbucket Cloud pull requests through Atlassian's official MCP server.",
    fields: [
      text("server", "Atlassian MCP server", "OpenCode connection for Bitbucket Cloud."),
      text("cloudId", "Atlassian site", "Atlassian site the meta-tools name on every call.", { required: true }),
      list("not_offered", "Capabilities not offered", "Capabilities the server does not expose; doctor reports them as not offered."),
      json("operations", "Operations", "Maps pull-request actions to Atlassian MCP meta-tools and arguments."),
    ],
    test: { ...MCP_TEST, summary: "Checks through discovery that the Atlassian MCP server is connected and offers the meta-tools used by the operations." },
  },
  "forge:bitbucket-community": {
    label: "Bitbucket Community MCP",
    description: "Read, review, comment on and decide Bitbucket Cloud pull requests through a third-party MCP server mirroring the Cloud API.",
    fields: [
      text("server", "MCP server", "OpenCode connection for the Bitbucket community server."),
      json("operations", "Operations", "Maps pull-request actions to Bitbucket MCP tools and arguments."),
    ],
    test: { ...MCP_TEST, summary: "Checks through discovery that the Bitbucket MCP server is connected and offers the required pull-request tools." },
  },
  "forge:gitlab": {
    label: "GitLab.com",
    description: "Read, review, comment on and decide GitLab.com merge requests through the GitLab MCP server.",
    fields: [
      text("server", "GitLab MCP server", "OpenCode connection for GitLab.com merge requests."),
      select("merge_method", "Merge method", "GitLab merges with merge or squash; rebase is decided at project level.", ["merge", "squash"]),
      json("operations", "Operations", "Maps merge-request actions to GitLab MCP tools and arguments."),
    ],
    test: { ...MCP_TEST, summary: "Checks through discovery that the GitLab MCP server is connected and offers the merge-request tools used by the operations." },
  },
}

export interface PortPresentation {
  readonly label: string
  readonly description: string
}

export const PORT_PRESENTATION: Record<IntegrationPort, PortPresentation> = {
  tracker: { label: "Tracker", description: "Where dev-rover reads and updates work items." },
  forge: { label: "Forge / git hosting", description: "Where dev-rover opens and tracks pull requests." },
  ci: { label: "CI", description: "The remote build service dev-rover waits for after a push." },
  release: { label: "Release", description: "How release-marked legs publish artifacts for later legs." },
}

/** Humanizes an option key: `cloudId` stays readable, `state_labels` becomes `State labels`. */
export function humanizeOptionKey(key: string): string {
  const words = key.replace(/[._-]+/g, " ").replace(/([a-z0-9])([A-Z])/g, "$1 $2").trim()
  if (words.length === 0) return key
  return `${words.charAt(0).toUpperCase()}${words.slice(1)}`
}
