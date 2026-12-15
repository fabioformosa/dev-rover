import type { DevRoverConfig } from "../config/index.ts"
import { conform, renderWorkItem, type DescriptionFormat, type SectionContent, type Template } from "../template/index.ts"
import { runStatus } from "./checkpoint.ts"
import { isSections, parseJson } from "./plan.ts"
import { bindSession, checkSession } from "./sessions.ts"
import { trackerMarkerHeader } from "./presentation.ts"
import type { ExploreProgress, ExploreSource, GatePort, Marker, PlanEvent, SessionRecord, StorePort, Task, TrackerPort } from "./types.ts"
import { isContainerType, stateName, stateNames } from "./work-items.ts"

/**
 * The explore phase: from an idea (or a work item too large for one run) to the shape of the work.
 * The outcome is one of: nothing (the idea is dropped, the decision recorded), one work item, or a
 * container with its work items and their order. Work items come out as drafts: each is refined
 * later by its own plan, in its own session. Nothing is written before the human approves it.
 */
export interface ExploreDeps {
  config: DevRoverConfig
  templates: { container: Template; item: Template }
  tracker: TrackerPort
  gate: GatePort
  store: StorePort
  sessionId: string
  observe?: (event: PlanEvent) => void
}

type Summary = Pick<Task, "id" | "title" | "status" | "type">

export interface ExploreBrief {
  source: ExploreSource
  task?: Task
  /** The work items it already holds, when the source is a container. */
  children?: Summary[]
  templates: { container: Template; item: Template }
  /** The type a new container gets; absent when the tracker has no container types. */
  containerType?: string
  /** Tracker state the work items are left in. */
  targetState: string
  language: string
  /** Format each section's content is written in: the tracker's, so the explore tool writes it that way. */
  descriptionFormat: DescriptionFormat
}

export interface ItemDraft {
  /** A short name, unique in the draft, used in `blocks`. "source" reuses the explored work item as one of the items. */
  key: string
  type?: string
  title: string
  sections: Record<string, string>
  /** Keys of the items (or ids of the container's existing items) that can only start after this one is done. */
  blocks?: string[]
}

export interface ExploreDraft {
  outcome: "discard" | "single" | "split"
  /** Why: required to discard; for a work item kept whole, what the exploration concluded. */
  note?: string
  container?: { type?: string; title: string; sections: Record<string, string> }
  items: ItemDraft[]
}

export type ExploreOutcome =
  | { status: "rejected"; problems: string[] }
  | { status: "not-approved" }
  | { status: "written"; discarded: boolean; root?: string; items: Array<{ key: string; id: string }> }

export class ExploreRefusedError extends Error {
  constructor(message: string) {
    super(message)
    this.name = "ExploreRefusedError"
  }
}

export async function startExplore(deps: ExploreDeps, source: ExploreSource): Promise<ExploreBrief> {
  const { config, tracker } = deps
  await checkSession(deps.store, deps.sessionId, "explore")
  let task: Task | undefined
  let children: Summary[] | undefined
  if (source.kind === "work-item") {
    const local = await deps.store.load(source.id)
    const run = local && local.status !== "done" ? local.status : runStatus(await tracker.markers(source.id))
    if (run === "active") throw new ExploreRefusedError(`a run on ${source.id} is active: stop it with /dev-rover stop ${source.id} first`)
    task = await tracker.fetch(source.id)
    if (isContainerType(config, task.type)) {
      children = (await tracker.children(task.id)).map(({ id, title, status, type }) => ({ id, title, status, ...(type ? { type } : {}) }))
    }
  }
  const record = await bindSession(deps.store, deps.sessionId, "explore")
  record.activeExplore = { source, ...(task ? { task } : {}), progress: { items: {}, links: [], settled: [] } }
  await deps.store.saveSession(record)
  const containerType = config.tracker.hierarchy.container_types[0]
  return {
    source,
    ...(task ? { task } : {}),
    ...(children ? { children } : {}),
    templates: deps.templates,
    ...(containerType ? { containerType } : {}),
    targetState: stateName(config, config.explore.target_state),
    language: config.tracker.language,
    descriptionFormat: tracker.descriptionFormat ?? "markdown",
  }
}

