import { existsSync, readFileSync, readdirSync } from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import type { DevRoverConfig, Sources } from "../config/index.ts"
import { parseTemplate, TemplateError, type Template } from "./template.ts"

/** Templates by lowercased work item type; "*" is the fallback. */
export type Templates = Record<string, Template>

/** A template reference that does not resolve, and the setting and file that hold it. */
export interface TemplateProblem {
  /** The configuration file that sets the reference. */
  file: string
  /** The setting key, e.g. "plan.templates.bug" or "explore.templates.item". */
  key: string
  /** The reference exactly as configured. */
  value: string
  /** Why it does not resolve, without repeating the reference. */
  reason: string
}

const BUILTIN_DIR = fileURLToPath(new URL("../../templates/", import.meta.url))
const BUILTIN = /^builtin:([a-z0-9-]+)$/
const MARKDOWN = /\.md$/i

export interface LoadTemplatesOptions {
  /** Directory holding .dev-rover/: relative template paths start from <projectDir>/.dev-rover/. */
  projectDir: string
  /** When true, every template needs a required acceptance criteria section. */
  requireAcceptanceCriteria: boolean
}

/** Loads the templates named by `plan.templates`. */
export function loadTemplates(refs: Record<string, string>, options: LoadTemplatesOptions): Templates {
  const templates: Templates = {}
  for (const [type, ref] of Object.entries(refs)) {
    const template = loadTemplate(ref, options.projectDir)
    const missing = missingAcceptanceCriteria(template)
    if (options.requireAcceptanceCriteria && missing) throw new TemplateError(template.name, missing)
    templates[type.toLowerCase()] = template
  }
  if (!templates["*"]) throw new TemplateError("plan.templates", `needs a "*" entry`)
  return templates
}

export function templateFor(templates: Templates, type: string | undefined): Template {
  return (type !== undefined ? templates[type.toLowerCase()] : undefined) ?? templates["*"]!
}

/** Loads one template: "builtin:<name>" or a markdown file relative to <projectDir>/.dev-rover/. */
export function loadTemplate(ref: string, projectDir: string): Template {
  const builtin = BUILTIN.exec(ref)
  const file = builtin ? path.join(BUILTIN_DIR, `${builtin[1]}.md`) : path.resolve(projectDir, ".dev-rover", ref)
  if (!existsSync(file)) {
    throw new TemplateError(ref, builtin ? `no built-in template "${builtin[1]}"` : `file not found: ${file}`)
  }
  return parseTemplate(readFileSync(file, "utf8"), ref)
}

/** Why one reference does not resolve, without repeating the reference; undefined when it does. */
export function templateProblem(ref: string, projectDir: string, requireAcceptanceCriteria = false): string | undefined {
  try {
    const template = loadTemplate(ref, projectDir)
    return requireAcceptanceCriteria ? missingAcceptanceCriteria(template) : undefined
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    return message.startsWith(`${ref}: `) ? message.slice(ref.length + 2) : message
  }
}

/** Every template reference of the merged configuration that does not resolve, with the file that sets it. */
export function templateProblems(
  config: Pick<DevRoverConfig, "plan" | "explore" | "tracker">,
  sources: Sources,
  projectDir: string,
): TemplateProblem[] {
  const references: Array<[key: string, value: string, plan: boolean]> = [
    ...Object.entries(config.plan.templates).map(([type, ref]): [string, string, boolean] => [`plan.templates.${type}`, ref, true]),
    ["explore.templates.container", config.explore.templates.container, false],
    ["explore.templates.item", config.explore.templates.item, false],
  ]
  return references.flatMap(([key, value, plan]) => {
    const reason = templateProblem(value, projectDir, plan && config.tracker.require_acceptance_criteria)
    return reason ? [{ file: sources[key] ?? "default", key, value, reason }] : []
  })
}

/** "builtin:<name>" for every template shipped with dev-rover. */
export function builtinTemplates(): string[] {
  return readdirSync(BUILTIN_DIR)
    .filter((name) => MARKDOWN.test(name))
    .map((name) => `builtin:${name.replace(MARKDOWN, "")}`)
    .sort((a, b) => a.localeCompare(b))
}

/** Markdown files under <projectDir>/.dev-rover/, as paths relative to it. */
export function projectTemplates(projectDir: string): string[] {
  const root = path.join(projectDir, ".dev-rover")
  if (!existsSync(root)) return []
  return readdirSync(root, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile() && MARKDOWN.test(entry.name))
    .map((entry) => path.relative(root, path.join(entry.parentPath, entry.name)).split(path.sep).join("/"))
    .sort((a, b) => a.localeCompare(b))
}

/** Every template a project can name: the built-ins, then its own Markdown files. */
export function availableTemplates(projectDir: string): string[] {
  return [...builtinTemplates(), ...projectTemplates(projectDir)]
}

function missingAcceptanceCriteria(template: Template): string | undefined {
  return template.sections.some((section) => section.acceptanceCriteria && section.required)
    ? undefined
    : `needs a required section marked "<!-- dev-rover: acceptance-criteria -->": tracker.require_acceptance_criteria is true`
}
