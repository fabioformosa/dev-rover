import type { Plugin } from "@opencode/plugin"
import { formatModelRef } from "../config/index.ts"
import { STOPPED_BY_HUMAN } from "../engine/engine.ts"
import type { RunEvent, Step } from "../engine/types.ts"
import { BACKGROUND_NOTICE_KEY, COMMAND_REPORT_KEY } from "./prompts.ts"

type Context = Pick<Plugin.Context, "session">

/** Command replies and background notices to the main session. */
export class Notifier {
  private ctx: Context
  private sessionID: string
  /** Messages go out one at a time, in the order of the events. */
  private queue: Promise<void> = Promise.resolve()
  private labels = new Map<string, string>()

  constructor(ctx: Context, sessionID: string) {
    this.ctx = ctx
    this.sessionID = sessionID
  }

  /** Background notices never wake the model. Desktop can render their description from the inbox. */
  say(text: string): Promise<void> {
    this.queue = this.queue.then(async () => {
      try {
        await this.ctx.session.synthetic({
          sessionID: this.sessionID, text, description: text, resume: false,
          metadata: { [BACKGROUND_NOTICE_KEY]: true },
        })
      } catch (error) {
        console.error(`[dev-rover] could not post to session ${this.sessionID}: ${String(error)}`)
      }
    })
    return this.queue
  }

  /**
   * An outcome the human has to read now, such as a run that did not start or stopped. It takes the
   * chat reply path: a synthetic notice stays in the inbox, and Desktop folds it into a collapsed
   * updates row instead of showing it in the transcript.
   */
  async tell(invocation: string, report: string): Promise<void> {
    try {
      await this.ctx.session.prompt({
        sessionID: this.sessionID,
        text: invocation,
        metadata: { [COMMAND_REPORT_KEY]: { report, summarize: false } },
      })
    } catch (error) {
      console.error(`[dev-rover] could not answer in session ${this.sessionID}: ${String(error)}`)
      await this.say(report)
    }
  }

  /** Record the slash command and render the report as an assistant message, without tools. */
  async reply(invocation: string, report: string, options: {
    title: string; summarize: boolean; delivery?: "steer" | "queue"; ensureVisible?: boolean; signal?: AbortSignal
  }): Promise<void> {
    if (options.signal?.aborted) return
    try {
      // Give new sessions a title without a second model call.
      if (!(await this.ctx.session.get({ sessionID: this.sessionID })).title) await this.title(options.title)
      const prompt = await this.ctx.session.prompt({
        sessionID: this.sessionID,
        text: invocation,
        metadata: { [COMMAND_REPORT_KEY]: { report, summarize: options.summarize } },
        ...(options.delivery ? { delivery: options.delivery } : {}),
      }, options.signal ? { signal: options.signal } : undefined)
      if (options.ensureVisible) {
        const timeout = AbortSignal.timeout(15_000)
        const signal = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout
        await this.ctx.session.wait({ sessionID: this.sessionID }, { signal })
        if (options.signal?.aborted) return
        const messages = await this.ctx.session.context({ sessionID: this.sessionID })
        const at = messages.findIndex((message) => message.id === prompt.id)
        let rendered = false
        if (at !== -1) for (const message of messages.slice(at + 1)) {
          if (message.type === "user") break
          if (message.type !== "assistant" || message.error) continue
          if (message.content.some((part) => part.type === "text" && part.text.trim())) {
            rendered = true
            break
          }
        }
        if (!rendered) await this.say(`${invocation}\n\n${report}`)
      }
    } catch {
      // A failed admission or model turn must not hide the result or rerun the command.
      if (!options.signal?.aborted) await this.say(`${invocation}\n\n${report}`)
    }
  }

  /** The run's events, one milestone line each, and the live state in the session title. Fire-and-forget: the run never waits. */
  observer(taskId: string, options: { title?: boolean } = {}): (event: RunEvent) => void {
    return (event) => {
      const text = describeEvent(taskId, event)
      if (text) void this.say(text)
      if (options.title === false) return
      const beacon = beaconOf(event)
      if (beacon) void this.beacon(taskId, beacon.state, beacon.detail)
    }
  }

  /** The work item's title, shortened: it stays in the beacon of every later state. */
  label(taskId: string, title: string) {
    const label = beaconLabel(title)
    if (label) this.labels.set(taskId, label)
  }

  /** The session title as a beacon: from the session list, whether the run works, waits for the human, or is over. */
  beacon(taskId: string, state: BeaconState, detail?: string): Promise<void> {
    return this.title(beaconTitle(state, taskId, this.labels.get(taskId), detail))
  }

  /** The title is visible at once in every client, and changing it costs nothing. */
  async title(title: string): Promise<void> {
    try {
      await this.ctx.session.update({ sessionID: this.sessionID, title })
    } catch (error) {
      console.error(`[dev-rover] could not set the title of session ${this.sessionID}: ${String(error)}`)
    }
  }
}

/**
 * The notifier of a run that lives in a tool call. Chat notices would only reach the session after the
 * call, all at once: progress goes to the tool's card instead, which updates while the run works.
 */
export class ToolNotifier extends Notifier {
  readonly lines: string[] = []
  private progress: (update: Record<string, unknown>) => Promise<void>
  private pending: Promise<void> = Promise.resolve()

  constructor(ctx: Context, sessionID: string, progress: (update: Record<string, unknown>) => Promise<void>) {
    super(ctx, sessionID)
    this.progress = progress
  }

  override say(text: string): Promise<void> {
    const stamp = new Date().toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })
    this.lines.push(text.includes("\n") ? text : `${stamp} ${text.trim()}`)
    const output = this.lines.slice(-MAX_CARD_LINES).join("\n")
    const title = text.split("\n")[0]!.replace(/\*\*/g, "").trim()
    this.pending = this.pending.then(() => this.progress({ title, output, status: "running" }).catch(() => {}))
    return this.pending
  }

  override tell(_invocation: string, report: string): Promise<void> {
    return this.say(report)
  }
}