interface Prepared {
  /** `existing` is set when the container is the explored work item itself. */
  container?: { type: string; title: string; description: string; existing?: string }
  items: Array<{ key: string; type?: string; title: string; description: string; blocks: string[] }>
}

export async function submitExplore(deps: ExploreDeps, raw: unknown): Promise<ExploreOutcome> {
  const record = await checkSession(deps.store, deps.sessionId, "explore")
  const explore = record?.activeExplore
  if (!record || !explore) throw new ExploreRefusedError("no exploration in progress in this session: start one with /dev-rover explore")

  const parsed = parseDraft(raw)
  if ("problems" in parsed) return { status: "rejected", problems: parsed.problems }
  const { draft } = parsed
  const checked = check(deps, draft, explore.task)
  if ("problems" in checked) return { status: "rejected", problems: checked.problems }
  const prepared = checked.prepared

  const approved = await deps.gate.approve({
    action: "explore",
    ...(explore.task ? { taskId: explore.task.id } : {}),
    summary: preview(draft, prepared, explore.task),
  })
  deps.observe?.({ type: "gate", action: "explore", approved })
  if (!approved) return { status: "not-approved" }

  const outcome = await write(deps, record, draft, prepared)
  delete record.activeExplore
  await deps.store.saveSession(record)
  deps.observe?.({ type: "explored", ...(outcome.root ? { root: outcome.root } : {}), items: outcome.items.map((i) => i.id), discarded: outcome.discarded })
  return outcome
}

function check(deps: ExploreDeps, draft: ExploreDraft, source: Task | undefined): { prepared: Prepared } | { problems: string[] } {
  const { config } = deps
  const problems: string[] = []
  const sourceIsContainer = source !== undefined && isContainerType(config, source.type)
  const prepared: Prepared = { items: [] }

  if (draft.outcome === "discard") {
    checkDiscard(draft, problems)
    return problems.length > 0 ? { problems } : { prepared }
  }
  if (draft.outcome === "single") checkSingle(draft, source, sourceIsContainer, problems)
  if (draft.outcome === "split") checkSplit(deps, draft, source, sourceIsContainer, prepared, problems)

  const keys = checkItems(deps, draft, source, sourceIsContainer, prepared, problems)
  checkBlocks(sourceIsContainer, keys, prepared, problems)
  const cycle = findCycle(prepared.items)
  if (cycle) problems.push(`"blocks" has a cycle: ${cycle.join(" → ")}`)
  return problems.length > 0 ? { problems } : { prepared }
}

/** A discarded idea writes nothing, and says why it is dropped. */
function checkDiscard(draft: ExploreDraft, problems: string[]) {
  if (!draft.note) problems.push(`"note" must say why the idea is dropped`)
  if (draft.container || draft.items.length > 0) problems.push("a discarded exploration writes no work items")
}

/** An idea, or an existing work item, stays one work item: it must not also bring a container or items. */
function checkSingle(draft: ExploreDraft, source: Task | undefined, sourceIsContainer: boolean, problems: string[]) {
  if (sourceIsContainer) problems.push(`${source!.id} holds work items: use "split" to add to it`)
  if (draft.container) problems.push(`a single work item has no container: use "split"`)
  if (source && draft.items.length > 0) problems.push(`${source.id} stays as it is: plan it next. Leave "items" empty, and say why in "note"`)
  if (!source && draft.items.length !== 1) problems.push(`an idea that stays one work item needs exactly one item`)
}

