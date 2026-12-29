import type { DirectionsEntry } from "../directions/index.ts"
import { formatLine, MONO } from "../plugin/format.ts"
import { runStatus } from "./checkpoint.ts"
import { order } from "./container.ts"
import { PlanRefusedError, type PlanDeps } from "./plan.ts"
import { checkSession } from "./sessions.ts"
import type { Task } from "./types.ts"
import { isContainer, isContainerType, isFinished, lastIndexOf, stateNames } from "./work-items.ts"

/** A direct child that automatic container planning leaves out, with why. */
export interface SkippedContainerChild {
  id: string
  reason: string
}

export interface ContainerAutoPlanTarget {
  kind: "container"
  container: Task
  /** Eligible direct children in dependency order of their "blocks" links. */
  eligible: Task[]
  skipped: SkippedContainerChild[]
}

/** What `/dev-rover plan <ID> --auto` found: one ordinary work item, or a container to plan child by child. */
export type AutoPlanTarget = { kind: "single" } | ContainerAutoPlanTarget

/**
 * Preflights an automatic plan target without writing: the session must not host another phase, an
 * active run on the target is refused before any container handling, and a container's direct
 * children are classified with finished, nested container, already planned, active run, entry state
 * precedence, then ordered by their "blocks" links. Every read happens before any notice, helper
 * session or store write.
 */
async function childSkipReason(deps: PlanDeps, accepted: string[], child: Task): Promise<string | undefined> {
  const { config, tracker } = deps
  if (isFinished(config, child.status)) return "already finished"
  if (await isContainer(config, tracker, child)) return "it is a container itself"
  const markers = await tracker.markers(child.id)
  if (lastIndexOf(markers, "Planned") !== -1) return "already planned (has a [dev-rover] Planned comment)"
  const local = await deps.store.load(child.id)
  const run = local && local.status !== "done" ? local.status : runStatus(markers)
  if (run === "active") return `a run on ${child.id} is active: stop it with /dev-rover stop ${child.id} before planning it again`
  if (!accepted.includes(child.status)) return `${child.id} is in "${child.status}"; a plan starts only from: ${accepted.join(", ")}`
  return undefined
}

export async function planContainerAuto(deps: PlanDeps, id: string): Promise<AutoPlanTarget> {
  const { config, tracker } = deps
  await checkSession(deps.store, deps.sessionId, "plan")
  const markers = await tracker.markers(id)
  const local = await deps.store.load(id)
  const run = local && local.status !== "done" ? local.status : runStatus(markers)
  if (run === "active") throw new PlanRefusedError(`a run on ${id} is active: stop it with /dev-rover stop ${id} before planning it again`)
  const task = await tracker.fetch(id)
  if (!isContainerType(config, task.type)) return { kind: "single" }
  const children = await tracker.children(id)
  if (children.length === 0) return { kind: "single" }
  const accepted = stateNames(config, config.plan.entry_states)
  const eligible: Task[] = []
  const skipped: SkippedContainerChild[] = []
  for (const child of children) {
    const reason = await childSkipReason(deps, accepted, child)
    if (reason) skipped.push({ id: child.id, reason })
    else eligible.push(child)
  }
  const ordered = order(eligible.map((task) => ({ task }))).map(({ task }) => task)
  return { kind: "container", container: task, eligible: ordered, skipped }
}

export interface AutoPlanBatchChild {
  id: string
  title: string
}

export interface AutoPlanBatchReason {
  id: string
  reason: string
}

/** Persisted state of one container automatic-plan batch, keyed to its plan session. */
export interface AutoPlanBatchRecord {
  version: 1
  containerId: string
  planSessionId: string
  eligible: AutoPlanBatchChild[]
  skipped: AutoPlanBatchReason[]
  planned: AutoPlanBatchChild[]
  stopped: AutoPlanBatchReason[]
  notStarted: AutoPlanBatchReason[]
  directions: DirectionsEntry[]
  current?: string
  status: "active" | "complete"
  startedAt: string
  updatedAt: string
}

