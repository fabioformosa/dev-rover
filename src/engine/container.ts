import type { ConfigOverride, DevRoverConfig } from "../config/index.ts"
import { runStatus } from "./checkpoint.ts"
import { resumeRun, startRun, type EngineDeps } from "./engine.ts"
import type { RunState, StorePort, Task, TrackerPort } from "./types.ts"
import { isContainer, isContainerType, isFinished, lastIndexOf } from "./work-items.ts"

export interface ContainerDeps {
  config: DevRoverConfig
  tracker: TrackerPort
  store: StorePort
  /** The engine dependencies of the run of one work item: its own observer, gate and stop signal. */
  depsFor(taskId: string): EngineDeps
  /** The flags of this container `resume`: a child's run takes them exactly as a single resume would. */
  overrides?: readonly ConfigOverride[]
  /** Aborted by `/dev-rover stop <container>`: no new run starts, the ones going stop at their next step. */
  signal?: AbortSignal
  observe?: (event: ContainerEvent) => void
}

export type ContainerEvent =
  | { type: "started"; id: string; resumed: boolean }
  | { type: "finished"; id: string; status: RunState["status"]; reason?: string }
  /** The work items left when the container's run ends, and why they did not start. */
  | { type: "left"; items: Array<{ id: string; reason: string }> }

/** What a container run will do, worked out before it starts: shown at the launch confirmation. */
export interface ContainerPlan {
  container: Task
  /** Work items to develop, in a valid order of their "blocks". */
  runnable: Array<{ task: Task; resume: boolean }>
  done: string[]
  skipped: Array<{ id: string; reason: string }>
}

export interface ContainerOutcome {
  done: string[]
  stopped: Array<{ id: string; reason: string }>
  left: Array<{ id: string; reason: string }>
}

/**
 * The work items of a container that a run can take: planned, not containers, not done, with no
 * run active elsewhere. A stopped run is resumed, not started again.
 */
export async function planContainer(deps: Pick<ContainerDeps, "config" | "tracker" | "store">, id: string): Promise<ContainerPlan> {
  const container = await deps.tracker.fetch(id)
  // The children are read only once the type matches, and the plan below reuses them.
  const children = isContainerType(deps.config, container.type) ? await deps.tracker.children(id) : []
  if (!await isContainer(deps.config, deps.tracker, container, children)) throw new Error(`${id} is not a container: run it with /dev-rover run ${id}`)
  const plan: ContainerPlan = { container, runnable: [], done: [], skipped: [] }
  for (const child of children) {
    if (isFinished(deps.config, child.status)) {
      plan.done.push(child.id)
      continue
    }
    if (await isContainer(deps.config, deps.tracker, child)) {
      plan.skipped.push({ id: child.id, reason: "it is a container itself" })
      continue
    }
    const markers = await deps.tracker.markers(child.id)
    if (lastIndexOf(markers, "Planned") === -1) {
      plan.skipped.push({ id: child.id, reason: `not planned (no "[dev-rover] Planned" comment): /dev-rover plan ${child.id}` })
      continue
    }
    const onTracker = runStatus(markers)
    const local = (await deps.store.load(child.id))?.status
    if (onTracker === "active" && local !== "active" && local !== "stopped") {
      plan.skipped.push({ id: child.id, reason: "a run is active on the tracker, perhaps on another machine" })
      continue
    }
    const resume = onTracker === "stopped" || onTracker === "active" || local === "stopped" || local === "active"
    plan.runnable.push({ task: child, resume })
  }
  const outside = await outsideBlockers(deps, children, plan.runnable)
  const waitingOutside = plan.runnable.filter(({ task }) => (task.blockedBy ?? []).some((blocker) => outside.get(blocker) === false))
  for (const { task } of waitingOutside) {
    plan.skipped.push({ id: task.id, reason: `blocked by work outside ${id} not done yet: ${(task.blockedBy ?? []).filter((b) => outside.get(b) === false).join(", ")}` })
  }
  plan.runnable = order(plan.runnable.filter((item) => !waitingOutside.includes(item)))
  return plan
}