/** A split names the container that holds the work items, and the items it holds. */
function checkSplit(deps: ExploreDeps, draft: ExploreDraft, source: Task | undefined, sourceIsContainer: boolean, prepared: Prepared, problems: string[]) {
  const { config, templates } = deps
  if (draft.items.length === 0) problems.push(`"split" needs at least one item`)
  if (sourceIsContainer) {
    if (draft.container?.type !== undefined) problems.push(`${source!.id} keeps its type`)
  } else if (!draft.container) {
    problems.push(`"split" needs a container: the work item that holds the others`)
  } else if (config.tracker.hierarchy.container_types.length === 0) {
    problems.push("the tracker has no container types (tracker.hierarchy.container_types): split into separate explorations instead")
  }
  if (!draft.container) return
  const type = containerType(config, draft.container, source, sourceIsContainer)
  if (!sourceIsContainer && !isContainerType(config, type)) {
    problems.push(`container type "${type}" is not one of: ${config.tracker.hierarchy.container_types.join(", ")}`)
  }
  const conformed = conform(templates.container, toSections(draft.container.sections), descriptionFormat(deps))
  problems.push(...conformed.problems.map((p) => `container: ${p}`))
  prepared.container = {
    type,
    title: draft.container.title,
    description: renderWorkItem(conformed.sections, descriptionFormat(deps)),
    ...(sourceIsContainer ? { existing: source!.id } : {}),
  }
}

/** The type a split's container gets: the explored item keeps its own type. */
function containerType(config: DevRoverConfig, container: NonNullable<ExploreDraft["container"]>, source: Task | undefined, sourceIsContainer: boolean): string {
  if (sourceIsContainer) return source!.type!
  return container.type ?? config.tracker.hierarchy.container_types[0] ?? ""
}

/** Every item's key is unique and its sections conform; the accepted keys tell a link from a mistake. */
function checkItems(deps: ExploreDeps, draft: ExploreDraft, source: Task | undefined, sourceIsContainer: boolean, prepared: Prepared, problems: string[]): Set<string> {
  const { config, templates } = deps
  const keys = new Set<string>()
  for (const item of draft.items) {
    if (keys.has(item.key)) problems.push(`item key "${item.key}" appears twice`)
    keys.add(item.key)
    if (item.key === "source" && (!source || sourceIsContainer || draft.outcome !== "split")) {
      problems.push(`"source" reuses the explored work item, and only when it is split into a new container`)
    }
    if (isContainerType(config, item.type)) problems.push(`item "${item.key}": a ${item.type} holds work items and cannot be one`)
    const conformed = conform(templates.item, toSections(item.sections), descriptionFormat(deps))
    problems.push(...conformed.problems.map((p) => `item "${item.key}": ${p}`))
    prepared.items.push({ key: item.key, ...(item.type ? { type: item.type } : {}), title: item.title, description: renderWorkItem(conformed.sections, descriptionFormat(deps)), blocks: item.blocks ?? [] })
  }
  return keys
}

/** Links must name another item of this draft, or an existing item of an explored container. */
function checkBlocks(sourceIsContainer: boolean, keys: Set<string>, prepared: Prepared, problems: string[]) {
  const existing = new Set<string>()
  for (const item of prepared.items) {
    for (const target of item.blocks) {
      if (target === item.key) problems.push(`item "${item.key}" cannot block itself`)
      else if (!keys.has(target)) existing.add(target)
    }
  }
  if (existing.size > 0 && !sourceIsContainer) problems.push(`unknown keys in "blocks": ${[...existing].join(", ")}`)
}

/** Writes in a fixed order, recording progress in the session so that a retry never duplicates anything. */
async function write(deps: ExploreDeps, record: SessionRecord, draft: ExploreDraft, prepared: Prepared): Promise<ExploreOutcome & { status: "written" }> {
  const { config } = deps
  const explore = record.activeExplore!
  const progress: ExploreProgress = explore.progress
  const source = explore.task
  const save = () => deps.store.saveSession(record)

  if (draft.outcome === "discard") return discardOutcome(deps, source, draft)
  if (draft.outcome === "single" && source) return keptOutcome(deps, source, draft)

  if (draft.outcome === "split") await ensureContainer(deps, progress, source, prepared, save)
  const statuses = await createItems(deps, progress, source, prepared, save)
  const idOf = (ref: string) => progress.items[ref] ?? ref
  await linkItems(deps, progress, prepared, idOf, save)
  await settleItems(deps, config, progress, prepared, statuses, idOf, save)
  return recordOutcome(deps, draft, prepared, source, progress, idOf)
}

