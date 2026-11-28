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
  const summary = `Create one work item\n\nTitle:\n\n${literalBlock(title)}\n\nDescription:\n${literalBlock(description)}`
  const approved = await deps.gate.approve({ action: "capture", summary })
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
    const title = draftText(fields.title)
    const notice = draftText(fields.draftNotice)
    const description = draftText(fields.description)
    if (!title || title.length > 120 || !singleLine(title)) throw new Error("the model did not return a concise, single-line title")
    if (!singleLine(notice) || !/\p{L}/u.test(notice.replace(/<!--.*?(?:-->|$)/g, ""))) {
      throw new Error("the model did not return a visible, single-line draft notice")
    }
    if (!description) throw new Error("the model did not return a description")
    const body = `> ${literalNotice(notice)}\n\n${description}`
    const normalized = await deps.tracker.normalizeDescription?.(body)
    return { title, description: normalized ?? body }
  } catch (error) {
    throw new Error(`Could not prepare capture; nothing was created. ${error instanceof Error ? error.message : String(error)}`, { cause: error })
  }
}

function draftText(value: unknown): string {
  return typeof value === "string" ? value.trim().toWellFormed() : ""
}

function singleLine(text: string): boolean {
  return !/[\p{Cc}\u2028\u2029]/u.test(text)
}

/** A fence longer than any backtick run inside, so the contents cannot close it. */
function literalBlock(text: string): string {
  let longestRun = 2
  for (const [run] of text.matchAll(/`+/g)) longestRun = Math.max(longestRun, run.length)
  const fence = "`".repeat(longestRun + 1)
  return `${fence}\n${text}\n${fence}`
}

/** The notice is text, not markup inside the draft's blockquote. */
function literalNotice(notice: string): string {
  return notice.replace(/[\\`*_~[\]<>&!|$]/g, "\\$&")
    .replace(/^(?:[-+#]|[0-9]{1,9}[.)](?=\s|$))/, (prefix) => `${prefix.slice(0, -1)}\\${prefix.slice(-1)}`)
}
