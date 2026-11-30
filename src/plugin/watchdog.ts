/**
 * Watches a child session while its turn runs, and stops it when it stops making progress.
 *
 * A turn is over for the engine only when it answers the report; until then the engine waits with no
 * bound of its own. Two clocks bound that wait: silence - nothing new in the session and no tool
 * running - and a coarse ceiling on the whole turn. A running tool is work, not silence: a full test
 * suite or a command that prints nothing for ten minutes is never mistaken for a stall.
 */

export type Stall = { why: "idle"; silentFor: number } | { why: "ceiling"; after: number }

/** What the watchdog needs of a session: its messages, and nothing else. */
export interface ProgressSession {
  context(input: { sessionID: string }): Promise<ReadonlyArray<unknown>>
}

export interface WatchdogOptions {
  sessionID: string
  session: ProgressSession
  /** Silence tolerated before the turn is declared stalled. */
  idle: number
  /** Total time a turn may run, even while it works: the guard against an agent busy doing nothing. */
  ceiling: number
  onStall: (stall: Stall) => void
  /** Told once a silence reaches half of `idle`, so the human sees a stall coming; again after new progress. */
  onQuiet?: (silentFor: number) => void
  /** The clock, for tests. */
  now?: () => number
  /** How often the session is looked at. A third of the idle window, at most a minute. */
  interval?: number
}

const POLL_MAX = 60_000

export class Watchdog {
  private readonly sessionID: string
  private readonly session: ProgressSession
  private readonly idle: number
  private readonly ceiling: number
  private readonly onStall: (stall: Stall) => void
  private readonly onQuiet: ((silentFor: number) => void) | undefined
  private warned = false
  private readonly now: () => number
  private readonly interval: number
  private startedAt = 0
  private lastProgress = 0
  private key: string | undefined
  private timer: NodeJS.Timeout | undefined
  private done = false

  constructor(options: WatchdogOptions) {
    this.sessionID = options.sessionID
    this.session = options.session
    this.idle = options.idle
    this.ceiling = options.ceiling
    this.onStall = options.onStall
    this.onQuiet = options.onQuiet
    this.now = options.now ?? Date.now
    this.interval = options.interval ?? Math.max(1_000, Math.min(POLL_MAX, Math.floor(this.idle / 3)))
  }

  start(): void {
    this.startedAt = this.now()
    this.lastProgress = this.startedAt
    this.timer = setInterval(() => void this.tick(), this.interval)
    this.timer.unref?.()
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer)
    this.timer = undefined
  }

  /** One look at the session. Called by the interval; a test calls it directly. */
  async tick(): Promise<void> {
    if (this.done) return
    const now = this.now()
    if (now - this.startedAt >= this.ceiling) return this.stall({ why: "ceiling", after: now - this.startedAt })
    let progress: Progress
    try {
      progress = progressOf(await this.session.context({ sessionID: this.sessionID }))
    } catch {
      // A session that cannot be read is not a stalled turn: the wait, the stop or the next tick will say.
      return
    }
    if (this.done) return
    // A running tool owns the wait: it has its own timeout, and its silence is not inactivity.
    if (progress.tool) {
      this.lastProgress = now
      this.warned = false
      return
    }
    if (progress.key !== this.key) {
      this.key = progress.key
      this.lastProgress = now
      this.warned = false
      return
    }
    if (now - this.lastProgress >= this.idle) return this.stall({ why: "idle", silentFor: now - this.lastProgress })
    if (!this.warned && now - this.lastProgress >= this.idle / 2) {
      this.warned = true
      this.onQuiet?.(now - this.lastProgress)
    }
  }

  private stall(stall: Stall): void {
    if (this.done) return
    this.done = true
    this.stop()
    this.onStall(stall)
  }
}

export interface Progress {
  /** Changes whenever the session produced something; equal keys mean silence. */
  key: string
  /** A tool is running: the session is waiting on work, not on nothing. */
  tool: boolean
}

/** The last messages are enough: a turn appends to the tail, and the open tool lives there. */
const RECENT = 5

export function progressOf(messages: ReadonlyArray<unknown>): Progress {
  const recent = messages.slice(-RECENT) as Array<{
    id?: unknown
    time?: { streamed?: unknown }
    content?: Array<{ type?: string; id?: unknown; text?: string; state?: { status?: string } }>
  }>
  const last = recent.at(-1)
  let tool = false
  const tools: string[] = []
  for (const message of recent) {
    if (!Array.isArray(message.content)) continue
    for (const part of message.content) {
      if (part.type !== "tool") continue
      tools.push(`${progressValue(part.id)}:${part.state?.status ?? "?"}`)
      if (part.state?.status === "running" || part.state?.status === "streaming") tool = true
    }
  }
  const content = Array.isArray(last?.content)
    ? last.content.map((part) => (part.type === "text" ? `t${part.text?.length ?? 0}` : part.type ?? "?")).join(",")
    : ""
  return {
    key: `${messages.length}/${progressValue(last?.id)}/${progressValue(last?.time?.streamed)}/${content}/${tools.join(",")}`,
    tool,
  }
}

function progressValue(value: unknown): string {
  if (value === undefined || value === null) return ""
  if (typeof value === "string" || typeof value === "number" || typeof value === "boolean" || typeof value === "bigint") return String(value)
  if (typeof value !== "object") return ""
  try {
    return JSON.stringify(value) ?? ""
  } catch {
    return ""
  }
}