/** The idea is dropped: one comment on the explored item says why, and no work item is written. */
async function discardOutcome(deps: ExploreDeps, source: Task | undefined, draft: ExploreDraft): Promise<ExploreOutcome & { status: "written" }> {
  if (source) await comment(deps, source.id, "Explored", `Dropped: ${draft.note}`, { outcome: "discard" })
  return { status: "written", discarded: true, items: [] }
}

/** The explored item stays as it is: the comment points its plan at the next step. */
async function keptOutcome(deps: ExploreDeps, source: Task, draft: ExploreDraft): Promise<ExploreOutcome & { status: "written" }> {
  const note = draft.note ? `: ${draft.note}` : ""
  await comment(deps, source.id, "Explored", `Kept as one work item${note}. Next: \`/dev-rover plan ${source.id}\` in a new session.`, { outcome: "single" })
  return { status: "written", discarded: false, items: [] }
}

/** Creates the container, or updates the explored item that already is one. */
async function ensureContainer(deps: ExploreDeps, progress: ExploreProgress, source: Task | undefined, prepared: Prepared, save: () => Promise<void>) {
  const { config, tracker } = deps
  if (progress.root) return
  if (source && isContainerType(config, source.type)) {
    if (prepared.container) await tracker.update(source.id, { title: prepared.container.title, description: prepared.container.description })
    progress.root = source.id
  } else {
    const { type, title, description } = prepared.container!
    progress.root = (await tracker.create({ type, title, description })).id
  }
  await save()
}

/** Creates the items the exploration has not written yet, recording each id as it goes. */
async function createItems(deps: ExploreDeps, progress: ExploreProgress, source: Task | undefined, prepared: Prepared, save: () => Promise<void>): Promise<Map<string, string>> {
  const { tracker } = deps
  const parent = progress.root
  const statuses = new Map<string, string>()
  for (const item of prepared.items) {
    if (progress.items[item.key]) continue
    if (item.key === "source") {
      await tracker.update(source!.id, { title: item.title, description: item.description, parent: parent! })
      progress.items.source = source!.id
    } else {
      const created = await tracker.create({ ...(item.type ? { type: item.type } : {}), title: item.title, description: item.description, ...(parent ? { parent } : {}) })
      progress.items[item.key] = created.id
      statuses.set(created.id, created.status)
    }
    await save()
  }
  return statuses
}

/** Writes the order between the items, once: a link already recorded is not written again. */
async function linkItems(deps: ExploreDeps, progress: ExploreProgress, prepared: Prepared, idOf: (ref: string) => string, save: () => Promise<void>) {
  const { tracker } = deps
  for (const item of prepared.items) {
    for (const target of item.blocks) {
      const link = `${idOf(item.key)}>${idOf(target)}`
      if (progress.links.includes(link)) continue
      await tracker.link(idOf(item.key), idOf(target), "blocks")
      progress.links.push(link)
      await save()
    }
  }
}

/** Leaves every item where plan picks it up, recording each one settled as it goes. */
async function settleItems(deps: ExploreDeps, config: DevRoverConfig, progress: ExploreProgress, prepared: Prepared, statuses: Map<string, string>, idOf: (ref: string) => string, save: () => Promise<void>) {
  const { tracker } = deps
  const accepted = stateNames(config, config.plan.entry_states)
  const target = config.explore.target_state
  for (const item of prepared.items) {
    const id = idOf(item.key)
    if (progress.settled.includes(id)) continue
    const status = statuses.get(id) ?? (await tracker.fetch(id)).status
    if (!accepted.includes(status)) {
      const state = stateName(config, target)
      await tracker.transition(id, state)
      deps.observe?.({ type: "transition", id, to: target, state })
    }
    progress.settled.push(id)
    await save()
  }
}

