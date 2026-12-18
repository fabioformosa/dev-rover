import type { Plugin } from "@opencode/plugin"
import type { Command } from "../command/parse.ts"
import { formatDuration, formatModelRef } from "../config/index.ts"
import { describeTally } from "../engine/findings.ts"
import { STOPPED_BY_HUMAN } from "../engine/engine.ts"
import { DEFAULT_REPO, type CheckResult, type RunEvent, type Step } from "../engine/types.ts"
import { commandTitle, formatBlock, formatLine, liveBlock, MONO, normalizeText, STATE } from "./format.ts"
import { BACKGROUND_NOTICE_KEY, COMMAND_REPORT_KEY, DISPLAY_NOTICE_KEY } from "./prompts.ts"
import type { RunLogPort } from "./run-log.ts"
import type { WorkerNotice } from "./worker.ts"

type Context = Pick<Plugin.Context, "session">

/** The adapter names a run's tracker and CI lines carry as their title. */
export interface EventAdapters {
  tracker: string
  ci: string
}

const DEFAULT_ADAPTERS: EventAdapters = { tracker: "tracker", ci: "ci" }

/** Command replies and background notices to the main session. */
export class Notifier {
  private readonly ctx: Context
  private readonly sessionID: string
  /** Messages go out one at a time, in the order of the events. */
  private queue: Promise<void> = Promise.resolve()
  private readonly labels = new Map<string, string>()
  /** The activity title the acknowledgement of a command owns: the final reply may replace it. */
  private ackTitle: string | undefined

  constructor(ctx: Context, sessionID: string) {
    this.ctx = ctx
    this.sessionID = sessionID
  }

  /** The first line of a command, its later steps and its silence watchdog. */
  acknowledge(invocation: string, activity: string, options: AckOptions = {}): Acknowledgement {
    return new Acknowledgement(this, invocation, activity, options)
  }

  /** The acknowledgement of the command put this title in place, so a reply may replace it. */
  claimTitle(title: string): void {
    this.ackTitle = title
  }

  /** The command's reply is in: its title belongs to the reply again. */
  releaseTitle(): void {
    this.ackTitle = undefined
  }

