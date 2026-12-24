import { MARKERS, type CreateInput, type CreatedItem, type Marker, type MarkerComment, type Task, type TrackerPort } from "../engine/types.ts"
import { acceptanceCriteria, isDescriptionFormat, templateFor, type DescriptionFormat, type Templates } from "../template/index.ts"
import { runOperation, type Invoker, type Operation } from "./operations.ts"
import { hasBoardSprintResolution, resolveSprintCreate } from "./sprint-resolution.ts"

/**
 * The operations of a tracker described as configuration (an "mcp" or "command" adapter, or a
 * preset of one). Every operation gets `options` in its scope, plus its own input:
 *
 * | operation | scope | answer (after select/map) |
 * |---|---|---|
 * | fetch | id | `{ id?, title, type?, status, url?, description, acceptance_criteria?, parent?, blocked_by? }` |
 * | children | id | a list of the same |
 * | create | type, title, description, parent | `{ id, status?, url? }` |
 * | update | id, title, description, parent | — |
 * | link | from, to, kind | — |
 * | transition | id, state (the tracker's name) | — |
 * | comment | id, marker, body (markdown, the data already in it) | `{ url? }` |
 * | comments | id | a list of `{ body }` (or of strings), oldest first |
 * | status_id (optional) | id | `{ id }`: the tracker's id for the item's current status |
 * | state (optional) | state | `{ id }`: the tracker's own id for a configured state name |
 * | boards (optional) | — | a list of `{ id, name, type }`: the Scrum boards matching `options.project` |
 * | sprints (optional) | boardId | a list of `{ id, name, state }`: the sprints of one board |
 *
 * Descriptions travel in `tracker.options.description_format`: `"markdown"` (the default) or
 * `"html"`, the format the preset's own args ask the tracker for. The reader accepts both forms
 * whatever the option says. When `fetch` gives no acceptance criteria, they are read from the
 * description, in the section the work item's template marks. The machine-readable data of a
 * marker travels inside the comment, in a `dev-rover-data` code block, so any tracker can keep it.
 *
 * `fetch`, `children` and `create` may report a `status_id` beside the status name, or leave it to a
 * `status_id` operation; `state` may resolve a configured name to the tracker's id. The adapter
 * then reports the status under the configured name: a tracker that localizes its labels (Jira
 * shows "Bozza" to an Italian account) still matches the one `tracker.states` map every account
 * shares. Transitions receive the id as `state_id` in their scope, so a preset can pick a
 * destination by id instead of by its label.
 */
/** Option keys OperationTracker reads from tracker.options. */
export const TRACKER_OPERATION_OPTIONS = {
  operations: "operations",
  descriptionFormat: "description_format",
} as const

export const TRACKER_OPERATION_OPTION_KEYS: readonly string[] = Object.values(TRACKER_OPERATION_OPTIONS)

export class OperationTracker implements TrackerPort {
  readonly descriptionFormat: DescriptionFormat
  private readonly operations: Record<string, Operation>
  private readonly options: Record<string, unknown>
  private readonly invoker: Invoker
  private readonly templates: Templates
  private readonly adapter: string
  /** The configured state names, by logical state: what a fetched status is reported as. */
  private readonly states: Record<string, string | null | undefined>
  /** The tracker's own id for each configured state name; resolved once, empty when it has none. */
  private resolvedStates?: Promise<Map<string, string>>

  constructor(input: { adapter: string; options: Record<string, unknown>; invoker: Invoker; templates: Templates; states?: Record<string, string | null | undefined> }) {
    const operations = input.options[TRACKER_OPERATION_OPTIONS.operations]
    if (!operations || typeof operations !== "object") throw new Error(`tracker adapter "${input.adapter}": options.operations is missing`)
    for (const required of ["fetch", "transition", "comment", "comments"]) {
      if (!(required in operations)) throw new Error(`tracker adapter "${input.adapter}": options.operations.${required} is missing`)
    }
    const format = input.options[TRACKER_OPERATION_OPTIONS.descriptionFormat]
    if (format !== undefined && !isDescriptionFormat(format)) {
      throw new Error(`tracker adapter "${input.adapter}": options.description_format must be "markdown" or "html", not ${JSON.stringify(format)}`)
    }
    this.descriptionFormat = format ?? "markdown"
    this.operations = operations as Record<string, Operation>
    this.options = input.options
    this.invoker = input.invoker
    this.templates = input.templates
    this.adapter = input.adapter
    this.states = input.states ?? {}
  }

