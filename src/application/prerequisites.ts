import { existsSync } from "node:fs"
import { fileURLToPath } from "node:url"
import { absentActions, bitbucketOrigin, capabilityTools, forgeActions, forgeCapabilities } from "../adapters/forge-ops.ts"
import { gitlabOrigin } from "../adapters/gitlab-forge.ts"
import { GITHUB_ISSUES_MCP_SETUP, GITHUB_ISSUES_TOOLS } from "../adapters/github-issues.ts"
import { resolveAdapter, sameModule, toolsOf, type ResolvedAdapter } from "../adapters/registry.ts"
import {
  allowedLayers,
  ConfigError,
  DRIVE_LAYERS,
  driveModeProblem,
  formatModelRef,
  layerModel,
  routerModel,
  type DevRoverConfig,
  type Sources,
} from "../config/index.ts"
import { hubRepoFile } from "../config/load.ts"
import { DEFAULT_REPO } from "../engine/types.ts"
import { originOf } from "../repos/index.ts"
import { requiredSkillReasons, requiredSkills } from "./skill-requirements.ts"

export const PREREQUISITE_PORTS = ["tracker", "ci", "forge", "release", "skills", "models", "config"] as const
export type PrerequisitePort = (typeof PREREQUISITE_PORTS)[number]

export type PrerequisiteStatus = "ok" | "warning" | "error" | "unknown"

/** The project data the shared prerequisite rules read; the opened Project satisfies it structurally. */
export interface PrerequisiteProject {
  readonly dir: string
  readonly config: DevRoverConfig
  readonly warnings: readonly string[]
  readonly discovered: ReadonlyArray<{ readonly name: string; readonly path: string }>
  repoConfig(repo: string): DevRoverConfig
  repoDir(repo: string): string
  repoSources(repo: string): Sources
  forgeFor(repo: string, signal?: AbortSignal): unknown
}

export type PrerequisiteCapabilityStatus = "ok" | "unavailable" | "failed"

export interface PrerequisiteCapabilityProbe {
  readonly status: PrerequisiteCapabilityStatus
  readonly detail?: string
}

export type ToolProbeResult =
  | { readonly status: "ok"; readonly tools: readonly string[] }
  | { readonly status: "unavailable" | "failed"; readonly detail?: string }

export interface ServerProbe {
  readonly status: "connected" | "pending" | "auth_required" | "failed" | "disabled" | "unknown"
  readonly error?: string
}

export interface PrerequisiteOptions {
  readonly models?: readonly string[]
  readonly skills?: readonly string[]
  readonly modelsProbe?: PrerequisiteCapabilityProbe
  readonly skillsProbe?: PrerequisiteCapabilityProbe
  readonly toolsFor?: (server: string) => Promise<ToolProbeResult> | ToolProbeResult
  readonly serverFor?: (server: string) => ServerProbe | undefined
}

/**
 * One structured environment prerequisite. Doctor renders `doctorLine` and `action` back into its
 * exact existing report; discovery exposes the minimal contract fields redacted by its service.
 */
export interface PrerequisiteItem {
  readonly id: string
  readonly port: PrerequisitePort
  readonly scope?: string
  readonly status: PrerequisiteStatus
  readonly message: string
  readonly action?: string
  /** Exact doctor line body, without the leading status icon. */
  readonly doctorLine: string
  /** Doctor finding area, e.g. `release` for a release skill. */
  readonly doctorArea: string
  readonly adapter?: string
  readonly adapterChain?: string[]
  readonly adapterSource?: string
  readonly server?: string
  readonly requiredTools?: string[]
  readonly offeredTools?: string[]
  readonly missingTools?: string[]
  readonly missingModels?: string[]
}

/** A failure as doctor reports it, naming the configuration problems whose text carries the cause. */
export function errorText(error: unknown): string {
  if (error instanceof ConfigError) return `dev-rover configuration problems:\n${error.message}`
  return error instanceof Error ? error.message : String(error)
}

/** The repositories doctor checks: the project itself plus every discovered repository with its own settings. */
export function projectRepos(project: PrerequisiteProject): string[] {
  const configured = project.discovered.filter((hit) =>
    existsSync(`${hit.path}/.dev-rover/repo.jsonc`) || existsSync(hubRepoFile(project.dir, hit.name)))
  return [DEFAULT_REPO, ...configured.map((hit) => hit.name)]
}

/** The repositories with an adapter of their own: the project alone, or the children of a hub. */
export function adaptersOf(repos: string[]): string[] {
  return repos.length === 1 ? repos : repos.slice(1)
}

/** Every required skill id (phases, roles and release adapters) with the places that require it. */
export function requiredSkillCatalog(project: PrerequisiteProject): Map<string, string[]> {
  const reasons = requiredSkillReasons(project.config)
  const add = (id: string, reason: string) => {
    const list = reasons.get(id) ?? []
    if (!list.includes(reason)) list.push(reason)
    reasons.set(id, list)
  }
  for (const repo of projectRepos(project)) {
    try {
      const release = project.repoConfig(repo).release
      if (release.adapter !== "skill") continue
      add(String(release.options.skill), repo === DEFAULT_REPO ? "release" : `release:${repo}`)
    } catch {
      // Reported by the repo's settings checks.
    }
  }
  return reasons
}