  /**
   * A text answer that just landed is still closing its turn. Waiting for that turn keeps a notice
   * out of it: a notice promoted into a running turn is answered by the model with every tool
   * offered, instead of being read by the human. A run whose tool call is pending has no such turn
   * to wait for, and its card takes precedence over the notices around it.
   */
  async settle(): Promise<void> {
    try {
      const messages = await this.ctx.session.context({ sessionID: this.sessionID })
      const last = messages.at(-1)
      if (last?.type !== "assistant" || last.content.some((part) => part.type === "tool")) return
      await this.ctx.session.wait({ sessionID: this.sessionID }, { signal: AbortSignal.timeout(SETTLE) })
    } catch {
      // A session that cannot be read or waited for is not a reason to withhold the line.
    }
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

  /** Keep the notice in the client display field, not the text replayed to models. */
  async display(description: string): Promise<void> {
    await this.ctx.session.synthetic({
      sessionID: this.sessionID, text: "", description, resume: false,
      metadata: { [DISPLAY_NOTICE_KEY]: true },
    })
  }

  /** Waits for the session lines this notifier queued: a run's stage lines before its closing card. */
  async flush(timeoutMs = 5_000): Promise<void> {
    // A server that stops answering must not hold the closing card: the lines are a courtesy.
    await Promise.race([
      this.queue,
      new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, timeoutMs)
        timer.unref?.()
      }),
    ])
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
    title: string; summarize: boolean; chatLanguage?: string; delivery?: "steer" | "queue"; ensureVisible?: boolean; signal?: AbortSignal
  }): Promise<void> {
    if (options.signal?.aborted) return
    try {
      // Give new sessions a title without a second model call. A title the command's acknowledgement
      // put there is not the human's: the reply replaces it with the outcome.
      const current = (await this.ctx.session.get({ sessionID: this.sessionID })).title
      if (!current || current === this.ackTitle) await this.title(options.title)
      const prompt = await this.ctx.session.prompt({
        sessionID: this.sessionID,
        text: invocation,
        metadata: {
          [COMMAND_REPORT_KEY]: {
            report,
            summarize: options.summarize,
            ...(options.chatLanguage !== undefined ? { chatLanguage: options.chatLanguage } : {}),
          },
        },
        ...(options.delivery ? { delivery: options.delivery } : {}),
      }, options.signal ? { signal: options.signal } : undefined)
      if (options.ensureVisible) {
        const timeout = AbortSignal.timeout(15_000)
        const signal = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout
        await this.ctx.session.wait({ sessionID: this.sessionID }, { signal })
        if (options.signal?.aborted) return
        const messages = await this.ctx.session.context({ sessionID: this.sessionID })
        const at = messages.findIndex((message) => message.id === prompt.id)
        const rendered = () => {
          if (at === -1) return false
          for (const message of messages.slice(at + 1)) {
            if (message.type === "user") break
            if (message.type !== "assistant" || message.error) continue
            if (message.content.some((part) => part.type === "text" && part.text.trim())) return true
          }
          return false
        }
        if (!rendered()) await this.say(`${invocation}\n\n${report}`)
      }
    } catch {
      // A failed admission or model turn must not hide the result or rerun the command.
      if (!options.signal?.aborted) await this.say(`${invocation}\n\n${report}`)
    }
  }

  /** The run's events, one milestone line each, and the live state in the session title. Fire-and-forget: the run never waits. */
  observer(taskId: string, options: { title?: boolean; adapters?: EventAdapters } = {}): (event: RunEvent) => void {
    const adapters = options.adapters ?? DEFAULT_ADAPTERS
    return (event) => {
      this.track(taskId, event, adapters)
      const text = describeEvent(taskId, event, adapters)
      if (text) this.stage(text)
      if (options.title === false) return
      const beacon = beaconOf(event)
      if (beacon) void this.beacon(taskId, beacon.state, beacon.detail)
    }
  }

  /**
   * A stage line of a run. The base notifier — which has no card — posts it to the session; a live
   * card keeps it in its log instead and the session gets no run line at all.
   */
  stage(text: string): void {
    void this.say(text)
  }

  /** What the run is doing now, from its events: only a live card shows it. */
  protected track(_taskId: string, _event: RunEvent, _adapters: EventAdapters): void {
    // The base notifier has no live card to update.
  }

  /** The fixed block a live card opens with: the work item and the run's parameters. */
  header(_text: string): void {
    // The base notifier has no live card to update.
  }

  /**
   * Lines of a previous turn, put in the card of a resumed run: the card is ephemeral, so without
   * them a resume opens empty and the human cannot see where the run stopped.
   */
  seed(_lines: string[]): void {
    // The base notifier has no live card to update.
  }

  /** Something the run is doing now (`what`), or done with it (undefined). Only a live card shows it. */
  activity(_key: string, _what: string | undefined): void {
    // The base notifier has no live card to update.
  }

  /** Stops whatever the notifier keeps running for a live card. */
  dispose(): void {
    // The base notifier has no live card resources to release.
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
  private readonly progress: (update: Record<string, unknown>) => Promise<void>
  private pending: Promise<void> = Promise.resolve()
  private head = ""
  /** The durable copy of `lines`: the card is an ephemeral event, this file is not. */
  private readonly log: RunLogPort | undefined
  /** What the run does now, by key, with when it started: the card's live block. */
  private readonly doing = new Map<string, { taskId: string; what: string; since: number }>()
  private lastLine: number
  private heartbeat: ReturnType<typeof setInterval> | undefined
  private readonly now: () => number
  private readonly quiet: number
  private readonly observe?: (taskId: string, event: RunEvent) => void
  /** Takes the run's resolved substitutions out of the session line; the card keeps the raw text. */
  private readonly redact: (text: string) => string

  constructor(ctx: Context, sessionID: string, progress: (update: Record<string, unknown>) => Promise<void>, options: CardOptions = {}) {
    super(ctx, sessionID)
    this.progress = progress
    this.observe = options.observe
    this.log = options.log
    this.now = options.now ?? Date.now
    this.quiet = options.quiet ?? QUIET_LINE
    this.redact = options.redact ?? ((text) => text)
    this.lastLine = this.now()
    if (options.tick !== 0) {
      this.heartbeat = setInterval(() => this.beat(), options.tick ?? TICK)
      this.heartbeat.unref?.()
    }
  }

  override say(text: string): Promise<void> {
    const stamp = new Date(this.now()).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })
    this.lines.push(text.includes("\n") ? text : `${stamp} ${text.trim()}`)
    this.lastLine = this.now()
    this.log?.write(this.lines.at(-1)!)
    return this.render(text.split("\n")[0]!)
  }

  /** A stage line stays on the card and in its log, and reaches the session after the run: the same line each. */
  override stage(text: string): void {
    void super.say(this.redact(text))
    void this.say(text)
  }

  override tell(_invocation: string, report: string): Promise<void> {
    return this.say(report)
  }

  override header(text: string): void {
    // The path belongs in the header: it is the only way to read the run while the card cannot be.
    this.head = this.log ? `${text.trim()}\n\nLog: \`${this.log.path}\`` : text.trim()
    void this.render()
  }

  override seed(lines: string[]): void {
    if (lines.length === 0) return
    this.lines.push(`… the previous turn, from \`${this.log?.path ?? "its log"}\``, ...lines)
    this.lastLine = this.now()
    void this.render()
  }

  override activity(key: string, what: string | undefined): void {
    this.set(key, what, false)
    void this.render()
  }

  /** The live block, from the run's events: what starts sets a line, what ends clears it. */
  protected override track(taskId: string, event: RunEvent, adapters: EventAdapters): void {
    this.observe?.(taskId, event)
    if (isCiEvent(event) && adapters.ci === "none") return
    this.trackLive(taskId, event)
  }

  private trackLive(taskId: string, event: RunEvent): void {
    const where = (repo: string) => (repo === DEFAULT_REPO ? "" : ` in ${repo}`)
    switch (event.type) {
      case "step": {
        const label = STEP_LABEL[event.step]
        if (label) this.set(taskId, `${taskId} · ${label}${turnOf(event)}`, false, taskId)
        break
      }
      case "checks-run":
        if (event.commands.length > 0) this.set(`${taskId}/checks/${event.repo}`, `running checks${where(event.repo)}: ${event.commands.join(" · ")}`, false)
        break
      case "checks":
        this.set(`${taskId}/checks/${event.repo}`, undefined, false)
        break
      case "ci-wait":
        this.set(`${taskId}/ci/${event.repo}`, `CI of ${event.branch}${where(event.repo)}: waiting for the pipeline to start`, false)
        break
      case "ci-run": {
        const url = event.run.url ? ` — ${event.run.url}` : ""
        this.set(`${taskId}/ci/${event.repo}`, `CI ${event.run.name ?? "pipeline"} of ${event.branch}${where(event.repo)}: running${url}`, true)
        break
      }
      case "ci":
        this.set(`${taskId}/ci/${event.repo}`, undefined, false)
        break
      case "worker":
        if (event.name) this.set(`${taskId}/w/${event.name}`, undefined, false)
        break
      case "stopped":
      case "done":
        for (const key of this.doing.keys()) if (key === taskId || key.startsWith(`${taskId}/`)) this.doing.delete(key)
        break
    }
  }

  /** Every tick: the elapsed times move on; after a long silence, the card says the run still works. */
  beat(): void {
    const latest = [...this.doing.values()].at(-1)
    if (latest && this.now() - this.lastLine >= this.quiet) {
      const still = formatLine(MONO.ellipsis, `run ${latest.taskId}`, `${latest.what} still going (${elapsed(this.now() - latest.since)})`)
      // A run posts no chat line: the card keeps the news, its log keeps the durable copy.
      void this.say(still)
      return
    }
    void this.render()
  }

  override dispose(): void {
    if (this.heartbeat) clearInterval(this.heartbeat)
    this.heartbeat = undefined
  }

  private set(key: string, what: string | undefined, keepSince: boolean, taskId = key.split("/")[0]!) {
    if (what === undefined) {
      this.doing.delete(key)
      return
    }
    const current = this.doing.get(key)
    if (current?.what === what) return
    // The block lists what runs in the order it started: an update keeps its place.
    if (current && keepSince) current.what = what
    else {
      this.doing.delete(key)
      this.doing.set(key, { taskId, what, since: this.now() })
    }
  }

  private render(line?: string): Promise<void> {
    const now = this.now()
    const live = [...this.doing.values()].map(({ what, since }) => liveBlock(what, elapsed(now - since)))
    const output = [this.head, live.join("\n"), this.lines.slice(-MAX_CARD_LINES).join("\n")].filter(Boolean).join("\n\n")
    const latest = [...this.doing.values()].at(-1)
    // A collapsed card shows only its title: before the first line, the work item of the header.
    const title = latest ? `${latest.what} · ${elapsed(now - latest.since)}` : (line ?? this.lines.at(-1) ?? this.head.split("\n")[0] ?? "").replaceAll("**", "").trim()
    this.pending = this.pending.then(() => this.progress({ title, output, status: "running" }).catch((error: unknown) => {
      // Swallowing this hid the reason a card stayed empty; the run goes on, the failure is named.
      console.error(`[dev-rover] the card could not be updated: ${String(error)}`)
    }))
    return this.pending
  }
}

