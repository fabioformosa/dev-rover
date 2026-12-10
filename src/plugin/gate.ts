import type { Plugin } from "@opencode/plugin"
import type { GateAction, GatePort } from "../engine/types.ts"

type Context = Pick<Plugin.Context, "permission">

/** The tool call a gate belongs to, so the prompt is attached to it. */
export interface ToolSource {
  messageID: string
  id: string
}

/**
 * Human gates are OpenCode permissions (`dev-rover.explore`, `.plan`, `.run`, `.pr`, `.publish`,
 * `.reply`, `.merge`, `.push`): a team can deny one with a permission rule, and the human answers in
 * the usual prompt. A rejection of any kind is a no, never an error of the run.
 */
export class PermissionGate implements GatePort {
  private readonly ctx: Context
  private readonly sessionID: string
  private readonly source: ToolSource | undefined
  private readonly announce: ((text: string) => Promise<void>) | undefined
  private readonly asking: ((action: GateAction, taskId?: string) => Promise<void>) | undefined
  private readonly signal: AbortSignal | undefined

  constructor(ctx: Context, options: {
    sessionID: string; source?: ToolSource; announce?: (text: string) => Promise<void>
    /** Called before the human is asked, so the session can show that it now waits for them. */
    asking?: (action: GateAction, taskId?: string) => Promise<void>
    signal?: AbortSignal
  }) {
    this.ctx = ctx
    this.sessionID = options.sessionID
    this.source = options.source
    this.announce = options.announce
    this.asking = options.asking
    this.signal = options.signal
  }

  async approve(input: { action: GateAction; taskId?: string; summary: string }): Promise<boolean> {
    if (this.signal?.aborted) return false
    const task = input.taskId ? ` ${input.taskId}` : ""
    await this.announce?.(`**dev-rover · approval needed: ${input.action}${task}**\n\n${input.summary}`)
    await this.asking?.(input.action, input.taskId)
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