/** The card keeps the recent lines: the full log stays in the tool result's metadata. */
const MAX_CARD_LINES = 60

/**
 * Four states and one red. ⚙️ the run works; 🟥 it waits for the human (an approval, a decision,
 * an action outside dev-rover, a red main); ⏸️ the human stopped it and nothing waits; ✅ done.
 * What exactly the run waits for is in the detail and in the chat, not in more icons.
 */
export type BeaconState = "running" | "waiting" | "paused" | "done"

const BEACON_ICON: Record<BeaconState, string> = { running: "⚙️", waiting: "🟥", paused: "⏸️", done: "✅" }

export function beaconTitle(state: BeaconState, id: string, label?: string, detail?: string): string {
  const shown = state === "running" || state === "waiting" ? detail : undefined
  return [`${BEACON_ICON[state]} ${id}`, shown, label].filter(Boolean).join(" · ")
}

/** At most six words and about fifty characters of the work item's title. */
export function beaconLabel(title: string): string {
  const words = title.trim().split(/\s+/).filter(Boolean)
  const short = words.slice(0, 6).join(" ")
  const label = short.length > 50 ? `${short.slice(0, 49).trimEnd()}…` : short
  return words.length > 6 && !label.endsWith("…") ? `${label}…` : label
}

/** What a gate waits for, as the beacon says it. */
export function gateDetail(action: string): string {
  return action === "run" ? "launch confirmation" : `${action} approval`
}

function beaconOf(event: RunEvent): { state: BeaconState; detail?: string } | undefined {
  if (event.type === "step") {
    const label = STEP_LABEL[event.step]
    if (!label) return undefined
    const detail = `${event.leg > 1 ? `leg ${event.leg} · ` : ""}${label}${event.step === "dev" || event.step === "review" ? ` #${event.turn}` : ""}`
    // A pull request merged by hand waits for the human, like a gate.
    return { state: event.step === "pullRequest" ? "waiting" : "running", detail }
  }
  if (event.type === "gate") return event.approved ? { state: "running", detail: `${event.action} approved` } : undefined
  if (event.type === "resumed") return { state: "running", detail: `resuming at ${event.step}` }
  if (event.type === "stopped") {
    if (event.reason === STOPPED_BY_HUMAN) return { state: "paused" }
    return { state: "waiting", detail: event.mainRed ? "MAIN IS RED" : "stopped" }
  }
  if (event.type === "done") return { state: "done" }
  return undefined
}

const STEP_LABEL: Partial<Record<Step, string>> = {
  setup: "setting up",
  dev: "development",
  checks: "checks",
  review: "review",
  merge: "merge",
  pullRequest: "pull request to merge",
  push: "push",
  ci: "waiting for the CI",
  release: "release",
  close: "closing",
}

export function describeEvent(taskId: string, event: RunEvent): string | undefined {
  switch (event.type) {
    case "step": {
      const label = STEP_LABEL[event.step]
      if (!label) return undefined
      const turn = event.step === "dev" || event.step === "review" ? `, ${event.phase === "post-merge" ? "fix" : "turn"} ${event.turn}` : ""
      return `▸ ${taskId} · ${label}${turn}`
    }
    case "worker":
      return `  ${event.role} → ${event.status}${event.model === "inherit" ? "" : ` (${event.model.providerID}/${event.model.id}${event.model.variant ? `#${event.model.variant}` : ""})`}`
    case "routed":
      return `  model for ${event.role}: ${formatModelRef(event.model)} (${event.layer}) — ${event.reason}${event.session ? ` · router session ${event.session}` : ""}`
    case "checks": {
      const where = event.repo === "." ? "" : ` in ${event.repo}`
      return `  checks${where}: ${event.results.map((r) => `${r.id} ${r.ok ? (r.reused ? "✓ (unchanged, not run again)" : "✓") : r.blocking ? "✗" : "✗ (not blocking)"}`).join(" · ") || "none configured"}`
    }
    case "gate":
      return `  ${event.action} gate: ${event.approved ? "approved" : "not approved"}`
    case "merge":
      return `  merge${event.repo === "." ? "" : ` of ${event.repo}`}: ${event.result.kind}${"sha" in event.result ? ` ${event.result.sha.slice(0, 10)}` : ` in ${event.result.files.join(", ")}`}`
    case "push":
      return `  push${event.repo === "." ? "" : ` of ${event.repo}`}: ${event.ok ? `${event.sha.slice(0, 10)} pushed` : "refused"}`
    case "ci":
      return `  CI${event.repo === "." ? "" : ` of ${event.repo}`}: ${event.result.result}${event.result.url ? ` ${event.result.url}` : ""}`
    case "release":
      return `  release of ${event.repo}: ${event.publication.status} — ${event.publication.summary}`
    case "comment":
      return event.url ? `  tracker: ${event.marker} ${event.url}` : `  tracker: ${event.marker}`
    case "board":
      return event.text
    case "warning":
      return `  ⚠ ${event.message}`
    case "stopped":
      return `■ ${taskId} stopped${event.mainRed ? " — MAIN IS RED" : ""}: ${event.reason}${event.action ? `\n\nNext: ${event.action}` : ""}\n\nResume with \`/dev-rover resume ${taskId}\`.`
    case "done":
      return `✓ ${taskId} is done.`
    case "resumed":
      return `▸ ${taskId} resumed from the ${event.from === "local" ? "local copy" : "tracker"} at ${event.step}`
    default:
      return undefined
  }
}
