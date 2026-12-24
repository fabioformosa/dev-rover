import { existsSync, readFileSync } from "node:fs"
import { homedir } from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { exec } from "../adapters/exec.ts"
import { absentActions, bitbucketOrigin, capabilityTools, forgeActions, forgeCapabilities } from "../adapters/forge-ops.ts"
import { gitlabOrigin } from "../adapters/gitlab-forge.ts"
import { GITHUB_ISSUES_TOOLS } from "../adapters/github-issues.ts"
import { resolveAdapter, sameModule, toolsOf, type ResolvedAdapter } from "../adapters/registry.ts"
import { hasBoardSprintResolution } from "../adapters/sprint-resolution.ts"
import { captureFields, type CaptureField } from "../config/capture-fields.ts"
import { isPlainObject } from "../config/jsonc.ts"
import { allowedLayers, ConfigError, DRIVE_LAYERS, driveModeProblem, formatModelRef, layerModel, type CheckConfig, type DevRoverConfig, type LoadOptions } from "../config/index.ts"
import { resolveEffectiveConfig } from "../application/config-provenance.ts"
import { workflowProblem } from "../config/workflow.ts"
import { compareHook, describeOverlap, prePushHook } from "../adapters/hooks.ts"
import { originOf } from "../repos/index.ts"
import { templateProblems, type TemplateProblem } from "../template/index.ts"
import { githubRepository } from "../../presets/github/forge.ts"
import { configSourceLabel, hubRepoFile } from "../config/load.ts"
import { actionsBlock, type Action } from "./presentation.ts"
import { DEFAULT_REPO } from "../engine/types.ts"
import type { Project } from "./project.ts"
import { routerModel } from "./router.ts"
import { requiredSkills } from "./skills.ts"
import { GITHUB_ISSUES_MCP_SETUP } from "./tools.ts"

export interface DoctorInput {
  project: Project
  /** "provider/model" of every model OpenCode offers. */
  models: string[]
  /** Ids of the skills OpenCode can load. */
  skills: string[]
  /** The tools an MCP server offers in this OpenCode. */
  tools?: (server: string) => Promise<string[]>
  /** Where the global OpenCode configuration lives: `XDG_CONFIG_HOME` decides it. */
  env?: Record<string, string | undefined>
}

export interface DoctorFinding {
  severity: "error" | "warning"
  area: string
  action: string
}

interface DoctorCheck {
  line: string
  finding?: DoctorFinding
}

type AdapterPort = "tracker" | "ci" | "release"

export interface DoctorReport {
  lines: string[]
  findings: DoctorFinding[]
}

function ok(line: string): DoctorCheck {
  return { line: `✓ ${line}` }
}

function issue(severity: DoctorFinding["severity"], area: string, line: string, action: string): DoctorCheck {
  return { line: `${severity === "error" ? "✗" : "⚠"} ${line}`, finding: { severity, area, action } }
}

function sentence(text: string): string {
  return text.endsWith(".") ? text : `${text}.`
}

/** A failure as the report says it, naming the configuration problems whose text carries the cause. */
function errorText(error: unknown): string {
  if (error instanceof ConfigError) return `dev-rover configuration problems:\n${error.message}`
  return error instanceof Error ? error.message : String(error)
}

/** What `origin`'s HEAD names: the target branch of a repository whose configuration leaves it open. */
async function remoteDefaultBranch(dir: string): Promise<string | undefined> {
  const head = await exec("git", ["ls-remote", "--symref", "origin", "HEAD"], { cwd: dir, timeout: 30_000 })
  return head.code === 0 ? /^ref:\s+refs\/heads\/(\S+)\s+HEAD$/m.exec(head.stdout)?.[1] : undefined
}

/** The report of a doctor that could not check the project; unresolved template references are named one by one. */
export function doctorFailure(detail: string, action: string, problems: TemplateProblem[] = []): DoctorReport {
  const checks = problems.length > 0
    ? problems.map(({ file, key, reason }) => issue("error", "config", `config        ${file} · ${key}: ${reason}`,
      `**Fix \`${key}\` in \`${file}\`.** ${sentence(reason)} Choose a built-in template name (\`builtin:<name>\`) or a Markdown file under \`.dev-rover/\`, then run \`/dev-rover doctor\` again.`))
    : [issue("error", "config", `doctor        ${detail}`, action)]
  return { lines: checks.map(({ line }) => line), findings: checks.flatMap(({ finding }) => finding ? [finding] : []) }
}

