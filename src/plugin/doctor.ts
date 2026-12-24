import { existsSync, readFileSync } from "node:fs"
import { homedir } from "node:os"
import path from "node:path"
import { exec } from "../adapters/exec.ts"
import { compareHook, describeOverlap, prePushHook } from "../adapters/hooks.ts"
import { resolveAdapter, type ResolvedAdapter } from "../adapters/registry.ts"
import { hasBoardSprintResolution } from "../adapters/sprint-resolution.ts"
import { captureFields, type CaptureField } from "../config/capture-fields.ts"
import { isPlainObject } from "../config/jsonc.ts"
import { ConfigError, type CheckConfig, type DevRoverConfig, type LoadOptions } from "../config/index.ts"
import { resolveEffectiveConfig } from "../application/config-provenance.ts"
import {
  adaptersOf,
  errorText,
  evaluatePrerequisites,
  projectRepos,
  type PrerequisiteItem,
} from "../application/prerequisites.ts"
import { workflowProblem } from "../config/workflow.ts"
import { configSourceLabel } from "../config/load.ts"
import { templateProblems, type TemplateProblem } from "../template/index.ts"
import { githubRepository } from "../../presets/github/forge.ts"
import { actionsBlock, type Action } from "./presentation.ts"
import { DEFAULT_REPO } from "../engine/types.ts"
import type { Project } from "./project.ts"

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

/** Renders one shared prerequisite item back into doctor's exact line and finding. */
function doctorCheck(item: PrerequisiteItem): DoctorCheck {
  if (item.status === "error" || item.status === "warning") {
    return issue(item.status, item.doctorArea, item.doctorLine, item.action ?? "**Fix the problem shown above.** Then run `/dev-rover doctor` again.")
  }
  return ok(item.doctorLine)
}

/** What would stop a run, checked before a run finds it. */
export async function doctor({ project, models, skills, tools, env = process.env }: DoctorInput): Promise<DoctorReport> {
  const { config } = project
  const items = await evaluatePrerequisites(project, {
    models,
    skills,
    ...(tools
      ? { toolsFor: async (server: string) => ({ status: "ok" as const, tools: await tools(server) }) }
      : { toolsFor: () => ({ status: "unavailable" as const }) }),
  })
  const of = (port: PrerequisiteItem["port"]): DoctorCheck[] => items.filter((item) => item.port === port).map(doctorCheck)
  const results = [ok(`config        ${path.join(project.dir, ".dev-rover", "config.jsonc")}`)]
  results.push(...of("config"))
  const templates = Object.entries(config.plan.templates).map(([type, ref]) => `${type === "*" ? "any" : type}: ${ref}`)
  results.push(ok(`work item templates: ${templates.join(" · ")}`))
  results.push(describeGatePermissions(project.dir, env))

  let tracker: ResolvedAdapter | undefined
  try {
    tracker = resolveAdapter("tracker", config.tracker, { projectDir: project.dir, packages: config.adapters })
  } catch {
    tracker = undefined
  }
  const trackerItem = items.find((item) => item.id === "tracker.adapter")
  results.push(describeTracker(project, trackerItem, tracker))
  if (tracker) results.push(describeCaptureFields(tracker))

  if (config.repos?.catalog || config.repos?.resolve) {
    results.push(issue("warning", "config", "config        repos.catalog / repos.resolve are ignored: repository paths come from discovery",
      "**`repos.catalog` and `repos.resolve` are no longer used.** Remove them: dev-rover finds the repositories under `repos.discovery.roots` and names them by their `origin`, so a path is never committed."))
  }
  const roots = config.repos?.discovery?.roots ?? ["."]
  const repos = projectRepos(project)
  results.push(
    describeDiscovery(project, roots, repos.length - 1),
    ...await describeRepositories(project, repos),
    ...of("ci"),
    ...await describeWorkflows(project, repos),
    ...of("forge"),
    ...of("release"),
    ok(`worktrees     ${path.resolve(project.dir, config.vcs.worktrees)}`),
    ...of("models"),
    ...of("skills"),
  )
  return { lines: results.map(({ line }) => line), findings: results.flatMap(({ finding }) => finding ? [finding] : []) }
}

/** The tracker line, or the folder a local tracker still lacks; other adapters come from the shared rules. */
function describeTracker(project: Project, trackerItem: PrerequisiteItem | undefined, tracker: ResolvedAdapter | undefined): DoctorCheck {
  if (tracker?.base !== "local-md") {
    return trackerItem
      ? doctorCheck(trackerItem)
      : issue("error", "tracker", "tracker       could not resolve the tracker adapter",
        "**The tracker settings need attention.** Fix `tracker.adapter` and its options in `/dev-rover setup` → Task Tracker.")
  }
  const dir = typeof tracker.options.dir === "string" ? tracker.options.dir : "tasks"
  const line = trackerItem?.doctorLine ?? `tracker       local-md in ${dir}`
  if (existsSync(path.resolve(project.dir, dir))) return ok(line)
  return issue("warning", "tracker", `${line}: the folder does not exist yet (explore creates it)`,
    `**The work item folder \`${dir}\` doesn't exist yet.** That's normal for a new project: \`/dev-rover explore new <idea>\` creates it. If you already have tasks, point Setup → Task Tracker at their folder.`)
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
