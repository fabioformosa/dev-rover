import { existsSync } from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { exec } from "../adapters/exec.ts"
import { GITHUB_ISSUES_TOOLS } from "../adapters/github-issues.ts"
import { resolveAdapter, sameModule, toolsOf, type ResolvedAdapter } from "../adapters/registry.ts"
import { captureFields, type CaptureField } from "../config/capture-fields.ts"
import { isPlainObject } from "../config/jsonc.ts"
import { allowedLayers, ConfigError, DRIVE_LAYERS, driveModeProblem, formatModelRef, layerModel, loadConfig, type DevRoverConfig, type LoadOptions } from "../config/index.ts"
import { workflowProblem } from "../config/workflow.ts"
import { compareHook, describeOverlap, prePushHook } from "../adapters/hooks.ts"
import { templateProblems, type TemplateProblem } from "../template/index.ts"
import { githubRepository } from "../../presets/github/forge.ts"
import { hubRepoFile } from "../config/load.ts"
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
  const message = error instanceof ConfigError ? `dev-rover configuration problems:\n${error.message}`
    : error instanceof Error ? error.message : String(error)
  const action = error instanceof ConfigError && error.issues.some(({ message }) => message.includes("run /dev-rover setup"))
    ? "**Configuration is incomplete.** Run `/dev-rover setup` to create or complete it."
    : "**Doctor could not complete its checks.** Fix the setting or integration named above, then run `/dev-rover doctor` again."
  let problems: TemplateProblem[] = []
  try {
    // The configuration alone loads without the templates: it names the references that do not resolve.
    const { config, sources } = loadConfig({ projectDir: dir, repoDir: dir, ...options })
    problems = templateProblems(config, sources, dir)
  } catch {
    // The configuration does not load for another reason: report that error instead.
  }
  return doctorFailure(message, action, problems)
}

export function renderDoctorReport(report: DoctorReport): string {
  const next = [...new Set((["error", "warning"] as const).flatMap((severity) =>
    report.findings.filter((finding) => finding.severity === severity).map((finding) => finding.action)))]
  const limit = 5
  return [
    `\`\`\`text\n${report.lines.join("\n")}\n\`\`\``,
    next.length ? `**What to fix**\n\n${next.slice(0, limit).map((action) => `- ${action}`).join("\n")}${next.length > limit ? "\n\nSee the report above for the remaining findings." : ""}` : "**No problems found by doctor.** Start with `/dev-rover explore new <idea>`, or use `/dev-rover plan <ID>` for an existing task.",
  ].join("\n\n")
}