/**
 * The report when the project does not load. A template reference that does not resolve is named with
 * the file and the setting key that hold it, instead of failing with the template loader's message.
 */
export function projectFailure(
  dir: string,
  error: unknown,
  options: Pick<LoadOptions, "userConfigPath" | "onSubstitution" | "fileContents"> = {},
): DoctorReport {
  const message = errorText(error)
  const action = error instanceof ConfigError && error.issues.some(({ message }) => message.includes("run /dev-rover setup"))
    ? "**Configuration is incomplete.** Run `/dev-rover setup` to create or complete it."
    : "**Doctor could not complete its checks.** Fix the setting or integration named above, then run `/dev-rover doctor` again."
  let problems: TemplateProblem[] = []
  try {
    // The configuration alone loads without the templates: it names the references that do not resolve.
    const { config, sources } = resolveEffectiveConfig({ projectDir: dir, repoDir: dir, ...options })
    problems = templateProblems(config, sources, dir)
  } catch {
    // The configuration does not load for another reason: report that error instead.
  }
  return doctorFailure(message, action, problems)
}

export function renderDoctorReport(report: DoctorReport): string {
  const actions: Action[] = (["error", "warning"] as const).flatMap((severity) =>
    report.findings.filter((finding) => finding.severity === severity).map((finding) => ({
      kind: severity === "error" ? "error" as const : "warning" as const,
      label: areaLabel(finding.area),
      detail: finding.action,
    })))
  const verdict = actions.length
    ? actionsBlock(actions)
    : "**No problems found by doctor.** Start with `/dev-rover explore new <idea>`, or use `/dev-rover plan <ID>` for an existing task."
  return [`\`\`\`text\n${report.lines.join("\n")}\n\`\`\``, verdict].join("\n\n")
}

/** A finding area as the short label of its row: `ci` and `mcp` keep their capitals. */
function areaLabel(area: string): string {
  if (area === "ci") return "CI"
  if (area === "mcp") return "MCP"
  return `${area.charAt(0).toUpperCase()}${area.slice(1)}`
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

/** One line per port: the adapter, where it comes from, and for MCP the tools it needs. */
async function describeAdapter(port: AdapterPort, label: string, resolved: ResolvedAdapter, tools?: DoctorInput["tools"]): Promise<DoctorCheck> {
  const githubIssues = isGithubIssues(port, resolved)
  const head = adapterHead(label, resolved)
  if (resolved.base !== "mcp" && !githubIssues) return ok(head)
  const server = typeof resolved.options.server === "string" ? resolved.options.server : ""
  if (!tools) return ok(`${head} · MCP server ${server}`)
  const offered = await tools(server)
  const hint = actionsHint(port, resolved, server)
  const retryIssues = "Then run `/reload` and `/dev-rover doctor` again."
  if (offered.length === 0) {
    const actions = hint ? ` If Actions tools are still missing: ${hint}` : ""
    const issues = githubIssues ? ` If GitHub Issues tools are still missing: ${GITHUB_ISSUES_MCP_SETUP} ${retryIssues}` : ""
    return issue("error", port, `${head} · MCP server "${server}" offers no tools: configure it in OpenCode and sign in (/mcps)`,
      `**MCP server \`${server}\` is unavailable.** Open \`/mcps\` in OpenCode and connect or sign in, or check the server name in \`/dev-rover setup\`.${actions}${issues}`)
  }
  const needed = githubIssues ? GITHUB_ISSUES_TOOLS : toolsOf(resolved)
  const missing = needed.filter((tool) => !offered.includes(tool))
  if (missing.length === 0) return ok(`${head} · MCP server ${server}: ${needed.length} tools found`)
  const fix = githubIssues
    ? githubIssuesFix(missing, retryIssues)
    : hint || "Enable the required tools listed above in OpenCode's server configuration, then run doctor again."
  return issue("error", port, `${head} · MCP server "${server}" lacks: ${missing.join(", ")}`,
    `**MCP server \`${server}\` is missing tools.** ${fix}`)
}

/** Every OpenCode configuration that can carry permission rules: the project's and the global one. */
function permissionFiles(projectDir: string, env: Record<string, string | undefined>): string[] {
  const base = env.XDG_CONFIG_HOME ?? path.join(homedir(), ".config")
  return [projectDir, path.join(projectDir, ".opencode"), path.join(base, "opencode")]
    .flatMap((dir) => ["opencode.json", "opencode.jsonc"].map((name) => path.join(dir, name)))
}

/**
 * Whether one OpenCode configuration declares a dev-rover gate. A scan of the file, not a merged
 * ruleset: the plugin API exposes no rules, so a rule supplied by another layer stays invisible.
 */
function declaresGate(file: string): boolean {
  if (!existsSync(file)) return false
  try {
    return /"action"\s*:\s*"dev-rover\.[^"]*"/.test(readFileSync(file, "utf8"))
  } catch {
    return false
  }
}

