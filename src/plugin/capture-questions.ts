import type { Plugin } from "@opencode/plugin"
import type { CaptureField } from "../config/capture-fields.ts"

type Context = Pick<Plugin.Context, "session" | "event">

/** The title of every capture form: the whole declaration first, then one invalid field again. */
export const CAPTURE_FORM_TITLE = "dev-rover capture"

export interface CaptureFormOptions {
  /** Aborted when the tool call is stopped: the pending form is cancelled best-effort. */
  signal?: AbortSignal
  /** How often a pending form is reconciled with `session.form.get` when events do not arrive. */
  pollMs?: number
}

interface SettlementRecord {
  id: string
  status: "replied" | "cancelled"
  answer?: Record<string, unknown>
}

interface Watcher {
  settled: Map<string, SettlementRecord>
  events: Promise<void>
  isDone: () => boolean
  error: () => unknown
}

type ReadState =
  | { kind: "result"; value: Record<string, string> | undefined }
  | { kind: "pending" }
  | { kind: "error"; error: unknown }

/**
 * The single adapter between the engine's declared capture fields and OpenCode's native session
 * forms. Every call opens one form with one string field per declaration, in declaration order,
 * and resolves with the answers keyed by field key; a cancelled form resolves `undefined`.
 *
 * The event subscription starts before the form is created, so a reply cannot slip through the
 * gap. The form's state is also read through `session.form.get` while waiting, so a missed event
 * cannot hang the capture. Aborting cancels the pending form best-effort and fails; a form
 * creation or transport error propagates, and capture stops before the approval gate and write.
 */
export function captureQuestions(
  ctx: Context,
  sessionID: string,
  options: CaptureFormOptions = {},
): (fields: CaptureField[]) => Promise<Record<string, string> | undefined> {
  return (fields) => askCaptureForm(ctx, sessionID, fields, options)
}

async function askCaptureForm(
  ctx: Context,
  sessionID: string,
  fields: CaptureField[],
  options: CaptureFormOptions,
): Promise<Record<string, string> | undefined> {
  const external = options.signal
  if (external?.aborted) throw abortError()
  if (fields.length === 0) return {}

  const controller = new AbortController()
  let wake: (() => void) | undefined
  const notify = () => {
    const current = wake
    wake = undefined
    current?.()
  }
  const wait = (ms: number) => new Promise<void>((resolve) => {
    let done = false
    const finish = () => {
      if (done) return
      done = true
      clearTimeout(timer)
      if (wake === finish) wake = undefined
      resolve()
    }
    const timer = setTimeout(finish, ms)
    timer.unref?.()
    wake = finish
  })
  const watcher = startWatcher(ctx, sessionID, controller, notify)
  let formID: string | undefined
  let cancelled = false
  const cancelForm = () => {
    if (cancelled || formID === undefined) return
    cancelled = true
    void ctx.session.form.cancel({ sessionID, formID }).catch(() => {})
  }
  const onAbort = () => {
    cancelForm()
    controller.abort()
    notify()
  }
  external?.addEventListener("abort", onAbort, { once: true })

  try {
    let form: { id: string }
    try {
      form = await ctx.session.form.create({
        sessionID,
        title: CAPTURE_FORM_TITLE,
        fields: fields.map(toFormField) as never,
      })
    } catch (error) {
      controller.abort()
      throw error
    }
    formID = String(form.id)
    if (external?.aborted) {
      cancelForm()
      throw abortError()
    }
    const settled = await waitForSettlement({
      ctx, sessionID, formID, fields, watcher, external,
      pollMs: options.pollMs ?? 200,
      wait,
    })
    if (settled.aborted || external?.aborted) {
      cancelForm()
      throw abortError()
    }
    return settled.value
  } finally {
    external?.removeEventListener("abort", onAbort)
    controller.abort()
    void watcher.events.catch(() => {})
  }
}