export const BATCH_NOT_STARTED_REASON = "not started after a stop"

export function newAutoPlanBatch(input: {
  containerId: string
  planSessionId: string
  eligible: AutoPlanBatchChild[]
  skipped: AutoPlanBatchReason[]
  directions?: DirectionsEntry[]
  now?: string
}): AutoPlanBatchRecord {
  const now = input.now ?? new Date().toISOString()
  return {
    version: 1,
    containerId: input.containerId,
    planSessionId: input.planSessionId,
    eligible: input.eligible,
    skipped: input.skipped,
    planned: [],
    directions: input.directions ?? [],
    stopped: [],
    notStarted: [],
    status: "active",
    startedAt: now,
    updatedAt: now,
  }
}

export function batchActivate(record: AutoPlanBatchRecord, childId: string, now = new Date().toISOString()): AutoPlanBatchRecord {
  return { ...structuredClone(record), current: childId, updatedAt: now }
}

export function batchPlanned(record: AutoPlanBatchRecord, childId: string, now = new Date().toISOString()): AutoPlanBatchRecord {
  const next = structuredClone(record)
  const child = next.eligible.find((entry) => entry.id === childId) ?? { id: childId, title: "" }
  if (!next.planned.some((entry) => entry.id === childId)) next.planned.push(child)
  next.current = undefined
  next.updatedAt = now
  return next
}

export function batchNextChild(record: AutoPlanBatchRecord): AutoPlanBatchChild | undefined {
  const taken = new Set([...record.planned, ...record.stopped, ...record.notStarted].map((entry) => entry.id))
  return record.eligible.find((entry) => !taken.has(entry.id))
}

export function batchStopped(record: AutoPlanBatchRecord, childId: string, reason: string, now = new Date().toISOString()): AutoPlanBatchRecord {
  const next = structuredClone(record)
  if (!next.stopped.some((entry) => entry.id === childId)) next.stopped.push({ id: childId, reason })
  const taken = new Set([...next.planned, ...next.stopped, ...next.notStarted].map((entry) => entry.id))
  for (const child of next.eligible) {
    if (taken.has(child.id)) continue
    next.notStarted.push({ id: child.id, reason: BATCH_NOT_STARTED_REASON })
    taken.add(child.id)
  }
  next.status = "complete"
  next.current = undefined
  next.updatedAt = now
  return next
}

export function batchComplete(record: AutoPlanBatchRecord, now = new Date().toISOString()): AutoPlanBatchRecord {
  return { ...structuredClone(record), current: undefined, status: "complete", updatedAt: now }
}

function batchHeader(record: AutoPlanBatchRecord, what: string): string {
  return formatLine(MONO.plan, "automatic plan batch", `${record.containerId} · ${what}`)
}

function listed(lines: string[]): string {
  return lines.length > 0 ? lines.join("\n") : "none"
}

/** The deterministic opening notice: eligible sub-issues in dependency order and every skipped child with its reason. */
export function renderAutoPlanBatchOpening(record: AutoPlanBatchRecord): string {
  return [
    batchHeader(record, "opening"),
    "",
    "Eligible sub-issues (dependency order):",
    listed(record.eligible.map((child) => `- ${child.id} · ${child.title}`)),
    "",
    "Skipped:",
    listed(record.skipped.map((child) => `- ${child.id}: ${child.reason}`)),
  ].join("\n")
}

/** The deterministic final report: planned, stopped (with reasons), not started and skipped children. */
export function renderAutoPlanBatchReport(record: AutoPlanBatchRecord): string {
  return [
    batchHeader(record, "report"),
    "",
    "Planned:",
    listed(record.planned.map((child) => `- ${child.id} · ${child.title}`)),
    "",
    "Stopped:",
    listed(record.stopped.map((child) => `- ${child.id}: ${child.reason}`)),
    "",
    "Not started:",
    listed(record.notStarted.map((child) => `- ${child.id}: ${child.reason}`)),
    "",
    "Skipped:",
    listed(record.skipped.map((child) => `- ${child.id}: ${child.reason}`)),
  ].join("\n")
}