/**
 * The gates are ordinary permissions now: with no rule they proceed without asking. Doctor cannot
 * read the merged rules, so it says when neither configuration it can see declares one.
 */
function describeGatePermissions(projectDir: string, env: Record<string, string | undefined>): DoctorCheck {
  const files = permissionFiles(projectDir, env)
  const declared = files.filter(declaresGate).map((file) => configSourceLabel(file, projectDir))
  if (declared.length > 0) return ok(`permissions   gates declared in ${declared.join(", ")}`)
  return issue("warning", "permission", "permissions   no dev-rover.* permission in the project's or the global opencode.json(c): every gate proceeds without asking",
    "**The dev-rover gates are not configured.** A run then merges and pushes without asking. Add `\"permissions\"` with an `ask` rule for the gates you want to confirm — in the project's `opencode.json(c)` (the root or `.opencode/`) or the global one (`~/.config/opencode/`): the `ask` rules in `docs/getting-started.md` reproduce the previous behaviour, and `docs/reference.md` lists every action and its resource. Then run `/dev-rover doctor` again.")
}

/** What would stop a run, checked before a run finds it. */
export async function doctor({ project, models, skills, tools, env = process.env }: DoctorInput): Promise<DoctorReport> {
  const { config } = project
  const results = [ok(`config        ${path.join(project.dir, ".dev-rover", "config.jsonc")}`)]
  for (const warning of project.warnings) results.push(issue("warning", "config", `config        ${warning}`,
    "**A configuration value could not be loaded.** Set the missing environment variable or restore the referenced file listed above."))
  const templates = Object.entries(config.plan.templates).map(([type, ref]) => `${type === "*" ? "any" : type}: ${ref}`)
  results.push(ok(`work item templates: ${templates.join(" · ")}`))
  results.push(describeGatePermissions(project.dir, env))

  const tracker = resolveAdapter("tracker", config.tracker, { projectDir: project.dir, packages: config.adapters })
  results.push(...await describeTracker(project, tracker, tools), describeCaptureFields(tracker))

  if (config.repos?.catalog || config.repos?.resolve) {
    results.push(issue("warning", "config", "config        repos.catalog / repos.resolve are ignored: repository paths come from discovery",
      "**`repos.catalog` and `repos.resolve` are no longer used.** Remove them: dev-rover finds the repositories under `repos.discovery.roots` and names them by their `origin`, so a path is never committed."))
  }
  const roots = config.repos?.discovery?.roots ?? ["."]
  const configured = project.discovered.filter((hit) => existsSync(path.join(hit.path, ".dev-rover", "repo.jsonc")) || existsSync(hubRepoFile(project.dir, hit.name)))
  const repos = [DEFAULT_REPO, ...configured.map((hit) => hit.name)]
  results.push(
    describeDiscovery(project, roots, configured.length),
    ...await describeRepositories(project, repos),
    ...await describeCis(project, repos, tools),
    ...await describeWorkflows(project, repos),
    ...await describeForges(project, repos, tools),
    ...await describeReleases(project, repos, tools),
    ok(`worktrees     ${path.resolve(project.dir, config.vcs.worktrees)}`),
    describeModels(config, models),
    describeRouter(config, models),
    ...describeSkillChecks(project, repos, skills),
  )
  return { lines: results.map(({ line }) => line), findings: results.flatMap(({ finding }) => finding ? [finding] : []) }
}

/** The tracker line, or the folder a local tracker still lacks. */
async function describeTracker(project: Project, tracker: ResolvedAdapter, tools: DoctorInput["tools"]): Promise<DoctorCheck[]> {
  if (tracker.base !== "local-md") return [await describeAdapter("tracker", "tracker", tracker, tools)]
  const dir = typeof tracker.options.dir === "string" ? tracker.options.dir : "tasks"
  const line = `tracker       local-md in ${dir}`
  if (existsSync(path.resolve(project.dir, dir))) return [ok(line)]
  return [issue("warning", "tracker", `${line}: the folder does not exist yet (explore creates it)`,
    `**The work item folder \`${dir}\` doesn't exist yet.** That's normal for a new project: \`/dev-rover explore new <idea>\` creates it. If you already have tasks, point Setup → Task Tracker at their folder.`)]
}