  async fetch(id: string): Promise<Task> {
    return this.toTask(await this.run("fetch", { id }), id)
  }

  async children(id: string): Promise<Task[]> {
    const items = await this.run("children", { id })
    if (!Array.isArray(items)) throw new Error(`tracker adapter "${this.adapter}": children must answer a list`)
    return Promise.all(items.map((item) => this.toTask(item)))
  }

  async create(input: CreateInput): Promise<CreatedItem> {
    const resolved = hasBoardSprintResolution(this.operations)
      ? await resolveSprintCreate(input, this.options, {
          boards: () => this.run("boards", {}),
          sprints: (boardId) => this.run("sprints", { boardId }),
        })
      : input
    const created = (await this.run("create", resolved)) as { id?: unknown; status?: unknown; status_id?: unknown; url?: unknown; warnings?: unknown } | undefined
    if (!created || (typeof created.id !== "string" && typeof created.id !== "number")) throw new Error(`tracker adapter "${this.adapter}": create must answer { id }`)
    if (created.warnings !== undefined && !isWarnings(created.warnings)) {
      throw new Error(`tracker adapter "${this.adapter}": create must answer warnings as a list of strings`)
    }
    const warnings = created.warnings ?? []
    const id = String(created.id)
    return {
      id,
      status: typeof created.status === "string"
        ? await this.configuredStatus(created.status, await this.statusIdOf(created as Record<string, unknown>, id))
        : "",
      ...(typeof created.url === "string" ? { url: created.url } : {}),
      ...(warnings.length > 0 ? { warnings } : {}),
    }
  }

  async update(id: string, input: { title: string; description: string; parent?: string }): Promise<void> {
    await this.run("update", { id, ...input })
  }

  async link(from: string, to: string, kind: "blocks"): Promise<void> {
    await this.run("link", { from, to, kind })
  }

  async transition(id: string, state: string): Promise<void> {
    const stateId = (await this.stateIds()).get(state)
    await this.run("transition", { id, state, ...(stateId ? { state_id: stateId } : {}) })
  }

  async comment(id: string, marker: Marker, body: string, data?: Record<string, unknown>): Promise<{ url?: string }> {
    const answer = (await this.run("comment", { id, marker, body: withData(body, data, marker) })) as { url?: unknown } | undefined
    return typeof answer?.url === "string" ? { url: answer.url } : {}
  }

  async markers(id: string): Promise<MarkerComment[]> {
    const comments = await this.run("comments", { id })
    if (!Array.isArray(comments)) throw new Error(`tracker adapter "${this.adapter}": comments must answer a list`)
    return comments.flatMap((comment) => {
      const body = typeof comment === "string" ? comment : (comment as { body?: unknown })?.body
      const parsed = parseMarker(typeof body === "string" ? body : "")
      return parsed ? [parsed] : []
    })
  }

  private run(name: string, input: Record<string, unknown>): Promise<unknown> {
    const operation = this.operations[name]
    if (!operation) throw new Error(`tracker adapter "${this.adapter}" has no "${name}" operation: add options.operations.${name}`)
    return runOperation(name, operation, { ...input, options: this.options }, this.invoker)
  }

  /**
   * The status as the configuration names it. A tracker that localizes status names reports the
   * label of the requesting account (Jira: "Bozza"); the id is the same for everyone, so a status
   * whose id matches a configured state is reported under that configured name.
   */
  private async configuredStatus(status: string, id: unknown): Promise<string> {
    if ((typeof id !== "string" && typeof id !== "number") || id === "") return status
    const wanted = String(id)
    for (const [name, stateId] of await this.stateIds()) if (stateId === wanted) return name
    return status
  }

