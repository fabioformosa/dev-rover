import { MARKERS, type CreateInput, type CreatedItem, type Marker, type MarkerComment, type Task, type TrackerPort } from "../engine/types.ts"
import { acceptanceCriteria, templateFor, type Templates } from "../template/index.ts"
import { runOperation, type Invoker, type Operation } from "./operations.ts"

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
 *
 * Descriptions are markdown both ways. When `fetch` gives no acceptance criteria, they are read from
 * the description, in the section the work item's template marks. The machine-readable data of a
 * marker travels inside the comment, in a `dev-rover-data` code block, so any tracker can keep it.
 */
export class OperationTracker implements TrackerPort {
  private readonly operations: Record<string, Operation>
  private readonly options: Record<string, unknown>
  private readonly invoker: Invoker
  private readonly templates: Templates
  private readonly adapter: string

  constructor(input: { adapter: string; options: Record<string, unknown>; invoker: Invoker; templates: Templates }) {
    const operations = input.options.operations
    if (!operations || typeof operations !== "object") throw new Error(`tracker adapter "${input.adapter}": options.operations is missing`)
    for (const required of ["fetch", "transition", "comment", "comments"]) {
      if (!(required in operations)) throw new Error(`tracker adapter "${input.adapter}": options.operations.${required} is missing`)
    }
    this.operations = operations as Record<string, Operation>
    this.options = input.options
    this.invoker = input.invoker
    this.templates = input.templates
    this.adapter = input.adapter
  }

  async fetch(id: string): Promise<Task> {
    return this.toTask(await this.run("fetch", { id }), id)
  }

  async children(id: string): Promise<Task[]> {
    const items = await this.run("children", { id })
    if (!Array.isArray(items)) throw new Error(`tracker adapter "${this.adapter}": children must answer a list`)
    return items.map((item) => this.toTask(item))
  }

  async create(input: CreateInput): Promise<CreatedItem> {
    const created = (await this.run("create", input)) as { id?: unknown; status?: unknown; url?: unknown; warnings?: unknown } | undefined
    if (!created || (typeof created.id !== "string" && typeof created.id !== "number")) throw new Error(`tracker adapter "${this.adapter}": create must answer { id }`)
    if (created.warnings !== undefined && !isWarnings(created.warnings)) {
      throw new Error(`tracker adapter "${this.adapter}": create must answer warnings as a list of strings`)
    }
    const warnings = created.warnings ?? []
    return {
      id: String(created.id),
      status: typeof created.status === "string" ? created.status : "",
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
    await this.run("transition", { id, state })
  }

  async comment(id: string, marker: Marker, body: string, data?: Record<string, unknown>): Promise<{ url?: string }> {
    const answer = (await this.run("comment", { id, marker, body: withData(body, data) })) as { url?: unknown } | undefined
    return typeof answer?.url === "string" ? { url: answer.url } : {}
  }

  async markers(id: string): Promise<MarkerComment[]> {
    const comments = await this.run("comments", { id })
    if (!Array.isArray(comments)) throw new Error(`tracker adapter "${this.adapter}": comments must answer a list`)
    return comments.flatMap((comment) => {
      const parsed = parseMarker(typeof comment === "string" ? comment : String((comment as { body?: unknown })?.body ?? ""))
      return parsed ? [parsed] : []
    })
  }

  private run(name: string, input: Record<string, unknown>): Promise<unknown> {
    const operation = this.operations[name]
    if (!operation) throw new Error(`tracker adapter "${this.adapter}" has no "${name}" operation: add options.operations.${name}`)
    return runOperation(name, operation, { ...input, options: this.options }, this.invoker)
  }

  private toTask(value: unknown, fallbackId?: string): Task {
    const item = (value ?? {}) as Record<string, unknown>
    const id = item.id !== undefined ? String(item.id) : fallbackId
    if (!id) throw new Error(`tracker adapter "${this.adapter}": a work item without id`)
    const type = typeof item.type === "string" && item.type ? item.type : undefined
    const description = typeof item.description === "string" ? item.description : ""
    const criteria = Array.isArray(item.acceptance_criteria) ? item.acceptance_criteria.map(String) : acceptanceCriteria(templateFor(this.templates, type), description)
    const blockedBy = Array.isArray(item.blocked_by) ? item.blocked_by.map(String) : []
    return {
      id,
      title: String(item.title ?? ""),
      status: String(item.status ?? ""),
      description,
      acceptanceCriteria: criteria,
      ...(typeof item.url === "string" ? { url: item.url } : {}),
      ...(type ? { type } : {}),
      ...(item.parent ? { parent: String(item.parent) } : {}),
      ...(blockedBy.length > 0 ? { blockedBy } : {}),
    }
  }
}

/** What `create` may answer as warnings: a list of strings. */
function isWarnings(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((warning) => typeof warning === "string")
}

const DATA = /```dev-rover-data[^\n]*\n([\s\S]*?)\n```\s*$/
/** The marker line; a tracker that renders markdown back may escape the brackets: `**\[dev-rover\] …**`. */
const HEADER = /^\s*\*\*\\?\[dev-rover\\?\] ([^*\n]+)\*\*/
/** The same comment given back as HTML (some trackers do, for some comments). */
const HTML_HEADER = /^\s*(?:<p>\s*)?<strong>\[dev-rover\] ([^<]+)<\/strong>/
const HTML_DATA = /<code[^>]*>(\{[\s\S]*?\})<\/code>\s*<\/pre>\s*$/

/** The marker's data in a code block at the end of the comment: readable, and left alone by every tracker. */
export function withData(body: string, data?: Record<string, unknown>): string {
  if (!data) return body
  return `${body.trimEnd()}\n\n\`\`\`dev-rover-data\n${JSON.stringify(data)}\n\`\`\``
}

/** A dev-rover marker comment, or undefined for any other comment. */
export function parseMarker(text: string): MarkerComment | undefined {
  const html = !HEADER.test(text) && HTML_HEADER.test(text)
  const header = (html ? HTML_HEADER : HEADER).exec(text)
  const marker = header?.[1]?.trim() as Marker | undefined
  if (!marker || !MARKERS.includes(marker)) return undefined
  const block = (html ? HTML_DATA : DATA).exec(text)
  let data: Record<string, unknown> | undefined
  if (block) {
    try {
      data = JSON.parse(html ? decodeEntities(block[1]!) : block[1]!) as Record<string, unknown>
    } catch {
      data = undefined
    }
  }
  const body = (block ? text.slice(0, block.index) : text).trim().replace(/^(\s*\*\*)\\\[dev-rover\\\]/, "$1[dev-rover]")
  return { marker, body, ...(data ? { data } : {}) }
}

function decodeEntities(text: string): string {
  return text.replaceAll("&quot;", '"').replace(/&#39;|&apos;/g, "'").replaceAll("&lt;", "<").replaceAll("&gt;", ">").replaceAll("&amp;", "&")
}