/** The repositories discovery found, and how many carry settings of their own. */
function describeDiscovery(project: Project, roots: string[], configured: number): DoctorCheck {
  const under = roots.join(", ")
  if (project.discovered.length === 0) {
    return issue("warning", "repository", `repositories  no git repository under ${under}`,
      `**No repository was found.** Add the directories that hold your clones to \`repos.discovery.roots\`, and make sure each has an \`origin\`.`)
  }
  const unchecked = project.discovered.length - configured
  const derived = unchecked > 0 ? `, ${unchecked} with derived settings only (checked when a run uses them)` : ""
  return ok(`repositories  ${project.discovered.length} found under ${under}: ${configured} with their own settings${derived}`)
}

/** Every repository of the project, one block of lines each: its origin, main branch, checks and hook. */
async function describeRepositories(project: Project, repos: string[]): Promise<DoctorCheck[]> {
  const results: DoctorCheck[] = []
  for (const repo of repos) results.push(...await describeRepository(project, repo, repos.length > 1))
  return results
}

async function describeRepository(project: Project, repo: string, hub: boolean): Promise<DoctorCheck[]> {
  const label = repo === DEFAULT_REPO ? "repository" : `repo ${repo}`
  try {
    const dir = project.repoDir(repo)
    const remote = await exec("git", ["remote", "get-url", "origin"], { cwd: dir })
    const main = project.repoConfig(repo).vcs.main_branch ?? (remote.code === 0 ? await remoteDefaultBranch(dir) : undefined) ?? "main"
    if (remote.code !== 0) {
      const rootWithoutOrigin = repo === DEFAULT_REPO && hub
      if (rootWithoutOrigin) return [noOrigin(label, dir, true)]
      return [noOrigin(label, dir, false), ...await describeChecks(project, repo, label, dir, main, false)]
    }
    return await describeChecks(project, repo, label, dir, main, true)
  } catch (error) {
    return [issue("error", "repository", `${label.padEnd(13)} ${String(error)}`,
      `**Couldn't check ${label}.** Verify its path and configuration from the error above, and make sure Git is installed.`)]
  }
}

/** A repository without `origin`: a warning for a hub root, an error for one that must push. */
function noOrigin(label: string, dir: string, root: boolean): DoctorCheck {
  const severity = root ? "warning" : "error"
  const action = root
    ? "**The project root has no `origin`.** Ignore this if only the configured child repositories receive changes; otherwise add the root's Git remote."
    : `**${label} has no Git remote named \`origin\`.** From \`${dir}\`, run \`git remote add origin <repo-url>\` with the repository's push URL.`
  return issue(severity, "repository", `${label.padEnd(13)} ${dir}: no remote "origin" (dev-rover merges by pushing to it)`, action)
}

/** The configured checks of a repository, their effective ceiling and where it comes from, and the pre-push hook that may repeat them. */
async function describeChecks(project: Project, repo: string, label: string, dir: string, main: string, hasOrigin: boolean): Promise<DoctorCheck[]> {
  const results: DoctorCheck[] = []
  const config = project.repoConfig(repo)
  const checks = config.checks
  const sources = project.repoSources(repo)
  const from = sources.checks
  const line = `${label.padEnd(13)} ${dir} · main ${main} · checks: `
  const source = from && from !== "default" ? ` (${from})` : ""
  const ceilings = checks.map((check) => {
    const declared = check.timeout
    const value = declared ?? config.run.check_timeout
    const ceilingSource = declared ? sources.checks ?? "default" : sources["run.check_timeout"] ?? "default"
    return `${check.id} (${value}, ${ceilingSource})`
  })
  if (checks.length === 0) {
    results.push(from && from !== "default"
      ? ok(`${line}none, as ${from} says`)
      : issue("warning", "repository", `${line}none found in the build files (a run will ask for them)`,
        `**${label} has no local checks.** No build file states them: set the commands that verify a change in \`${path.join(dir, ".dev-rover", "repo.jsonc")}\` under \`checks\`, or \`[]\` if the repository has none.`))
  } else if (hasOrigin) results.push(ok(`${line}${ceilings.join(", ")}${source}`))
  results.push(...await describePrePushHook(label, dir, checks))
  return results
}

