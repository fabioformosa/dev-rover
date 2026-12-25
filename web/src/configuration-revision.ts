import { useSyncExternalStore } from "react"

/**
 * Client configuration revision: every successful configuration save bumps it, changing the
 * revision-keyed diagnostics query key so the header badge and Doctor view refetch without a reload.
 */
let revision = 0
const listeners = new Set<() => void>()

export function configurationRevision(): number {
  return revision
}

/** Post-save hook: call after a configuration save succeeded. */
export function recordConfigurationSaved(): void {
  revision += 1
  for (const listener of [...listeners]) listener()
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

export function useConfigurationRevision(): number {
  return useSyncExternalStore(subscribe, configurationRevision, configurationRevision)
}
