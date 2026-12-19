import assert from "node:assert/strict"
import { describe, it } from "node:test"
import type { CaptureField } from "../../src/config/capture-fields.ts"
import { capture } from "../../src/engine/capture.ts"
import { CAPTURE_FORM_TITLE, captureQuestions } from "../../src/plugin/capture-questions.ts"
import { exploreHarness } from "../support/fakes.ts"

const FIELDS: CaptureField[] = [
  { key: "assignee", prompt: "Who owns this item?", required: true },
  { key: "milestone", prompt: "Which milestone?", required: false, values: ["Go Live", "Later"], default: "Later" },
  { key: "ticket", prompt: "Related ticket?", required: false, pattern: "^[A-Z]+-[0-9]+$" },
]

type FormEvent =
  | { type: "form.replied"; data: { id: string; sessionID: string; answer: Record<string, unknown> } }
  | { type: "form.cancelled"; data: { id: string; sessionID: string } }

function channel() {
  const buffered: FormEvent[] = []
  let ended = false
  let failed: unknown
  let wake: (() => void) | undefined
  const notify = () => {
    const current = wake
    wake = undefined
    current?.()
  }
  const iterable = {
    [Symbol.asyncIterator]() {
      return {
        async next() {
          for (;;) {
            if (buffered.length > 0) return { value: buffered.shift()!, done: false }
            if (failed !== undefined) throw failed
            if (ended) return { value: undefined, done: true }
            await new Promise<void>((resolve) => {
              wake = resolve
            })
          }
        },
      }
    },
  }
  return {
    iterable,
    push(event: FormEvent) {
      buffered.push(event)
      notify()
    },
    end() {
      ended = true
      notify()
    },
    fail(error: unknown) {
      failed = error
      notify()
    },
  }
}

function harness(options: {
  pollMs?: number
  create?: (input: Record<string, unknown>) => Promise<{ id: string }>
  get?: (input: Record<string, unknown>) => Promise<{ state: { status: string; answer?: Record<string, unknown> } }>
  cancel?: (input: Record<string, unknown>) => Promise<void>
} = {}) {
  const order: string[] = []
  const created: Record<string, unknown>[] = []
  const getCalls: string[] = []
  const cancelCalls: string[] = []
  const subscriptions: Array<{ types?: readonly string[] }> = []
  let events = channel()
  let sequence = 0
  const createChannel = () => {
    events = channel()
    return events
  }
  let state: { status: string; answer?: Record<string, unknown> } = { status: "pending" }
  let resolveCreated: (() => void) | undefined
  const createdSignal = new Promise<void>((resolve) => { resolveCreated = resolve })
  const ctx = {
    event: {
      subscribe(input: { types?: readonly string[]; signal?: AbortSignal }) {
        order.push("subscribe")
        subscriptions.push({ ...(input.types ? { types: input.types } : {}) })
        const subscribed = createChannel()
        input.signal?.addEventListener("abort", () => subscribed.end(), { once: true })
        return subscribed.iterable
      },
    },
    session: {
      form: {
        async create(input: Record<string, unknown>) {
          order.push("create")
          created.push(input)
          await Promise.resolve()
          resolveCreated?.()
          if (options.create) return options.create(input)
          sequence++
          return { id: `form_${sequence}` }
        },
        async get(input: Record<string, unknown>) {
          getCalls.push(String(input.formID))
          if (options.get) return options.get(input)
          return { state }
        },
        async cancel(input: Record<string, unknown>) {
          cancelCalls.push(String(input.formID))
          if (options.cancel) return options.cancel(input)
        },
      },
    },
  } as never
  return {
    ctx,
    order,
    created,
    getCalls,
    cancelCalls,
    subscriptions,
    createdSignal,
    get events() {
      return events
    },
    setState(next: { status: string; answer?: Record<string, unknown> }) {
      state = next
    },
  }
}