/** The pre-push hook of a repository, and the checks it runs twice before every push. */
async function describePrePushHook(label: string, dir: string, checks: CheckConfig[]): Promise<DoctorCheck[]> {
  const hook = await prePushHook(dir)
  if (!hook) return []
  const overlap = compareHook(hook, checks)
  const repeated = describeOverlap(label, hook, overlap)
  if (repeated) {
    return [issue("warning", "repository", `${label.padEnd(13)} pre-push hook ${hook.file} repeats ${overlap.repeated.map((r) => r.check).join(", ")}: they run twice before every push`,
      `**${repeated}** To run them once, remove them from the hook or from the checks; or keep both if the time is acceptable.`)]
  }
  const only = overlap.hookOnly.length ? ` (only in the hook: ${overlap.hookOnly.join(", ")})` : ""
  return [ok(`${label.padEnd(13)} pre-push hook ${hook.file}: repeats no check${only}`)]
}

/** The repositories with an adapter of their own: the project alone, or the children of a hub. */
function adaptersOf(repos: string[]): string[] {
  return repos.length === 1 ? repos : repos.slice(1)
}

/** Where to fix a CI adapter of a repository: Setup for the project, its repo.jsonc for a child. */
function ciFix(repo: string): string {
  return repo === DEFAULT_REPO ? "Open `/dev-rover setup` → CI" : `Edit the CI options in the \`${repo}\` repository's \`repo.jsonc\``
}

/** The CI adapter of every repository, checked against the tools its MCP server offers. */
async function describeCis(project: Project, repos: string[], tools: DoctorInput["tools"]): Promise<DoctorCheck[]> {
  const results: DoctorCheck[] = []
  for (const repo of adaptersOf(repos)) {
    const label = repo === DEFAULT_REPO ? "ci" : `ci (${repo})`
    try {
      results.push(await describeAdapter("ci", label, resolveAdapter("ci", project.repoConfig(repo).ci, { projectDir: project.dir, packages: project.config.adapters }), tools))
    } catch (error) {
      results.push(issue("error", "ci", `${label.padEnd(13)} ${errorText(error)}`,
        `**${label} isn't configured correctly.** ${ciFix(repo)} and fill in the missing settings shown above.`))
    }
  }
  return results
}

/** The workflows of every repository, as the merge and CI expectations they set. */
async function describeWorkflows(project: Project, repos: string[]): Promise<DoctorCheck[]> {
  const results: DoctorCheck[] = []
  for (const repo of adaptersOf(repos)) {
    const label = repo === DEFAULT_REPO ? "workflow" : `workflow (${repo})`
    try {
      const effective = project.repoConfig(repo)
      const problem = workflowProblem(effective)
      if (problem) {
        results.push(issue("error", "repository", `${label}: ${problem}`, `**${label} is inconsistent.** ${problem}.`))
        continue
      }
      results.push(...await describeWorkflow(project, repo, label, effective))
    } catch (error) {
      const problem = errorText(error)
      results.push(issue("error", "repository", `${label}: ${problem}`, `**${label} needs attention.** ${problem}.`))
    }
  }
  return results
}

/** The pull-request merge and branch-CI expectations of one repository's workflow. */
async function describeWorkflow(project: Project, repo: string, label: string, effective: DevRoverConfig): Promise<DoctorCheck[]> {
  const results: DoctorCheck[] = []
  if (effective.vcs.merge.mode === "pull-request") {
    project.forgeFor(repo)
    if (effective.forge.adapter === "github") {
      await githubRepository(project.repoDir(repo))
      const auth = await exec("gh", ["auth", "status", "--hostname", "github.com"], {
        cwd: project.repoDir(repo), timeout: 15_000, env: { GH_PROMPT_DISABLED: "1" },
      }).catch(() => undefined)
      if (auth?.code !== 0) throw new Error("install GitHub CLI and authenticate with `gh auth login --hostname github.com`")
    }
    results.push(ok(`${label}: manual pull request merge (${effective.forge.adapter})`))
  }
  if (effective.ci.adapter !== "none" && effective.run.ci.run_on.includes("branch")) {
    results.push(ok(`${label}: branch CI expects push runs matching vcs.branch "${effective.vcs.branch}" (pipeline trigger not verified)`))
  }
  return results
}

/**
 * The forge of every repository: the MCP server it uses, the origin it derives its workspace from and
 * the actions its mapped operations declare. An operation left out is named here as the capability it
 * does not offer; a mapped one whose tool the server lacks is an error before a run reaches it.
 */
