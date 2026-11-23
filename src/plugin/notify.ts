import type { Plugin } from "@opencode/plugin"
import { formatModelRef } from "../config/index.ts"
import type { RunEvent, Step } from "../engine/types.ts"
import { BACKGROUND_NOTICE_KEY, COMMAND_REPORT_KEY, DISPLAY_NOTICE_KEY } from "./prompts.ts"

type Context = Pick<Plugin.Context, "session">

/** Command replies and background notices to the main session. */
export class Notifier {
  private ctx: Context
  private sessionID: string
  /** Messages go out one at a time, in the order of the events. */
  private queue: Promise<void> = Promise.resolve()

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

  /** Keep the notice in the client display field, not the text replayed to models. */
  async display(description: string): Promise<void> {
    await this.ctx.session.synthetic({
      sessionID: this.sessionID, text: "", description, resume: false,
      metadata: { [DISPLAY_NOTICE_KEY]: true },
    })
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

  /** The run's events, one milestone line each, and the live status in the session title. Fire-and-forget: the run never waits. */
  observer(taskId: string, options: { title?: boolean } = {}): (event: RunEvent) => void {
    return (event) => {
      const text = describeEvent(taskId, event)
      if (text) void this.say(text)
      if (options.title === false) return
      const status = statusOf(event)
      if (status) void this.title(`dev-rover · ${taskId} · ${status}`)
    }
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

function statusOf(event: RunEvent): string | undefined {
  if (event.type === "step") {
    const label = STEP_LABEL[event.step]
    return label ? `${event.leg > 1 ? `leg ${event.leg} · ` : ""}${label}${event.step === "dev" || event.step === "review" ? ` #${event.turn}` : ""}` : undefined
  }
  if (event.type === "stopped") return event.mainRed ? "STOPPED, main is red" : "stopped"
  if (event.type === "done") return "done"
  return undefined
}

const STEP_LABEL: Partial<Record<Step, string>> = {
  setup: "setting up",
  dev: "development",
  checks: "checks",
  review: "review",
  merge: "merge",
  pullRequest: "waiting for manual pull request merge",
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
      return `  checks${where}: ${event.results.map((r) => `${r.id} ${r.ok ? "✓" : r.blocking ? "✗" : "✗ (not blocking)"}`).join(" · ") || "none configured"}`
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
      return `■ ${taskId} stopped${event.mainRed ? " — MAIN IS RED" : ""}: ${event.reason}\n\nResume with \`/dev-rover resume ${taskId}\`.`
    case "done":
      return `✓ ${taskId} is done.`
    case "resumed":
      return `▸ ${taskId} resumed from the ${event.from === "local" ? "local copy" : "tracker"} at ${event.step}`
    default:
      return undefined
  }
}