function collapse(text: string): string {
  return text.replace(/\s+/g, " ").trim()
}

function item(input: Omit<PrerequisiteItem, "message"> & { message?: string }): PrerequisiteItem {
  return {
    ...input,
    message: input.message ?? collapse(input.doctorLine),
  }
}

function adapterMetadata(resolved: ResolvedAdapter): Pick<PrerequisiteItem, "adapter" | "adapterChain" | "adapterSource"> {
  const chain = resolved.base !== resolved.name ? [resolved.name, resolved.base] : [resolved.name]
  return { adapter: resolved.name, adapterChain: chain, adapterSource: resolved.source }
}

/** Whether a script tracker is the GitHub Issues adapter, whose tools come through an MCP server. */
function isGithubIssues(port: AdapterPort, resolved: ResolvedAdapter): boolean {
  return port === "tracker" && resolved.base === "script"
    && sameModule(resolved.options.module, fileURLToPath(new URL("../adapters/github-issues.ts", import.meta.url)))
}

/** The line that names an adapter: where it comes from, and the preset it resolves through. */
function adapterHead(label: string, resolved: ResolvedAdapter): string {
  const origin = resolved.source === "built-in" ? "" : ` (preset ${resolved.source})`
  const base = resolved.base !== resolved.name ? ` → ${resolved.base}` : ""
  return `${label.padEnd(13)} ${resolved.name}${base}${origin}`
}

/** The hint that names the header a remote GitHub MCP server needs for its Actions tools. */
function actionsHint(port: AdapterPort, resolved: ResolvedAdapter, server: string): string {
  if (port !== "ci" || resolved.name !== "github-actions") return ""
  return `For the remote GitHub MCP, add \`"X-MCP-Toolsets": "context,issues,pull_requests,repos,users,actions"\` under \`mcp.servers.${server}.headers\` in the \`opencode.json(c)\` that defines it (in the project root, under \`.opencode/\`, or under \`~/.config/opencode/\`). If you already set that header, append \`actions\` to the existing list. Then run doctor again.`
}

/** What to do about the tools a GitHub Issues server lacks, from the ones that are missing. */
function githubIssuesFix(missing: string[], retry: string): string {
  const missingFeature = missing.includes("issue_dependency_read") && missing.includes("issue_dependency_write")
  const writesMissing = missing.some((tool) => tool === "issue_write" || tool === "issue_dependency_write" || tool === "add_issue_comment")
  const feature = missingFeature ? GITHUB_ISSUES_MCP_SETUP : "Check that the `issues` toolset is enabled."
  const readonly = writesMissing ? "Make sure the server isn't in read-only mode." : ""
  return [feature, "Make sure the missing tools aren't filtered out.", readonly, retry].filter(Boolean).join(" ")
}

type AdapterPort = "tracker" | "ci" | "release"

interface ServerStatusPresentation {
  readonly status: PrerequisiteStatus
  readonly message: (server: string, suffix: string) => string
  readonly action: (server: string) => string
}

const SERVER_STATUS_PRESENTATION: Record<Exclude<ServerProbe["status"], "connected">, ServerStatusPresentation> = {
  auth_required: {
    status: "error",
    message: (server, suffix) => `MCP server "${server}" requires sign-in${suffix}`,
    action: (server) => `**MCP server \`${server}\` needs sign-in.** Open \`/mcps\` in OpenCode and sign in for this server, or check its name in \`/dev-rover setup\`.`,
  },
  failed: {
    status: "error",
    message: (server, suffix) => `MCP server "${server}" failed${suffix}`,
    action: (server) => `**MCP server \`${server}\` failed.** Check the server in OpenCode (\`/mcps\`) and refresh discovery.`,
  },
  disabled: {
    status: "error",
    message: (server) => `MCP server "${server}" is disabled`,
    action: (server) => `**MCP server \`${server}\` is disabled.** Enable it in OpenCode and refresh discovery.`,
  },
  pending: {
    status: "warning",
    message: (server) => `MCP server "${server}" is still starting`,
    action: (server) => `**MCP server \`${server}\` is still starting.** Wait for it to connect in OpenCode, then refresh discovery.`,
  },
  unknown: {
    status: "unknown",
    message: (server) => `MCP server "${server}" status could not be inspected.`,
    action: (server) => `**MCP server \`${server}\` status is unavailable.** Check it in OpenCode (\`/mcps\`), then refresh discovery.`,
  },
}

