import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import path from "node:path"
import { isDeepStrictEqual } from "node:util"
import { resolveAdapter, type Port } from "../adapters/registry.ts"
import { ConfigError, DRIVE_LAYERS, parseModelRef, type ResolvedConfig } from "../config/index.ts"
import { deriveChecks } from "../config/derive.ts"
import { configSourceLabel } from "../config/load.ts"
import { getPath } from "../config/merge.ts"
import { migrateText, takeRepositoryKeys, type MigrationKind } from "../config/migrate.ts"
import { parse } from "jsonc-parser"
import { pinRepoSettings } from "../config/pin.ts"
import { availableTemplates, templateProblem, templateProblems, type TemplateProblem } from "../template/index.ts"
import { detectMainBranch, type OfferedModel } from "./init.ts"
import { projectFailure, renderDoctorReport, type DoctorReport } from "./doctor.ts"
import { SetupDraft } from "./setup-draft.ts"

type Choice = readonly [label: string, description: string]
export interface SetupQuestion {
  header: string
  question: string
  options: Array<{ label: string; description: string }>
}

interface SetupInput {
  dir: string
  userFile: string
  ask(questions: SetupQuestion[]): Promise<string[][] | undefined>
  diagnose(draft?: SetupDraft): Promise<DoctorReport>
  validate(draft: SetupDraft): void
  testTracker(draft: SetupDraft, id: string): Promise<string>
  models: OfferedModel[]
  proposal: Partial<Record<(typeof DRIVE_LAYERS)[number], string>>
  onSubstitution(value: string): void
  render(key: string, value: unknown): string
  redact(text: string): string
  signal?: AbortSignal
}

const SECTIONS = [
  ["Task Tracker", "Where dev-rover reads and updates tickets or Markdown tasks."],
  ["Repository", "How task branches are named and how they merge. Each repository's main branch and checks are read from it."],
  ["CI", "Whether dev-rover also waits for checks on a remote build service after a push."],
  ["Release", "Whether to publish artifacts from stages explicitly marked for release."],
  ["Run", "When dev-rover waits for you and what must pass before it merges."],
  ["AI Models", "Which AI models dev-rover can use to implement and review changes."],
  ["Task Templates", "Which sections dev-rover writes or reads when drafting and planning a task."],
] as const
type Section = (typeof SECTIONS)[number][0]

/** Doctor areas are single words ("tracker", "models"); a section label may add a qualifier ("Task Tracker"). */
function doctorArea(section: Section): string {
  return section.toLowerCase().split(" ").pop()!
}

interface TemplateField {
  key: string
  title: string
  help: string
}

const TEMPLATE_FIELDS: readonly TemplateField[] = [
  { key: "explore.templates.container", title: "Explore container template", help: "When explore breaks a large idea into tasks, a parent item records the big picture. Choose the Markdown template for that parent: a built-in name or a path relative to .dev-rover." },
  { key: "explore.templates.item", title: "Explore draft template", help: "Explore writes short drafts before anyone plans the implementation. Choose their required sections with a built-in template or a path relative to .dev-rover." },
  { key: "plan.templates.*", title: "Default plan template", help: "Plan turns a draft into a specification: what to change and how to tell it is done. Choose the template for task types without their own template." },
  { key: "plan.templates.bug", title: "Bug plan template", help: "A bug plan can ask for extra information, such as how to reproduce the problem. Choose the template used for work items of type Bug." },
]

const KEEP = "Keep current"
const RECOMMENDED = "Use suggested value"
export const FULL_SETUP_OPTION = "Full setup: all options (Recommended)"
const WARNINGS = "Start from warnings"
const SAVE = "✓ Save and run doctor"
const MORE = "← Edit another section"
const CANCEL = "✕ Discard draft"
class Cancelled extends Error {}

const TRACKER_STATES = {
  draft: ["drafted but not planned", "To Do"],
  ready: ["ready to be implemented", "Ready for Development"],
  in_progress: ["being implemented by a run", "In Progress"],
  in_review: ["under review", "In Review"],
  done: ["delivered", "Done"],
  blocked: ["blocked and needing attention", "Blocked"],
} as const

interface FieldBase {
  key: string
  title: string
  help: string
  fallback?: unknown
  /** A runtime default outside the config layer (for example an adapter option). */
  implicit?: boolean
  scope?: "user" | "project"
  /** A required field cannot be left unset, e.g. when changing to a different adapter. */
  required?: boolean
}

/** Every free-text field shows the format and an example. */
type Field = FieldBase & (
  | { choices: readonly Choice[]; example?: never; parse?: (value: string) => unknown }
  | { choices?: never; example: string; parse?: (value: string) => unknown }
)

function question(header: string, text: string, choices: readonly Choice[]): SetupQuestion {
  return { header, question: text, options: choices.map(([label, description]) => ({ label, description })) }
}

/** The description of the option that already holds a value, so "Keep current" explains what it keeps. */
function choiceHolding(choices: readonly Choice[] | undefined, current: unknown, parse?: (value: string) => unknown): string | undefined {
  const holds = (label: string) => {
    if (isDeepStrictEqual(label, current)) return true
    if (!parse) return false
    try {
      return isDeepStrictEqual(parse(label), current)
    } catch {
      return false
    }
  }
  return choices?.find(([label]) => holds(label))?.[1]
}

