import type { Drive, DriveModes } from "./types.ts"

export interface ModelRef {
  providerID: string
  id: string
  variant?: string
}

/** Parses "provider/model#variant" (the model id may contain slashes) or "inherit". */
export function parseModelRef(ref: string): ModelRef | "inherit" {
  if (ref === "inherit") return "inherit"
  const slash = ref.indexOf("/")
  const hash = ref.lastIndexOf("#")
  const providerID = ref.slice(0, slash)
  if (hash > slash) return { providerID, id: ref.slice(slash + 1, hash), variant: ref.slice(hash + 1) }
  return { providerID, id: ref.slice(slash + 1) }
}

/** Model for a worker role in a drive mode: exact role, then its family ("reviewer"), then "*", then inherit. */
export function resolveModel(modes: DriveModes | Record<string, Record<string, string>>, drive: Drive | string, role: string): ModelRef | "inherit" {
  const mode = (modes as Record<string, Record<string, string> | undefined>)[drive] ?? {}
  const family = role.includes(".") ? role.slice(0, role.indexOf(".")) : undefined
  for (const candidate of [role, family, "*"]) {
    if (candidate !== undefined && mode[candidate] !== undefined) return parseModelRef(mode[candidate])
  }
  return "inherit"
}