function serverStatusItem(input: {
  port: PrerequisitePort
  id: string
  scope?: string
  resolved: ResolvedAdapter
  server: string
  head: string
  probe: Exclude<ServerProbe, { status: "connected" }>
  requiredTools?: string[]
}): PrerequisiteItem {
  const { port, id, scope, resolved, server, head, probe } = input
  const base = {
    id, port, ...(scope ? { scope } : {}), ...adapterMetadata(resolved), server,
    ...(input.requiredTools ? { requiredTools: input.requiredTools } : {}),
  }
  const suffix = probe.error ? `: ${probe.error}` : ""
  const presentation = probe.status === "connected"
    ? SERVER_STATUS_PRESENTATION.unknown
    : SERVER_STATUS_PRESENTATION[probe.status]
  return item({
    ...base,
    status: presentation.status,
    doctorLine: `${head} · MCP server "${server}"${suffix}`,
    doctorArea: port,
    message: presentation.message(server, suffix),
    action: presentation.action(server),
  })
}

function toolProbeResult(toolsFor: PrerequisiteOptions["toolsFor"], server: string): Promise<ToolProbeResult> | ToolProbeResult {
  return toolsFor ? toolsFor(server) : { status: "unavailable" }
}

type AdapterBase = Pick<PrerequisiteItem, "id" | "port" | "doctorArea" | "adapter" | "adapterChain" | "adapterSource"> & { readonly scope?: string }

function toolsUnknownItem(input: {
  base: AdapterBase
  server: string
  needed: string[]
  doctorLine: string
  result: Exclude<ToolProbeResult, { status: "ok" }>
}): PrerequisiteItem {
  const unavailable = input.result.status === "unavailable"
  const reason = unavailable ? "the host does not expose MCP tool discovery" : input.result.detail ?? "the host call failed"
  const action = unavailable
    ? "**MCP tools are unavailable in this host.** Check that OpenCode exposes MCP tools, then refresh discovery."
    : "**MCP tool discovery failed.** Check the server in OpenCode (`/mcps`), then refresh discovery."
  return item({
    ...input.base,
    status: "unknown",
    server: input.server,
    requiredTools: input.needed,
    doctorLine: input.doctorLine,
    message: `MCP server "${input.server}" tools could not be inspected: ${reason}`,
    action,
  })
}

function emptyToolsAction(input: {
  server: string
  hint: string
  githubIssues: boolean
  retryIssues: string
}): string {
  const actions = input.hint ? ` If Actions tools are still missing: ${input.hint}` : ""
  const issues = input.githubIssues ? ` If GitHub Issues tools are still missing: ${GITHUB_ISSUES_MCP_SETUP} ${input.retryIssues}` : ""
  return `**MCP server \`${input.server}\` is unavailable.** Open \`/mcps\` in OpenCode and connect or sign in, or check the server name in \`/dev-rover setup\`.${actions}${issues}`
}

function adapterToolsItem(input: {
  base: AdapterBase
  head: string
  server: string
  needed: string[]
  offered: string[]
  githubIssues: boolean
  hint: string
}): PrerequisiteItem {
  const { base, head, server, needed, offered, githubIssues, hint } = input
  const retryIssues = "Then run `/reload` and `/dev-rover doctor` again."
  if (offered.length === 0) {
    return item({
      ...base, status: "error", server, requiredTools: needed, offeredTools: offered, missingTools: needed,
      doctorLine: `${head} · MCP server "${server}" offers no tools: configure it in OpenCode and sign in (/mcps)`,
      action: emptyToolsAction({ server, hint, githubIssues, retryIssues }),
    })
  }
  const missing = needed.filter((tool) => !offered.includes(tool))
  if (missing.length === 0) {
    return item({
      ...base, status: "ok", server, requiredTools: needed, offeredTools: offered, missingTools: [],
      doctorLine: `${head} · MCP server ${server}: ${needed.length} tools found`,
    })
  }
  const fix = githubIssues
    ? githubIssuesFix(missing, retryIssues)
    : hint || "Enable the required tools listed above in OpenCode's server configuration, then run doctor again."
  return item({
    ...base, status: "error", server, requiredTools: needed, offeredTools: offered, missingTools: missing,
    doctorLine: `${head} · MCP server "${server}" lacks: ${missing.join(", ")}`,
    action: `**MCP server \`${server}\` is missing tools.** ${fix}`,
  })
}

/** One adapter's prerequisites: its resolution, the host's server state and the MCP tools it needs. */
async function evaluateAdapter(input: {
  port: PrerequisitePort
  id: string
  scope?: string
  label: string
  resolved: ResolvedAdapter
  doctorArea?: string
  options: PrerequisiteOptions
}): Promise<PrerequisiteItem> {
  const { port, id, scope, label, resolved, options } = input
  const doctorArea = input.doctorArea ?? port
  const githubIssues = isGithubIssues(port as AdapterPort, resolved)
  const head = adapterHead(label, resolved)
  const base: AdapterBase = { id, port, ...(scope ? { scope } : {}), ...adapterMetadata(resolved), doctorArea }
  if (resolved.base !== "mcp" && !githubIssues) {
    return item({ ...base, status: "ok", doctorLine: head })
  }
  const server = typeof resolved.options.server === "string" ? resolved.options.server : ""
  const needed = githubIssues ? [...GITHUB_ISSUES_TOOLS] : toolsOf(resolved)
  const probe = options.serverFor?.(server)
  if (probe && probe.status !== "connected") {
    return serverStatusItem({ port, id, ...(scope ? { scope } : {}), resolved, server, head, probe, requiredTools: needed })
  }
  const toolsResult = await toolProbeResult(options.toolsFor, server)
  if (toolsResult.status !== "ok") {
    return toolsUnknownItem({ base, server, needed, doctorLine: `${head} · MCP server ${server}`, result: toolsResult })
  }
  return adapterToolsItem({
    base,
    head,
    server,
    needed,
    offered: [...toolsResult.tools],
    githubIssues,
    hint: actionsHint(port as AdapterPort, resolved, server),
  })
}

