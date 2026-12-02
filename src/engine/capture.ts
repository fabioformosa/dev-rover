import { captureFields, type CaptureField } from "../config/capture-fields.ts"
import type { DevRoverConfig } from "../config/index.ts"
import type { CreatedItem, GatePort, TrackerPort } from "./types.ts"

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
  /** The native question form; absent when the caller has no tool call to draw it on. */
  ask?: (questions: CaptureQuestion[]) => Promise<string[][] | undefined>
  /**
   * The answers the agent already asked in a native question before the call, by declared key.
   * When present the capture never asks: it validates them and names a required one it lacks.
   */
  placement?: Record<string, string>
  /** Generate localized draft fields; required for a typed capture, never used by a bare one. */
  prepare?(input: { request: string; language: string }): Promise<unknown>
}

/**
 * Capture prepares a concise title and a faithful description in the configured tracker language,
 * with a visible unplanned-draft notice. When the tracker declares placement fields, it places them
 * before the approval: the bare capture's agent asks them in a native question and hands the answers
 * in `placement`, while a caller that still shows a form of its own asks through `ask`. Either way
 * each answer reaches `create` under its own key: the preset decides where it lands. Without a form
 * and without `placement` (a command has no tool call to draw one on) the optional fields are left
 * out and reported, and a required one stops the capture. The human approves the exact text that is
 * written.
 */
export async function capture(
  deps: CaptureDeps,
  input: string,
  options: { title?: string } = {},
): Promise<{ status: "not-approved" } | { status: "written"; id: string; url?: string; warnings?: string[] }> {
  const request = input.trim()
  if (!request) throw new Error("capture needs a description")
  const logical = deps.config.explore.target_state
  const mapping = deps.config.tracker.states[logical]
  if (mapping === null) throw new Error(`Capture could not set the draft state; nothing was created. tracker.states.${logical} is configured as comment only.`)
  const target = mapping ?? logical
  const { title, description } = await draftOf(deps, request, options.title)
  const fields = captureFields(deps.trackerOptions, deps.adapter)
  let asked: { values: Record<string, string>; skipped: string[] } | undefined
  if (deps.placement !== undefined) asked = placementOf(deps, fields, deps.placement)
  else if (fields.length > 0) asked = await askFields(deps, fields)
  else asked = { values: {}, skipped: [] }
  if (!asked) return { status: "not-approved" }
  const summary = captureSummary(title, description, asked.values)
  const approved = await deps.gate.approve({ action: "capture", summary })
  if (!approved) return { status: "not-approved" }
  const created = await deps.tracker.create({ title, description, ...asked.values })
  await settleState(deps, created, target)
  const warnings = [...(created.warnings ?? []), ...(asked.skipped.length > 0 ? [placementNotAsked(asked.skipped)] : [])]
  return {
    status: "written",
    id: created.id,
    ...(created.url ? { url: created.url } : {}),
    ...(warnings.length > 0 ? { warnings } : {}),
  }
}

/** What a capture says when it could not ask the declaration: the item exists, the placement does not. */
function placementNotAsked(keys: string[]): string {
  return `placement not asked (${keys.join(", ")}): this context shows no form; set it in the tracker if it matters`
}

/**
 * A bare capture already summarised the session in the tracker language: the agent's exact text is
 * written. A typed capture prepares the localized draft through the model.
 */
async function draftOf(deps: CaptureDeps, request: string, explicit: string | undefined) {
  if (explicit === undefined) return prepareDraft(deps, request)
  const title = explicitTitle(explicit)
  const description = (await deps.tracker.normalizeDescription?.(request)) ?? request
  return { title, description }
}

/** The text the human approves: the exact title and description, then the declared fields. */
function captureSummary(title: string, description: string, answers: Record<string, string>): string {
  const answerLines = Object.entries(answers).map(([key, value]) => `${key}: ${value}`)
  return [
    "Create one work item",
    "",
    "Title:",
    "",
    literalBlock(title),
    "",
    "Description:",
    literalBlock(description),
    ...(answerLines.length > 0 ? ["", ...answerLines] : []),
  ].join("\n")
}

/** Moves the item to the target state, and says where it is when the tracker refuses. */
async function settleState(deps: CaptureDeps, created: CreatedItem, target: string) {
  try {
    const status = created.status || (await deps.tracker.fetch(created.id)).status
    if (status !== target) await deps.tracker.transition(created.id, target)
  } catch (error) {
    const at = created.url ? ` (${created.url})` : ""
    const reason = error instanceof Error ? error.message : String(error)
    throw new Error(`Work item ${created.id} was created${at}, but its state could not be set to ${target}. Do not repeat capture; fix its state before planning. ${reason}`, { cause: error })
  }
}

