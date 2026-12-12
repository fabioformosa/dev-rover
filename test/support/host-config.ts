/** A permission rule as OpenCode reads it from `opencode.json(c)`. */
export type PermissionRule = { action: string; resource: string; effect: "allow" | "deny" | "ask" }

/** The nine human gates dev-rover asks through, one `ask` rule each: what dev-rover 0.10 forced. */
const GATE_RULES: PermissionRule[] = ["capture", "explore", "plan", "run", "pr", "publish", "reply", "merge", "push"]
  .map((action) => ({ action: `dev-rover.${action}`, resource: "*", effect: "ask" }))

/**
 * The permission configuration this file's host starts with. The host is built in `before`, which
 * runs before the test file's own statements: a file that needs other effects imports a module that
 * sets these, and imports it before `plugin-host.ts`. Every other file gets the nine `ask` rules.
 */
export const hostConfig: { permissions: PermissionRule[] } = { permissions: GATE_RULES }