async function describeForges(project: Project, repos: string[], tools: DoctorInput["tools"]): Promise<DoctorCheck[]> {
  const results: DoctorCheck[] = []
  for (const repo of adaptersOf(repos)) {
    const label = repo === DEFAULT_REPO ? "forge" : `forge (${repo})`
    try {
      const resolved = resolveAdapter("forge", project.repoConfig(repo).forge, { projectDir: project.dir, packages: project.config.adapters })
      if (resolved.base !== "mcp") continue
      results.push(await describeMcpForge(project, repo, label, resolved, tools))
    } catch (error) {
      results.push(issue("error", "forge", `${label.padEnd(13)} ${errorText(error)}`,
        "**The forge settings need attention.** Fix `forge.adapter` and its options in the project configuration or that repository's `repo.jsonc`."))
    }
  }
  return results
}

/** One forge over MCP: server, origin kind, declared actions, and the capabilities the server provides. */
async function describeMcpForge(project: Project, repo: string, label: string, resolved: ResolvedAdapter, tools: DoctorInput["tools"]): Promise<DoctorCheck> {
  const head = adapterHead(label, resolved)
  const server = typeof resolved.options.server === "string" ? resolved.options.server : ""
  const site = typeof resolved.options.cloudId === "string" && resolved.options.cloudId ? resolved.options.cloudId : undefined
  const kind = resolved.name === "gitlab" ? "gitlab" : "bitbucket"
  const actions = forgeActions(resolved.options.operations)
  // A server without the operation at all (the official Bitbucket server has no revoke) is named as
  // such; a capability an operator left out of the map is named as unmapped.
  const unavailable = Array.isArray(resolved.options.not_offered) ? resolved.options.not_offered.map(String) : []
  const declaredActions = actions.join(", ") || "none"
  const notOffered = notOfferedList(resolved.options.operations, unavailable)
  const declared = notOffered.length > 0 ? `actions ${declaredActions} · not offered: ${notOffered}` : `actions ${declaredActions}`
  const metas = [...new Set(toolsOf(resolved))].filter((tool) => tool.startsWith("execute"))
  let origin: string
  try {
    origin = forgeOrigin(kind, project.repoDir(repo))
    // The port validates its operation map and origin when it is built: doctor names a missing read
    // operation or a host the preset refuses before a run reaches the command that would fail on it.
    project.forgeFor(repo)
  } catch (error) {
    const where = kind === "gitlab"
      ? "Point `origin` at a GitLab.com repository (gitlab.com) and complete `forge.options.operations`"
      : "Point `origin` at a Bitbucket Cloud repository (bitbucket.org) and complete `forge.options.operations`"
    return issue("error", "forge", `${head} · ${errorText(error)}`, `**The forge cannot serve this repository.** ${where}, then run doctor again.`)
  }
  const siteLine = site ? ` · site ${site}` : ""
  const metaLine = metas.length > 0 ? ` · meta-tools ${metas.join(", ")}` : ""
  const line = `${head} · MCP server ${server}${siteLine} · ${origin} · ${declared}${metaLine}`
  if (!tools) return ok(line)
  return forgeToolCheck({ head, line, server, kind, resolved, tools })
}

