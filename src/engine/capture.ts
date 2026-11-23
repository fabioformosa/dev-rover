import type { DevRoverConfig } from "../config/index.ts"
import type { GatePort, TrackerPort } from "./types.ts"

interface CaptureDeps {
  config: DevRoverConfig
  tracker: TrackerPort
  gate: GatePort
  /** Generate localized draft fields; the model's answer is validated before approval. */
  prepare(input: { request: string; language: string }): Promise<unknown>
}

/** Prepare and approve the draft before creating anything in the tracker. */
export async function capture(
  deps: CaptureDeps,
  input: string,
): Promise<{ status: "not-approved" } | { status: "written"; id: string; url?: string }> {
  const request = input.trim()
  if (!request) throw new Error("capture needs a description")
  const logical = deps.config.explore.target_state
  const mapping = deps.config.tracker.states[logical]
  if (mapping === null) throw new Error(`Capture could not set the draft state; nothing was created. tracker.states.${logical} is configured as comment only.`)
  const target = mapping ?? logical
  const { title, description } = await prepareDraft(deps, request)
  const approved = await deps.gate.approve({ action: "capture", summary: `Create one work item\n\nTitle: ${title}\n\nDescription:\n${description}` })
  if (!approved) return { status: "not-approved" }
  const created = await deps.tracker.create({ title, description })
  try {
    const status = created.status || (await deps.tracker.fetch(created.id)).status
    if (status !== target) await deps.tracker.transition(created.id, target)
  } catch (error) {
    throw new Error(`Work item ${created.id} was created${created.url ? ` (${created.url})` : ""}, but its state could not be set to ${target}. Do not repeat capture; fix its state before planning. ${error instanceof Error ? error.message : String(error)}`, { cause: error })
  }
  return { status: "written", id: created.id, ...(created.url ? { url: created.url } : {}) }
}

async function prepareDraft(deps: CaptureDeps, request: string) {
  try {
    const answer = await deps.prepare({ request, language: deps.config.tracker.language })
    if (typeof answer !== "object" || answer === null || Array.isArray(answer)) throw new Error("the model did not return a draft")
    const fields = answer as Record<string, unknown>
    const title = typeof fields.title === "string" ? fields.title.trim() : ""
    const notice = typeof fields.draftNotice === "string" ? fields.draftNotice.trim() : ""
    const description = typeof fields.description === "string" ? fields.description.trim() : ""
    if (!title || title.length > 120 || /[\r\n]/.test(title)) throw new Error("the model did not return a concise, single-line title")
    if (!notice || /[\r\n]/.test(notice)) throw new Error("the model did not return a single-line draft notice")
    if (!description) throw new Error("the model did not return a description")
    return { title, description: `> ${notice}\n\n${description}` }
  } catch (error) {
    throw new Error(`Could not prepare capture; nothing was created. ${error instanceof Error ? error.message : String(error)}`, { cause: error })
  }
}