/** One line per port: the adapter, where it comes from, and for MCP the tools it needs. */
async function describeAdapter(port: "tracker" | "ci" | "release", label: string, resolved: ResolvedAdapter, tools?: DoctorInput["tools"]): Promise<DoctorCheck> {
  const prefix = label.padEnd(13)
  const origin = resolved.source === "built-in" ? "" : ` (preset ${resolved.source})`
  const head = `${prefix} ${resolved.name}${resolved.base !== resolved.name ? ` → ${resolved.base}` : ""}${origin}`
  const githubIssues = port === "tracker" && resolved.base === "script"
    && sameModule(resolved.options.module, fileURLToPath(new URL("../adapters/github-issues.ts", import.meta.url)))
  if (resolved.base !== "mcp" && !githubIssues) return ok(head)
  const server = String(resolved.options.server ?? "")
  if (!tools) return ok(`${head} · MCP server ${server}`)
  const offered = await tools(server)
  const actionsHint = port === "ci" && resolved.name === "github-actions"
    ? `For the remote GitHub MCP, add \`"X-MCP-Toolsets": "context,issues,pull_requests,repos,users,actions"\` under \`mcp.servers.${server}.headers\` in the \`opencode.json(c)\` that defines it (in the project root, under \`.opencode/\`, or under \`~/.config/opencode/\`). If you already set that header, append \`actions\` to the existing list. Then run doctor again.`
    : ""
  const retryIssues = "Then run `/reload` and `/dev-rover doctor` again."
  if (offered.length === 0) return issue("error", port, `${head} · MCP server "${server}" offers no tools: configure it in OpenCode and sign in (/mcps)`,
    `**MCP server \`${server}\` is unavailable.** Open \`/mcps\` in OpenCode and connect or sign in, or check the server name in \`/dev-rover setup\`.${actionsHint ? ` If Actions tools are still missing: ${actionsHint}` : ""}${githubIssues ? ` If GitHub Issues tools are still missing: ${GITHUB_ISSUES_MCP_SETUP} ${retryIssues}` : ""}`)
  const needed = githubIssues ? GITHUB_ISSUES_TOOLS : toolsOf(resolved)
  const missing = needed.filter((tool) => !offered.includes(tool))
  if (missing.length === 0) return ok(`${head} · MCP server ${server}: ${needed.length} tools found`)
  let fix = actionsHint || "Enable the required tools listed above in OpenCode's server configuration, then run doctor again."
  if (githubIssues) {
    const missingFeature = missing.includes("issue_dependency_read") && missing.includes("issue_dependency_write")
    const writesMissing = missing.some((tool) => tool === "issue_write" || tool === "issue_dependency_write" || tool === "add_issue_comment")
    fix = [
      missingFeature ? GITHUB_ISSUES_MCP_SETUP : "Check that the `issues` toolset is enabled.",
      "Make sure the missing tools aren't filtered out.",
      writesMissing ? "Make sure the server isn't in read-only mode." : "",
      retryIssues,
    ].filter(Boolean).join(" ")
  }
  return issue("error", port, `${head} · MCP server "${server}" lacks: ${missing.join(", ")}`,
    `**MCP server \`${server}\` is missing tools.** ${fix}`)
}

