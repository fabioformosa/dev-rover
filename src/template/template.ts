/**
 * Work item templates.
 *
 * A template is a markdown file. Each level-2 heading is a section of the work item, in order; the
 * text under it is guidance for the planner and is never copied into the work item. Text before the
 * first heading is guidance for the whole work item. A section is required unless the first line
 * under its heading is a directive such as `<!-- dev-rover: optional -->`; the directive
 * `acceptance-criteria` marks the section that holds the acceptance criteria as a list, and `route`
 * the section that holds the legs of a work item spanning several repositories.
 */

import { parseRoute, type Leg } from "./route.ts"

export interface TemplateSection {
  title: string
  required: boolean
  acceptanceCriteria: boolean
  route: boolean
  guidance: string
}

export interface Template {
  /** Where it was loaded from, e.g. "builtin:work-item" or ".dev-rover/templates/story.md". */
  name: string
  guidance: string
  sections: TemplateSection[]
}

export class TemplateError extends Error {
  constructor(source: string, message: string) {
    super(`${source}: ${message}`)
    this.name = "TemplateError"
  }
}

export interface SectionContent {
  title: string
  content: string
}

const DIRECTIVE = /^<!--\s*dev-rover:\s*(.*?)\s*-->$/
const FLAGS = new Set(["optional", "acceptance-criteria", "route"])
const HEADING = /^##\s+(.+?)\s*#*\s*$/
const FENCE = /^\s{0,3}(```|~~~)/
const LIST_ITEM = /^\s{0,3}(?:[-*+]|\d+[.)])\s+(?:\[[ xX]\]\s+)?(.*\S)\s*$/
const PLACEHOLDER = /\bTBD\b/i

export function parseTemplate(text: string, name: string): Template {
  const { preamble, sections } = splitSections(text)
  if (sections.length === 0) throw new TemplateError(name, `has no sections: each "## " heading is a section`)
  const seen = new Set<string>()
  const parsed = sections.map(({ title, content }): TemplateSection => {
    const key = normalize(title)
    if (seen.has(key)) throw new TemplateError(name, `section "${title}" appears twice`)
    seen.add(key)
    const lines = content.split("\n")
    const directive = DIRECTIVE.exec(lines[0]?.trim() ?? "")
    const flags = directive ? directive[1]!.split(/[\s,]+/).filter(Boolean) : []
    const unknown = flags.filter((flag) => !FLAGS.has(flag))
    if (unknown.length > 0) {
      throw new TemplateError(name, `section "${title}": unknown directive ${unknown.join(", ")}; known: ${[...FLAGS].join(", ")}`)
    }
    return {
      title,
      required: !flags.includes("optional"),
      acceptanceCriteria: flags.includes("acceptance-criteria"),
      route: flags.includes("route"),
      guidance: (directive ? lines.slice(1) : lines).join("\n").trim(),
    }
  })
  if (parsed.filter((section) => section.acceptanceCriteria).length > 1) {
    throw new TemplateError(name, "only one section can hold the acceptance criteria")
  }
  if (parsed.filter((section) => section.route).length > 1) {
    throw new TemplateError(name, "only one section can hold the route")
  }
  return { name, guidance: preamble, sections: parsed }
}

/** Splits markdown on level-2 headings, ignoring headings inside fenced code blocks. */
export function splitSections(markdown: string): { preamble: string; sections: SectionContent[] } {
  const preamble: string[] = []
  const sections: Array<{ title: string; lines: string[] }> = []
  let fenced = false
  for (const line of markdown.replace(/\r\n?/g, "\n").split("\n")) {
    if (FENCE.test(line)) fenced = !fenced
    const heading = fenced ? null : HEADING.exec(line)
    if (heading) sections.push({ title: heading[1]!, lines: [] })
    else (sections.at(-1)?.lines ?? preamble).push(line)
  }
  return {
    preamble: preamble.join("\n").trim(),
    sections: sections.map(({ title, lines }) => ({ title, content: lines.join("\n").trim() })),
  }
}

/**
 * Matches content to the template: what is missing, empty, unknown or still a placeholder.
 * Returns the problems and the content in template order.
 */
export function conform(template: Template, input: SectionContent[]): { problems: string[]; sections: Array<{ section: TemplateSection; content: string }> } {
  const problems: string[] = []
  const byKey = new Map<string, string>()
  for (const { title, content } of input) {
    const key = normalize(title)
    if (!template.sections.some((section) => normalize(section.title) === key)) {
      problems.push(`unknown section "${title}"; the template has: ${template.sections.map((s) => s.title).join(", ")}`)
    } else if (byKey.has(key)) {
      problems.push(`section "${title}" appears twice`)
    } else {
      byKey.set(key, content.trim())
    }
  }
  const sections: Array<{ section: TemplateSection; content: string }> = []
  for (const section of template.sections) {
    const content = byKey.get(normalize(section.title))
    if (!content) {
      if (section.required) problems.push(`section "${section.title}" is ${content === undefined ? "missing" : "empty"}`)
      continue
    }
    if (PLACEHOLDER.test(content)) problems.push(`section "${section.title}" still has a placeholder (TBD)`)
    if (section.acceptanceCriteria && listItems(content).length === 0) {
      problems.push(`section "${section.title}" must list the acceptance criteria, one per item`)
    }
    if (section.route) problems.push(...parseRoute(content).problems.map((problem) => `section "${section.title}": ${problem}`))
    sections.push({ section, content })
  }
  return { problems, sections }
}

/** The work item description: the sections in template order, as markdown. */
export function renderWorkItem(sections: Array<{ section: TemplateSection; content: string }>): string {
  return sections.map(({ section, content }) => `## ${section.title}\n\n${content}`).join("\n\n") + "\n"
}

/** Acceptance criteria of a description written with the template: the items of its acceptance criteria section. */
export function acceptanceCriteria(template: Template, description: string): string[] {
  const section = template.sections.find((s) => s.acceptanceCriteria)
  if (!section) return []
  const found = splitSections(description).sections.find((s) => normalize(s.title) === normalize(section.title))
  return found ? listItems(found.content) : []
}

/**
 * The route of a description written with the template, or undefined when the work item has none:
 * it is then developed in one leg, on the repository the run resolves.
 */
export function routeOf(template: Template, description: string): { legs: Leg[]; problems: string[] } | undefined {
  const section = template.sections.find((s) => s.route)
  if (!section) return undefined
  const found = splitSections(description).sections.find((s) => normalize(s.title) === normalize(section.title))
  return found?.content ? parseRoute(found.content) : undefined
}

function listItems(content: string): string[] {
  return content.split("\n").flatMap((line) => {
    const match = LIST_ITEM.exec(line)
    return match ? [match[1]!] : []
  })
}

function normalize(title: string): string {
  return title.trim().replace(/\s+/g, " ").toLowerCase()
}