function keepChoice(value: string, source?: string, help?: string): Choice {
  const compact = value.replace(/\s+/g, " ")
  const label = `${KEEP}: ${compact.length > 45 ? `${compact.slice(0, 44)}…` : compact}`
  return [label, `${help ?? `Current value: ${value}.`}${source ? ` Managed by ${source}; edit that file to change it.` : ""}`]
}

export async function setup(input: SetupInput): Promise<string> {
  const migrated = await migrate(input)
  if (migrated === undefined) {
    return "**dev-rover setup cancelled.** No files were changed. The configuration keeps keys this version of dev-rover refuses: run `/dev-rover setup` again to migrate them."
  }
  const migratedText = migrated.length ? `Migrated:\n${migrated.map((line) => `- ${line}`).join("\n")}\n\n` : ""
  try {
    return await configure(input, migratedText)
  } catch (error) {
    if (error instanceof Cancelled) {
      return migrated.length ? `**dev-rover setup cancelled.** ${migratedText}Nothing else was changed.` : "**dev-rover setup cancelled.** No files were changed."
    }
    throw error
  }
}

const MIGRATE = "Migrate"

/**
 * Rewrites the keys an earlier version of dev-rover used, before anything reads them: the loader
 * refuses them. One confirmation per file; undefined when the human declines.
 */
async function migrate(input: SetupInput): Promise<string[] | undefined> {
  const projectFile = path.join(input.dir, ".dev-rover", "config.jsonc")
  const repoFile = path.join(input.dir, ".dev-rover", "repo.jsonc")
  const files: Array<[string, MigrationKind]> = [
    [projectFile, "config"],
    [path.join(input.dir, ".dev-rover", "config.local.jsonc"), "config"],
    [input.userFile, "config"],
    [repoFile, "repo"],
  ]
  const done: string[] = []
  for (const [file, kind] of files) {
    if (!existsSync(file)) continue
    const before = readFileSync(file, "utf8")
    let { text, changes } = migrateText(before, kind)
    const writes = new Map<string, { before: string | undefined; text: string }>()
    if (kind === "config") {
      const { text: rest, taken } = takeRepositoryKeys(text)
      if (Object.keys(taken).length > 0) {
        text = rest
        const repoBefore = existsSync(repoFile) ? readFileSync(repoFile, "utf8") : undefined
        const placed = await placeRepositoryKeys(input.dir, taken, file === projectFile, repoBefore)
        changes = [...changes, ...placed.changes]
        if (placed.repoText !== undefined && placed.repoText !== repoBefore) writes.set(repoFile, { before: repoBefore, text: placed.repoText })
      }
    }
    if (changes.length === 0) continue
    writes.set(file, { before, text })
    const label = configSourceLabel(file, input.dir)
    const others = [...writes.keys()].filter((other) => other !== file).map((other) => configSourceLabel(other, input.dir))
    const prompt = question("Migrate configuration", input.redact(`${label} uses keys an earlier version of dev-rover wrote:\n${changes.map((change) => `- ${change}`).join("\n")}\n\nMigrate rewrites them in place and keeps comments${others.length ? `; it also writes ${others.join(", ")}` : ""}. Setup cannot read the configuration until they are migrated.`),
      [[MIGRATE, `Rewrite ${[label, ...others].join(" and ")} now.`], [CANCEL, "Leave the file unchanged and exit setup."]])
    input.signal?.throwIfAborted()
    const [[answer] = []] = (await input.ask([prompt])) ?? []
    if (answer !== MIGRATE) return undefined
    for (const [target, write] of writes) {
      const current = existsSync(target) ? readFileSync(target, "utf8") : undefined
      if (current !== write.before) throw new Error(`${target} changed during setup. Nothing was written; reopen /dev-rover setup.`)
    }
    for (const [target, write] of writes) {
      mkdirSync(path.dirname(target), { recursive: true })
      writeFileSync(target, write.text)
    }
    done.push(`${label}: ${changes.join("; ")}`)
  }
  return done
}

/**
 * The repository settings a project, user or local file used to hold. A value the repository
 * already states is dropped; a different one in the project file moves to .dev-rover/repo.jsonc,
 * unless that file sets it already. A user or local file never writes the committed repository file.
 */