/** The record comments: what was written, and where the next plan starts. */
async function recordOutcome(deps: ExploreDeps, draft: ExploreDraft, prepared: Prepared, source: Task | undefined, progress: ExploreProgress, idOf: (ref: string) => string): Promise<ExploreOutcome & { status: "written" }> {
  const items = prepared.items.map((item) => ({ key: item.key, id: idOf(item.key) }))
  const data = { outcome: draft.outcome, items: Object.fromEntries(items.map((i) => [i.key, i.id])) }
  const parent = progress.root
  if (!parent) {
    const first = items[0]!
    await comment(deps, first.id, "Explored", `${notePrefix(draft)}Next: \`/dev-rover plan ${first.id}\` in a new session.`, data)
    return { status: "written", discarded: false, items }
  }
  const index = prepared.items.map((item) => indexLine(item, idOf)).join("\n")
  const next = "Next: plan each work item with `/dev-rover plan <ID>`, each in a new session, in dependency order."
  await comment(deps, parent, "Explored", `${notePrefix(draft)}Work items:\n${index}\n\n${next}`, data)
  if (source && source.id !== parent && !progress.items.source) {
    await comment(deps, source.id, "Explored", `Explored into ${parent}, which holds the work.`, { outcome: "split", root: parent })
  }
  return { status: "written", discarded: false, root: parent, items }
}

/** The exploration's note, when it has one, as the opening paragraph of its comment. */
function notePrefix(draft: ExploreDraft): string {
  return draft.note ? `${draft.note}\n\n` : ""
}

/** One work item of the record, with the items it blocks. */
function indexLine(item: Prepared["items"][number], idOf: (ref: string) => string): string {
  const blocks = item.blocks.length > 0 ? ` — blocks ${item.blocks.map(idOf).join(", ")}` : ""
  return `- ${idOf(item.key)} ${item.title}${blocks}`
}

/** Exploration records are written even with tracker.comments "none": plan reads them. */
async function comment(deps: ExploreDeps, id: string, marker: Marker, body: string, data?: Record<string, unknown>) {
  const header = trackerMarkerHeader(deps.config.tracker["dev-rover-signature"], marker)
  const { url } = await deps.tracker.comment(id, marker, `${header}\n\n${body}`, data)
  deps.observe?.({ type: "comment", id, marker, ...(url ? { url } : {}) })
}

function preview(draft: ExploreDraft, prepared: Prepared, source: Task | undefined): string {
  if (draft.outcome === "discard") return `Drop ${source ? source.id : "the idea"}: ${draft.note}`
  if (draft.outcome === "single" && source) return previewSingle(draft, source)
  const lines: string[] = []
  if (prepared.container) lines.push(...containerPreview(prepared.container))
  else if (source) lines.push(`Add work items to ${source.id}`)
  for (const item of prepared.items) lines.push(itemPreview(item, source))
  return lines.join("\n").trim()
}

/** A work item kept whole, with the conclusion of the exploration when there is one. */
function previewSingle(draft: ExploreDraft, source: Task): string {
  const note = draft.note ? `: ${draft.note}` : ""
  return `Keep ${source.id} as one work item${note}`
}

/** The container as the preview writes it: created, or updated when it is the explored item. */
function containerPreview(container: NonNullable<Prepared["container"]>): string[] {
  const what = container.existing ? `Update ${container.existing}` : `Create ${container.type}`
  return [`${what}: ${container.title}`, "", container.description]
}

/** One work item of the preview, as the lines that follow the one before it. */
function itemPreview(item: Prepared["items"][number], source: Task | undefined): string {
  const what = item.key === "source" ? `Update ${source!.id} and move it under the container` : `Create ${item.type ?? "work item"} [${item.key}]`
  const blocks = item.blocks.length > 0 ? ` (blocks: ${item.blocks.join(", ")})` : ""
  return `\n${what}: ${item.title}${blocks}\n\n${item.description}`
}

