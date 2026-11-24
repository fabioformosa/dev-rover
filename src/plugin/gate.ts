import { randomUUID } from "node:crypto"
import type { Plugin } from "@opencode/plugin"
import type { GateAction, GatePort } from "../engine/types.ts"

type Context = Pick<Plugin.Context, "permission">

/** The tool call a gate belongs to, so the prompt is attached to it. */
export interface ToolSource {
  messageID: string
  id: string
}

const LAUNCH_KEY = "devRoverLaunch"

/** Correlate the pending permission with the specific launch, not just its session or task. */
export class LaunchPermissions {
  private waiting = new Map<string, { sessionID: string; pending: () => void }>()

  watch(sessionID: string, pending: () => void) {
    const id = randomUUID()
    this.waiting.set(id, { sessionID, pending })
    return { metadata: { [LAUNCH_KEY]: id }, stop: () => this.waiting.delete(id) }
  }

  asked(request: { sessionID: string; action: string; metadata?: Record<string, unknown> }) {
    const id = request.metadata?.[LAUNCH_KEY]
    if (request.action !== "dev-rover.run" || typeof id !== "string") return
    const launch = this.waiting.get(id)
    if (launch?.sessionID !== request.sessionID) return
    this.waiting.delete(id)
    launch.pending()
  }
}

/**
 * Human gates are OpenCode permissions (`dev-rover.explore`, `.plan`, `.run`, `.merge`, `.push`): a
 * team can deny one with a permission rule, and the human answers in the usual prompt. A rejection
 * of any kind is a no, never an error of the run.
 */
export class PermissionGate implements GatePort {
  private ctx: Context
  private sessionID: string
  private source: ToolSource | undefined
  private announce: ((text: string) => Promise<void>) | undefined
  private signal: AbortSignal | undefined
  private launch: { permissions: LaunchPermissions; pending: () => void } | undefined

  constructor(ctx: Context, options: { sessionID: string; source?: ToolSource; announce?: (text: string) => Promise<void>; signal?: AbortSignal; launch?: { permissions: LaunchPermissions; pending: () => void } }) {
    this.ctx = ctx
    this.sessionID = options.sessionID
    this.source = options.source
    this.announce = options.announce
    this.signal = options.signal
    this.launch = options.launch
  }

  async approve(input: { action: GateAction; taskId?: string; summary: string }): Promise<boolean> {
    if (this.signal?.aborted) return false
    await this.announce?.(`**dev-rover · approval needed: ${input.action}${input.taskId ? ` ${input.taskId}` : ""}**\n\n${input.summary}`)
    const signal = this.signal
    if (signal?.aborted) return false
    const watch = input.action === "run" && this.launch?.permissions.watch(this.sessionID, this.launch.pending)
    const stopped = Promise.withResolvers<boolean>()
    const stop = () => stopped.resolve(false)
    signal?.addEventListener("abort", stop, { once: true })
    try {
      const asked = this.ctx.permission.assert({
        sessionID: this.sessionID,
        action: `dev-rover.${input.action}`,
        resources: [input.taskId ?? "new"],
        metadata: { summary: input.summary, ...(watch ? watch.metadata : {}) },
        ...(this.source ? { source: { type: "tool" as const, messageID: this.source.messageID, id: this.source.id } } : {}),
      }).then(() => true, () => false)
      // `/dev-rover stop` does not wait for the human to answer.
      return await (signal ? Promise.race([asked, stopped.promise]) : asked)
    } finally {
      if (watch) watch.stop()
      signal?.removeEventListener("abort", stop)
    }
  }
}