async function placeRepositoryKeys(dir: string, taken: Record<string, unknown>, project: boolean, repoText: string | undefined) {
  const changes: string[] = []
  const derived: Record<string, unknown> = {
    checks: deriveChecks(dir).checks,
    "vcs.main_branch": "vcs.main_branch" in taken ? await detectMainBranch(dir) : undefined,
  }
  const stated: Record<string, string> = { checks: "the build files state the same ones", "vcs.main_branch": "origin/HEAD names the same branch" }
  for (const [key, value] of Object.entries(taken)) {
    if (isDeepStrictEqual(value, derived[key])) {
      changes.push(`\`${key}\` removed: ${stated[key]}`)
      continue
    }
    if (!project) {
      changes.push(`\`${key}\` removed: it is a repository setting; set it in .dev-rover/repo.jsonc if the derived one is not right`)
      continue
    }
    const root = repoText === undefined ? {} : parse(repoText, [], { allowTrailingComma: true }) as Record<string, unknown>
    if (getPath(root, key) !== undefined) {
      changes.push(`\`${key}\` removed: .dev-rover/repo.jsonc already sets it`)
      continue
    }
    repoText = pinRepoSettings(repoText, { [key]: value })
    changes.push(`\`${key}\` moved to .dev-rover/repo.jsonc: the repository does not state the same value`)
  }
  return { changes, repoText }
}
async function configure(input: SetupInput, migrated: string): Promise<string> {
  const draft = await SetupDraft.open(input.dir, input.userFile, input.onSubstitution)
  let view: ResolvedConfig
  try {
    view = draft.resolve()
  } catch (error) {
    // An otherwise valid project without a tracker can be repaired without rewriting its config.
    if (!(error instanceof ConfigError) || error.issues.length !== 1 || error.issues[0]?.path !== "tracker.adapter"
      || !error.issues[0].message.startsWith("no tracker configured")) throw error
    draft.set("tracker.adapter", "local-md")
    view = draft.resolve()
  }
  if (draft.fresh && !draft.userExists) {
    for (const layer of DRIVE_LAYERS) {
      if (!view.config.drive_mode[layer] && !draft.override(view, `drive_mode.${layer}`, "user") && input.proposal[layer]) {
        draft.set(`drive_mode.${layer}`, input.proposal[layer], "user")
      }
    }
  }
  const wizard = new Wizard(input, draft)
  let mode = await wizard.menu()
  for (;;) {
    if (mode !== undefined) {
      const sections = mode === FULL_SETUP_OPTION ? SECTIONS.map(([name]) => name)
        : mode === WARNINGS ? await wizard.warnings() : [mode]
      for (const section of sections) await wizard.section(section)
    }
    const changes = draft.summary(input.render)
    const next = await wizard.choose("Unsaved changes", changes.length > 0
      ? `These changes are not saved yet. Pick one:\n\n${changes.join("\n")}\n\nLocal and repository overrides are not edited.`
      : "No files will change. Run doctor to check the current setup, or edit another section.",
    [[SAVE, "writes the files, then checks them"], [MORE, "keep the draft, back to the sections"], [CANCEL, "exit, nothing is written"]])
    if (next === CANCEL) throw new Cancelled()
    if (next === MORE) {
      mode = await wizard.menu()
      continue
    }
    // Validation is advisory: whatever it raises is reported after the write, never instead of it.
    const failures: string[] = []
    try {
      input.validate(draft)
    } catch (error) {
      failures.push(errorMessage(error))
    }
    input.signal?.throwIfAborted()
    const files = draft.save()
    const problems = savedProblems(draft)
    const errors = failures.filter((message) => !problems.some(({ reason }) => message.includes(reason)))
    let diagnostics: DoctorReport
    try {
      diagnostics = await input.diagnose()
    } catch (error) {
      diagnostics = projectFailure(draft.dir, error, draft.options)
    }
    return `**dev-rover setup**\n\nProject directory: \`${draft.dir}\`\n\n${migrated}${files.length ? `Saved:\n${files.map((file) => `- \`${file}\``).join("\n")}` : "No configuration changes."}${problemsReport(problems, errors)}\n\n**Doctor**\n\n${renderDoctorReport(diagnostics)}`
  }
}

class Wizard {
  private readonly input: SetupInput
  private readonly draft: SetupDraft
  constructor(input: SetupInput, draft: SetupDraft) {
    this.input = input
    this.draft = draft
  }

  private async ask(questions: SetupQuestion[]): Promise<string[][]> {
    this.input.signal?.throwIfAborted()
    const answers = await this.input.ask(questions.map((item) => ({
      ...item,
      question: this.input.redact(item.question),
      options: item.options.map((option) => ({ ...option, description: this.input.redact(option.description) })),
    })))
    this.input.signal?.throwIfAborted()
    if (!answers) throw new Cancelled()
    return answers
  }

  async choose<T extends string>(header: string, text: string, choices: readonly (readonly [T, string])[]): Promise<T> {
    for (;;) {
      const [[answer] = []] = await this.ask([question(header, text, choices)])
      if (choices.some(([label]) => label === answer)) return answer as T
      text = `Select one of the listed options.\n\n${text.replace(/^Select one of the listed options\.\n\n/, "")}`
    }
  }

  async menu(): Promise<Section | typeof FULL_SETUP_OPTION | typeof WARNINGS | undefined> {
    const review = [FULL_SETUP_OPTION, "Go through every section step by step: Task Tracker, Repository, CI, Release, Run, AI Models, and Task Templates. You can keep the suggested or current values."] as const
    const preview = ["Review and save", "Skip the questions and preview the current draft before saving."] as const
    const warnings = [WARNINGS, "Run doctor and open the sections linked to its warnings and errors."] as const
    const goal = this.draft.fresh
      ? "This is the dev-rover setup wizard: it writes the project configuration in .dev-rover/config.jsonc when you save. You can commit that file and edit it by hand; personal overrides for this project live in .dev-rover/config.local.jsonc (gitignored). Nothing is written until you confirm."
      : "This is the dev-rover setup wizard: it edits the project configuration in .dev-rover/config.jsonc when you save. You can commit that file and edit it by hand; personal overrides for this project live in .dev-rover/config.local.jsonc (gitignored)."
    const mode = await this.choose("dev-rover setup", goal,
      [review, ...(this.draft.fresh ? [preview] : [warnings]), ...SECTIONS, ...(this.draft.fresh ? [] : [preview]), [CANCEL, "leave every file unchanged"]])
    if (mode === CANCEL) throw new Cancelled()
    if (mode === preview[0]) return undefined
    return mode
  }

