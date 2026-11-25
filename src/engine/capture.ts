import type { DevRoverConfig } from "../config/index.ts"
import type { GatePort, TrackerPort } from "./types.ts"
import { stateName, stateNames } from "./work-items.ts"

/** Capture preserves the supplied text; no requirements or planning markers are invented. */
export async function capture(
  deps: { config: DevRoverConfig; tracker: TrackerPort; gate: GatePort },
  input: string,
  options: { title?: string } = {},
): Promise<{ status: "not-approved" } | { status: "written"; id: string; url?: string }> {
  const description = input.trim()
  if (!description) throw new Error("capture needs a description")
  const title = options.title === undefined ? titleFrom(description) : titleFrom(options.title)
  if (!title) throw new Error("capture needs a title")
  const approved = await deps.gate.approve({ action: "capture", summary: `Create one work item\n\nTitle: ${title}\n\nDescription:\n${description}` })
  if (!approved) return { status: "not-approved" }
  const created = await deps.tracker.create({ title, description })
  if (!stateNames(deps.config, deps.config.plan.entry_states).includes(created.status)) {
    try {
      await deps.tracker.transition(created.id, stateName(deps.config, deps.config.explore.target_state))
    } catch (error) {
      throw new Error(`Work item ${created.id} was created${created.url ? ` (${created.url})` : ""}, but its state could not be changed. Do not repeat capture; fix its state before planning. ${error instanceof Error ? error.message : String(error)}`)
    }
  }
  return { status: "written", id: created.id, ...(created.url ? { url: created.url } : {}) }
}

/** The title of a quick capture: the first line, capped at 120 characters. */
function titleFrom(text: string): string {
  const firstLine = text.split(/\r?\n/)[0]!.trim()
  return firstLine.length > 120 ? `${firstLine.slice(0, 117)}...` : firstLine
}
