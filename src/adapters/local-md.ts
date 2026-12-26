import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs"
import path from "node:path"
import { pathToFileURL } from "node:url"
import type { CreateInput, CreatedItem, Marker, MarkerComment, Task, TrackerPort } from "../engine/types.ts"
import { acceptanceCriteria, templateFor, type Templates } from "../template/index.ts"

/** Option keys LocalMdTracker receives from tracker.options. */
export const LOCAL_MD_OPTIONS = {
  dir: "dir",
  prefix: "prefix",
  initialStatus: "initial_status",
} as const

export const LOCAL_MD_OPTION_KEYS: readonly string[] = Object.values(LOCAL_MD_OPTIONS)

export interface LocalMdOptions {
  /** Directory of the work item files. */
  dir: string
  /** Prefix of new ids: DR → DR-1, DR-2… */
  prefix: string
  /** Templates of the plan: they say where the acceptance criteria are. */
  templates: Templates
  /** Status of a new work item, before explore moves it. */
  initialStatus?: string
}

/** Everything after this line is dev-rover's log of marker comments, never part of the description. */
const LOG = "<!-- dev-rover:log -->"
const ENTRY = /^<!-- dev-rover:marker (\{.*\}) -->$/
const FIELDS = ["id", "title", "type", "status", "parent", "blocked_by", "labels"] as const

interface Item {
  file: string
  fields: Record<string, string | string[]>
  description: string
  log: string
}

/**
 * Work items as markdown files with a frontmatter: the tracker of the project that has none, and of
 * the harness tests. The id in the frontmatter is the source of truth; the file name only helps to
 * find it. Parent and dependencies are frontmatter fields, so moving a file never changes them.
 */
export class LocalMdTracker implements TrackerPort {
  private readonly options: LocalMdOptions

  constructor(options: LocalMdOptions) {
    this.options = options
  }

  async fetch(id: string): Promise<Task> {
    return this.toTask(this.find(id))
  }

  async children(id: string): Promise<Task[]> {
    const parent = this.find(id).fields.id as string
    return this.all().filter((item) => item.fields.parent === parent).map((item) => this.toTask(item))
  }

  async create(input: CreateInput): Promise<CreatedItem> {
    const numbers = this.all().map((item) => Number(/-(\d+)$/.exec(String(item.fields.id))?.[1] ?? 0))
    const id = `${this.options.prefix}-${Math.max(0, ...numbers) + 1}`
    const status = this.options.initialStatus ?? "new"
    const file = path.join(this.options.dir, `${id}-${slug(input.title)}.md`)
    const fields: Item["fields"] = { id, title: input.title, status }
    if (input.type) fields.type = input.type
    if (input.parent) fields.parent = this.find(input.parent).fields.id as string
    mkdirSync(this.options.dir, { recursive: true })
    // Never over a file that exists, whoever wrote it.
    writeFileSync(file, "", { flag: "wx" })
    this.write({ file, fields, description: input.description, log: "" })
    return { id, status, url: pathToFileURL(file).href }
  }

  normalizeDescription(description: string): string {
    return inert(description.replace(/\r\n?/g, "\n").trim())
  }

  async update(id: string, input: { title: string; description: string; parent?: string }): Promise<void> {
    const item = this.find(id)
    item.fields.title = input.title
    if (input.parent) item.fields.parent = this.find(input.parent).fields.id as string
    item.description = input.description
    this.write(item)
  }

  async link(from: string, to: string, _kind: "blocks"): Promise<void> {
    const blocker = this.find(from).fields.id as string
    const item = this.find(to)
    const blockedBy = list(item.fields.blocked_by)
    if (!blockedBy.includes(blocker)) item.fields.blocked_by = [...blockedBy, blocker]
    this.write(item)
  }

  async transition(id: string, state: string): Promise<void> {
    const item = this.find(id)
    item.fields.status = state
    this.write(item)
  }

  async comment(id: string, marker: Marker, body: string, data?: Record<string, unknown>): Promise<{ url?: string }> {
    const item = this.find(id)
    // ">" never occurs in JSON outside strings: escaping it keeps "-->" out of the HTML comment.
    const header = JSON.stringify({ marker, at: new Date().toISOString(), ...(data ? { data } : {}) }).replaceAll(">", String.raw`\u003e`)
    item.log = `${item.log}${item.log ? "\n\n" : ""}<!-- dev-rover:marker ${header} -->\n${inert(body.trim())}`
    this.write(item)
    return { url: pathToFileURL(item.file).href }
  }

  async markers(id: string): Promise<MarkerComment[]> {
    const entries: MarkerComment[] = []
    let current: { marker: Marker; data?: Record<string, unknown>; lines: string[] } | undefined
    const flush = () => {
      if (current) entries.push({ marker: current.marker, body: current.lines.join("\n").trim(), ...(current.data ? { data: current.data } : {}) })
    }
    for (const line of this.find(id).log.split("\n")) {
      const match = ENTRY.exec(line.trim())
      if (!match) {
        current?.lines.push(line)
        continue
      }
      let header: { marker: Marker; data?: Record<string, unknown> }
      try {
        header = JSON.parse(match[1]!) as { marker: Marker; data?: Record<string, unknown> }
      } catch {
        current?.lines.push(line)
        continue
      }
      flush()
      current = { marker: header.marker, ...(header.data ? { data: header.data } : {}), lines: [] }
    }
    flush()
    return entries
  }