export interface CardOptions {
  /** Also expose the card's engine events to the compact terminal status. */
  observe?: (taskId: string, event: RunEvent) => void
  /** The clock, for tests. */
  now?: () => number
  /** How often the card refreshes its elapsed times; 0: never by itself (tests call beat()). */
  tick?: number
  /** Silence after which the card writes that the run still works. */
  quiet?: number
  /** The durable copy of the card's lines: see RunLog. */
  log?: RunLogPort
  /** Takes the run's resolved substitutions out of a session line; the card keeps the raw text. */
  redact?: (text: string) => string
}

export interface AckOptions {
  /** The clock, for tests. */
  now?: () => number
  /** How often the watchdog looks at the silence; 0: never by itself (tests call beat()). */
  tick?: number
  /** Silence after which one line says the command still works. */
  quiet?: number
  /** The title the session had before the command: put back when the command is over. */
  previousTitle?: string
}

/**
 * One line per command at dispatch, one before each step it starts, and a line after ten silent
 * minutes: the chat says at once that the command arrived and what it is doing. The same activity
 * stays in the session title, which every client updates at once. The reply ends it: no line follows.
 */
export class Acknowledgement {
  private readonly notifier: Notifier
  private readonly invocation: string
  private readonly command: string
  private activity: string
  private readonly now: () => number
  private readonly quiet: number
  private readonly previousTitle: string | undefined
  private since: number
  private lastLine: number
  private finished = false
  private first: Promise<void> | undefined
  /** Lines go out one at a time, so a late beat can never overtake a step line. */
  private queue: Promise<void> = Promise.resolve()
  private readonly timer: ReturnType<typeof setInterval> | undefined