/** Starts consuming the form events before the form is created. */
function startWatcher(ctx: Context, sessionID: string, controller: AbortController, notify: () => void): Watcher {
  const settled = new Map<string, SettlementRecord>()
  let done = false
  let failure: unknown
  const events = (async () => {
    try {
      for await (const event of ctx.event.subscribe({ types: ["form.replied", "form.cancelled"], signal: controller.signal })) {
        const record = settlementOf(event, sessionID)
        if (!record) continue
        settled.set(record.id, record)
        notify()
      }
    } catch (error) {
      if (!controller.signal.aborted) failure = error
    } finally {
      done = true
      notify()
    }
  })()
  return { settled, events, isDone: () => done, error: () => failure }
}

function settlementOf(event: { type: string; data: unknown }, sessionID: string): SettlementRecord | undefined {
  if (event.type !== "form.replied" && event.type !== "form.cancelled") return undefined
  const data = event.data as { id?: unknown; sessionID?: unknown; answer?: Record<string, unknown> }
  if (data.sessionID !== sessionID) return undefined
  const id = String(data.id)
  if (event.type === "form.replied") return { id, status: "replied", answer: data.answer ?? {} }
  return { id, status: "cancelled" }
}

interface WaitInput {
  ctx: Context
  sessionID: string
  formID: string
  fields: CaptureField[]
  watcher: Watcher
  external: AbortSignal | undefined
  pollMs: number
  wait: (ms: number) => Promise<void>
}

async function waitForSettlement(input: WaitInput): Promise<{ aborted: true } | { aborted: false; value: Record<string, string> | undefined }> {
  const { ctx, sessionID, formID, fields, watcher, external } = input
  for (;;) {
    if (external?.aborted) return { aborted: true }
    const known = watcher.settled.get(formID)
    if (known) return { aborted: false, value: resultOf(known, fields) }
    const read = await readState(ctx, sessionID, formID, fields)
    if (external?.aborted) return { aborted: true }
    if (read.kind === "result") return { aborted: false, value: read.value }
    const arrived = watcher.settled.get(formID)
    if (arrived) return { aborted: false, value: resultOf(arrived, fields) }
    if (read.kind === "error" && (watcher.isDone() || watcher.error() !== undefined)) {
      throw watcher.error() ?? read.error
    }
    await input.wait(input.pollMs)
  }
}

async function readState(ctx: Context, sessionID: string, formID: string, fields: CaptureField[]): Promise<ReadState> {
  try {
    const detail = await ctx.session.form.get({ sessionID, formID })
    if (detail.state.status === "answered") {
      return { kind: "result", value: answerRecord(detail.state.answer as Record<string, unknown>, fields) }
    }
    if (detail.state.status === "cancelled") return { kind: "result", value: undefined }
    return { kind: "pending" }
  } catch (error) {
    return { kind: "error", error }
  }
}

function resultOf(record: SettlementRecord, fields: CaptureField[]): Record<string, string> | undefined {
  if (record.status === "cancelled") return undefined
  return answerRecord(record.answer ?? {}, fields)
}

/** The form fields of one declaration, in declaration order. */
function toFormField(field: CaptureField) {
  return {
    key: field.key,
    type: "string" as const,
    title: field.prompt,
    required: field.required,
    ...(field.default !== undefined ? { default: field.default } : {}),
    ...(field.pattern !== undefined ? { pattern: field.pattern } : {}),
    ...(field.values !== undefined ? { options: field.values.map((value) => ({ value, label: value })) } : {}),
  }
}

/** Answers by declared key, as strings; empty answers are omitted so the engine applies defaults. */
function answerRecord(answer: Record<string, unknown>, fields: CaptureField[]): Record<string, string> {
  const values: Record<string, string> = {}
  for (const field of fields) {
    if (!Object.hasOwn(answer, field.key)) continue
    const value = answer[field.key]
    if (typeof value !== "string" || value.trim() === "") continue
    values[field.key] = value
  }
  return values
}

function abortError(): Error {
  return new Error("dev-rover capture was aborted")
}