function ciFix(repo: string): string {
  return repo === DEFAULT_REPO ? "Open `/dev-rover setup` → CI" : `Edit the CI options in the \`${repo}\` repository's \`repo.jsonc\``
}

async function evaluateTracker(project: PrerequisiteProject, options: PrerequisiteOptions): Promise<PrerequisiteItem[]> {
  const config = project.config
  try {
    const tracker = resolveAdapter("tracker", config.tracker, { projectDir: project.dir, packages: config.adapters })
    if (tracker.base === "local-md") {
      const dir = typeof tracker.options.dir === "string" ? tracker.options.dir : "tasks"
      return [item({
        id: "tracker.adapter", port: "tracker", status: "ok", doctorArea: "tracker", ...adapterMetadata(tracker),
        doctorLine: `tracker       local-md in ${dir}`, message: `tracker: local-md in ${dir}`,
      })]
    }
    return [await evaluateAdapter({
      port: "tracker", id: "tracker.adapter", label: "tracker", resolved: tracker, options,
    })]
  } catch (error) {
    return [item({
      id: "tracker.adapter", port: "tracker", status: "error", doctorArea: "tracker",
      doctorLine: `tracker       ${errorText(error)}`,
      action: "**The tracker settings need attention.** Fix `tracker.adapter` and its options in `/dev-rover setup` → Task Tracker.",
    })]
  }
}

async function evaluateCis(project: PrerequisiteProject, repos: string[], options: PrerequisiteOptions): Promise<PrerequisiteItem[]> {
  const results: PrerequisiteItem[] = []
  for (const repo of adaptersOf(repos)) {
    const scope = repo === DEFAULT_REPO ? undefined : repo
    const label = scope === undefined ? "ci" : `ci (${scope})`
    const id = scope === undefined ? "ci.adapter" : `ci.adapter.${scope}`
    try {
      const resolved = resolveAdapter("ci", project.repoConfig(repo).ci, { projectDir: project.dir, packages: project.config.adapters })
      results.push(await evaluateAdapter({ port: "ci", id, ...(scope ? { scope } : {}), label, resolved, options }))
    } catch (error) {
      results.push(item({
        id, port: "ci", ...(scope ? { scope } : {}), status: "error", doctorArea: "ci",
        doctorLine: `${label.padEnd(13)} ${errorText(error)}`,
        action: `**${label} isn't configured correctly.** ${ciFix(repo)} and fill in the missing settings shown above.`,
      }))
    }
  }
  return results
}

/** The capabilities absent from the menu: unmapped, or declared as not offered by the server itself. */
function notOfferedList(operations: unknown, unavailable: string[]): string {
  const mapped = forgeCapabilities(operations)
  const entries = [
    ...absentActions(operations).map(({ action, capability }) => `${action} (options.operations.${capability} is not mapped)`),
    ...unavailable
      .filter((capability) => !mapped.some((one) => one === capability))
      .map((capability) => `${capability} (not offered by the server)`),
  ]
  return entries.join(", ")
}

/** The origin line doctor prints: the project a GitLab.com origin names, or the Bitbucket Cloud one. */
function forgeOrigin(kind: "gitlab" | "bitbucket", dir: string): string {
  if (kind === "gitlab") return `GitLab.com ${gitlabOrigin(originOf(dir)).project}`
  return `Bitbucket Cloud ${bitbucketOrigin(originOf(dir)).name}`
}

interface ForgeParts {
  readonly head: string
  readonly server: string
  readonly kind: "gitlab" | "bitbucket"
  readonly base: AdapterBase
  readonly needed: string[]
  readonly resolved: ResolvedAdapter
  readonly siteLine: string
  readonly metaLine: string
  readonly declared: string
}

function forgeParts(input: {
  scope?: string
  id: string
  label: string
  resolved: ResolvedAdapter
}): ForgeParts {
  const { scope, id, label, resolved } = input
  const head = adapterHead(label, resolved)
  const server = typeof resolved.options.server === "string" ? resolved.options.server : ""
  const site = typeof resolved.options.cloudId === "string" && resolved.options.cloudId ? resolved.options.cloudId : undefined
  const kind = resolved.name === "gitlab" ? "gitlab" : "bitbucket"
  const actions = forgeActions(resolved.options.operations)
  const unavailable = Array.isArray(resolved.options.not_offered) ? resolved.options.not_offered.map(String) : []
  const declaredActions = actions.join(", ") || "none"
  const notOffered = notOfferedList(resolved.options.operations, unavailable)
  const declared = notOffered.length > 0 ? `actions ${declaredActions} · not offered: ${notOffered}` : `actions ${declaredActions}`
  const needed = toolsOf(resolved)
  const metas = [...new Set(needed)].filter((tool) => tool.startsWith("execute"))
  const base: AdapterBase = {
    id, port: "forge", ...(scope ? { scope } : {}), doctorArea: "forge", ...adapterMetadata(resolved),
  }
  return {
    head, server, kind, base, needed, resolved, declared,
    siteLine: site ? ` · site ${site}` : "",
    metaLine: metas.length > 0 ? ` · meta-tools ${metas.join(", ")}` : "",
  }
}