  async warnings(): Promise<Section[]> {
    let report: DoctorReport
    try {
      report = await this.input.diagnose(this.draft)
    } catch (error) {
      report = projectFailure(this.draft.dir, error, this.draft.options)
    }
    const sections = SECTIONS.filter(([section]) => report.findings.some(({ area }) => area === doctorArea(section))).map(([section]) => section)
    const findings = report.lines.filter((line) => /^[⚠✗]/.test(line))
    const next = await this.choose("Doctor findings", findings.length ? findings.join("\n") : "No warnings or errors found.",
      [["Continue", sections.length ? `Review ${sections.join(", ")}. Warnings such as missing skills or authentication may still need a manual fix.` : "No matching settings to edit. You can still edit a section at the preview."], [CANCEL, "leave every file unchanged"]])
    if (next === CANCEL) throw new Cancelled()
    return sections
  }

  async section(section: Section): Promise<void> {
    for (;;) {
      const restore = this.draft.checkpoint()
      try {
        switch (section) {
          case "Task Tracker": await this.tracker(); break
          case "Repository": await this.repository(); break
          case "CI": await this.ci(); break
          case "Release": await this.release(); break
          case "Run": await this.runRules(); break
          case "AI Models": await this.models(); break
          case "Task Templates": await this.templates(); break
        }
        this.draft.resolve()
        return
      } catch (error) {
        restore()
        if (error instanceof Cancelled || this.input.signal?.aborted) throw error
        const next = await this.choose(`${section}: not applied`, errorMessage(error), [
          ["Try again", `Retry the ${section.toLowerCase()} section.`],
          ["Skip section", "Leave this section as it was before this attempt."],
          [CANCEL, "leave every file unchanged"],
        ])
        if (next === CANCEL) throw new Cancelled()
        if (next === "Skip section") return
      }
    }
  }

  private async fields(view: ResolvedConfig, fields: Field[]) {
    const prompts = fields.map((field) => {
      const configured = getPath(view.config, field.key)
      const current = configured === undefined && field.implicit ? field.fallback : configured
      const source = this.draft.override(view, field.key, field.scope ?? "project")
      const unset = current === undefined || current === ""
      const display = unset ? "not set" : this.input.redact(this.input.render(field.key, current))
      const keep = keepChoice(display, source, choiceHolding(field.choices, current, field.parse))
      const fallback: Choice[] = field.fallback === undefined || isDeepStrictEqual(field.fallback, current)
        ? [] : [[RECOMMENDED, this.input.render(field.key, field.fallback)]]
      const choices: Choice[] = source ? [keep] : [
        ...(field.required && unset ? [] : [keep]), ...fallback,
        ...(field.choices ?? []).filter(([label]) => label !== current),
      ]
      const origin = view.sources[field.key]
      const help = source ? `${field.help} Managed by ${source}; setup will not overwrite this value.`
        : `${field.help}${field.example ? ` Example: ${field.example}.` : ""}`
      return { field, current, unset, source, keep: keep[0], prompt: question(field.title, `${help}\nCurrent: ${display} (${origin ?? source ?? "default"}).`, choices) }
    })
    if (prompts.length === 0) return
    const answers = await this.ask(prompts.map(({ prompt }) => prompt))
    for (const [index, { field, current, unset, source, keep }] of prompts.entries()) {
      const answer = answers[index]?.[0]?.trim()
      const raw = answer ? unquote(answer) : answer
      if (source || raw === keep || !raw) {
        if (unset && field.required) throw new Error(`${field.title} is required.${source ? ` Set it in ${source}.` : ""}`)
        continue
      }
      let value: unknown
      if (raw === RECOMMENDED && field.fallback !== undefined) value = field.fallback
      else if (field.choices) {
        if (!field.choices.some(([label]) => label === raw)) throw new Error(`${field.title}: select one of the listed options.`)
        value = field.parse ? field.parse(raw) : raw
      } else value = field.parse ? field.parse(raw) : raw
      if (!isDeepStrictEqual(value, current)) this.draft.set(field.key, value, field.scope)
    }
  }

  private async adapter(port: Port, choices: readonly Choice[]): Promise<ResolvedConfig> {
    const view = this.draft.resolve()
    const key = `${port}.adapter`
    const current = view.config[port].adapter
    const help = {
      tracker: "A tracker is where dev-rover reads the work to do, records progress and marks completed tasks. Choose what your team already uses; Markdown works without a service.",
      ci: "Continuous integration (CI) runs checks on a remote service after you push. If enabled, dev-rover waits for the build for its exact commit. This is separate from the commands run locally before merging.",
      release: "A release publishes something other projects or users can consume, such as a package. Most tasks just merge code. This setting only applies to stages marked for release in a work item's plan.",
      forge: "The forge opens and tracks pull requests. Dev-rover does not merge them.",
    }[port]
    await this.fields(view, [{ key, title: `${port} adapter`, help, choices }])
    const updated = this.draft.resolve()
    if (current !== updated.config[port].adapter) {
      // Never reuse settings for a different adapter or leave an override pointing at the wrong port.
      const specific = port === "tracker" ? ["options", "states"] : ["options"]
      for (const name of specific) {
        const prefix = `${port}.${name}`
        const override = Object.keys(view.sources).find((at) => (at === prefix || at.startsWith(`${prefix}.`)) && this.draft.override(view, at, "project"))
        if (override) throw new Error(`Cannot switch ${port} while ${override} is set by ${view.sources[override]}. Edit that override first.`)
        this.draft.set(prefix, undefined)
      }
    }
    return this.draft.resolve()
  }

