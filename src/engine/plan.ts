import type { DevRoverConfig } from "../config/index.ts"
import { conform, parseRoute, renderWorkItem, splitSections, templateFor, type Leg, type SectionContent, type Template, type Templates } from "../template/index.ts"
import { runStatus } from "./checkpoint.ts"
import { bindSession, checkSession } from "./sessions.ts"
import type { GatePort, Marker, PlanEvent, StorePort, Task, TrackerPort } from "./types.ts"
import { isContainer, lastIndexOf, stateName, stateNames } from "./work-items.ts"

/**
 * The plan phase: one work item, refined until a run can develop it without asking anything.
 * The interview runs in the main session, with the human; the engine opens the plan (checks, echo,
 * context from the parent) and closes it (validation against the template, human approval, write,
 * target state, record). Nothing is written in between.
 */
export interface PlanDeps {
  config: DevRoverConfig
  templates: Templates
  tracker: TrackerPort
  gate: GatePort
  store: StorePort
  /** The OpenCode session the command was given in: it must not have hosted another phase. */
  sessionId: string
  observe?: (event: PlanEvent) => void
}

type Summary = Pick<Task, "id" | "title" | "status">

export interface PlanBrief {
  task: Task
  template: Template
  /** What the current description lacks against the template; empty when it conforms. */
  conformance: string[]
  /** The work item that holds this one, with its other work items: decisions and boundaries to respect. */
  parent?: { task: Task; siblings: Summary[] }
  blockedBy: Summary[]
  /** Present when a run already started on the work item: the plan is then an amendment. */
  amendment?: { stopReason?: string }
  /** Tracker state the work item is left in, unless it is already in a state run accepts. */
  targetState: string
  /** Language of the work item content. */
  language: string
  /** Repositories a route can name: the keys of repos.catalog. Empty in a single-repository project. */
  repos: string[]
}

/** What the planner submits when the human is satisfied with the plan. */
export interface PlanDraft {
  title: string
  /** Section title -> markdown content, as in the template. */
  sections: Record<string, string>
  /** Required for an amendment: the gap it closes and the decisions taken. */
  amendment?: string
}

export type PlanOutcome =
  | { status: "rejected"; problems: string[] }
  | { status: "not-approved" }
  | { status: "written"; id: string; url?: string; state: string; amendment: boolean }

export class PlanRefusedError extends Error {
  constructor(message: string) {
    super(message)
    this.name = "PlanRefusedError"
  }
}

export async function startPlan(deps: PlanDeps, id: string): Promise<PlanBrief> {
  const { config, tracker } = deps
  await checkSession(deps.store, deps.sessionId, "plan")
  const markers = await tracker.markers(id)
  const local = await deps.store.load(id)
  const run = local && local.status !== "done" ? local.status : runStatus(markers)
  if (run === "active") throw new PlanRefusedError(`a run on ${id} is active: stop it with /dev-rover stop ${id} before planning it again`)

  const task = await tracker.fetch(id)
  if (isContainer(config, task.type)) {
    throw new PlanRefusedError(`${id} is a ${task.type}: it holds other work items and is never developed. Use /dev-rover explore ${id} to shape it, then plan its work items one by one`)
  }
  const accepted = stateNames(config, config.plan.entry_states)
  if (!accepted.includes(task.status)) {
    throw new PlanRefusedError(`${id} is in "${task.status}"; a plan starts only from: ${accepted.join(", ")}`)
  }

  const template = templateFor(deps.templates, task.type)
  const { preamble, sections } = splitSections(task.description)
  const amending = run === "stopped"
  const brief: PlanBrief = {
    task,
    template,
    conformance: [...(preamble ? ["text before the first section"] : []), ...conform(template, sections).problems],
    blockedBy: await Promise.all((task.blockedBy ?? []).map((blocker) => summary(tracker, blocker))),
    targetState: stateName(config, config.plan.target_state),
    language: config.tracker.language,
    repos: Object.keys(config.repos?.catalog ?? {}),
  }
  if (task.parent) {
    const [parent, children] = await Promise.all([tracker.fetch(task.parent), tracker.children(task.parent)])
    brief.parent = { task: parent, siblings: children.filter((child) => child.id !== id).map(pick) }
  }
  if (amending) {
    const stop = markers[lastIndexOf(markers, "Stopped")]
    brief.amendment = stop ? { stopReason: stop.body } : {}
  }

  const record = await bindSession(deps.store, deps.sessionId, "plan")
  record.activePlan = { id, task, amending }
  await deps.store.saveSession(record)
  return brief
}