/** What would stop a run, checked before a run finds it. */
export async function doctor({ project, models, skills, tools }: DoctorInput): Promise<DoctorReport> {
  const { config } = project
  const results = [ok(`config        ${path.join(project.dir, ".dev-rover", "config.jsonc")}`)]
  for (const warning of project.warnings) results.push(issue("warning", "config", `config        ${warning}`,
    "**A configuration value could not be loaded.** Set the missing environment variable or restore the referenced file listed above."))
  const templates = Object.entries(config.plan.templates).map(([type, ref]) => `${type === "*" ? "any" : type}: ${ref}`)
  results.push(ok(`work item templates: ${templates.join(" · ")}`))

  const tracker = resolveAdapter("tracker", config.tracker, { projectDir: project.dir, packages: config.adapters })
  if (tracker.base === "local-md") {
    const dir = typeof tracker.options.dir === "string" ? tracker.options.dir : "tasks"
    const line = `tracker       local-md in ${dir}`
    results.push(existsSync(path.resolve(project.dir, dir)) ? ok(line)
      : issue("warning", "tracker", `${line}: the folder does not exist yet (explore creates it)`,
        `**The work item folder \`${dir}\` doesn't exist yet.** That's normal for a new project: \`/dev-rover explore new <idea>\` creates it. If you already have tasks, point Setup → Task Tracker at their folder.`))
  } else results.push(await describeAdapter("tracker", "tracker", tracker, tools))
  results.push(describeCaptureFields(tracker))

  if (config.repos?.catalog || config.repos?.resolve) {
    results.push(issue("warning", "config", "config        repos.catalog / repos.resolve are ignored: repository paths come from discovery",
      "**`repos.catalog` and `repos.resolve` are no longer used.** Remove them: dev-rover finds the repositories under `repos.discovery.roots` and names them by their `origin`, so a path is never committed."))
  }
  const roots = config.repos?.discovery?.roots ?? ["."]
  const configured = project.discovered.filter((hit) => existsSync(path.join(hit.path, ".dev-rover", "repo.jsonc")) || existsSync(hubRepoFile(project.dir, hit.name)))
  const repos = [DEFAULT_REPO, ...configured.map((hit) => hit.name)]
  const unchecked = project.discovered.length - configured.length
  results.push(project.discovered.length > 0
    ? ok(`repositories  ${project.discovered.length} found under ${roots.join(", ")}: ${configured.length} with their own settings${unchecked > 0 ? `, ${unchecked} with derived settings only (checked when a run uses them)` : ""}`)
    : issue("warning", "repository", `repositories  no git repository under ${roots.join(", ")}`,
      `**No repository was found.** Add the directories that hold your clones to \`repos.discovery.roots\`, and make sure each has an \`origin\`.`))
  for (const repo of repos) {
    const label = repo === DEFAULT_REPO ? "repository" : `repo ${repo}`
    try {
      const dir = project.repoDir(repo)
      const remote = await exec("git", ["remote", "get-url", "origin"], { cwd: dir })
      const main = project.repoConfig(repo).vcs.main_branch ?? (remote.code === 0 ? await remoteDefaultBranch(dir) : undefined) ?? "main"
      if (remote.code !== 0) {
        const rootWithoutOrigin = repo === DEFAULT_REPO && repos.length > 1
        results.push(issue(rootWithoutOrigin ? "warning" : "error", "repository", `${label.padEnd(13)} ${dir}: no remote "origin" (dev-rover merges by pushing to it)`,
          rootWithoutOrigin
            ? "**The project root has no `origin`.** Ignore this if only the configured child repositories receive changes; otherwise add the root's Git remote."
            : `**${label} has no Git remote named \`origin\`.** From \`${dir}\`, run \`git remote add origin <repo-url>\` with the repository's push URL.`))
        if (rootWithoutOrigin) continue
      }
      const checks = project.repoConfig(repo).checks
      const from = project.repoSources(repo).checks
      const line = `${label.padEnd(13)} ${dir} · main ${main} · checks: `
      if (checks.length) {
        if (remote.code === 0) results.push(ok(`${line}${checks.map((c) => c.id).join(", ")}${from && from !== "default" ? ` (${from})` : ""}`))
      } else if (from && from !== "default") {
        results.push(ok(`${line}none, as ${from} says`))
      } else results.push(issue("warning", "repository", `${line}none found in the build files (a run will ask for them)`,
        `**${label} has no local checks.** No build file states them: set the commands that verify a change in \`${path.join(dir, ".dev-rover", "repo.jsonc")}\` under \`checks\`, or \`[]\` if the repository has none.`))
      const hook = await prePushHook(dir)
      if (hook) {
        const overlap = compareHook(hook, checks)
        const repeated = describeOverlap(label, hook, overlap)
        if (repeated) {
          results.push(issue("warning", "repository", `${label.padEnd(13)} pre-push hook ${hook.file} repeats ${overlap.repeated.map((r) => r.check).join(", ")}: they run twice before every push`,
            `**${repeated}** To run them once, remove them from the hook or from the checks; or keep both if the time is acceptable.`))
        } else results.push(ok(`${label.padEnd(13)} pre-push hook ${hook.file}: repeats no check${overlap.hookOnly.length ? ` (only in the hook: ${overlap.hookOnly.join(", ")})` : ""}`))
      }
    } catch (error) {
      results.push(issue("error", "repository", `${label.padEnd(13)} ${String(error)}`,
        `**Couldn't check ${label}.** Verify its path and configuration from the error above, and make sure Git is installed.`))
    }
  }
  for (const repo of repos.length === 1 ? repos : repos.slice(1)) {
    const label = repo === DEFAULT_REPO ? "ci" : `ci (${repo})`
    try {
      results.push(await describeAdapter("ci", label, resolveAdapter("ci", project.repoConfig(repo).ci, { projectDir: project.dir, packages: config.adapters }), tools))
    } catch (error) {
      results.push(issue("error", "ci", `${label.padEnd(13)} ${error instanceof Error ? error.message : String(error)}`,
        `**${label} isn't configured correctly.** ${repo === DEFAULT_REPO ? "Open `/dev-rover setup` → CI" : `Edit the CI options in the \`${repo}\` repository's \`repo.jsonc\``} and fill in the missing settings shown above.`))
    }
  }
  for (const repo of repos.length === 1 ? repos : repos.slice(1)) {
    const label = repo === DEFAULT_REPO ? "workflow" : `workflow (${repo})`
    try {
      const effective = project.repoConfig(repo)
      const problem = workflowProblem(effective)
      if (problem) {
        results.push(issue("error", "repository", `${label}: ${problem}`, `**${label} is inconsistent.** ${problem}.`))
        continue
      }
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
    } catch (error) {
      const problem = error instanceof Error ? error.message : String(error)
      results.push(issue("error", "repository", `${label}: ${problem}`, `**${label} needs attention.** ${problem}.`))
    }
  }
  for (const repo of repos) {
    try {
      const release = project.repoConfig(repo).release
      if (release.adapter === "none" || release.adapter === "skill") continue
      results.push(await describeAdapter("release", repo === DEFAULT_REPO ? "release" : `release (${repo})`, resolveAdapter("release", release, { projectDir: project.dir, packages: config.adapters }), tools))
    } catch (error) {
      results.push(issue("error", "release", `release       ${repo === DEFAULT_REPO ? "" : `${repo}: `}${error instanceof Error ? error.message : String(error)}`,
        `**Release settings${repo === DEFAULT_REPO ? "" : ` for \`${repo}\``} need attention.** Fix the adapter or options shown above${repo === DEFAULT_REPO ? " in `/dev-rover setup` → Release" : " in that repository's `repo.jsonc`"}.`))
    }
  }
  results.push(ok(`worktrees     ${path.resolve(project.dir, config.vcs.worktrees)}`))

  results.push(describeModels(config, models), describeRouter(config, models))

  const wanted = requiredSkills(config)
  const absent = wanted.filter((id) => !skills.includes(id))
  results.push(absent.length === 0
    ? ok(`skills        ${wanted.join(", ")}`)
    : issue("warning", "skills", `skills        missing: ${absent.join(", ")} — the sessions run without them; install with: npx skills add addyosmani/agent-skills`,
      "**Recommended skills are missing.** Runs can continue without them. To install them, run `npx skills add addyosmani/agent-skills`."))
  for (const repo of repos) {
    try {
      const release = project.repoConfig(repo).release
      if (release.adapter !== "skill") continue
      const id = String(release.options.skill)
      const where = repo === DEFAULT_REPO ? "" : ` of ${repo}`
      results.push(skills.includes(id) ? ok(`release       skill ${id}${where}`)
        : issue("error", "release", `release       skill ${id}${where} not found: the [release] legs would fail`,
          `**Release skill \`${id}\`${where} isn't installed.** Install it in OpenCode or choose an available skill or a different release adapter.`))
    } catch {
      // reported with the repository above
    }
  }
  return { lines: results.map(({ line }) => line), findings: results.flatMap(({ finding }) => finding ? [finding] : []) }
}

/** The placement fields `capture` will ask, and for an operation adapter the ones no argument writes. */
function describeCaptureFields(tracker: ResolvedAdapter): DoctorCheck {
  let fields: CaptureField[]
  try {
    fields = captureFields(tracker.options, tracker.name)
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error)
    return issue("error", "tracker", `capture fields  ${detail}`,
      `**The capture fields of \`${tracker.name}\` are invalid.** Fix \`tracker.options.capture.fields\` in its preset or in the project configuration.`)
  }
  if (fields.length === 0) return ok("capture fields: none")
  const line = `capture fields (${tracker.name}): ${fields.map((field) => field.key).join(", ")}`
  // A script adapter validates its own keys when it loads; an operation adapter writes templates.
  if (tracker.base !== "mcp" && tracker.base !== "command") return ok(line)
  const command = tracker.base === "command"
  const unused = fields.filter((field) => !citesField(tracker.options.operations, field.key, command))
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
  return modes.default === "manual"
    ? ok(`models        default drive mode "manual": every role uses the model of the session${listed ? ` (mapped: ${listed})` : ""}`)
    : ok(`models        default drive mode "${modes.default}": at most ${allowedLayers(modes).map((layer) => `${layer} ${modes[layer]}`).join(", ")}`)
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