  private toTask(item: Item): Task {
    const type = item.fields.type as string | undefined
    const blockedBy = list(item.fields.blocked_by)
    return {
      id: item.fields.id as string,
      title: (item.fields.title as string | undefined) ?? "",
      status: (item.fields.status as string | undefined) ?? "",
      url: pathToFileURL(item.file).href,
      description: item.description,
      acceptanceCriteria: acceptanceCriteria(templateFor(this.options.templates, type), item.description),
      ...(type ? { type } : {}),
      ...(item.fields.parent ? { parent: item.fields.parent as string } : {}),
      ...(blockedBy.length > 0 ? { blockedBy } : {}),
    }
  }

  /** By id, or by the path of a file in the work item folder. */
  private find(id: string): Item {
    const asPath = path.resolve(this.options.dir, id)
    const inside = path.relative(path.resolve(this.options.dir), asPath)
    if (id.endsWith(".md") && !inside.startsWith("..") && !path.isAbsolute(inside) && existsSync(asPath)) return this.read(asPath)
    const item = this.all().find((candidate) => candidate.fields.id === id)
    if (!item) throw new Error(`no work item ${id} in ${this.options.dir}`)
    return item
  }

  private all(): Item[] {
    if (!existsSync(this.options.dir)) return []
    return readdirSync(this.options.dir)
      .filter((name) => name.endsWith(".md"))
      .map((name) => this.read(path.join(this.options.dir, name)))
      .filter((item) => typeof item.fields.id === "string")
  }

  private read(file: string): Item {
    const text = readFileSync(file, "utf8").replace(/\r\n?/g, "\n")
    const front = /^---\n([\s\S]*?)\n---\n?/.exec(text)
    const fields = front ? parseFields(front[1]!) : {}
    const rest = front ? text.slice(front[0].length) : text
    const at = rest.indexOf(LOG)
    return {
      file,
      fields,
      description: (at === -1 ? rest : rest.slice(0, at)).trim(),
      log: at === -1 ? "" : rest.slice(at + LOG.length).trim(),
    }
  }

  private write(item: Item) {
    // Known fields first, in a fixed order; the user's own fields after them, as they were.
    const keys = [...FIELDS, ...Object.keys(item.fields).filter((key) => !(FIELDS as readonly string[]).includes(key))]
    const front = keys.flatMap((key) => {
      const value = item.fields[key]
      if (value === undefined || (Array.isArray(value) && value.length === 0)) return []
      const text = Array.isArray(value) ? `[${value.map(scalar).join(", ")}]` : scalar(value)
      return [`${key}: ${text}`]
    })
    const log = item.log ? `\n\n${LOG}\n\n${item.log}\n` : "\n"
    // Written aside and renamed: a crash never leaves half a file, nor loses the log the run resumes from.
    const temp = `${item.file}.${process.pid}.tmp`
    writeFileSync(temp, `---\n${front.join("\n")}\n---\n\n${this.normalizeDescription(item.description)}\n${log}`)
    renameSync(temp, item.file)
  }
}

/** Text from outside (a model, a human) can never open a marker or the log: its comments are neutralized. */
function inert(text: string): string {
  return text.replace(/<!--(\s*dev-rover:)/g, "&lt;!--$1")
}

/** The frontmatter subset dev-rover writes: `key: value` and `key: [a, b]`. */
function parseFields(text: string): Record<string, string | string[]> {
  const fields: Record<string, string | string[]> = {}
  for (const line of text.split("\n")) {
    const match = /^([A-Za-z_][\w-]*):(.*)$/.exec(line)
    if (!match) continue
    const raw = match[2]!.trim()
    fields[match[1]!] = raw.startsWith("[") && raw.endsWith("]")
      ? raw.slice(1, -1).split(",").map((part) => unquote(part.trim())).filter(Boolean)
      : unquote(raw)
  }
  return fields
}

function unquote(value: string): string {
  if (value.startsWith('"') && value.endsWith('"')) {
    try {
      return JSON.parse(value) as string
    } catch {
      return value.slice(1, -1)
    }
  }
  return value.startsWith("'") && value.endsWith("'") ? value.slice(1, -1) : value
}

function scalar(value: string): string {
  return /^[A-Za-z0-9][\w .\/-]*$/.test(value) && !/:\s/.test(value) ? value : JSON.stringify(value)
}

function list(value: string | string[] | undefined): string[] {
  if (value === undefined || value === "") return []
  return Array.isArray(value) ? value : [value]
}

function slug(title: string): string {
  const dashes = title.toLowerCase().normalize("NFKD").replace(/[^a-z0-9]+/g, "-")
  return trimTrailingDash(trimDashes(dashes).slice(0, 40)) || "item"
}

/** Leading and trailing dashes removed, without backtracking over a run of them. */
function trimDashes(value: string): string {
  let start = 0
  let end = value.length
  while (start < end && value[start] === "-") start++
  while (end > start && value[end - 1] === "-") end--
  return value.slice(start, end)
}

function trimTrailingDash(value: string): string {
  let end = value.length
  while (end > 0 && value[end - 1] === "-") end--
  return value.slice(0, end)
}