function validateForge(project: PrerequisiteProject, repo: string, kind: "gitlab" | "bitbucket"): { ok: true; origin: string } | { ok: false; error: unknown } {
  try {
    const origin = forgeOrigin(kind, project.repoDir(repo))
    // The port validates its operation map and origin when it is built: doctor names a missing read
    // operation or a host the preset refuses before a run reaches the command that would fail on it.
    project.forgeFor(repo)
    return { ok: true, origin }
  } catch (error) {
    return { ok: false, error }
  }
}

function forgeOriginAdvice(kind: "gitlab" | "bitbucket"): string {
  return kind === "gitlab"
    ? "Point `origin` at a GitLab.com repository (gitlab.com) and complete `forge.options.operations`"
    : "Point `origin` at a Bitbucket Cloud repository (bitbucket.org) and complete `forge.options.operations`"
}

function forgeKindLabel(kind: "gitlab" | "bitbucket"): string {
  return kind === "gitlab" ? "GitLab" : "Bitbucket"
}

function forgeDoctorLine(parts: ForgeParts, origin: string): string {
  return `${parts.head} · MCP server ${parts.server}${parts.siteLine} · ${origin} · ${parts.declared}${parts.metaLine}`
}

function forgeEmptyToolsItem(parts: ForgeParts, line: string, offered: string[]): PrerequisiteItem {
  const retry = "Then run `/reload` and `/dev-rover doctor` again."
  return item({
    ...parts.base, status: "error", server: parts.server, requiredTools: parts.needed, offeredTools: offered, missingTools: parts.needed,
    doctorLine: `${parts.head} · MCP server "${parts.server}" offers no tools: configure it in OpenCode and sign in (/mcps)`,
    action: `**MCP server \`${parts.server}\` is unavailable.** Open \`/mcps\` in OpenCode and connect or sign in for the ${forgeKindLabel(parts.kind)} server, or check its name in \`/dev-rover setup\`. ${retry}`,
  })
}

function forgeCapabilitiesByTool(operations: unknown): Map<string, string[]> {
  const byTool = new Map<string, string[]>()
  for (const { capability, tools: names } of capabilityTools(operations)) {
    for (const name of names) byTool.set(name, [...(byTool.get(name) ?? []), capability])
  }
  return byTool
}

function forgeMissingNamed(byTool: Map<string, string[]>, tool: string): string {
  const capabilities = byTool.get(tool)
  return capabilities !== undefined && capabilities.length > 0 ? `${capabilities.join(" & ")} (${tool})` : tool
}

function forgeMissingToolsItem(parts: ForgeParts, line: string, offered: string[], missing: string[]): PrerequisiteItem {
  const byTool = forgeCapabilitiesByTool(parts.resolved.options.operations)
  const named = missing.map((tool) => forgeMissingNamed(byTool, tool))
  const toolset = parts.kind === "gitlab"
    ? " On the GitLab MCP server enable the `merge_requests` and `core` toolsets (`GITLAB_TOOLSETS=merge_requests,core`) and check that `forge.options.server` names it."
    : ""
  const retry = "Then run `/reload` and `/dev-rover doctor` again."
  return item({
    ...parts.base, status: "error", server: parts.server, requiredTools: parts.needed, offeredTools: offered, missingTools: missing,
    doctorLine: `${parts.head} · MCP server "${parts.server}" lacks: ${named.join(", ")}`,
    action: `**MCP server \`${parts.server}\` is missing tools.** Enable the tools listed above, or remove from \`forge.options.operations\` the operation that needs one, so that capability is not offered.${toolset} ${retry}`,
  })
}

function forgeToolsItem(parts: ForgeParts, line: string, offered: string[]): PrerequisiteItem {
  if (offered.length === 0) return forgeEmptyToolsItem(parts, line, offered)
  const missing = parts.needed.filter((tool) => !offered.includes(tool))
  if (missing.length === 0) {
    return item({
      ...parts.base, status: "ok", server: parts.server, requiredTools: parts.needed, offeredTools: offered, missingTools: [],
      doctorLine: `${line} · ${parts.needed.length} tools found`,
    })
  }
  return forgeMissingToolsItem(parts, line, offered, missing)
}