function findCycle(items: Prepared["items"]): string[] | undefined {
  const edges = new Map(items.map((item) => [item.key, item.blocks]))
  const visiting = new Set<string>()
  const done = new Set<string>()
  const visit = (key: string, path: string[]): string[] | undefined => {
    if (visiting.has(key)) return [...path.slice(path.indexOf(key)), key]
    if (done.has(key) || !edges.has(key)) return undefined
    visiting.add(key)
    for (const next of edges.get(key)!) {
      const cycle = visit(next, [...path, key])
      if (cycle) return cycle
    }
    visiting.delete(key)
    done.add(key)
    return undefined
  }
  for (const key of edges.keys()) {
    const cycle = visit(key, [])
    if (cycle) return cycle
  }
  return undefined
}

function toSections(sections: Record<string, string>): SectionContent[] {
  return Object.entries(sections).map(([title, content]) => ({ title, content }))
}

/** The format the tracker writes descriptions in; a coded adapter that does not set it writes Markdown. */
function descriptionFormat(deps: ExploreDeps): DescriptionFormat {
  return deps.tracker.descriptionFormat ?? "markdown"
}

function parseDraft(raw: unknown): { draft: ExploreDraft } | { problems: string[] } {
  const value = parseJson(raw)
  if (typeof value === "string") return { problems: [value] }
  const problems: string[] = []
  const { outcome, note, container, items } = value
  if (outcome !== "discard" && outcome !== "single" && outcome !== "split") problems.push(`outcome must be "discard", "single" or "split"`)
  if (note !== undefined && typeof note !== "string") problems.push("note must be a string")
  const work = (what: string, entry: unknown): string[] => {
    if (typeof entry !== "object" || entry === null || Array.isArray(entry)) return [`${what} must be an object`]
    const { type, title, sections } = entry as Record<string, unknown>
    const found: string[] = []
    if (type !== undefined && (typeof type !== "string" || type.trim() === "")) found.push(`${what}: type must be a non-empty string`)
    if (typeof title !== "string" || title.trim() === "") found.push(`${what}: title must be a non-empty string`)
    if (!isSections(sections)) found.push(`${what}: sections must be an object: section title -> content written in the tracker's description format`)
    return found
  }
  if (container !== undefined) problems.push(...work("container", container))
  if (items !== undefined && !Array.isArray(items)) problems.push("items must be an array")
  const list = Array.isArray(items) ? items : []
  list.forEach((item, index) => {
    const { key, blocks } = (typeof item === "object" && item !== null ? item : {}) as Record<string, unknown>
    if (typeof key !== "string" || key.trim() === "") problems.push(`items[${index}]: key must be a non-empty string`)
    if (blocks !== undefined && (!Array.isArray(blocks) || !blocks.every((b) => typeof b === "string"))) problems.push(`items[${index}]: blocks must be a list of keys`)
    problems.push(...work(`items[${index}]`, item))
  })
  if (problems.length > 0) return { problems }
  const trim = (entry: Record<string, unknown>) => ({
    ...(typeof entry.type === "string" ? { type: entry.type.trim() } : {}),
    title: (entry.title as string).trim(),
    sections: entry.sections as Record<string, string>,
  })
  return {
    draft: {
      outcome: outcome as ExploreDraft["outcome"],
      ...(typeof note === "string" && note.trim() ? { note: note.trim() } : {}),
      ...(container ? { container: trim(container as Record<string, unknown>) } : {}),
      items: list.map((item) => {
        const entry = item as Record<string, unknown>
        return { key: (entry.key as string).trim(), ...trim(entry), ...(Array.isArray(entry.blocks) ? { blocks: entry.blocks as string[] } : {}) }
      }),
    },
  }
}
