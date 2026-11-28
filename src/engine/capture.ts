import { captureFields, type CaptureField } from "../config/capture-fields.ts"
import type { DevRoverConfig } from "../config/index.ts"
import type { GatePort, TrackerPort } from "./types.ts"
import { stateName, stateNames } from "./work-items.ts"

/** One question of the native form: a field of the preset. */
export interface CaptureQuestion {
  header: string
  question: string
  options: Array<{ label: string; description: string }>
}

export interface CaptureDeps {
  config: DevRoverConfig
  tracker: TrackerPort
  gate: GatePort
  /** The tracker's options after its preset: `capture.fields` lives here. Arrays replace. */
  trackerOptions: Record<string, unknown>
  /** The name of the tracker adapter, for the errors of a wrong declaration. */
  adapter: string
  /** The native question form; absent when OpenCode offers none. */
  ask?: (questions: CaptureQuestion[]) => Promise<string[][] | undefined>
}

/**
 * Capture preserves the supplied text; no requirements or planning markers are invented. When the
 * tracker declares placement fields, it asks them once in its native form, before the approval, and
 * hands each answer to `create` under its own key: the preset decides where it lands.
 */
export async function capture(
  deps: CaptureDeps,
  input: string,
  options: { title?: string } = {},
): Promise<{ status: "not-approved" } | { status: "written"; id: string; url?: string; warnings?: string[] }> {
  const description = input.trim()
  if (!description) throw new Error("capture needs a description")
  const title = options.title === undefined ? titleFrom(description) : titleFrom(options.title)
  if (!title) throw new Error("capture needs a title")
  const fields = captureFields(deps.trackerOptions, deps.adapter)
  const answers = fields.length > 0 ? await askFields(deps, fields) : {}
  if (!answers) return { status: "not-approved" }
  const summary = [
    "Create one work item",
    "",
    `Title: ${title}`,
    "",
    `Description:\n${description}`,
    ...(Object.keys(answers).length > 0 ? ["", ...Object.entries(answers).map(([key, value]) => `${key}: ${value}`)] : []),
  ].join("\n")
  const approved = await deps.gate.approve({ action: "capture", summary })
  if (!approved) return { status: "not-approved" }
  const created = await deps.tracker.create({ title, description, ...answers })
  if (!stateNames(deps.config, deps.config.plan.entry_states).includes(created.status)) {
    try {
      await deps.tracker.transition(created.id, stateName(deps.config, deps.config.explore.target_state))
    } catch (error) {
      throw new Error(`Work item ${created.id} was created${created.url ? ` (${created.url})` : ""}, but its state could not be changed. Do not repeat capture; fix its state before planning. ${error instanceof Error ? error.message : String(error)}`)
    }
  }
  return {
    status: "written",
    id: created.id,
    ...(created.url ? { url: created.url } : {}),
    ...(created.warnings && created.warnings.length > 0 ? { warnings: created.warnings } : {}),
  }
}

/** Asks every declared field in one form, then re-asks only the fields whose answer is not valid. */
async function askFields(deps: CaptureDeps, fields: CaptureField[]): Promise<Record<string, string> | undefined> {
  if (!deps.ask) {
    throw new Error(`tracker adapter "${deps.adapter}" declares capture fields (${fields.map((field) => field.key).join(", ")}), but this OpenCode offers no interactive question tool: run capture from OpenCode with the question tool available`)
  }
  const ask = deps.ask
  const answers = await ask(fields.map((field) => inputFor(field)))
  if (!answers) return undefined
  const values: Record<string, string> = {}
  for (const [index, field] of fields.entries()) {
    let answer = normalize(answers[index]?.[0])
    for (;;) {
      const problem = problemOf(field, answer)
      if (!problem) break
      const again = await ask([inputFor(field, problem)])
      if (!again) return undefined
      answer = normalize(again[0]?.[0])
    }
    if (answer) values[field.key] = answer
  }
  return values
}

function inputFor(field: CaptureField, problem?: string): CaptureQuestion {
  return {
    header: field.key,
    question: problem ? `${field.prompt}\n\n${problem}` : field.prompt,
    options: (field.values ?? []).map((value) => ({ label: value, description: "" })),
  }
}

/** Empty when the answer is acceptable; otherwise the reason shown in the question asked again. */
function problemOf(field: CaptureField, answer: string): string | undefined {
  if (!answer) return field.required ? "This field is required." : undefined
  if (field.values && !field.values.includes(answer)) return `"${answer}" is not one of: ${field.values.join(", ")}.`
  if (field.pattern && !new RegExp(field.pattern).test(answer)) return `"${answer}" does not match the expected format (${field.pattern}).`
  return undefined
}

function normalize(answer: string | undefined): string {
  return (answer ?? "").trim()
}

/** The title of a quick capture: the first line, capped at 120 characters. */
function titleFrom(text: string): string {
  const firstLine = text.split(/\r?\n/)[0]!.trim()
  return firstLine.length > 120 ? `${firstLine.slice(0, 117)}...` : firstLine
}
