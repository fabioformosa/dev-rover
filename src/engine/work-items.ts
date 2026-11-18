import type { DevRoverConfig, LogicalState } from "../config/index.ts"
import type { Marker, MarkerComment } from "./types.ts"

/** The tracker's name for a logical state; an unmapped state keeps its logical name. */
export function stateName(config: DevRoverConfig, logical: LogicalState): string {
  return config.tracker.states[logical] ?? logical
}

export function stateNames(config: DevRoverConfig, logicals: LogicalState[]): string[] {
  return logicals.map((logical) => stateName(config, logical))
}

/** Containers hold other work items and are never developed or planned, only explored. */
export function isContainer(config: DevRoverConfig, type: string | undefined): boolean {
  return type !== undefined && config.tracker.hierarchy.container_types.some((t) => t.toLowerCase() === type.toLowerCase())
}

export function lastIndexOf(markers: MarkerComment[], marker: Marker): number {
  return markers.findLastIndex((comment) => comment.marker === marker)
}