  /** The status id an operation already reported, or the tracker's lookup for it: the id never depends on the account language. */
  private async statusIdOf(item: Record<string, unknown>, id: string): Promise<unknown> {
    if (item.status_id !== undefined && item.status_id !== null && item.status_id !== "") return item.status_id
    if (!this.operations.status_id || !this.hasStates()) return undefined
    try {
      const answer = (await this.run("status_id", { id })) as { id?: unknown } | undefined
      return answer?.id
    } catch {
      // A tracker that cannot answer keeps the status name as it reported it.
      return undefined
    }
  }

  /** Whether the configuration names any tracker state: without one there is nothing to match. */
  private hasStates(): boolean {
    return Object.values(this.states).some((name) => typeof name === "string" && name !== "")
  }

  /** The tracker's id for each configured state name, resolved once; a name it does not know is left out. */
  private stateIds(): Promise<Map<string, string>> {
    this.resolvedStates ??= (async () => {
      const ids = new Map<string, string>()
      if (!this.operations.state || !this.hasStates()) return ids
      const names = [...new Set(Object.values(this.states).filter((name): name is string => typeof name === "string" && name !== ""))]
      await Promise.all(names.map(async (name) => {
        try {
          const answer = (await this.run("state", { state: name })) as { id?: unknown } | undefined
          if ((typeof answer?.id === "string" && answer.id !== "") || typeof answer?.id === "number") ids.set(name, String(answer.id))
        } catch {
          // A tracker that does not know the name, or cannot resolve it, keeps the name as written.
        }
      }))
      return ids
    })()
    return this.resolvedStates
  }

  private async toTask(value: unknown, fallbackId?: string): Promise<Task> {
    const item = (value ?? {}) as Record<string, unknown>
    if (item.id !== undefined && typeof item.id !== "string" && typeof item.id !== "number") {
      throw new Error(`tracker adapter "${this.adapter}": invalid work item id`)
    }
    const id = item.id !== undefined ? String(item.id) : fallbackId
    if (!id) throw new Error(`tracker adapter "${this.adapter}": a work item without id`)
    const type = typeof item.type === "string" && item.type ? item.type : undefined
    const description = typeof item.description === "string" ? item.description : ""
    const criteria = Array.isArray(item.acceptance_criteria) ? item.acceptance_criteria.map(String) : acceptanceCriteria(templateFor(this.templates, type), description, this.descriptionFormat)
    const blockedBy = Array.isArray(item.blocked_by) ? item.blocked_by.map(String) : []
    return {
      id,
      title: scalarText(item.title),
      status: await this.configuredStatus(scalarText(item.status), await this.statusIdOf(item, id)),
      description,
      acceptanceCriteria: criteria,
      ...(typeof item.url === "string" ? { url: item.url } : {}),
      ...(type ? { type } : {}),
      ...(scalarText(item.parent) ? { parent: scalarText(item.parent) } : {}),
      ...(blockedBy.length > 0 ? { blockedBy } : {}),
    }
  }
}

function scalarText(value: unknown): string {
  return typeof value === "string" || typeof value === "number" ? String(value) : ""
}

/** What `create` may answer as warnings: a list of strings. */
function isWarnings(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((warning) => typeof warning === "string")
}

const DATA = /```dev-rover-data[^\n]*\n([\s\S]*?)\n```\s*$/
/** Stable marker of a marker comment inside its data block, independent of the visible signature. */
const MACHINE_MARKER = "dev-rover-marker"
const HTML_DATA = /<code[^>]*>(\{[\s\S]*?\})<\/code>\s*<\/pre>\s*$/

/** The marker's data in a code block at the end of the comment: readable, and left alone by every tracker. */
export function withData(body: string, data?: Record<string, unknown>, marker?: Marker): string {
  if (!data && !marker) return body
  const payload: Record<string, unknown> = { ...(data ?? {}), ...(marker ? { [MACHINE_MARKER]: marker } : {}) }
  return `${body.trimEnd()}\n\n\`\`\`dev-rover-data\n${JSON.stringify(payload)}\n\`\`\``
}