export async function submitPlan(deps: PlanDeps, raw: unknown): Promise<PlanOutcome> {
  const { config, tracker } = deps
  const record = await checkSession(deps.store, deps.sessionId, "plan")
  const plan = record?.activePlan
  if (!record || !plan) throw new PlanRefusedError("no plan in progress in this session: start one with /dev-rover plan <ID>")
  const { task, amending } = plan

  const parsed = parseDraft(raw)
  if ("problems" in parsed) return { status: "rejected", problems: parsed.problems }
  const { draft } = parsed
  const template = templateFor(deps.templates, task.type)
  const conformed = conform(template, Object.entries(draft.sections).map(([title, content]): SectionContent => ({ title, content })))
  const problems = [...conformed.problems]
  const route = conformed.sections.find(({ section }) => section.route)
  if (route) problems.push(...catalogProblems(parseRoute(route.content).legs, config))
  if (amending && !draft.amendment) {
    problems.push(`a run already started on ${task.id}: "amendment" must say which gap the plan closes and the decisions taken`)
  }
  if (problems.length > 0) return { status: "rejected", problems }

  const description = renderWorkItem(conformed.sections)
  const changed = changedSections(task.description, description)
  const heading = amending ? `Amend the plan of ${task.id} (changed: ${changed.join(", ") || "nothing"})` : `Update ${task.id}`
  const approved = await deps.gate.approve({ action: "plan", taskId: task.id, summary: `${heading}: ${draft.title}\n\n${description}` })
  deps.observe?.({ type: "gate", action: "plan", approved })
  if (!approved) return { status: "not-approved" }

  await tracker.update(task.id, { title: draft.title, description })
  let state = task.status
  if (amending) {
    // The run keeps its state: resume picks the amendment up as a rework turn.
    await comment(deps, task.id, "Plan amendment", `${draft.amendment}\n\nSections changed: ${changed.join(", ") || "none"}.`, { sections: changed })
  } else {
    const target = config.plan.target_state
    if (!stateNames(config, config.tracker.entry_states).includes(state)) {
      state = stateName(config, target)
      await tracker.transition(task.id, state)
      deps.observe?.({ type: "transition", id: task.id, to: target, state })
    }
    await comment(deps, task.id, "Planned", `Planned with the template ${template.name}. Next: \`/dev-rover run ${task.id}\` in a new session.`)
  }

  delete record.activePlan
  await deps.store.saveSession(record)
  deps.observe?.({ type: "planned", id: task.id, amendment: amending })
  return { status: "written", id: task.id, state, amendment: amending, ...(task.url ? { url: task.url } : {}) }
}

/** Plan records are written even with tracker.comments "none": run and resume depend on them. */
async function comment(deps: PlanDeps, id: string, marker: Marker, body: string, data?: Record<string, unknown>) {
  const { url } = await deps.tracker.comment(id, marker, `**[dev-rover] ${marker}**\n\n${body}`, data)
  deps.observe?.({ type: "comment", id, marker, ...(url ? { url } : {}) })
}

/** Section titles whose content differs, including sections added or removed. */
export function changedSections(before: string, after: string): string[] {
  const map = (text: string) => new Map(splitSections(text).sections.map((s) => [s.title.trim().toLowerCase(), s] as const))
  const old = map(before)
  const now = map(after)
  const titles = new Map<string, string>()
  for (const [key, section] of [...now, ...old]) if (!titles.has(key)) titles.set(key, section.title)
  return [...titles].filter(([key]) => old.get(key)?.content !== now.get(key)?.content).map(([, title]) => title)
}

/** A route names repositories of the catalog, so that a run can find them. */
function catalogProblems(legs: Leg[], config: DevRoverConfig): string[] {
  const catalog = Object.keys(config.repos?.catalog ?? {})
  const named = legs.flatMap((leg) => leg.repos)
  if (named.length === 0) return []
  if (catalog.length === 0) return ["the route names repositories, but the project has no repos.catalog: a work item on one repository needs no route"]
  const unknown = named.filter((repo) => !catalog.includes(repo))
  return unknown.length > 0 ? [`the route names repositories that are not in the catalog: ${unknown.join(", ")}; the catalog has: ${catalog.join(", ")}`] : []
}

async function summary(tracker: TrackerPort, id: string): Promise<Summary> {
  return pick(await tracker.fetch(id))
}

function pick(task: Task): Summary {
  return { id: task.id, title: task.title, status: task.status }
}

function parseDraft(raw: unknown): { draft: PlanDraft } | { problems: string[] } {
  const value = parseJson(raw)
  if (typeof value === "string") return { problems: [value] }
  const { type, title, sections, amendment } = value
  const problems: string[] = []
  if (type !== undefined) problems.push("the plan does not change the type of a work item: leave \"type\" out")
  if (typeof title !== "string" || title.trim() === "") problems.push("title must be a non-empty string")
  if (!isSections(sections)) problems.push("sections must be an object: section title -> markdown content")
  if (amendment !== undefined && (typeof amendment !== "string" || amendment.trim() === "")) problems.push("amendment must be a non-empty string")
  if (problems.length > 0) return { problems }
  return {
    draft: {
      title: (title as string).trim(),
      sections: sections as Record<string, string>,
      ...(typeof amendment === "string" ? { amendment: amendment.trim() } : {}),
    },
  }
}

/** The parsed object, or the problem as a string. */
export function parseJson(raw: unknown): Record<string, unknown> | string {
  let value = raw
  if (typeof raw === "string") {
    try {
      value = JSON.parse(raw)
    } catch {
      return "the submission is not JSON"
    }
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) return "the submission must be a JSON object"
  return value as Record<string, unknown>
}

export function isSections(value: unknown): value is Record<string, string> {
  return typeof value === "object" && value !== null && !Array.isArray(value) && Object.values(value).every((v) => typeof v === "string")
}
