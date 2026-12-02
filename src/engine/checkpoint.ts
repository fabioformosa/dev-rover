import type { DevRoverConfig } from "../config/index.ts"
import { getPath, setPath } from "../config/merge.ts"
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
  // eslint-disable-next-line sonarjs/no-unused-vars -- These transient fields must not be persisted in a checkpoint.
  const { task: _task, taskId: _id, stopReason: _reason, stopAction: _action, mainRed: _red, ...progress } = state
  // The frozen run settings keep their old name in the checkpoint, so runs stopped before the rename resume.
  return { v: 1, ...structuredClone(progress), policy: structuredClone(config.run), drive_mode: config.drive_mode.default }
}

const RUN_PREFIX = "run."

/**
 * The configuration a resumed run goes on with: the run settings and the drive mode it started with.
 * `overridden` are the paths a resume sets again with its flags: those keep the value of this machine.
 */
export function frozenConfig(config: DevRoverConfig, checkpoint: Checkpoint, overridden: readonly string[] = []): DevRoverConfig {
  const run = structuredClone({ ...config.run, ...checkpoint.policy })
  for (const at of overridden) {
    if (!at.startsWith(RUN_PREFIX)) continue
    const path = at.slice(RUN_PREFIX.length)
    const value = getPath(config.run, path)
    if (value !== undefined) setPath(run as unknown as Record<string, unknown>, path, value, "resume flag", {})
  }
  const drive = checkpoint.drive_mode && !overridden.includes("drive_mode.default") ? checkpoint.drive_mode : undefined
  return {
    ...config,
    run,
    // A checkpoint written before a setting existed takes it from the current configuration.
    ...(drive ? { drive_mode: { ...config.drive_mode, default: drive } } : {}),
  }
}

export function fromCheckpoint(checkpoint: Checkpoint, task: Task): RunState {
  // eslint-disable-next-line sonarjs/no-unused-vars -- Checkpoint metadata is not part of the restored run state.
  const { v: _v, policy: _policy, drive_mode: _drive, ...progress } = structuredClone(checkpoint)
  const state = { ...progress, taskId: task.id, task }
  restoreTurnNo(state)
  return state
}

/** A checkpoint written before the counters split restores the running turn from the charged one. */
export function restoreTurnNo(state: RunState): void {
  state.turnNo ??= state.devTurn ?? 1
  for (const leg of state.legs ?? []) {
    if (leg.run) leg.run.turnNo ??= leg.run.devTurn ?? 1
  }
}

function isCheckpoint(data: unknown): data is Checkpoint {
  if (typeof data !== "object" || data === null) return false
  const value = data as Record<string, unknown>
  return value.v === 1 && typeof value.seq === "number" && typeof value.step === "string" && typeof value.policy === "object"
}