async function evaluateMcpForge(input: {
  project: PrerequisiteProject
  repo: string
  scope?: string
  id: string
  label: string
  resolved: ResolvedAdapter
  options: PrerequisiteOptions
}): Promise<PrerequisiteItem> {
  const parts = forgeParts({ ...(input.scope ? { scope: input.scope } : {}), id: input.id, label: input.label, resolved: input.resolved })
  const validation = validateForge(input.project, input.repo, parts.kind)
  if (!validation.ok) {
    return item({
      ...parts.base, status: "error",
      doctorLine: `${parts.head} · ${errorText(validation.error)}`,
      action: `**The forge cannot serve this repository.** ${forgeOriginAdvice(parts.kind)}, then run doctor again.`,
    })
  }
  const line = forgeDoctorLine(parts, validation.origin)
  const probe = input.options.serverFor?.(parts.server)
  if (probe && probe.status !== "connected") {
    const status = serverStatusItem({
      port: "forge", id: input.id, ...(input.scope ? { scope: input.scope } : {}), resolved: input.resolved, server: parts.server, head: parts.head, probe, requiredTools: parts.needed,
    })
    return { ...status, doctorLine: line }
  }
  const toolsResult = await toolProbeResult(input.options.toolsFor, parts.server)
  if (toolsResult.status !== "ok") {
    return toolsUnknownItem({ base: parts.base, server: parts.server, needed: parts.needed, doctorLine: line, result: toolsResult })
  }
  return forgeToolsItem(parts, line, [...toolsResult.tools])
}

function forgeFailureItem(input: { scope?: string; label: string; id: string; error: unknown }): PrerequisiteItem {
  const { scope, label, id, error } = input
  return item({
    id, port: "forge", ...(scope ? { scope } : {}), status: "error", doctorArea: "forge",
    doctorLine: `${label.padEnd(13)} ${errorText(error)}`,
    action: "**The forge settings need attention.** Fix `forge.adapter` and its options in the project configuration or that repository's `repo.jsonc`.",
  })
}

async function evaluateForgeRepo(project: PrerequisiteProject, repo: string, options: PrerequisiteOptions): Promise<PrerequisiteItem | undefined> {
  const scope = repo === DEFAULT_REPO ? undefined : repo
  const label = scope === undefined ? "forge" : `forge (${scope})`
  const id = scope === undefined ? "forge.adapter" : `forge.adapter.${scope}`
  try {
    const resolved = resolveAdapter("forge", project.repoConfig(repo).forge, { projectDir: project.dir, packages: project.config.adapters })
    if (resolved.base !== "mcp") return undefined
    return await evaluateMcpForge({
      project, repo, ...(scope ? { scope } : {}), id, label, resolved, options,
    })
  } catch (error) {
    return forgeFailureItem({ ...(scope ? { scope } : {}), label, id, error })
  }
}

async function evaluateForges(project: PrerequisiteProject, repos: string[], options: PrerequisiteOptions): Promise<PrerequisiteItem[]> {
  const results: PrerequisiteItem[] = []
  for (const repo of adaptersOf(repos)) {
    const result = await evaluateForgeRepo(project, repo, options)
    if (result) results.push(result)
  }
  return results
}

function describeReleaseFailure(repo: string, error: unknown): PrerequisiteItem {
  const scope = repo === DEFAULT_REPO ? undefined : repo
  const name = scope === undefined ? "" : `${scope}: `
  const forRepo = scope === undefined ? "" : ` for \`${scope}\``
  const where = scope === undefined ? " in `/dev-rover setup` → Release" : " in that repository's `repo.jsonc`"
  return item({
    id: scope === undefined ? "release.adapter" : `release.adapter.${scope}`,
    port: "release", ...(scope ? { scope } : {}), status: "error", doctorArea: "release",
    doctorLine: `release       ${name}${errorText(error)}`,
    action: `**Release settings${forRepo} need attention.** Fix the adapter or options shown above${where}.`,
  })
}

async function evaluateReleases(project: PrerequisiteProject, repos: string[], options: PrerequisiteOptions): Promise<PrerequisiteItem[]> {
  const results: PrerequisiteItem[] = []
  for (const repo of repos) {
    const scope = repo === DEFAULT_REPO ? undefined : repo
    try {
      const release = project.repoConfig(repo).release
      if (release.adapter === "none" || release.adapter === "skill") continue
      const label = scope === undefined ? "release" : `release (${scope})`
      const id = scope === undefined ? "release.adapter" : `release.adapter.${scope}`
      const resolved = resolveAdapter("release", release, { projectDir: project.dir, packages: project.config.adapters })
      results.push(await evaluateAdapter({
        port: "release", id, ...(scope ? { scope } : {}), label, resolved, options,
      }))
    } catch (error) {
      results.push(describeReleaseFailure(repo, error))
    }
  }
  return results
}

function modelsCapabilityIssue(capability: PrerequisiteCapabilityProbe): { reason: string; action: string } {
  if (capability.status === "unavailable") {
    return {
      reason: "the host does not expose provider and model discovery",
      action: "**Model discovery is unavailable in this host.** Check that OpenCode can list its providers and models, then refresh discovery.",
    }
  }
  return {
    reason: capability.detail ?? "the host call failed",
    action: "**Model discovery failed.** Check OpenCode's provider configuration, then refresh discovery.",
  }
}