/** The tools the configured server offers, checked against the ones the preset needs. */
async function forgeToolCheck(input: {
  head: string
  line: string
  server: string
  kind: "gitlab" | "bitbucket"
  resolved: ResolvedAdapter
  tools: (server: string) => Promise<string[]>
}): Promise<DoctorCheck> {
  const { head, line, server, kind, resolved, tools } = input
  const retry = "Then run `/reload` and `/dev-rover doctor` again."
  const offered = await tools(server)
  if (offered.length === 0) {
    return issue("error", "forge", `${head} · MCP server "${server}" offers no tools: configure it in OpenCode and sign in (/mcps)`,
      `**MCP server \`${server}\` is unavailable.** Open \`/mcps\` in OpenCode and connect or sign in for the ${kind === "gitlab" ? "GitLab" : "Bitbucket"} server, or check its name in \`/dev-rover setup\`. ${retry}`)
  }
  const capabilitiesOfTool = new Map<string, string[]>()
  for (const { capability, tools: names } of capabilityTools(resolved.options.operations)) {
    for (const name of names) capabilitiesOfTool.set(name, [...(capabilitiesOfTool.get(name) ?? []), capability])
  }
  const needed = toolsOf(resolved)
  const missing = needed.filter((tool) => !offered.includes(tool))
  if (missing.length === 0) return ok(`${line} · ${needed.length} tools found`)
  const named = missing.map((tool) => {
    const capabilities = capabilitiesOfTool.get(tool)
    return capabilities !== undefined && capabilities.length > 0 ? `${capabilities.join(" & ")} (${tool})` : tool
  })
  const toolset = kind === "gitlab"
    ? " On the GitLab MCP server enable the `merge_requests` and `core` toolsets (`GITLAB_TOOLSETS=merge_requests,core`) and check that `forge.options.server` names it."
    : ""
  return issue("error", "forge", `${head} · MCP server "${server}" lacks: ${named.join(", ")}`,
    `**MCP server \`${server}\` is missing tools.** Enable the tools listed above, or remove from \`forge.options.operations\` the operation that needs one, so that capability is not offered.${toolset} ${retry}`)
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

/** The release adapter of every repository, checked against what it needs. */async function describeReleases(project: Project, repos: string[], tools: DoctorInput["tools"]): Promise<DoctorCheck[]> {
  const results: DoctorCheck[] = []
  for (const repo of repos) {
    try {
      const release = project.repoConfig(repo).release
      if (release.adapter === "none" || release.adapter === "skill") continue
      const label = repo === DEFAULT_REPO ? "release" : `release (${repo})`
      results.push(await describeAdapter("release", label, resolveAdapter("release", release, { projectDir: project.dir, packages: project.config.adapters }), tools))
    } catch (error) {
      results.push(describeReleaseFailure(repo, error))
    }
  }
  return results
}

/** The error line of a release adapter that does not resolve, pointing at where its settings live. */
function describeReleaseFailure(repo: string, error: unknown): DoctorCheck {
  const name = repo === DEFAULT_REPO ? "" : `${repo}: `
  const forRepo = repo === DEFAULT_REPO ? "" : ` for \`${repo}\``
  const where = repo === DEFAULT_REPO ? " in `/dev-rover setup` → Release" : " in that repository's `repo.jsonc`"
  return issue("error", "release", `release       ${name}${errorText(error)}`,
    `**Release settings${forRepo} need attention.** Fix the adapter or options shown above${where}.`)
}

/** The skills the run needs, and the release skills that are not installed. */
function describeSkillChecks(project: Project, repos: string[], skills: string[]): DoctorCheck[] {
  const results: DoctorCheck[] = []
  const wanted = requiredSkills(project.config)
  const absent = wanted.filter((id) => !skills.includes(id))
  results.push(absent.length === 0
    ? ok(`skills        ${wanted.join(", ")}`)
    : issue("warning", "skills", `skills        missing: ${absent.join(", ")} — the sessions run without them; install with: npx skills add addyosmani/agent-skills`,
      "**Recommended skills are missing.** Runs can continue without them. To install them, run `npx skills add addyosmani/agent-skills`."))
  for (const repo of repos) {
    try {
      const release = project.repoConfig(repo).release
      if (release.adapter !== "skill") continue
      results.push(describeReleaseSkill(repo, String(release.options.skill), skills))
    } catch {
      // reported with the repository above
    }
  }
  return results
}

function describeReleaseSkill(repo: string, id: string, skills: string[]): DoctorCheck {
  const where = repo === DEFAULT_REPO ? "" : ` of ${repo}`
  if (skills.includes(id)) return ok(`release       skill ${id}${where}`)
  return issue("error", "release", `release       skill ${id}${where} not found: the [release] legs would fail`,
    `**Release skill \`${id}\`${where} isn't installed.** Install it in OpenCode or choose an available skill or a different release adapter.`)
}

/** The capture fields `capture` will ask, and for an operation adapter the ones no argument writes. */
function describeCaptureFields(tracker: ResolvedAdapter): DoctorCheck {
  let fields: CaptureField[]
  try {
    fields = captureFields(tracker.options, tracker.name)
  } catch (error) {
    const detail = errorText(error)
    return issue("error", "tracker", `capture fields  ${detail}`,
      `**The capture fields of \`${tracker.name}\` are invalid.** Fix \`tracker.options.capture.fields\` in its preset or in the project configuration.`)
  }
  if (fields.length === 0) return ok("capture fields: none")
  const line = `capture fields (${tracker.name}): ${fields.map((field) => field.key).join(", ")}`
  // A script adapter validates its own keys when it loads; an operation adapter writes templates.
  if (tracker.base !== "mcp" && tracker.base !== "command") return ok(line)
  const command = tracker.base === "command"
  // A preset with board/sprint lookups consumes `sprint` and `board` in the resolution before create.
  const resolved = hasBoardSprintResolution(tracker.options.operations)
  const consumedByResolution = (key: string) => resolved && (key === "sprint" || key === "board")
  const unused = fields.filter((field) => !consumedByResolution(field.key) && !citesField(tracker.options.operations, field.key, command))
  if (unused.length === 0) return ok(line)
  const keys = unused.map((field) => `"${field.key}"`).join(", ")
  return issue("warning", "tracker", `${line} — no create argument cites: ${unused.map((field) => field.key).join(", ")}`,
    `**The \`${tracker.name}\` preset asks ${keys} but its \`create\` operation never writes them.** Add \`{${unused[0]!.key}}\` to \`options.operations.create.${command ? "run" : "args"}\`, or remove the field from \`capture.fields\`.`)
}

/**
 * Whether a step of the `create` operation cites the field: `{key}`, or an expression using it.
 * Templates live in `args`, `run` and `stdin` alike. A command step that names no `stdin` gets the
 * whole scope as JSON there, so it receives every declared key whatever its command line says.
 */
function citesField(operations: unknown, key: string, command: boolean): boolean {
  if (!isPlainObject(operations) || !isPlainObject(operations.create)) return false
  const create = operations.create
  const steps = Array.isArray(create.steps) ? create.steps : [create]
  const needle = `{${key}}`
  // An `{= expression }` cites the scope entry as `key` or `$key`: `options.key` is another value.
  const expression = new RegExp(`(^|[^A-Za-z0-9_.])${key}(?![A-Za-z0-9_])`)
  let found = false
  const walk = (value: unknown) => {
    if (found) return
    if (typeof value === "string") found = value.includes(needle) || (value.includes("{=") && expression.test(value))
    else if (Array.isArray(value)) value.forEach(walk)
    else if (isPlainObject(value)) Object.values(value).forEach(walk)
  }
  for (const step of steps) {
    if (!isPlainObject(step)) continue
    walk([step.args, step.run, step.stdin])
    // No `stdin`: the command gets the whole scope as JSON, so every declared key arrives.
    if (command && step.stdin === undefined) return true
  }
  return found
}

/** The models of every layer mapped, checked against what OpenCode offers, and the default drive mode. */
function describeModels(config: DevRoverConfig, models: string[]): DoctorCheck {
  const modes = config.drive_mode
  const problem = driveModeProblem(modes)
  if (problem) return issue("error", "models", `models        default ${problem}`,
    `**No model is set for the default drive mode \`${modes.default}\`.** Open \`/dev-rover setup\` → AI Models and map that tier, or select \`manual\` to use the session model.`)
  const mapped = DRIVE_LAYERS.filter((layer) => modes[layer])
  const missing = mapped.flatMap((layer) => {
    const model = layerModel(modes, layer)!
    return models.includes(`${model.providerID}/${model.id}`) ? [] : [`${layer} ${model.providerID}/${model.id}`]
  })
  if (missing.length > 0) return issue("error", "models", `models        not offered by OpenCode: ${missing.join(", ")}`,
    "**One or more configured models are unavailable.** Open `/dev-rover setup` → AI Models and replace the mappings listed above with models available in OpenCode.")
  const listed = mapped.map((layer) => `${layer} ${modes[layer]}`).join(", ")
  if (modes.default === "manual") {
    const mappedNote = listed ? ` (mapped: ${listed})` : ""
    return ok(`models        default drive mode "manual": every role uses the model of the session${mappedNote}`)
  }
  const layers = allowedLayers(modes).map((layer) => `${layer} ${modes[layer]}`).join(", ")
  return ok(`models        default drive mode "${modes.default}": at most ${layers}`)
}

function describeRouter(config: DevRoverConfig, models: string[]): DoctorCheck {
  const modes = config.drive_mode
  if (modes.default === "manual") return ok(`router        off: drive mode "manual" gives every role the model of the session`)
  const offered = allowedLayers(modes)
  if (offered.length < 2) return ok(`router        not needed: drive mode "${modes.default}" allows one model`)
  const model = routerModel(config)
  const name = formatModelRef(model)
  if (model !== "inherit" && !models.includes(`${model.providerID}/${model.id}`)) return issue("error", "models", `router        ${name} is not offered by OpenCode: set router.model`,
    "**The model that picks a tier is unavailable.** In Setup → AI Models, set Router model to an available model or `inherit` to use the session model.")
  return ok(`router        ${name} picks among ${offered.join(", ")} for each assignment`)
}
