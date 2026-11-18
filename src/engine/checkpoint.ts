import type { PolicyConfig } from "../config/index.ts"
import type { Checkpoint, MarkerComment, RunState, Task } from "./types.ts"

/**
 * The run's checkpoint lives on the tracker: every run marker carries one. The local store is a
 * cache, current only while its `seq` matches the tracker's latest checkpoint.
 */
export type TrackerRunStatus = "none" | RunState["status"]

export function latestCheckpoint(markers: MarkerComment[]): { checkpoint: Checkpoint; index: number } | undefined {
  for (let index = markers.length - 1; index >= 0; index--) {
    const data = markers[index]!.data
    if (isCheckpoint(data)) return { checkpoint: data, index }
  }
  return undefined
}

export function runStatus(markers: MarkerComment[]): TrackerRunStatus {
  return latestCheckpoint(markers)?.checkpoint.status ?? "none"
}

export function toCheckpoint(state: RunState, policy: PolicyConfig): Checkpoint {
  const { task: _task, taskId: _id, stopReason: _reason, mainRed: _red, ...progress } = state
  return { v: 1, ...structuredClone(progress), policy: structuredClone(policy) }
}

export function fromCheckpoint(checkpoint: Checkpoint, task: Task): RunState {
  const { v: _v, policy: _policy, ...progress } = structuredClone(checkpoint)
  return { ...progress, taskId: task.id, task }
}

function isCheckpoint(data: unknown): data is Checkpoint {
  if (typeof data !== "object" || data === null) return false
  const value = data as Record<string, unknown>
  return value.v === 1 && typeof value.seq === "number" && typeof value.step === "string" && typeof value.policy === "object"
}
