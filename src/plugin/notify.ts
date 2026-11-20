import type { Plugin } from "@opencode/plugin"
import { formatModelRef } from "../config/index.ts"
import type { RunEvent, Step } from "../engine/types.ts"

type Context = Pick<Plugin.Context, "session">

/**
 * Messages to the main session that never wake its model (`resume: false`): the run reports what
 * happens without spending a token. OpenCode keeps them in the session's inbox and moves them into
 * the history when the session next wakes; the title shows the live status meanwhile.
 */
export class Notifier {
  private ctx: Context
  private sessionID: string
  /** Messages go out one at a time, in the order of the events. */
  private queue: Promise<void> = Promise.resolve()

  constructor(ctx: Context, sessionID: string) {
    this.ctx = ctx
    this.sessionID = sessionID
  }

  say(text: string): Promise<void> {
    this.queue = this.queue.then(async () => {
      try {
        await this.ctx.session.synthetic({ sessionID: this.sessionID, text, resume: false })
      } catch (error) {
        console.error(`[dev-rover] could not post to session ${this.sessionID}: ${String(error)}`)
      }
    })
    return this.queue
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
