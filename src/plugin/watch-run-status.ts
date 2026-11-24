import type { RunStatus, RunStatusSnapshot } from "../run-status-rpc.ts"

interface StatusSource {
  listen(receive: (snapshot: RunStatusSnapshot) => void, reconnect: () => void): () => void
  snapshot(): Promise<RunStatusSnapshot>
}

export function watchRunStatus(sessionID: string, source: StatusSource, render: (status: RunStatus | undefined) => void): () => void {
  let revision = -1
  let closed = false
  let waitingForSnapshot = true
  let pending: RunStatusSnapshot | undefined
  const receive = (snapshot: RunStatusSnapshot) => {
    if (closed || snapshot.sessionID !== sessionID || snapshot.revision <= revision) return
    if (waitingForSnapshot) {
      if (!pending || snapshot.revision > pending.revision) pending = snapshot
      return
    }
    revision = snapshot.revision
    render(snapshot.status)
  }
  const acceptSnapshot = (snapshot?: RunStatusSnapshot) => {
    if (snapshot) receive(snapshot)
    waitingForSnapshot = false
    const latest = pending
    pending = undefined
    if (latest) receive(latest)
  }
  const refresh = () => void source.snapshot().then(acceptSnapshot, () => acceptSnapshot())
  const unsubscribe = source.listen(receive, refresh)
  refresh()
  return () => {
    closed = true
    unsubscribe()
  }
}
