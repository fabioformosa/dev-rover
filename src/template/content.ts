/**
 * The format of a work item description, and the structure dev-rover reads out of one.
 *
 * A description is written in one format — Markdown by default, or the HTML Atlassian renders on
 * Jira — but it is always read in both: a Markdown project keeps working when Jira hands a
 * description back as HTML, and a work item planned before the option was switched on still parses.
 */
export type DescriptionFormat = "markdown" | "html"

export function isDescriptionFormat(value: unknown): value is DescriptionFormat {
  return value === "markdown" || value === "html"
}

const MARKDOWN_MARKER = /^(?:[-*+]|\d+[.)])/
const TASK_CHECKBOX = /^\[[ xX]\][ \t]+/
const HTML_ITEM_OPEN = /<li\b[^>]*>/gi
const HTML_ITEM_CLOSE = "</li>"
const HTML_NESTED_LIST = /<(?:ul|ol)\b/i
const LEADING_NUMBER = /^\d+[.)]\s+/

/**
 * The items of a list in a description, in the order they appear: Markdown lines and HTML `<li>`
 * elements, whichever the description uses. An HTML item written with a leading number
 * (`<li>1. …</li>`) keeps the text after the number, so an `<ol>` reads as its Markdown equivalent.
 */
export function listItems(content: string, format: DescriptionFormat = "markdown"): string[] {
  const entries = [...markdownItems(content), ...htmlItems(content)]
  entries.sort((a, b) => a.at - b.at || (a.kind === format ? -1 : 1))
  return entries.map((entry) => entry.text)
}

interface Item {
  /** Where the item starts, so the two forms keep the order the description wrote. */
  at: number
  kind: DescriptionFormat
  text: string
}

function markdownItems(content: string): Item[] {
  const items: Item[] = []
  let at = 0
  for (const line of content.split("\n")) {
    const text = markdownItem(line)
    if (text) items.push({ at, kind: "markdown", text })
    at += line.length + 1
  }
  return items
}

/** One Markdown list item, at most three spaces in, without its marker, task checkbox and trailing space. */
function markdownItem(line: string): string | undefined {
  const text = line.replace(/^[ \t]{0,3}/, "")
  const marker = MARKDOWN_MARKER.exec(text)
  if (!marker) return undefined
  const afterMarker = text.slice(marker[0].length)
  if (!afterMarker.startsWith(" ") && !afterMarker.startsWith("\t")) return undefined
  const body = afterMarker.trimStart().replace(TASK_CHECKBOX, "").trimEnd()
  return body || undefined
}

function htmlItems(content: string): Item[] {
  const items: Item[] = []
  for (const match of content.matchAll(HTML_ITEM_OPEN)) {
    const start = match.index + match[0].length
    const end = itemEnd(content, start)
    if (end === -1) continue
    const text = plainText(content.slice(start, end)).replace(LEADING_NUMBER, "").trim()
    if (text) items.push({ at: match.index, kind: "html", text })
  }
  return items
}

/**
 * Where an item's own text ends: before its closing tag, or before a nested list, whichever comes
 * first, so a parent item does not absorb the text of its children.
 */
function itemEnd(content: string, start: number): number {
  const close = content.indexOf(HTML_ITEM_CLOSE, start)
  const body = close === -1 ? content.slice(start) : content.slice(start, close)
  const nested = body.search(HTML_NESTED_LIST)
  return nested === -1 ? close : start + nested
}

/** The text of an HTML fragment, without its tags or entities, on one line. */
export function plainText(html: string): string {
  return decodeEntities(stripTags(html))
    .replace(/\u00a0/g, " ")
    .replace(/\s+/g, " ")
    .trim()
}

/** Replaces every tag with a space, so `<br>` and a block boundary separate their text. */
function stripTags(html: string): string {
  let text = ""
  let at = 0
  for (;;) {
    const open = html.indexOf("<", at)
    if (open === -1) return text + html.slice(at)
    const close = html.indexOf(">", open + 1)
    if (close === -1) return text + html.slice(at)
    text += html.slice(at, open) + " "
    at = close + 1
  }
}

function decodeEntities(text: string): string {
  return text
    .replaceAll("&nbsp;", " ")
    .replaceAll("&quot;", '"')
    .replace(/&#39;|&apos;/g, "'")
    .replaceAll("&lt;", "<")
    .replaceAll("&gt;", ">")
    .replaceAll("&amp;", "&")
}