  private async tracker() {
    const view = await this.adapter("tracker", [
      ["local-md", "Store work items as Markdown files; no external service required."],
      ["jira", "Use Jira Cloud issues through the Atlassian MCP server."],
      ["github-issues", "Use GitHub Issues through the GitHub MCP server with issue_dependencies enabled."],
    ])
    const name = view.config.tracker.adapter
    const option = (name: string, title: string, help: string, example: string, fallback?: string, required = false): FieldBase & { example: string } => ({
      key: `tracker.options.${name}`, title, help, example, fallback, implicit: fallback !== undefined, required,
    })
    if (name === "local-md") {
      await this.fields(view, [
        option("dir", "Markdown directory", "Dev-rover reads and writes one Markdown file per task here. A relative path starts at the project root.", "docs/work-items", "tasks"),
        { ...option("prefix", "Work item ID prefix", "The prefix makes IDs recognizable in commands and Git branches; APP creates IDs like APP-1.", "APP", "DR"), parse: (value) => {
          if (!/^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(value)) throw new Error("Use letters, digits, dashes or underscores for the ID prefix.")
          return value
        } },
        option("initial_status", "Initial status", "Status a newly created Markdown task gets. Keep the default unless your project needs another starting value.", "new", "new"),
      ])
    } else if (name === "jira") {
      await this.fields(view, [
        option("cloudId", "Jira site", "The Jira Cloud site where dev-rover looks up issues. Use its hostname, URL, or cloud ID, not a credential.", "acme.atlassian.net", undefined, true),
        option("project", "Jira project key", "The Jira project where explore files new issues. Use the part before the dash in an issue ID such as APP-42.", "APP", undefined, true),
        option("server", "Atlassian MCP server", "MCP is the connection OpenCode uses to talk to Jira. Enter the connection's name in OpenCode; set it up and sign in via /mcps.", "atlassian-jira", "atlassian-jira"),
        option("issue_type", "New Jira issue type", "Jira needs a type for each new issue. Dev-rover uses this one if no type is provided when creating a task.", "Story", "Story"),
      ])
      await this.fields(this.draft.resolve(), [
        { key: "tracker.hierarchy.container_types", title: "Jira container types", help: "These issue types group smaller tasks instead of being implemented directly. Enter a comma-separated list using your Jira type names.", example: "Epic, Initiative", parse: csv },
        ...Object.entries(TRACKER_STATES).map(([state, [when, example]]): Field => ({
          key: `tracker.states.${state}`, title: `Jira status: ${state.replaceAll("_", " ")}`, help: `Jira status for issues that are ${when}. Enter the exact name, or “none” to leave the status unchanged.`, example,
          parse: (text) => text === "none" ? null : text,
        })),
      ])
    } else if (name === "github-issues") {
      await this.fields(view, [
        option("owner", "GitHub owner", "GitHub Issues live in a repository. For github.com/acme/web-app, the owner is the first part of that path.", "acme", undefined, true),
        option("repo", "GitHub repository", "The repository whose issues dev-rover reads and creates. Use the name without the owner.", "web-app", undefined, true),
        option("server", "GitHub MCP server", "The connection OpenCode uses to reach GitHub Issues. It must expose the `issues` toolset and the `issue_dependencies` feature; `doctor` and docs/integration-presets.md give the exact setting if it is missing.", "github", "github"),
      ])
      await this.fields(this.draft.resolve(), (["draft", "ready", "in_progress", "in_review", "blocked"] as const).map((state) =>
        option(`state_labels.${state}`, `GitHub label: ${state.replaceAll("_", " ")}`, `Existing GitHub label for issues that are ${TRACKER_STATES[state][0]}. The done state closes the issue instead.`, `status:${state.replaceAll("_", "-")}`, `status:${state.replaceAll("_", "-")}`)))
    }
    // Never load a custom script or run an arbitrary command as part of the guided tracker test.
    if (["local-md", "jira", "github-issues"].includes(name)) {
      const example = name === "github-issues" ? "42" : name === "jira" ? "APP-42" : "DR-1"
      const [[id] = []] = await this.ask([question("Test tracker (optional)", `Read one existing task before your first run to test the connection. Dev-rover shows its status and how many acceptance criteria (the checks that say when the task is done) it finds. Enter its ID or skip; nothing is written. Example: ${example}.`, [["Skip test", "Do not fetch a work item now."]])])
      if (id?.trim() && id !== "Skip test") {
        let result: string
        try {
          result = await this.input.testTracker(this.draft, id.trim())
        } catch (error) {
          result = `Could not read the work item: ${errorMessage(error)}`
        }
        if (await this.choose("Tracker test result", result, [["Continue", "Keep this draft."], [CANCEL, "leave every file unchanged"]]) === CANCEL) throw new Cancelled()
      }
    }
  }

