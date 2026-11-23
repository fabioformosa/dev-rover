import type { Plugin } from "@opencode/plugin"
import type { GateAction, GatePort } from "../engine/types.ts"

type Context = Pick<Plugin.Context, "permission">

/** The tool call a gate belongs to, so the prompt is attached to it. */
export interface ToolSource {
  messageID: string
  id: string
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
  private beforeAsk: ((action: GateAction) => void) | undefined

  constructor(ctx: Context, options: { sessionID: string; source?: ToolSource; announce?: (text: string) => Promise<void>; signal?: AbortSignal; beforeAsk?: (action: GateAction) => void }) {
    this.ctx = ctx
    this.sessionID = options.sessionID
    this.source = options.source
    this.announce = options.announce
    this.signal = options.signal
    this.beforeAsk = options.beforeAsk
  }

  async approve(input: { action: GateAction; taskId?: string; summary: string }): Promise<boolean> {
    if (this.signal?.aborted) return false
    await this.announce?.(`**dev-rover · approval needed: ${input.action}${input.taskId ? ` ${input.taskId}` : ""}**\n\n${input.summary}`)
    this.beforeAsk?.(input.action)
    const asked = this.ctx.permission.assert({
      sessionID: this.sessionID,
      action: `dev-rover.${input.action}`,
      resources: [input.taskId ?? "new"],
      metadata: { summary: input.summary },
      ...(this.source ? { source: { type: "tool" as const, messageID: this.source.messageID, id: this.source.id } } : {}),
    }).then(() => true, () => false)
    if (!this.signal) return asked
    // `/dev-rover stop` does not wait for the human to answer.
    const signal = this.signal
    const stopped = new Promise<boolean>((resolve) => signal.addEventListener("abort", () => resolve(false), { once: true }))
    return Promise.race([asked, stopped])
  }
}
