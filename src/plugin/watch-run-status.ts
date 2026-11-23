import type { RunStatus, RunStatusSnapshot } from "../run-status-rpc.ts"

interface StatusSource {
  listen(receive: (snapshot: RunStatusSnapshot) => void, reconnect: () => void): () => void
  snapshot(): Promise<RunStatusSnapshot>
}

export function watchRunStatus(sessionID: string, source: StatusSource, render: (status: RunStatus | undefined) => void): () => void {
  let revision = -1
  let closed = false
  const receive = (snapshot: RunStatusSnapshot) => {
    if (closed || snapshot.sessionID !== sessionID || snapshot.revision <= revision) return
    revision = snapshot.revision
    render(snapshot.status)
  }
  const refresh = () => void source.snapshot().then(receive, () => {})
  const unsubscribe = source.listen(receive, refresh)
  refresh()
  return () => {
    closed = true
    unsubscribe()
  }
}