async function outsideBlockers(
  deps: Pick<ContainerDeps, "config" | "tracker">,
  children: Task[],
  runnable: ContainerPlan["runnable"],
): Promise<Map<string, boolean>> {
  const outside = new Map<string, boolean>()
  for (const { task } of runnable) {
    for (const blocker of task.blockedBy ?? []) {
      if (children.some((child) => child.id === blocker) || outside.has(blocker)) continue
      outside.set(blocker, isFinished(deps.config, (await deps.tracker.fetch(blocker)).status))
    }
  }
  return outside
}

/** A valid order of the "blocks" inside the container; blockers outside it are already done. */
function order(items: ContainerPlan["runnable"]): ContainerPlan["runnable"] {
  const ids = new Set(items.map(({ task }) => task.id))
  const placed = new Set<string>()
  const sorted: ContainerPlan["runnable"] = []
  while (sorted.length < items.length) {
    const next = items.find(({ task }) => !placed.has(task.id) && (task.blockedBy ?? []).every((b) => !ids.has(b) || placed.has(b)))
    if (!next) break
    placed.add(next.task.id)
    sorted.push(next)
  }
  return [...sorted, ...items.filter(({ task }) => !placed.has(task.id))]
}

/**
 * Develops the work items of a container: up to `run.parallel.work_items` runs at the same time,
 * each a normal run with its own worktrees, gates and checkpoint. A work item starts only when the
 * ones that block it are done. A stopped run does not stop the others, but no new run starts after
 * it: its work items may need what it was doing.
 */
export async function runContainer(deps: ContainerDeps, plan: ContainerPlan): Promise<ContainerOutcome> {
  const limit = Math.max(1, deps.config.run.parallel?.work_items ?? 1)
  const done = new Set(plan.done)
  const outcome: ContainerOutcome = { done: [], stopped: [], left: [] }
  const pending = [...plan.runnable]
  const running = new Map<string, Promise<void>>()
  let halted = false

  const launch = ({ task, resume }: ContainerPlan["runnable"][number]) => {
    deps.observe?.({ type: "started", id: task.id, resumed: resume })
    const run = (async () => {
      try {
        const engine = deps.depsFor(task.id)
        const state = resume ? await resumeRun(engine, task.id, deps.overrides ?? []) : await startRun(engine, task.id)
        if (state.status === "done") {
          done.add(task.id)
          outcome.done.push(task.id)
        } else {
          halted = true
          outcome.stopped.push({ id: task.id, reason: state.stopReason ?? state.status })
        }
        deps.observe?.({ type: "finished", id: task.id, status: state.status, ...(state.stopReason ? { reason: state.stopReason } : {}) })
      } catch (error) {
        halted = true
        const reason = error instanceof Error ? error.message : String(error)
        outcome.stopped.push({ id: task.id, reason })
        deps.observe?.({ type: "finished", id: task.id, status: "stopped", reason })
      } finally {
        running.delete(task.id)
      }
    })()
    running.set(task.id, run)
  }

  for (;;) {
    while (!halted && !deps.signal?.aborted && running.size < limit) {
      const index = pending.findIndex(({ task }) => (task.blockedBy ?? []).every((b) => done.has(b) || !plan.runnable.some((r) => r.task.id === b)))
      if (index === -1) break
      launch(pending.splice(index, 1)[0]!)
    }
    if (running.size === 0) break
    await Promise.race(running.values())
  }

  for (const { task } of pending) {
    let reason: string
    if (deps.signal?.aborted) reason = "the container's run was stopped"
    else if (halted) reason = "not started after a stop"
    else reason = `blocked by ${(task.blockedBy ?? []).filter((b) => !done.has(b)).join(", ")}`
    outcome.left.push({ id: task.id, reason })
  }
  if (outcome.left.length > 0) deps.observe?.({ type: "left", items: outcome.left })
  return outcome
}
