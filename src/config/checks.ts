import type { CheckConfig, ChecksMode } from "./types.ts"

/** Effective repository checks mode: omitted or unknown reads as replace. */
export function checksModeOf(layer: Record<string, unknown> | undefined): ChecksMode {
  return layer?.checks_mode === "merge" ? "merge" : "replace"
}

/**
 * Effective checks start from the lower layers and merge higher layers by check id: a matching id
 * replaces that whole entry in place and a new id appends. An explicit empty array means no checks
 * at all; an absent key never reaches this function and inherits lower layers.
 */
export function mergeCheckLayers(base: readonly CheckConfig[], overlay: readonly CheckConfig[]): CheckConfig[] {
  if (overlay.length === 0) return []
  const result = base.map((check) => structuredClone(check))
  for (const check of overlay) {
    const index = result.findIndex((candidate) => candidate.id === check.id)
    if (index === -1) result.push(structuredClone(check))
    else result[index] = structuredClone(check)
  }
  return result
}

/** Adds or replaces one explicit check in a layer's `checks` array, keeping the repository's order. */
export function upsertLayerCheck(checks: readonly CheckConfig[] | undefined, check: CheckConfig): CheckConfig[] {
  const result = checks ? checks.map((item) => structuredClone(item)) : []
  const index = result.findIndex((item) => item.id === check.id)
  if (index === -1) result.push(structuredClone(check))
  else result[index] = structuredClone(check)
  return result
}

/**
 * Removes one explicit check from the layer being edited. Returns undefined when no entries remain:
 * the caller removes the `checks` key itself so detected and lower-layer checks return.
 */
export function removeLayerCheck(checks: readonly CheckConfig[] | undefined, id: string): CheckConfig[] | undefined {
  if (!checks) return undefined
  const remaining = checks.filter((check) => check.id !== id).map((check) => structuredClone(check))
  return remaining.length === 0 ? undefined : remaining
}
