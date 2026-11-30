import type { RunStatus, RunStatusSnapshot } from "../run-status-rpc.ts"

type WithoutTask<T> = T extends RunStatus ? Omit<T, "taskId"> : never
export type RunPhase = WithoutTask<RunStatus>

export interface RunLaunch {
  /** No status while the native launch approval is open, but the launch is still outstanding. */
  update(phase: RunPhase | undefined): void
  clear(): void
}

interface Launch {
  status: RunStatus | undefined
}

// Keep ordering across plugin reloads; the time floor also advances on a server restart.
let revision = Date.now() * 1_000

/** One visible launch per owning session, independent of transcript and checkpoint state. */
export class RunStatuses {
  private readonly sessions = new Map<string, Set<Launch>>()
  private readonly changed: (snapshot: RunStatusSnapshot) => void

  constructor(changed: (snapshot: RunStatusSnapshot) => void = () => {}) {
    this.changed = changed
  }

  snapshot(sessionID: string): RunStatusSnapshot {
    const status = this.latest(sessionID)?.status
    return { sessionID, revision, ...(status ? { status } : {}) }
  }

  begin(sessionID: string, taskId: string): RunLaunch {
    const launches = this.sessions.get(sessionID) ?? new Set<Launch>()
    this.sessions.set(sessionID, launches)
    const launch: Launch = { status: { taskId, phase: "preparing" } }
    launches.add(launch)
    this.publish(sessionID)
    return {
      update: (phase) => {
        if (!launches.has(launch)) return
        const previous = launch.status
        if (previous?.phase === phase?.phase &&
          (previous && "reviewTurn" in previous ? previous.reviewTurn : undefined) ===
          (phase && "reviewTurn" in phase ? phase.reviewTurn : undefined)) return
        launch.status = phase ? { taskId, ...phase } : undefined
        if (this.latest(sessionID) === launch) this.publish(sessionID)
      },
      clear: () => {
        const visible = this.latest(sessionID) === launch
        if (!launches.delete(launch)) return
        if (!launches.size) this.sessions.delete(sessionID)
        if (visible) this.publish(sessionID)
      },
    }
  }

  private latest(sessionID: string): Launch | undefined {
    let latest: Launch | undefined
    for (const launch of this.sessions.get(sessionID) ?? []) latest = launch
    return latest
  }

  private publish(sessionID: string) {
    revision = Math.max(revision + 1, Date.now() * 1_000)
    this.changed(this.snapshot(sessionID))
  }
}
