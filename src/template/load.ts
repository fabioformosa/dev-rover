import { existsSync, readFileSync } from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { parseTemplate, TemplateError, type Template } from "./template.ts"

/** Templates by lowercased work item type; "*" is the fallback. */
export type Templates = Record<string, Template>

const BUILTIN_DIR = fileURLToPath(new URL("../../templates/", import.meta.url))
const BUILTIN = /^builtin:([a-z0-9-]+)$/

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
    if (options.requireAcceptanceCriteria && !template.sections.some((s) => s.acceptanceCriteria && s.required)) {
      throw new TemplateError(template.name, `needs a required section marked "<!-- dev-rover: acceptance-criteria -->": tracker.require_acceptance_criteria is true`)
    }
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
