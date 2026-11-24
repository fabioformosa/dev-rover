import type { RunStatus, RunStatusSnapshot } from "../run-status-rpc.ts"

interface StatusSource {
  listen(receive: (snapshot: RunStatusSnapshot) => void, reconnect: () => void): () => void
  snapshot(): Promise<RunStatusSnapshot>
}

export function watchRunStatus(sessionID: string, source: StatusSource, render: (status: RunStatus | undefined) => void): () => void {
  let revision = -1
  let closed = false
  let request: Promise<RunStatusSnapshot> | undefined
  let retry: ReturnType<typeof setTimeout> | undefined
  let waitingForSnapshot = true
  let pending: RunStatusSnapshot | undefined
  let visible = false
  const apply = (snapshot: RunStatusSnapshot) => {
    revision = snapshot.revision
    visible = snapshot.status !== undefined
    render(snapshot.status)
  }
  const receive = (snapshot: RunStatusSnapshot) => {
    if (closed || snapshot.sessionID !== sessionID || snapshot.revision <= revision) return
    if (waitingForSnapshot) {
      if (!pending || snapshot.revision > pending.revision) pending = snapshot
      return
    }
    apply(snapshot)
  }
  const acceptSnapshot = (snapshot: RunStatusSnapshot) => {
    const latest = pending && pending.revision > snapshot.revision ? pending : snapshot
    waitingForSnapshot = false
    pending = undefined
    // An unchanged revision still needs to restore the label hidden during refresh.
    apply(latest)
  }
  const refresh = () => {
    if (closed) return
    clearTimeout(retry)
    waitingForSnapshot = true
    if (visible) {
      visible = false
      render(undefined)
    }
    const snapshot = request = source.snapshot()
    const retryIfCurrent = () => {
      if (!closed && request === snapshot) retry = setTimeout(refresh, 500)
    }
    void snapshot.then(
      (result) => {
        if (closed || request !== snapshot) return
        if (result.sessionID !== sessionID || result.revision < revision) retryIfCurrent()
        else acceptSnapshot(result)
      },
      retryIfCurrent,
    )
  }
  const unsubscribe = source.listen(receive, refresh)
  refresh()
  return () => {
    closed = true
    clearTimeout(retry)
    unsubscribe()
  }
}