  private async repository() {
    const view = this.draft.resolve()
    const fields: Field[] = [
      { key: "vcs.branch", title: "Task branch name", help: "Dev-rover creates this branch to develop a task; it is not the branch that receives the merge. Change the prefix or the whole pattern. {id} is the task ID and {slug} is a short Git-friendly version of its title. Keep {id} so tasks with similar titles get different branches.", example: "feature/{id}-{slug} → feature/APP-42-fix-login" },
      { key: "vcs.worktrees", title: "Worktree directory", help: "Dev-rover makes a separate Git checkout for each task so it doesn't touch your working files. Choose the parent directory of those checkouts; a relative path starts at the project root.", example: "../worktrees" },
      { key: "vcs.merge.strategy", title: "Merge strategy", help: "Choose how Git records each finished task on the target branch.", choices: [
        ["ff-or-merge", "Keep the task commits as they are, adding a merge commit if the target branch has diverged."], ["squash", "Combine all commits for the task into one."], ["rebase", "Replay the individual task commits on top of the latest target branch."],
      ] },
      { key: "vcs.merge.mode", title: "Merge workflow", help: "Choose how finished changes reach the target branch.", choices: [
        ["local-merge", "Merge locally into the target branch, then push it directly to origin."], ["pull-request", "Open a pull request, have a person merge it, then resume the run."],
      ] },
      { key: "vcs.push_branch", title: "Publish task branch", help: "Branch CI and pull requests need a published task branch. A local-only branch cannot be resumed on another machine.", choices: [
        ["Publish to origin", "Publish the task branch; required for branch CI or pull requests."],
        ["Keep local", "Do not push the task branch. Use direct merge and main-only CI, or disable CI."],
      ], parse: (choice) => choice === "Publish to origin" },
      { key: "forge.adapter", title: "Pull request forge", help: "Select GitHub for GitHub.com repositories using pull-request mode. Authenticate with gh auth login.", choices: [
        ["none", "Do not open pull requests."], ["github", "Open and track pull requests using GitHub CLI."],
      ] },
    ]
    await this.fields(view, fields)
  }

  private async ci() {
    const view = await this.adapter("ci", [
      ["none", "Do not wait for an external CI build; local checks still run."],
      ["github-actions", "Wait for a GitHub Actions workflow matching the pushed commit."],
      ["jenkins", "Wait for the Jenkins multibranch job matching the pushed commit."],
    ])
    const name = view.config.ci.adapter
    const option = (name: string, title: string, help: string, example: string, fallback?: string, required = false): Field => ({
      key: `ci.options.${name}`, title,
      help, example, fallback, implicit: fallback !== undefined, required,
    })
    // eslint-disable-next-line sonarjs/function-return-type -- The setup supports both the "triggered" mode and a list of named pipelines.
    const pipelines = (text: string) => {
      if (text === "triggered") return "triggered"
      const list = csv(text)
      if (!Array.isArray(list) || list.length === 0) throw new Error("Enter at least one pipeline.")
      return list
    }
    const fields: Field[] = name === "github-actions" ? [
      { key: "ci.options.pipelines", title: "Workflows to wait for", help: "“triggered” waits for every workflow run the push starts for the commit. Or list the workflow files under .github/workflows, comma-separated: every one must be green. Their push triggers must match the task-branch pattern and the target branch, according to the monitored targets below. The owner and the repository come from origin.", example: "triggered, or ci.yml, codeql.yml", parse: pipelines },
      option("server", "GitHub MCP server", "The name of the connection OpenCode uses to query GitHub. Enable the actions toolset on that server so dev-rover can read build results.", "github", "github"),
    ] : name === "jenkins" ? [
      { key: "ci.options.pipelines", title: "Jenkins jobs", help: "The multibranch jobs of each repository, comma-separated, without the branch: dev-rover adds it. {repo} and {owner} stand for each repository's origin, so one rule can serve every repository; a repository with other jobs names them in its .dev-rover/repo.jsonc.", example: "Platform/{repo}, Sonar/{repo}", required: true, parse: pipelines },
      { key: "ci.options.search_if_no_match", title: "Search jobs off the rule", help: "When a job of the rule does not exist for a repository, dev-rover can look for the multibranch job that builds that repository's origin, and offer to save it.", choices: [
        ["Search", "Look for the job when the rule does not match."], ["Do not search", "Ask for the job when the rule does not match."],
      ], parse: (choice) => choice === "Search" },
      option("server", "Jenkins MCP server", "The name of the connection that gives OpenCode access to Jenkins. Configure authentication in OpenCode, not here.", "jenkins", "jenkins"),
    ] : []
    if (name !== "none") fields.push(
      { key: "run.ci.run_on", title: "CI targets", help: "By default, dev-rover requires green CI on the pushed task branch before merge and then watches the target branch. The CI pipeline must trigger on pushes to each selected target.", choices: [
        ["Task branch and target", "Monitor the task branch before merge and the target branch after merge."],
        ["Target only", "Monitor only after merge; local checks still run before merge."],
        ["Task branch only", "Monitor only before merge."],
      ], parse: (choice) => choice === "Target only" ? ["main"] : choice === "Task branch only" ? ["branch"] : ["branch", "main"] },
      { key: "run.ci.queue_timeout", title: "CI queue timeout", help: "After pushing, dev-rover looks for a remote build for the commit it just pushed. This is how long to wait for it to appear, even if it hasn't started.", example: "10m (ten minutes)" },
      { key: "run.ci.run_timeout", title: "CI run timeout", help: "Once dev-rover finds the build, this is how long it waits for a result before stopping.", example: "60m (one hour)" },
      { key: "run.ci.on_red_main", title: "If CI fails on main", help: "Choose what happens after a failed build on the target branch.", choices: [
        ["fix-forward", "Try to fix the build with a follow-up commit."], ["revert", "Revert the change."], ["stop", "Stop and leave the diagnosis to a human."],
      ] },
    )
    await this.fields(view, fields)
    if (name === "github-actions" || name === "jenkins") this.resolveAdapter("ci")
  }