describe("captureQuestions — the native session form adapter", () => {
  it("starts the event subscription before creating one form with every declared field in declaration order", async () => {
    const h = harness()
    const ask = captureQuestions(h.ctx, "ses_1", { pollMs: 10 })
    const pending = ask(FIELDS)
    await h.createdSignal
    h.events.push({
      type: "form.replied",
      data: { id: "form_1", sessionID: "ses_1", answer: { assignee: "octocat", milestone: "", ticket: "ABC-9", extra: "ignored" } },
    })

    assert.deepEqual(await pending, { assignee: "octocat", ticket: "ABC-9" })
    assert.equal(h.order[0], "subscribe", "the subscription starts before the form is created")
    assert.equal(h.order[1], "create")
    assert.deepEqual(h.subscriptions[0]!.types, ["form.replied", "form.cancelled"])
    assert.deepEqual(h.created[0], {
      sessionID: "ses_1",
      title: CAPTURE_FORM_TITLE,
      fields: [
        { key: "assignee", type: "string", title: "Who owns this item?", required: true },
        {
          key: "milestone", type: "string", title: "Which milestone?", required: false,
          default: "Later", options: [{ value: "Go Live", label: "Go Live" }, { value: "Later", label: "Later" }],
        },
        { key: "ticket", type: "string", title: "Related ticket?", required: false, pattern: "^[A-Z]+-[0-9]+$" },
      ],
    })
  })

  it("returns undefined when the form is cancelled by the human", async () => {
    const h = harness()
    const pending = captureQuestions(h.ctx, "ses_1", { pollMs: 10 })(FIELDS)
    await h.createdSignal
    h.events.push({ type: "form.cancelled", data: { id: "form_1", sessionID: "ses_1" } })

    assert.equal(await pending, undefined)
    assert.deepEqual(h.cancelCalls, [], "a cancelled form is not cancelled again")
  })

  it("ignores events of another session or form and resolves from the matching event", async () => {
    const h = harness()
    const pending = captureQuestions(h.ctx, "ses_1", { pollMs: 10 })(FIELDS)
    await h.createdSignal
    h.events.push({ type: "form.replied", data: { id: "form_1", sessionID: "ses_other", answer: { assignee: "wrong" } } })
    h.events.push({ type: "form.replied", data: { id: "form_other", sessionID: "ses_1", answer: { assignee: "wrong" } } })
    h.events.push({ type: "form.replied", data: { id: "form_1", sessionID: "ses_1", answer: { assignee: "octocat" } } })

    assert.deepEqual(await pending, { assignee: "octocat" })
  })

  it("reconciles with form.get when the reply event was missed, instead of hanging", async () => {
    let reads = 0
    const h = harness({
      async get() {
        reads++
        if (reads >= 3) return { state: { status: "answered", answer: { assignee: "octocat", ticket: "ABC-9" } } }
        return { state: { status: "pending" } }
      },
    })
    const pending = captureQuestions(h.ctx, "ses_1", { pollMs: 10 })(FIELDS)

    assert.deepEqual(await pending, { assignee: "octocat", ticket: "ABC-9" })
    assert.ok(reads >= 3)
  })

  it("keeps polling form.get after the event stream ends or fails, without hanging", async () => {
    const h = harness()
    const pending = captureQuestions(h.ctx, "ses_1", { pollMs: 10 })(FIELDS)
    await h.createdSignal
    h.events.fail(new Error("event stream closed"))
    h.setState({ status: "answered", answer: { assignee: "octocat" } })

    assert.deepEqual(await pending, { assignee: "octocat" })
  })

  it("treats a form state cancelled in form.get as cancelled", async () => {
    const h = harness({ async get() { return { state: { status: "cancelled" } } } })

    assert.equal(await captureQuestions(h.ctx, "ses_1", { pollMs: 10 })(FIELDS), undefined)
  })

  it("fails with the form creation error before any gate or write can run", async () => {
    const h = harness({ async create() { throw new Error("form service unavailable") } })

    await assert.rejects(captureQuestions(h.ctx, "ses_1", { pollMs: 10 })(FIELDS), /form service unavailable/)
    assert.deepEqual(h.getCalls, [])
    assert.deepEqual(h.cancelCalls, [])
  })

  it("fails with the transport error when the stream fails and form.get cannot answer either", async () => {
    const h = harness({ async get() { throw new Error("get failed") } })
    const pending = captureQuestions(h.ctx, "ses_1", { pollMs: 10 })(FIELDS)
    await h.createdSignal
    h.events.fail(new Error("socket closed"))

    await assert.rejects(pending, /socket closed|get failed/)
  })

  it("cancels the pending form best-effort and fails when the tool call is aborted", async () => {
    const controller = new AbortController()
    const h = harness({ async cancel() { throw new Error("already settled") } })
    const pending = captureQuestions(h.ctx, "ses_1", { pollMs: 10, signal: controller.signal })(FIELDS)
    await h.createdSignal
    controller.abort()

    await assert.rejects(pending, /aborted/)
    assert.deepEqual(h.cancelCalls, ["form_1"])
  })

  it("does not open a form when the signal is already aborted", async () => {
    const controller = new AbortController()
    controller.abort()
    const h = harness()

    await assert.rejects(captureQuestions(h.ctx, "ses_1", { pollMs: 10, signal: controller.signal })(FIELDS), /aborted/)
    assert.deepEqual(h.created, [])
  })

  it("cancels the form if the signal aborts while form creation is still in flight", async () => {
    const controller = new AbortController()
    const gate = Promise.withResolvers<{ id: string }>()
    const h = harness({ create: () => gate.promise })
    const pending = captureQuestions(h.ctx, "ses_1", { pollMs: 10, signal: controller.signal })(FIELDS)
    await h.createdSignal
    controller.abort()
    gate.resolve({ id: "form_9" })

    await assert.rejects(pending, /aborted/)
    assert.deepEqual(h.cancelCalls, ["form_9"])
  })

  it("fails and cancels the form when the tool call is aborted while form.get is returning the answers", async () => {
    const controller = new AbortController()
    const gate = Promise.withResolvers<{ state: { status: string; answer?: Record<string, unknown> } }>()
    const h = harness({ get: () => gate.promise })
    const pending = captureQuestions(h.ctx, "ses_1", { pollMs: 10, signal: controller.signal })(FIELDS)
    await h.createdSignal
    for (let i = 0; i < 100 && h.getCalls.length === 0; i++) await new Promise((resolve) => setTimeout(resolve, 5))
    assert.ok(h.getCalls.length > 0, "form.get is in flight")
    controller.abort()
    gate.resolve({ state: { status: "answered", answer: { assignee: "octocat", ticket: "ABC-9" } } })

    await assert.rejects(pending, /aborted/)
    assert.deepEqual(h.cancelCalls, ["form_1"])
  })

  it("aborts before the approval gate and writes nothing when the form answers as the call is aborted", async () => {
    const controller = new AbortController()
    const gate = Promise.withResolvers<{ state: { status: string; answer?: Record<string, unknown> } }>()
    const h = harness({ get: () => gate.promise })
    const engine = exploreHarness()
    const ask = captureQuestions(h.ctx, "ses_1", { pollMs: 10, signal: controller.signal })
    const pending = capture({
      config: engine.config, tracker: engine.tracker, gate: engine.gate,
      trackerOptions: { capture: { fields: FIELDS } }, adapter: "fake",
      ask,
      prepare: async (input: { request: string; language: string }) => ({
        title: input.request, draftNotice: "Draft: not yet planned.", description: input.request,
      }),
    }, "Export invoices as CSV")
    await h.createdSignal
    for (let i = 0; i < 100 && h.getCalls.length === 0; i++) await new Promise((resolve) => setTimeout(resolve, 5))
    assert.ok(h.getCalls.length > 0, "form.get is in flight")
    controller.abort()
    gate.resolve({ state: { status: "answered", answer: { assignee: "octocat", ticket: "ABC-9" } } })

    await assert.rejects(pending, /aborted/)
    assert.deepEqual(h.cancelCalls, ["form_1"])
    assert.equal(engine.tracker.created.length, 0, "no work item was written")
    assert.deepEqual(engine.gate.calls, [], "no approval gate was opened")
  })

  it("opens a new form for each ask, as the engine's invalid-field re-ask does", async () => {
    const h = harness()
    const ask = captureQuestions(h.ctx, "ses_1", { pollMs: 10 })
    const first = ask(FIELDS)
    await h.createdSignal
    h.events.push({ type: "form.replied", data: { id: "form_1", sessionID: "ses_1", answer: { assignee: "octocat" } } })
    await first

    const second = ask([{ ...FIELDS[2]!, prompt: `${FIELDS[2]!.prompt}\n\n"nope" does not match.` }])
    for (let i = 0; i < 100 && h.created.length < 2; i++) await new Promise((resolve) => setTimeout(resolve, 5))
    assert.equal(h.created.length, 2)
    h.events.push({ type: "form.replied", data: { id: "form_2", sessionID: "ses_1", answer: { ticket: "ABC-9" } } })

    assert.deepEqual(await second, { ticket: "ABC-9" })
    assert.equal((h.created[1]!.fields as Array<{ key: string; title: string }>)[0]!.key, "ticket")
    assert.match((h.created[1]!.fields as Array<{ title: string }>)[0]!.title, /does not match/)
  })
})