  constructor(notifier: Notifier, invocation: string, activity: string, options: AckOptions = {}) {
    this.notifier = notifier
    this.invocation = invocation
    this.command = commandTitle(invocation)
    this.activity = activity
    this.now = options.now ?? Date.now
    this.quiet = options.quiet ?? QUIET_LINE
    this.previousTitle = options.previousTitle
    this.since = this.now()
    this.lastLine = this.since
    if (options.tick !== 0) {
      this.timer = setInterval(() => this.beat(), options.tick ?? TICK)
      this.timer.unref?.()
    }
  }

  /** The first line of the command; await it before the step it announces, so a turn never starts without it. */
  ready(): Promise<void> {
    this.first ??= this.announce(formatLine(STATE.running, this.command, this.activity))
    return this.first
  }

  /** A line before the step starts; the title follows the activity. Await it before starting the step whose turn must see only its own prompt. */
  async step(activity: string): Promise<void> {
    if (this.finished) return
    await this.ready()
    this.activity = activity
    this.since = this.now()
    this.lastLine = this.since
    return this.announce(formatLine(STATE.running, this.command, activity))
  }

  /** After a long silence, one line says the command still works; ten more minutes pass before another. */
  beat(): void {
    if (this.finished) return
    const now = this.now()
    if (now - this.lastLine < this.quiet) return
    this.lastLine = now
    this.post(formatLine(MONO.ellipsis, this.command, `${this.activity} still going (${elapsed(now - this.since)})`))
  }