  private async release() {
    const view = await this.adapter("release", [
      ["none", "Do not publish through dev-rover."],
      ["command", "Use your existing shell command to publish."],
      ["skill", "Use an installed OpenCode skill to publish."],
    ])
    const name = view.config.release.adapter
    if (name === "command") await this.fields(view, [
      { key: "release.options.publish", title: "Publish command", help: "The command dev-rover runs to publish an approved release. Use a script that reports the result as JSON to dev-rover. Do not enter credentials.", example: "npm run release:publish", required: true },
      { key: "release.options.check", title: "Release check command", help: "An optional preflight command that verifies the release can proceed. Exit code 0 means it can. Setup won't run it.", example: "npm run release:check" },
      { key: "release.options.preview", title: "Release preview command", help: "An optional command that prints what would be published so you can review it before approval. It should not publish anything.", example: "npm run release:preview" },
    ])
    if (name === "skill") await this.fields(view, [
      { key: "release.options.skill", title: "Release skill", help: "The name of an OpenCode skill: a set of instructions that teaches dev-rover your team's release procedure. The skill must be installed.", example: "publish-library", required: true },
    ])
  }

  private async runRules() {
    await this.fields(this.draft.resolve(), [
      { key: "run.human_review_point", title: "Human approval", help: "Even if build checks and automated review pass, dev-rover can wait for you before updating the target branch. Choose where it pauses for a single-stage run.", choices: [
        ["before-merge", "Approve before changing the target branch."], ["before-push", "Approve after merging locally, before pushing."], ["never", "No human merge or push gate, if team limits allow."],
      ] },
      { key: "run.review_gate", title: "Automated review gate", help: "AI reviewers look at the change independently from the AI that wrote it. Choose which findings must be fixed before dev-rover can merge.", choices: [
        ["must-fix", "Block on findings reviewers mark as must-fix."], ["all", "Block on any finding."], ["none", "Do not block on reviewer findings."],
      ] },
      { key: "run.reviewers", title: "Independent reviewers", help: "Choose which separate AI reviewers inspect the change: code quality, security, and test coverage. Enter comma-separated roles (code, security, test), or “none” to skip independent review.", example: "code, test", parse: csv },
      { key: "run.legs", title: "Multi-leg approval", help: "A complex plan can have several stages (legs), for example releasing a library before updating a service that uses it. Decide whether to approve each stage separately.", choices: [
        ["halt", "Pause for human approval at each leg."], ["nonstop", "Require human approval only at the first leg."],
      ] },
      { key: "run.max_dev_turns", title: "Max development turns", help: "A turn is one attempt to implement or fix the change. If checks or review keep finding problems, dev-rover stops at this limit for you to investigate.", example: "3", parse: (text) => {
        if (!/^\d+$/.test(text) || !Number.isSafeInteger(Number(text))) throw new Error("Enter a whole number for max development turns.")
        return Number(text)
      } },
      { key: "run.turn_idle_timeout", title: "Stalled turn timeout", help: "A worker turn that produces nothing for this long is stopped: a model that stopped answering, a session stuck. A command that is running counts as work, however long it stays silent.", example: "15m (fifteen minutes)" },
      { key: "run.turn_ceiling", title: "Longest turn", help: "The hard limit on one worker turn, even while it works, so that an agent busy doing nothing cannot run forever. Keep it well above a normal turn.", example: "6h (six hours)" },
    ])
  }

  private async models() {
    const view = this.draft.resolve()
    const scope = (key: string) => view.sources[key] === this.draft.projectSource ? "project" as const : "user" as const
    await this.fields(view, [
      { key: "drive_mode.default", title: "Default drive mode", help: "Dev-rover can use different AI models for coding and review. A drive mode sets the highest model tier it can use for a run, trading off cost and capability. New settings go in your user config unless the project already sets them.", scope: scope("drive_mode.default"), choices: [
        ["manual", "Use the current session model and skip routing."], ["eco", "Allow only the eco model: the cheapest tier."],
        ["cruise", "Allow the eco and cruise models."], ["expedition", "Allow every mapped model."],
      ] },
    ])
    const updated = this.draft.resolve()
    if (updated.config.drive_mode.default === "manual") return
    const offered = this.input.models[0]
    const example = offered ? `${offered.providerID}/${offered.id}${offered.variants[0] ? `#${offered.variants[0]}` : ""}` : "openai/gpt-5#low (if available in OpenCode)"
    const model = (text: string) => {
      const ref = parseModelRef(text)
      if (ref === "inherit" || !this.input.models.some((m) => m.providerID === ref.providerID && m.id === ref.id && (!ref.variant || m.variants.includes(ref.variant)))) {
        throw new Error("OpenCode does not offer that model or variant. Use the suggestion or enter an available model.")
      }
      return text
    }
    await this.fields(updated, [
      ...DRIVE_LAYERS.map((layer): Field => ({
        key: `drive_mode.${layer}`, title: `${layer} model`, scope: scope(`drive_mode.${layer}`),
        help: `The AI model used when dev-rover assigns work to the ${layer} tier. Use the model ID as OpenCode shows it, with an optional reasoning variant after #.`,
        example: this.input.proposal[layer] ?? example,
        fallback: this.input.proposal[layer], parse: model,
      })),
      {
        key: "router.model", title: "Router model", scope: scope("router.model"),
        help: "If the run can use several tiers, this model decides which one to use for each coding or review task. By default it uses the lowest configured tier; “inherit” uses the session model.",
        example: `inherit or ${example}`,
        parse: (text) => text === "inherit" ? text : model(text),
      },
    ])
  }

