import type { DevRoverConfig, LogicalState } from "../config/index.ts"
import type { Marker, MarkerComment, Task, TrackerPort } from "./types.ts"

/** The tracker's name for a logical state; an unmapped state keeps its logical name. */
export function stateName(config: DevRoverConfig, logical: LogicalState): string {
  return config.tracker.states[logical] ?? logical
}

export function stateNames(config: DevRoverConfig, logicals: LogicalState[]): string[] {
  return logicals.map((logical) => stateName(config, logical))
}

/**
 * The tracker states that mean "this work item is finished", for every dependency check. It is the
 * configured `finished_states` plus `states.done` — the state a run writes — which is always
 * included, normalized so that hand-typed names match whatever case and padding the board shows.
 */
export function finishedStates(config: DevRoverConfig): string[] {
  return [...new Set(
    [stateName(config, "done"), ...config.tracker.finished_states]
      .map(normalizeState)
      .filter((state) => state !== ""),
  )]
}

/** Whether a tracker status counts as finished: the same comparison everywhere a dependency is checked. */
export function isFinished(config: DevRoverConfig, status: string): boolean {
  return finishedStates(config).includes(normalizeState(status))
}

function normalizeState(state: string): string {
  return state.trim().toLowerCase()
}

/**
 * Whether the type is one of the tracker's container types, whatever the work item holds:
 * `explore`'s judgement, which creates containers before their children exist and refuses a
 * container type as a child.
 */
export function isContainerType(config: DevRoverConfig, type: string | undefined): boolean {
  return type !== undefined && config.tracker.hierarchy.container_types.some((t) => t.toLowerCase() === type.toLowerCase())
}

/**
 * Whether a written work item is a container: a container type that holds at least one child, open
 * or closed. Every tracker follows this rule. The children are read only once the type matches, and
 * a caller that already fetched them passes them in.
 */
export async function isContainer(
  config: DevRoverConfig,
  tracker: Pick<TrackerPort, "children">,
  task: Pick<Task, "id" | "type">,
  children?: readonly Pick<Task, "id">[],
): Promise<boolean> {
  if (!isContainerType(config, task.type)) return false
  const held = children ?? await tracker.children(task.id)
  return held.length > 0
}

export function lastIndexOf(markers: MarkerComment[], marker: Marker): number {
  return markers.findLastIndex((comment) => comment.marker === marker)
}