/** Prepares a typed capture through the model, and refuses a draft that is not visible or complete. */
async function prepareDraft(deps: CaptureDeps, request: string) {
  try {
    if (!deps.prepare) throw new Error("the model is unavailable")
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

/**
 * Asks every declared field in one form, then re-asks only the fields whose answer is not valid.
 * `ask` is absent when this context cannot show a form (a command has no tool call to draw it on):
 * a field that declares a `default` is then answered by it, an optional one without a default is left
 * out and named in the capture's warnings, and a required one stops the capture before anything is
 * written, saying which field and why. An empty answer also falls back to the field's default.
 */
async function askFields(deps: CaptureDeps, fields: CaptureField[]): Promise<{ values: Record<string, string>; skipped: string[] } | undefined> {
  if (!deps.ask) {
    const required = fields.filter((field) => field.required && !field.default).map((field) => field.key)
    if (required.length > 0) {
      throw new Error(`capture needs ${required.join(", ")}, declared required by tracker adapter "${deps.adapter}", but this context shows no form to ask it: run \`/dev-rover capture\` without a description, which asks it in a native question before the tool, or declare the field optional`)
    }
    return { values: defaultsOf(fields), skipped: fields.filter((field) => !field.default).map((field) => field.key) }
  }
  const ask = deps.ask
  const answers = await ask(fields.map((field) => inputFor(field)))
  if (!answers) return undefined
  const values: Record<string, string> = {}
  for (const [index, field] of fields.entries()) {
    let answer = normalize(answers[index]?.[0]) || field.default || ""
    for (;;) {
      const problem = problemOf(field, answer)
      if (!problem) break
      const again = await ask([inputFor(field, problem)])
      if (!again) return undefined
      answer = normalize(again[0]?.[0]) || field.default || ""
    }
    if (answer) values[field.key] = answer
  }
  return { values, skipped: [] }
}

/**
 * The answers the agent asked with the native question tool before the call: only declared keys,
 * a `default` for an empty answer, and `required`, `values` and `pattern` enforced. An optional
 * field left out is `skipped` (the item is still written and named in the reply); an unknown,
 * missing required or invalid answer is an error that names the field and tells the agent to ask
 * again, so the capture never opens a form and never waits on one.
 */
function placementOf(deps: CaptureDeps, fields: CaptureField[], placement: Record<string, string>): { values: Record<string, string>; skipped: string[] } {
  const declared = fields.map((field) => field.key)
  const known = new Set(declared)
  for (const key of Object.keys(placement)) {
    if (!known.has(key)) {
      throw new Error(`placement names "${key}", which tracker adapter "${deps.adapter}" does not declare (declared: ${declared.join(", ") || "none"}). Remove it and call dev_rover_capture again.`)
    }
  }
  const values: Record<string, string> = {}
  const skipped: string[] = []
  for (const field of fields) {
    // Only an own answer counts: a declared key such as "constructor" must not read an inherited one.
    const answer = normalize(Object.hasOwn(placement, field.key) ? placement[field.key] : undefined) || field.default || ""
    const problem = problemOf(field, answer)
    if (problem) {
      throw new Error(`placement for "${field.key}" is not usable: ${problem} Ask it with the question tool, then call dev_rover_capture again in the same turn with the answers under "placement".`)
    }
    if (answer) values[field.key] = answer
    else skipped.push(field.key)
  }
  return { values, skipped }
}

/** The answers the declarations supply themselves, for a context that cannot show the form. */
function defaultsOf(fields: CaptureField[]): Record<string, string> {
  const values: Record<string, string> = {}
  for (const field of fields) if (field.default) values[field.key] = field.default
  return values
}

function inputFor(field: CaptureField, problem?: string): CaptureQuestion {
  return {
    header: field.key,
    question: problem ? `${field.prompt}\n\n${problem}` : field.prompt,
    options: optionsOf(field).map((value) => ({ label: value, description: "" })),
  }
}

/** The closed answers offered, the default first so it is the one confirmed without typing. */
function optionsOf(field: CaptureField): string[] {
  const values = field.values ?? []
  return field.default && values.includes(field.default)
    ? [field.default, ...values.filter((value) => value !== field.default)]
    : values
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

/** The title a bare capture's agent submitted: single-line, non-empty, capped. */
function explicitTitle(text: string): string {
  const title = titleFrom(text)
  if (!title || !singleLine(title)) throw new Error("capture needs a title")
  return title
}

function draftText(value: unknown): string {
  return typeof value === "string" ? value.trim().toWellFormed() : ""
}

/** Visible single-line text: no C0/C1 controls, no line/paragraph separators, no bidi or zero-width. */
function singleLine(text: string): boolean {
  return !/[\p{Cc}\p{Cf}\u2028\u2029]/u.test(text)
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
  return notice.replace(/[\\`*_~[\]<>&!|$]/g, String.raw`\$&`)
    .replace(/^(?:[-+#]|\d{1,9}[.)](?=\s|$))/, (prefix) => `${prefix.slice(0, -1)}\\${prefix.slice(-1)}`)
}
