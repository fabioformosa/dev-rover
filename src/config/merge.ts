import { isPlainObject } from "./jsonc.ts"
import type { Sources } from "./types.ts"

/** Ports whose adapter-specific settings are dropped when a higher layer switches adapter. */
const PORTS = new Set(["tracker", "forge", "ci", "release"])
const ADAPTER_SPECIFIC = ["options", "states", "finished_states"]

/**
 * Merges `overlay` into `target` in place.
 * Objects merge by key, arrays and scalars replace, null removes the inherited value
 * except for tracker state mappings, where it explicitly disables transitions.
 */
export function mergeLayer(target: Record<string, unknown>, overlay: Record<string, unknown>, source: string, sources: Sources, prefix = ""): void {
  for (const [key, value] of Object.entries(overlay)) {
    if (key === "$schema") continue
    const at = prefix ? `${prefix}.${key}` : key
    if (value === null && prefix !== "tracker.states") {
      delete target[key]
      clearSources(sources, at)
      continue
    }
    if (isPlainObject(value)) {
      const port = prepareObject(target, key, value, sources, at)
      mergeLayer(port, value, source, sources, at)
      continue
    }
    target[key] = structuredClone(value)
    clearSources(sources, at)
    sources[at] = source
  }
}

function prepareObject(target: Record<string, unknown>, key: string, value: Record<string, unknown>, sources: Sources, at: string): Record<string, unknown> {
  let base = target[key]
  if (!isPlainObject(base)) {
    base = {}
    target[key] = base
    clearSources(sources, at)
  }
  const port = base as Record<string, unknown>
  if (PORTS.has(at) && value.adapter !== undefined && value.adapter !== port.adapter) {
    for (const specific of ADAPTER_SPECIFIC) {
      delete port[specific]
      clearSources(sources, `${at}.${specific}`)
    }
  }
  return port
}

export function setPath(target: Record<string, unknown>, dotted: string, value: unknown, source: string, sources: Sources): void {
  const keys = dotted.split(".")
  let overlay: Record<string, unknown> = {}
  const root = overlay
  keys.forEach((key, index) => {
    if (index === keys.length - 1) overlay[key] = value
    else {
      const next: Record<string, unknown> = {}
      overlay[key] = next
      overlay = next
    }
  })
  mergeLayer(target, root, source, sources)
}

export function getPath(target: unknown, dotted: string): unknown {
  let current = target
  for (const key of dotted.split(".")) {
    if (!isPlainObject(current)) return undefined
    current = current[key]
  }
  return current
}

function clearSources(sources: Sources, at: string): void {
  for (const key of Object.keys(sources)) {
    if (key === at || key.startsWith(`${at}.`)) delete sources[key]
  }
}