  /** The reply is in, or the command failed: nothing more is posted. */
  done(): void {
    if (this.finished) return
    this.finished = true
    if (this.timer) clearInterval(this.timer)
    this.notifier.releaseTitle()
    if (this.previousTitle) void this.notifier.title(this.previousTitle)
  }

  private post(text: string): void {
    void this.announce(text)
  }

  private announce(text: string): Promise<void> {
    if (this.finished) return Promise.resolve()
    const title = `${this.invocation} · ${this.activity}`
    this.notifier.claimTitle(title)
    // The title is immediate in every client; the line waits only for a turn that is already closing.
    void this.notifier.title(title)
    this.queue = this.queue.then(async () => {
      // The reply may land while this line waits for a closing turn: nothing is posted after it.
      if (this.finished) return
      await this.notifier.settle()
      if (this.finished) return
      await this.notifier.say(text)
    })
    return this.queue
  }
}

/** The card keeps the recent lines: the full log stays in the tool result's metadata. */
const MAX_CARD_LINES = 40
const TICK = 30_000
const QUIET_LINE = 10 * 60_000
/** How long a line waits for the turn a text answer just closed: enough to let it go idle, never a run. */
const SETTLE = 5_000

/** "<1 min", "12 min", "1 h 05 min". */
export function elapsed(ms: number): string {
  const minutes = Math.floor(ms / 60_000)
  if (minutes < 1) return "<1 min"
  if (minutes < 60) return `${minutes} min`
  return `${Math.floor(minutes / 60)} h ${String(minutes % 60).padStart(2, "0")} min`
}

/** One line of text: a stage line's parts, with its blank lines and breaks taken out. */
export function oneLine(text: string): string {
  return text.split("\n").map((part) => part.trim()).filter(Boolean).join(" · ")
}

/** What every command says it is doing on the first line, and in the session title while it works. */
export function firstActivity(command: Command): string {
  switch (command.kind) {
    case "capture": return command.description ? "recording the work item" : "preparing the capture"
    case "explore": return "starting the exploration"
    case "plan": return "starting the plan"
    case "directions": return "reading directions"
    case "run": return "preparing the run"
    case "resume": return "resuming the run"
    case "status": return "reading the run status"
    case "stop": return "stopping the run"
    case "pr": return "reading the pull request"
    case "setup": return "opening the setup wizard"
    case "setup-answer": return "sending the answer"
    case "init": return "preparing the starter configuration"
    case "doctor": return "starting the check"
    case "config": return "reading the configuration"
    case "bot": return "reading the installed package"
    case "help": return "showing help"
  }
}

function turnOf(event: Extract<RunEvent, { type: "step" }>): string {
  if (event.step !== "dev" && event.step !== "review") return ""
  const of = event.max && event.step === "dev" ? ` of ${event.max}` : ""
  return `, ${event.phase === "post-merge" ? "fix" : "turn"} ${event.turn}${of}`
}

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

/**
 * The card's lines for what happens inside the worker turns of a run. `prefix` names the work item
 * when several run together (a container).
 */