  private async templates() {
    const view = this.draft.resolve()
    const offers = templateChoices(this.draft.dir)
    const prompts = TEMPLATE_FIELDS.map((field) => this.templatePrompt(view, field, offers))
    const answers = await this.ask(prompts.map(({ prompt }) => prompt))
    for (const [index, { field, current, keep, source }] of prompts.entries()) {
      const raw = answers[index]?.[0]?.trim()
      if (source || !raw || raw === keep || raw === current) continue
      await this.templateValue(field, raw, offers)
    }
  }

  private templatePrompt(view: ResolvedConfig, field: TemplateField, offers: readonly Choice[]) {
    const current = String(getPath(view.config, field.key) ?? "")
    const source = this.draft.override(view, field.key, "project")
    const keep = keepChoice(current, source, choiceHolding(offers, current))
    const choices: Choice[] = source ? [keep] : [keep, ...offers.filter(([label]) => label !== current)]
    const help = source ? `${field.help} Managed by ${source}; setup will not change this value.`
      : `${field.help} Choose one of the templates listed, or type another value.`
    return { field, current, keep: keep[0], source, prompt: question(field.title, `${help}\nCurrent: ${current}`, choices) }
  }

  /** Warns when the typed value resolves to nothing, then keeps it: the result reports it after the save. */
  private async templateValue(field: TemplateField, initial: string, offers: readonly Choice[]) {
    let value = initial
    for (;;) {
      const reason = templateProblem(value, this.draft.dir)
      if (!reason) {
        this.draft.set(field.key, value)
        return
      }
      const next = await this.choose(`${field.title}: unresolved`, `“${value}”: ${reason}.\n\nThis value is saved as typed and flagged in the result after saving, so the rest of the setup is not lost. Correct it now, or afterwards in the configuration file.`, [
        ["Continue", "Save it as typed and flag it in the result."],
        ["Change", "Type a different value for this template."],
      ])
      if (next === "Continue") {
        this.draft.set(field.key, value)
        return
      }
      const prompt = this.templatePrompt(this.draft.resolve(), field, offers)
      const [[answer = ""] = []] = await this.ask([prompt.prompt])
      value = answer.trim()
      if (!value || answer === prompt.keep) return
    }
  }

  private resolveAdapter(port: Port) {
    const { config } = this.draft.resolve()
    return resolveAdapter(port, config[port], { projectDir: this.draft.dir, packages: config.adapters })
  }
}

function csv(text: string): string[] {
  return text === "none" ? [] : text.split(",").map((item) => item.trim()).filter(Boolean)
}

/** The wizard shows strings quoted, so a free-text answer often arrives quoted too: keep what is inside one matching pair. */
function unquote(value: string): string {
  const pairs: Array<[open: string, close: string]> = [['"', '"'], ["'", "'"], ["“", "”"], ["‘", "’"]]
  const pair = pairs.find(([open, close]) => value.length >= open.length + close.length
    && value.startsWith(open) && value.endsWith(close))
  return pair ? value.slice(pair[0].length, value.length - pair[1].length) : value
}

const TEMPLATE_HELP: Record<string, string> = {
  "builtin:initiative": "The parent item that holds the others: the outcome of an exploration, never developed itself.",
  "builtin:draft": "A short sketch written by explore, before anyone plans the implementation.",
  "builtin:work-item": "The standard spec: summary, context, acceptance criteria, tasks, testability.",
  "builtin:bug": "The standard spec plus how to reproduce the problem, expected and actual.",
}

/** The template values a project can name: the built-ins and its own Markdown files under .dev-rover/. */
function templateChoices(dir: string): Choice[] {
  return availableTemplates(dir).map((ref) => [ref, TEMPLATE_HELP[ref] ?? "Markdown file under .dev-rover/."] as const)
}

/** The template references the saved draft leaves unresolved, with the file and key that hold each. */
function savedProblems(draft: SetupDraft): TemplateProblem[] {
  try {
    const { config, sources } = draft.resolve()
    return templateProblems(config, sources, draft.dir)
  } catch {
    return []
  }
}

function problemsReport(problems: TemplateProblem[], errors: string[]): string {
  if (problems.length === 0 && errors.length === 0) return ""
  const lines = [
    ...problems.map(({ file, key, reason }) => `- \`${file}\` · \`${key}\`: ${reason}`),
    ...errors.map((message) => `- ${message}`),
  ]
  return `\n\n**Saved, with problems**\n\n${lines.join("\n")}\n\nThe files were written exactly as chosen. Correct the values above by hand, then run \`/dev-rover doctor\`.`
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