/** A dev-rover marker comment, or undefined for any other comment. */
export function parseMarker(text: string): MarkerComment | undefined {
  const markdownVisible = readMarkdownHeader(text)
  const header = markdownVisible !== undefined ? { marker: markdownVisible, html: false } : readHtmlHeader(text)
  const html = header?.html ?? false
  const block = (html ? HTML_DATA.exec(text) ?? DATA.exec(text) : DATA.exec(text) ?? HTML_DATA.exec(text))
  const parsed = block ? readDataBlock(block[1]!, html) : undefined
  const visible = header?.marker.trim()
  const marker = parsed?.marker ?? (isMarker(visible) ? visible as Marker : undefined)
  if (!marker) return undefined
  const body = (block ? text.slice(0, block.index) : text).trim().replace(/^(\s*\*\*)\\\[([^\n]*)\\\]/, "$1[$2]")
  return { marker, body, ...(parsed?.data ? { data: parsed.data } : {}) }
}

/**
 * The visible marker label of a Markdown header (`**[signature] Marker**`, escaped brackets
 * included), read with a linear scan: crafted comments cannot trigger quadratic regex backtracking.
 */
function readMarkdownHeader(text: string): string | undefined {
  let i = 0
  while (i < text.length && isWhitespace(text[i]!)) i++
  if (!text.startsWith("**", i)) return undefined
  i += 2
  if (text[i] === "\\") i++
  if (text[i] !== "[") return undefined
  i++
  const newline = text.indexOf("\n", i)
  const end = newline === -1 ? text.length : newline
  return scanMarkdownMarker(text, i, end)
}

/** Finds the marker label after the opening `[` of a Markdown header, up to the line end. */
function scanMarkdownMarker(text: string, start: number, end: number): string | undefined {
  let i = start
  while (i < end) {
    const close = text.indexOf("]", i)
    if (close === -1 || close >= end) return undefined
    if (text[close + 1] !== " ") {
      i = close + 1
      continue
    }
    const star = starAfterSeparator(text, close + 2, end)
    if (star === -1) return undefined
    const marker = markerAt(text, close, star)
    if (marker !== undefined) return marker
    i = star + 1
  }
  return undefined
}

function starAfterSeparator(text: string, start: number, end: number): number {
  let j = start
  while (j < end && text[j] !== "*") j++
  return j >= end ? -1 : j
}

function markerAt(text: string, close: number, star: number): string | undefined {
  if (text[star + 1] !== "*" || star <= close + 2) return undefined
  const separator = text.lastIndexOf("] ", star - 3)
  return text.slice(separator + 2, star)
}

/** The visible marker label of the same header rendered as HTML, read with a linear scan. */
function readHtmlHeader(text: string): { marker: string; html: true } | undefined {
  let i = 0
  while (i < text.length && isWhitespace(text[i]!)) i++
  if (text.startsWith("<p>", i)) {
    i += 3
    while (i < text.length && isWhitespace(text[i]!)) i++
  }
  const opening = "<strong>["
  if (!text.startsWith(opening, i)) return undefined
  const start = i + opening.length
  const lt = text.indexOf("<", start)
  if (lt === -1 || !text.startsWith("</strong>", lt)) return undefined
  const separator = text.lastIndexOf("] ", lt - 3)
  if (separator < start) return undefined
  return { marker: text.slice(separator + 2, lt), html: true }
}

function isWhitespace(char: string): boolean {
  return /\s/.test(char)
}

/** The data block's payload, with its machine marker read and removed so the caller sees its data unchanged. */
function readDataBlock(raw: string, html: boolean): { marker?: Marker; data?: Record<string, unknown> } | undefined {
  let parsed: unknown
  try {
    parsed = JSON.parse(html ? decodeEntities(raw) : raw)
  } catch {
    return undefined
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return undefined
  const object = parsed as Record<string, unknown>
  const machine = object[MACHINE_MARKER]
  let marker: Marker | undefined
  if (isMarker(machine)) {
    marker = machine as Marker
    delete object[MACHINE_MARKER]
  }
  return { ...(marker ? { marker } : {}), ...(Object.keys(object).length > 0 ? { data: object } : {}) }
}

function isMarker(value: unknown): boolean {
  return typeof value === "string" && (MARKERS as readonly string[]).includes(value)
}

function decodeEntities(text: string): string {
  return text.replaceAll("&quot;", '"').replace(/&#39;|&apos;/g, "'").replaceAll("&lt;", "<").replaceAll("&gt;", ">").replaceAll("&amp;", "&")
}