export function workerNotices(notifier: Notifier, taskId: string, prefix = ""): (notice: WorkerNotice) => void {
  return (notice) => {
    const key = `${taskId}/w/${notice.name}`
    const name = `${prefix}${notice.name}`
    switch (notice.type) {
      case "started": {
        const model = notice.model ? ` · ${notice.model}` : ""
        notifier.activity(key, `${name} working${model} · session ${notice.session}`)
        notifier.stage(formatLine(STATE.running, name, `worker started${model} · session ${notice.session}`))
        return
      }
      case "finished":
        notifier.activity(key, undefined)
        return
      case "nudged":
        notifier.stage(formatLine(STATE.attention, name, `worker ended without its JSON report: asked again (${notice.attempt} of ${notice.max})`))
        return
      case "quiet":
        notifier.stage(formatLine(STATE.attention, name, `worker interrupted · nothing new for ${elapsed(notice.silentFor)}; interrupted after ${elapsed(notice.idle)}`))
        return
      case "stalled":
        notifier.stage(formatLine(STATE.blocked, name, notice.stall.why === "idle"
          ? `worker interrupted · nothing new for ${elapsed(notice.stall.silentFor)}`
          : `worker interrupted · still working after ${elapsed(notice.stall.after)}`))
        return
      case "replayed": {
        const at = new Date(notice.at)
        const when = Number.isNaN(at.getTime()) ? notice.at : at.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })
        notifier.stage(formatLine(MONO.replay, `checks ${name}`, `ran ${notice.command} again on unchanged content: green of ${when}`))
        return
      }
    }
  }
}