function modelsUnknownItem(id: string, doctorLine: string, issue: { reason: string; action: string }): PrerequisiteItem {
  return item({
    id, port: "models", status: "unknown", doctorArea: "models", doctorLine,
    message: `Configured models could not be verified: ${issue.reason}`,
    action: issue.action,
  })
}

function driveModeModelItem(config: DevRoverConfig, models: readonly string[]): PrerequisiteItem {
  const modes = config.drive_mode
  const problem = driveModeProblem(modes)
  if (problem) {
    return item({
      id: "models.drive-mode", port: "models", status: "error", doctorArea: "models",
      doctorLine: `models        default ${problem}`,
      action: `**No model is set for the default drive mode \`${modes.default}\`.** Open \`/dev-rover setup\` → AI Models and map that tier, or select \`manual\` to use the session model.`,
    })
  }
  const mapped = DRIVE_LAYERS.filter((layer) => modes[layer])
  const missing = mapped.flatMap((layer) => {
    const model = layerModel(modes, layer)!
    return models.includes(`${model.providerID}/${model.id}`) ? [] : [`${layer} ${model.providerID}/${model.id}`]
  })
  if (missing.length > 0) {
    return item({
      id: "models.drive-mode", port: "models", status: "error", doctorArea: "models", missingModels: missing,
      doctorLine: `models        not offered by OpenCode: ${missing.join(", ")}`,
      action: "**One or more configured models are unavailable.** Open `/dev-rover setup` → AI Models and replace the mappings listed above with models available in OpenCode.",
    })
  }
  const listed = mapped.map((layer) => `${layer} ${modes[layer]}`).join(", ")
  if (modes.default === "manual") {
    const mappedNote = listed ? ` (mapped: ${listed})` : ""
    return item({
      id: "models.drive-mode", port: "models", status: "ok", doctorArea: "models",
      doctorLine: `models        default drive mode "manual": every role uses the model of the session${mappedNote}`,
    })
  }
  const layers = allowedLayers(modes).map((layer) => `${layer} ${modes[layer]}`).join(", ")
  return item({
    id: "models.drive-mode", port: "models", status: "ok", doctorArea: "models",
    doctorLine: `models        default drive mode "${modes.default}": at most ${layers}`,
  })
}

function routerModelItem(config: DevRoverConfig, models: readonly string[]): PrerequisiteItem {
  const modes = config.drive_mode
  if (modes.default === "manual") {
    return item({
      id: "models.router", port: "models", status: "ok", doctorArea: "models",
      doctorLine: `router        off: drive mode "manual" gives every role the model of the session`,
    })
  }
  const offered = allowedLayers(modes)
  if (offered.length < 2) {
    return item({
      id: "models.router", port: "models", status: "ok", doctorArea: "models",
      doctorLine: `router        not needed: drive mode "${modes.default}" allows one model`,
    })
  }
  const model = routerModel(config)
  const name = formatModelRef(model)
  if (model !== "inherit" && !models.includes(`${model.providerID}/${model.id}`)) {
    return item({
      id: "models.router", port: "models", status: "error", doctorArea: "models",
      doctorLine: `router        ${name} is not offered by OpenCode: set router.model`,
      action: "**The model that picks a tier is unavailable.** In Setup → AI Models, set Router model to an available model or `inherit` to use the session model.",
    })
  }
  return item({
    id: "models.router", port: "models", status: "ok", doctorArea: "models",
    doctorLine: `router        ${name} picks among ${offered.join(", ")} for each assignment`,
  })
}

function evaluateModels(config: DevRoverConfig, models: readonly string[], capability: PrerequisiteCapabilityProbe): PrerequisiteItem[] {
  if (capability.status !== "ok") {
    const issue = modelsCapabilityIssue(capability)
    return [
      modelsUnknownItem("models.drive-mode", "models        could not verify offered models", issue),
      modelsUnknownItem("models.router", "router        could not verify offered models", issue),
    ]
  }
  return [driveModeModelItem(config, models), routerModelItem(config, models)]
}

interface ReleaseSkillRef {
  readonly itemId: string
  readonly scope?: string
  readonly id: string
  readonly where: string
}

function releaseSkillRef(project: PrerequisiteProject, repo: string): ReleaseSkillRef | undefined {
  try {
    const release = project.repoConfig(repo).release
    if (release.adapter !== "skill") return undefined
    const id = String(release.options.skill)
    const scope = repo === DEFAULT_REPO ? undefined : repo
    const where = scope === undefined ? "" : ` of ${scope}`
    return { itemId: scope === undefined ? "skills.release" : `skills.release.${scope}`, ...(scope ? { scope } : {}), id, where }
  } catch {
    return undefined
  }
}

