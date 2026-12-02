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

import { listItems, plainText, type DescriptionFormat } from "./content.ts"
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

const DIRECTIVE = /^<!--\s*dev-rover:(.*?)-->$/
const FLAGS = new Set(["optional", "acceptance-criteria", "route"])
const FENCE = /^\s{0,3}(```|~~~)/
const PLACEHOLDER = /\bTBD\b/i
const BLANK = /\s/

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

/** Splits a description on level-2 headings, ignoring headings inside fenced code blocks. Both `## ` and `<h2>` are read whatever the format. */
export function splitSections(text: string, format: DescriptionFormat = "markdown"): { preamble: string; sections: SectionContent[] } {
  const preamble: string[] = []
  const sections: Array<{ title: string; lines: string[] }> = []
  let fenced = false
  for (const line of withMarkdownHeadings(text, format).split("\n")) {
    if (FENCE.test(line)) fenced = !fenced
    const title = fenced ? undefined : headingOf(line)
    if (title !== undefined) sections.push({ title, lines: [] })
    else (sections.at(-1)?.lines ?? preamble).push(line)
  }
  return {
    preamble: preamble.join("\n").trim(),
    sections: sections.map(({ title, lines }) => ({ title, content: lines.join("\n").trim() })),
  }
}

const HTML_HEADING = /<h2(?:\s[^>]*)?>([\s\S]*?)<\/h2>/gi

/**
 * Turns the HTML headings of a description into the markdown heading lines the splitter reads.
 * The heading itself is never part of a section, so the content comes out as written; a fenced
 * block is left alone in Markdown, while HTML has no fences to respect.
 */
function withMarkdownHeadings(text: string, format: DescriptionFormat): string {
  let fenced = false
  return text.replace(/\r\n?/g, "\n").split("\n").map((line) => {
    if (format !== "html" && FENCE.test(line)) {
      fenced = !fenced
      return line
    }
    if (fenced) return line
    return line.replace(HTML_HEADING, (_, inner: string) => `\n\n## ${plainText(inner)}\n\n`)
  }).join("\n")
}

/** The title of a level-2 heading (`## …`), without its trailing whitespace and `#`s. */
function headingOf(line: string): string | undefined {
  if (!line.startsWith("##")) return undefined
  const rest = line.slice(2)
  if (rest.length < 2 || !BLANK.test(rest[0]!)) return undefined
  let at = 0
  while (at < rest.length && BLANK.test(rest[at]!)) at++
  if (at === rest.length) return rest.slice(-1)
  let end = trimEnd(rest, rest.length, (character) => BLANK.test(character))
  end = trimEnd(rest, end, (character) => character === "#")
  end = trimEnd(rest, end, (character) => BLANK.test(character))
  return rest.slice(at, Math.max(at + 1, end))
}

function trimEnd(text: string, end: number, matches: (character: string) => boolean): number {
  let cut = end
  while (cut > 0 && matches(text[cut - 1]!)) cut--
  return cut
}

/**
 * Matches content to the template: what is missing, empty, unknown or still a placeholder.
 * Returns the problems and the content in template order. The content is read in both formats;
 * `format` is the one the caller writes, and selects the order the two list forms are tried.
 */
export function conform(template: Template, input: SectionContent[], format: DescriptionFormat = "markdown"): { problems: string[]; sections: Array<{ section: TemplateSection; content: string }> } {
  const problems: string[] = []
  const byKey = sectionsByKey(template, input, problems)
  const sections: Array<{ section: TemplateSection; content: string }> = []
  for (const section of template.sections) {
    const content = byKey.get(normalize(section.title))
    if (!content) {
      if (section.required) problems.push(`section "${section.title}" is ${content === undefined ? "missing" : "empty"}`)
      continue
    }
    problems.push(...sectionProblems(section, content, format))
    sections.push({ section, content })
  }
  return { problems, sections }
}

/** The content of the given sections by key; unknown and duplicate sections are problems. */
function sectionsByKey(template: Template, input: SectionContent[], problems: string[]): Map<string, string> {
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
  return byKey
}

/** What is wrong with the content of one present section; empty when it conforms. */
function sectionProblems(section: TemplateSection, content: string, format: DescriptionFormat): string[] {
  const problems: string[] = []
  if (PLACEHOLDER.test(content)) problems.push(`section "${section.title}" still has a placeholder (TBD)`)
  if (section.acceptanceCriteria && listItems(content, format).length === 0) {
    problems.push(`section "${section.title}" must list the acceptance criteria, one per item`)
  }
  if (section.route) problems.push(...parseRoute(content, format).problems.map((problem) => `section "${section.title}": ${problem}`))
  problems.push(...panelProblems(section, content))
  return problems
}

const PANEL = /<div\b[^>]*\bdata-type\s*=\s*["']panel-[^"']*["'][^>]*>([\s\S]*?)<\/div>/gi
const TASK_LIST = /<(?:ul|ol)\b[^>]*\bdata-type\s*=\s*["']task-list["']/i

/** A panel holding a task list: Jira refuses it, so it is reported before anything is written. */
function panelProblems(section: TemplateSection, content: string): string[] {
  for (const panel of content.matchAll(PANEL)) {
    if (TASK_LIST.test(panel[1]!)) {
      return [`section "${section.title}" puts a task list in a panel; Jira refuses it, so move the task list outside the panel`]
    }
  }
  return []
}

/** The work item description: the sections in template order, in the given format. */
export function renderWorkItem(sections: Array<{ section: TemplateSection; content: string }>, format: DescriptionFormat = "markdown"): string {
  const heading = (title: string) => format === "html" ? `<h2>${title}</h2>` : `## ${title}`
  return sections.map(({ section, content }) => `${heading(section.title)}\n\n${content}`).join("\n\n") + "\n"
}

/** Acceptance criteria of a description written with the template: the items of its acceptance criteria section. */
export function acceptanceCriteria(template: Template, description: string, format: DescriptionFormat = "markdown"): string[] {
  const section = template.sections.find((s) => s.acceptanceCriteria)
  if (!section) return []
  const found = splitSections(description, format).sections.find((s) => normalize(s.title) === normalize(section.title))
  return found ? listItems(found.content, format) : []
}

/**
 * The route of a description written with the template, or undefined when the work item has none:
 * it is then developed in one leg, on the repository the run resolves.
 */
export function routeOf(template: Template, description: string, format: DescriptionFormat = "markdown"): { legs: Leg[]; problems: string[] } | undefined {
  const section = template.sections.find((s) => s.route)
  if (!section) return undefined
  const found = splitSections(description, format).sections.find((s) => normalize(s.title) === normalize(section.title))
  return found?.content ? parseRoute(found.content, format) : undefined
}

function normalize(title: string): string {
  return title.trim().replace(/\s+/g, " ").toLowerCase()
}
