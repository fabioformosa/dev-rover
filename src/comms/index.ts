import type { Plugin } from "@opencode/plugin"
import { readFileSync } from "node:fs"

export const COMMAND = "dev-rover-comms"

const RULES_FILE = new URL("./rules.md", import.meta.url)

const ACTIVE_HEADER =
  "DEV-ROVER COMMS ACTIVE. The rules below shape the delivery of every reply in this session. " +
  "/dev-rover-comms off suspends them for this session."

// The suspended branch is a positive instruction, not silence: silence lets the
// rules creep back in and makes the state unknowable to the model.
const SUSPENDED =
  "DEV-ROVER COMMS SUSPENDED for this session: the reader turned it off with /dev-rover-comms off. " +
  "Answer in your normal style and do not apply the DEV-ROVER comms rules until /dev-rover-comms on."

/**
 * The shipped rules file, read next to this module rather than from the project: an installed copy
 * still finds it, and a repository cannot shadow the rules with a file of its own.
 */
export function commsRules(url = RULES_FILE): string | null {
  try {
    return readFileSync(url, "utf8").trim()
  } catch {
    return null // Fail open: a missing rules file means normal replies, never a broken session.
  }
}

/**
 * The comms text for one turn: the rules when the session has them on, the suspension otherwise,
 * and nothing at all when the rules file is missing.
 */
export function commsText(on: boolean, rules: string | null): string | null {
  if (!rules) return null
  return on ? `${ACTIVE_HEADER}\n\n${rules}` : SUSPENDED
}

/**
 * Registers the comms reply rules: the per-session `context` hook that injects them, and
 * `/dev-rover-comms [on|off]`. On by default and in memory only, so a restart returns to ACTIVE,
 * which is the safe default: a suspension is a decision for one session, not a configuration.
 *
 * Called once per process from the plugin `setup`; the hook then runs on every model request.
 */
export async function registerComms(ctx: Pick<Plugin.Context, "session" | "command">): Promise<Plugin.Cleanup> {
  const state = new Map<string, boolean>()
  const isOn = (sessionID: string) => state.get(sessionID) ?? true
  const rules = commsRules()

  const context = await ctx.session.hook("context", (event) => {
    const text = commsText(isOn(event.sessionID), rules)
    if (text) event.system.push({ type: "text", text })
  })

  const command = await ctx.command.transform((editor) => editor.add({
    name: COMMAND,
    description: "Show, turn on or turn off the DEV-ROVER comms reply rules for this session: /dev-rover-comms [on|off]",
    execute: async ({ sessionID, prompt, delivery }) => {
      const arg = prompt.text.trim().toLowerCase().split(/\s+/)[0]
      if (arg === "on") state.set(sessionID, true)
      else if (arg === "off") state.set(sessionID, false)
      await ctx.session.prompt({ ...prompt, sessionID, delivery,
        text: `Reply with exactly one line and nothing else: DEV-ROVER COMMS ${isOn(sessionID) ? "ACTIVE" : "SUSPENDED"}` })
    },
  }))

  return async () => {
    await command.dispose()
    await context.dispose()
  }
}