function skillsCapabilityIssue(capability: PrerequisiteCapabilityProbe): { reason: string; action: string } {
  if (capability.status === "unavailable") {
    return {
      reason: "the host does not expose installed skills",
      action: "**Skill discovery is unavailable in this host.** Check that OpenCode can list installed skills, then refresh discovery.",
    }
  }
  return {
    reason: capability.detail ?? "the host call failed",
    action: "**Skill discovery failed.** Check OpenCode's skills configuration, then refresh discovery.",
  }
}

function skillsUnknownItem(input: {
  id: string
  scope?: string
  doctorLine: string
  issue: { reason: string; action: string }
}): PrerequisiteItem {
  return item({
    id: input.id, port: "skills", ...(input.scope ? { scope: input.scope } : {}), status: "unknown", doctorArea: "skills",
    doctorLine: input.doctorLine,
    message: `Installed skills could not be inspected: ${input.issue.reason}`,
    action: input.issue.action,
  })
}

function skillsUnavailableItems(project: PrerequisiteProject, repos: string[], wanted: string[], capability: PrerequisiteCapabilityProbe): PrerequisiteItem[] {
  const issue = skillsCapabilityIssue(capability)
  const results = [skillsUnknownItem({ id: "skills.required", doctorLine: `skills        ${wanted.join(", ")}`, issue })]
  for (const repo of repos) {
    const ref = releaseSkillRef(project, repo)
    if (!ref) continue
    results.push(skillsUnknownItem({
      id: ref.itemId, ...(ref.scope ? { scope: ref.scope } : {}),
      doctorLine: `release       skill ${ref.id}${ref.where}`, issue,
    }))
  }
  return results
}

function requiredSkillsItem(wanted: string[], skills: readonly string[]): PrerequisiteItem {
  const absent = wanted.filter((id) => !skills.includes(id))
  if (absent.length === 0) {
    return item({
      id: "skills.required", port: "skills", status: "ok", doctorArea: "skills",
      doctorLine: `skills        ${wanted.join(", ")}`,
      message: `skills: ${wanted.join(", ")}`,
    })
  }
  return item({
    id: "skills.required", port: "skills", status: "warning", doctorArea: "skills",
    doctorLine: `skills        missing: ${absent.join(", ")} — the sessions run without them; install with: npx skills add addyosmani/agent-skills`,
    message: `missing skills: ${absent.join(", ")}`,
    action: "**Recommended skills are missing.** Runs can continue without them. To install them, run `npx skills add addyosmani/agent-skills`.",
  })
}

function releaseSkillItem(ref: ReleaseSkillRef, skills: readonly string[]): PrerequisiteItem {
  const base = { id: ref.itemId, port: "skills" as const, ...(ref.scope ? { scope: ref.scope } : {}), doctorArea: "release" }
  if (skills.includes(ref.id)) {
    return item({ ...base, status: "ok", doctorLine: `release       skill ${ref.id}${ref.where}` })
  }
  return item({
    ...base, status: "error",
    doctorLine: `release       skill ${ref.id}${ref.where} not found: the [release] legs would fail`,
    action: `**Release skill \`${ref.id}\`${ref.where} isn't installed.** Install it in OpenCode or choose an available skill or a different release adapter.`,
  })
}

function evaluateSkills(project: PrerequisiteProject, repos: string[], skills: readonly string[], capability: PrerequisiteCapabilityProbe): PrerequisiteItem[] {
  const wanted = requiredSkills(project.config)
  if (capability.status !== "ok") return skillsUnavailableItems(project, repos, wanted, capability)
  const results = [requiredSkillsItem(wanted, skills)]
  for (const repo of repos) {
    const ref = releaseSkillRef(project, repo)
    if (ref) results.push(releaseSkillItem(ref, skills))
  }
  return results
}

function evaluateConfigWarnings(project: PrerequisiteProject): PrerequisiteItem[] {
  return project.warnings.map((warning, index) => item({
    id: `config.warning.${index + 1}`,
    port: "config",
    status: "warning",
    doctorArea: "config",
    doctorLine: `config        ${warning}`,
    message: warning,
    action: "**A configuration value could not be loaded.** Set the missing environment variable or restore the referenced file listed above.",
  }))
}

/**
 * Evaluates the shared environment prerequisites: adapter resolution and MCP checks for tracker,
 * CI, forge and release, required and release skills, drive-mode/router models and substitution
 * warnings. It performs no subprocess, network or MCP calls; host capabilities come as probe results.
 */
export async function evaluatePrerequisites(project: PrerequisiteProject, options: PrerequisiteOptions = {}): Promise<PrerequisiteItem[]> {
  const repos = projectRepos(project)
  const models = options.models ?? []
  const skills = options.skills ?? []
  const modelsProbe = options.modelsProbe ?? { status: "ok" }
  const skillsProbe = options.skillsProbe ?? { status: "ok" }
  return [
    ...await evaluateTracker(project, options),
    ...await evaluateCis(project, repos, options),
    ...await evaluateForges(project, repos, options),
    ...await evaluateReleases(project, repos, options),
    ...evaluateModels(project.config, models, modelsProbe),
    ...evaluateSkills(project, repos, skills, skillsProbe),
    ...evaluateConfigWarnings(project),
  ]
}