function beaconOf(event: RunEvent): { state: BeaconState; detail?: string } | undefined {
  if (event.type === "step") {
    return stepBeacon(event)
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

function stepBeacon(event: Extract<RunEvent, { type: "step" }>): { state: BeaconState; detail?: string } | undefined {
  const label = STEP_LABEL[event.step]
  if (!label) return undefined
  const leg = event.leg > 1 ? `leg ${event.leg} · ` : ""
  const turn = event.step === "dev" || event.step === "review" ? ` #${event.turn}` : ""
  const detail = `${leg}${label}${turn}`
  // A pull request merged by hand waits for the human, like a gate.
  return { state: event.step === "pullRequest" ? "waiting" : "running", detail }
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

export function describeEvent(taskId: string, event: RunEvent, adapters: EventAdapters): string | undefined {
  const where = (repo: string) => (repo === DEFAULT_REPO ? "" : ` in ${repo}`)
  switch (event.type) {
    case "step": {
      const label = STEP_LABEL[event.step]
      if (!label) return undefined
      return formatLine(STATE.running, `run ${taskId}`, `${label}${turnOf(event)}`)
    }
    case "worker":
    case "routed":
    case "checks-run":
    case "checks":
    case "check-fix":
    case "review":
    case "rework":
    case "gate":
      return describeWorkEvent(event, adapters)
    case "workspace":
      return formatLine(MONO.worktree, `worktree${where(event.repo)}`, `${event.action}: ${event.path} · branch ${event.branch} (target ${event.target})`)
    case "cleanup":
      return formatLine(MONO.delete, `cleanup${where(event.repo)}`, `removed ${event.removed.join(", ")}`)
    case "publish":
      return formatLine(MONO.up, "publish", `${event.branch}${where(event.repo)} at ${event.sha.slice(0, 10)} — ${event.why}`)
    case "merge":
    case "push":
    case "landed":
    case "ci-wait":
    case "ci-run":
    case "ci":
      return describeDeliveryEvent(event, adapters)
    case "release":
      return formatLine(MONO.release, "release", `of ${event.repo}: ${event.publication.status} — ${event.publication.summary}`)
    case "transition":
      return formatLine(MONO.arrow, adapters.tracker, `${taskId} → ${event.state}`)
    case "comment": {
      const why = event.why ? ` — ${event.why}` : ""
      const url = event.url ? ` · ${event.url}` : ""
      return formatLine(MONO.mail, adapters.tracker, `${event.marker} comment${why}${url}`)
    }
    case "board": {
      const [header, ...rest] = event.text.split("\n")
      const fact = /^\*\*Route of .+?\*\*: (.+)$/.exec(header ?? "")?.[1] ?? header ?? ""
      const table = rest.join("\n").replace(/^\n+/, "")
      return formatBlock(MONO.flag, `route ${taskId}`, fact, table)
    }
    case "warning":
      return formatLine(STATE.attention, "warning", event.message)
    case "stopped": {
      const glyph = event.reason === STOPPED_BY_HUMAN ? STATE.paused : STATE.blocked
      const next = event.action ? `Next: ${normalizeText(event.action)}\n\n` : ""
      const body = `${next}Resume with \`/dev-rover resume ${taskId}\`.`
      return formatBlock(glyph, "stop", `${taskId} stopped${event.mainRed ? " — MAIN IS RED" : ""}: ${event.reason}`, body)
    }
    case "done":
      return formatLine(STATE.done, "done", `${taskId} is done.`)
    case "resumed":
      return formatLine(STATE.running, `run ${taskId}`, `resumed from the ${event.from === "local" ? "local copy" : "tracker"} at ${event.step}`)
    default:
      return undefined
  }
}

type WorkEvent = Extract<RunEvent, { type: "worker" | "routed" | "checks-run" | "checks" | "check-fix" | "review" | "rework" | "gate" }>

/** A rework line: with its bound when the turn has one, without it for an alignment with main. */
function reworkLine(event: Extract<RunEvent, { type: "rework" }>): string {
  if (event.max === undefined) return formatLine(MONO.rework, "rework", `${event.name}: ${event.why}`)
  return formatLine(MONO.rework, "rework", `${event.name} of ${event.max}: ${event.why}`)
}

function describeWorkEvent(event: WorkEvent, adapters: EventAdapters): string | undefined {
  const where = (repo: string) => (repo === DEFAULT_REPO ? "" : ` in ${repo}`)
  switch (event.type) {
    case "worker":
      return workerLine(event)
    case "routed": {
      const session = event.session ? ` · router session ${event.session}` : ""
      return formatLine(MONO.swap, "model router", `${event.name ?? event.role} → ${formatModelRef(event.model)} (${event.layer}) — ${event.reason}${session}`)
    }
    case "checks-run":
      return event.commands.length > 0 ? formatLine(STATE.running, "checks", `running checks${where(event.repo)}: ${event.commands.join(" · ")}`) : undefined
    case "checks":
      return checksLine(event, where)
    case "check-fix":
      return formatLine(MONO.edit, "fix", `check-fixer #${event.attempt} of ${event.max}${where(event.repo)}: fixing ${event.failing.join(", ")}`)
    case "review": {
      const action = event.actionable > 0 ? `${event.actionable} to address` : "on to the merge"
      return formatLine(MONO.diamond, "review", `${describeTally(event)} → ${action}`)
    }
    case "rework":
      return reworkLine(event)
    case "gate":
      return formatLine(event.approved ? MONO.check : MONO.cross, "gate", `${event.action} ${event.approved ? "approved" : "not approved"}`)
  }
}

function workerLine(event: Extract<WorkEvent, { type: "worker" }>): string {
  const outcome = event.review && event.status === "DONE" ? describeTally(event.review) : event.status
  const model = event.model === "inherit" ? "" : ` · ${formatModelRef(event.model)}`
  const took = event.durationMs !== undefined ? ` · ${formatDuration(event.durationMs)}` : ""
  const glyph = event.status === "DONE" ? STATE.done : STATE.blocked
  return formatLine(glyph, event.name ?? event.role, `worker ${outcome}${model}${took}`)
}

function checksLine(event: Extract<WorkEvent, { type: "checks" }>, where: (repo: string) => string): string {
  const took = event.durationMs !== undefined ? ` · ${formatDuration(event.durationMs)} total` : ""
  const glyph = event.results.every((result) => result.ok) ? MONO.check : MONO.cross
  return formatLine(glyph, `checks${where(event.repo)}`, `${event.results.map(describeCheckResult).join(" · ") || "none configured"}${took}`)
}

type DeliveryEvent = Extract<RunEvent, { type: "merge" | "push" | "landed" | "ci-wait" | "ci-run" | "ci" }>

function isCiEvent(event: RunEvent): boolean {
  return event.type === "ci-wait" || event.type === "ci-run" || event.type === "ci"
}

function repoWhere(repo: string): string {
  return repo === DEFAULT_REPO ? "" : ` in ${repo}`
}

function describeDeliveryEvent(event: DeliveryEvent, adapters: EventAdapters): string | undefined {
  if (isCiEvent(event) && adapters.ci === "none") return undefined
  switch (event.type) {
    case "merge": return mergeLine(event)
    case "push": return pushLine(event)
    case "landed": return landedLine(event)
    case "ci-wait": return ciWaitLine(event, adapters.ci)
    case "ci-run": return ciRunLine(event, adapters.ci)
    case "ci": return ciLine(event, adapters.ci)
  }
}

function mergeLine(event: Extract<DeliveryEvent, { type: "merge" }>): string {
  const result = "sha" in event.result ? ` ${event.result.sha.slice(0, 10)}` : ` in ${event.result.files.join(", ")}`
  return formatLine(MONO.merge, `merge${repoWhere(event.repo)}`, `${event.result.kind}${result}`)
}

function pushLine(event: Extract<DeliveryEvent, { type: "push" }>): string {
  const result = event.ok ? `${event.sha.slice(0, 10)} pushed` : "refused"
  return formatLine(MONO.up, "push", `${event.branch ?? "the target branch"}${repoWhere(event.repo)}: ${result}`)
}

function landedLine(event: Extract<DeliveryEvent, { type: "landed" }>): string {
  const count = event.commits.length
  return formatLine(MONO.landed, "landed", `${count} commit${count === 1 ? "" : "s"} now on ${event.branch}${repoWhere(event.repo)}`)
}

function ciWaitLine(event: Extract<DeliveryEvent, { type: "ci-wait" }>, ci: string): string {
  return formatLine(MONO.wait, ci, `branch ${event.branch}${repoWhere(event.repo)} at ${event.sha.slice(0, 10)}: waiting for the pipeline`)
}

function ciRunLine(event: Extract<DeliveryEvent, { type: "ci-run" }>, ci: string): string {
  const result = event.run.url ? `running — ${event.run.url}` : "found, no link yet"
  return formatLine(STATE.running, ci, `pipeline of ${event.branch}${repoWhere(event.repo)}: ${result}`)
}

function ciLine(event: Extract<DeliveryEvent, { type: "ci" }>, ci: string): string {
  const glyphs = { success: STATE.done, failure: MONO.cross, cancelled: MONO.question, timeout: MONO.question, unknown: MONO.question }
  const glyph = glyphs[event.result.result] ?? MONO.question
  const branch = event.branch ? ` of ${event.branch}` : ""
  const url = event.result.url ? ` — ${event.result.url}` : ""
  return formatLine(glyph, ci, `CI${branch}${repoWhere(event.repo)}: ${event.result.result}${url}`)
}

function describeCheckResult(result: CheckResult): string {
  const duration = result.durationMs !== undefined ? ` ${formatDuration(result.durationMs)}` : ""
  if (result.timedOut) {
    const ceiling = result.timeoutMs ?? result.durationMs
    const after = ceiling !== undefined ? ` after ${formatDuration(ceiling)}` : ""
    return `${result.id} ✗ timed out${after}${result.blocking ? "" : " (not blocking)"}`
  }
  if (result.ok) return `${result.id} ✓${duration}${result.reused ? " (unchanged, not run again)" : ""}`
  const log = result.logPath ? ` (log ${result.logPath})` : ""
  return `${result.id} ✗${duration}${result.blocking ? "" : " (not blocking)"}${log}`
}
