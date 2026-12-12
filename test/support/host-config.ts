/** A permission rule as OpenCode reads it from `opencode.json(c)`. */
export type PermissionRule = { action: string; resource: string; effect: "allow" | "deny" | "ask" }

/** The nine human gates dev-rover asks through. */
export const GATE_ACTIONS = ["capture", "explore", "plan", "run", "pr", "publish", "reply", "merge", "push"] as const

/** One rule per gate for the same effect: `ask` reproduces what dev-rover 0.10 forced. */
export function gateRules(effect: PermissionRule["effect"] = "ask"): PermissionRule[] {
  return GATE_ACTIONS.map((action) => ({ action: `dev-rover.${action}`, resource: "*", effect }))
}

/**
 * The permission configuration this file's host starts with. The host is built in `before`, which
 * runs before the test file's own statements: a file that needs other effects imports a module that
 * sets these, and imports it before `plugin-host.ts`. Every other file gets the nine `ask` rules.
 */
export const hostConfig: { permissions: PermissionRule[] } = { permissions: gateRules() }
