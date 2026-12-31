import { setTimeout as delay } from "node:timers/promises"
import type { AgentEvent, AgentSession, FailureKind } from "./contract.ts"

/** How a turn ended for the harness. `completed` means the agent stopped, not that the work is done. */
export type TurnEnd =
  | { kind: "completed" }
  | { kind: "failed"; failure: FailureKind; message: string }
  | { kind: "silent"; afterMs: number; settled: boolean }
  | { kind: "ceiling"; afterMs: number; settled: boolean }
  | { kind: "cancelled"; settled: boolean }

export interface TurnRecord {
  prompt: string
  /** Milliseconds since the start of the case. */
  startedAt: number
  durationMs: number
  /** Null when the turn produced nothing. */
  firstEventMs: number | null
  events: Array<AgentEvent & { at: number }>
  /** The last text of the turn: where a report is expected. */
  text: string
  end: TurnEnd
}

export interface TurnLimits {
  idleMs: number
  ceilingMs: number
  settleMs: number
}

type Step = { next: IteratorResult<AgentEvent> } | { error: unknown } | { stop: "silent" | "ceiling" | "cancelled" }

/** Runs one turn, bounded like a production worker: a running tool is work, not silence. */
export async function runTurn(
  session: AgentSession,
  prompt: string,
  limits: TurnLimits,
  options: { caseStart: number; cancel?: AbortSignal },
): Promise<TurnRecord> {
  const start = performance.now()
  const elapsed = () => Math.round(performance.now() - start)
  const controller = new AbortController()
  const iterator = session.send(prompt, controller.signal)[Symbol.asyncIterator]()
  const events: TurnRecord["events"] = []
  const running = new Set<string>()
  let text = ""
  let lastProgress = start
  let end: TurnEnd | undefined
  let pending = step(iterator)

  while (!end) {
    const now = performance.now()
    const ceiling = start + limits.ceilingMs - now
    const idle = running.size > 0 ? Infinity : lastProgress + limits.idleMs - now
    const outcome = await firstOf(pending, Math.min(ceiling, idle), idle <= ceiling ? "silent" : "ceiling", options.cancel)

    if ("stop" in outcome) {
      const afterMs = elapsed()
      controller.abort()
      const settled = await settle(session, pending, iterator, limits.settleMs)
      end = outcome.stop === "cancelled" ? { kind: "cancelled", settled } : { kind: outcome.stop, afterMs, settled }
    } else if ("error" in outcome) {
      end = { kind: "failed", failure: "infrastructure", message: String(outcome.error) }
    } else if (outcome.next.done) {
      end = { kind: "failed", failure: "protocol", message: "the event stream ended without a terminal event" }
    } else {
      const event = outcome.next.value
      lastProgress = performance.now()
      events.push({ ...event, at: elapsed() })
      if (event.type === "text") text = event.text
      if (event.type === "tool") {
        if (event.status === "started") running.add(event.id)
        else running.delete(event.id)
      }
      if (event.type === "completed") end = { kind: "completed" }
      else if (event.type === "failed") end = { kind: "failed", failure: event.kind, message: event.message }
      else pending = step(iterator)
    }
  }
  if (end.kind === "completed" || end.kind === "failed") await within(Promise.resolve(iterator.return?.()), limits.settleMs)
  return { prompt, startedAt: Math.round(start - options.caseStart), durationMs: elapsed(), firstEventMs: events[0]?.at ?? null, events, text, end }
}

function step(iterator: AsyncIterator<AgentEvent>): Promise<Step> {
  return iterator.next().then((next) => ({ next }), (error: unknown) => ({ error }))
}

async function firstOf(pending: Promise<Step>, waitMs: number, stop: "silent" | "ceiling", cancel?: AbortSignal): Promise<Step> {
  if (cancel?.aborted) return { stop: "cancelled" }
  let timer: NodeJS.Timeout | undefined
  let onCancel = () => {}
  try {
    return await Promise.race([
      pending,
      new Promise<Step>((resolve) => {
        timer = setTimeout(() => resolve({ stop }), Math.max(0, waitMs))
      }),
      new Promise<Step>((resolve) => {
        onCancel = () => resolve({ stop: "cancelled" })
        cancel?.addEventListener("abort", onCancel, { once: true })
      }),
    ])
  } finally {
    clearTimeout(timer)
    cancel?.removeEventListener("abort", onCancel)
  }
}

/** Only the end of the stream settles a turn: an interruption that fails or hangs proves nothing. */
async function settle(session: AgentSession, pending: Promise<Step>, iterator: AsyncIterator<AgentEvent>, limitMs: number): Promise<boolean> {
  const drained = (async () => {
    void session.interrupt().catch(() => {})
    let current = await pending
    while ("next" in current && !current.next.done) {
      const { type } = current.next.value
      if (type === "completed" || type === "failed") return
      current = await step(iterator)
    }
  })()
  return within(drained, limitMs)
}

/** Whether the promise settled in time; a rejection counts as settled. */
export async function within(promise: Promise<unknown>, limitMs: number): Promise<boolean> {
  const timer = new AbortController()
  try {
    return await Promise.race([
      promise.then(() => true, () => true),
      delay(limitMs, false, { signal: timer.signal }),
    ])
  } finally {
    timer.abort()
  }
}
