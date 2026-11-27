import type { DevRoverConfig } from "../config/index.ts"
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

export function toCheckpoint(state: RunState, config: Pick<DevRoverConfig, "run" | "drive_mode">): Checkpoint {
  const { task: _task, taskId: _id, stopReason: _reason, stopAction: _action, mainRed: _red, ...progress } = state
  // The frozen run settings keep their old name in the checkpoint, so runs stopped before the rename resume.
  return { v: 1, ...structuredClone(progress), policy: structuredClone(config.run), drive_mode: config.drive_mode.default }
}

/** The configuration a resumed run goes on with: the run settings and the drive mode it started with. */
export function frozenConfig(config: DevRoverConfig, checkpoint: Checkpoint): DevRoverConfig {
  return {
    ...config,
    // A checkpoint written before a setting existed takes it from the current configuration.
    run: { ...config.run, ...checkpoint.policy },
    ...(checkpoint.drive_mode ? { drive_mode: { ...config.drive_mode, default: checkpoint.drive_mode } } : {}),
  }
}

export function fromCheckpoint(checkpoint: Checkpoint, task: Task): RunState {
  const { v: _v, policy: _policy, drive_mode: _drive, ...progress } = structuredClone(checkpoint)
  return { ...progress, taskId: task.id, task }
}

function isCheckpoint(data: unknown): data is Checkpoint {
  if (typeof data !== "object" || data === null) return false
  const value = data as Record<string, unknown>
  return value.v === 1 && typeof value.seq === "number" && typeof value.step === "string" && typeof value.policy === "object"
}
