import type { Plugin } from "@opencode/plugin"
import type { GateAction, GatePort } from "../engine/types.ts"
import type { ApprovalPrompts } from "./approvals.ts"
import { formatBlock, STATE } from "./format.ts"

type Context = Pick<Plugin.Context, "permission">

/** The tool call a gate belongs to, so the prompt is attached to it. */
export interface ToolSource {
  messageID: string
  id: string
}

/** What one gate call needs: its session, the call it belongs to, and what to show when it prompts. */
export interface GateOptions {
  sessionID: string
  source?: ToolSource
  /** Where the prompt of this session is registered, so `permission.asked` can announce it. */
  prompts?: ApprovalPrompts
  /** Shown when the prompt really appears. */
  announce?: (text: string) => Promise<void>
  /** Sets the `waiting` beacon when the prompt really appears. */
  asking?: (action: GateAction, taskId?: string) => Promise<void>
  signal?: AbortSignal
}

/**
 * Human gates are OpenCode permissions (`dev-rover.capture`, `.explore`, `.plan`, `.directions`,
 * `.run`, `.pr`, `.publish`, `.reply`, `.merge`, `.push`) and behave like any other permission: no rule or an
 * `allow` lets the gate through without asking, `ask` prompts and `deny` refuses with no prompt.
 * A rejection of any kind is a no, never an error of the run.
 *
 * The gate only asserts. What the session shows while a human is asked — the `approval needed` line
 * and the `waiting` beacon — is registered here and posted by the subscription of `permission.asked`,
 * so a gate that resolves without a prompt posts nothing.
 */
export class PermissionGate implements GatePort {
  private readonly ctx: Context
  private readonly sessionID: string
  private readonly source: ToolSource | undefined
  private readonly prompts: ApprovalPrompts | undefined
  private readonly announce: ((text: string) => Promise<void>) | undefined
  private readonly asking: ((action: GateAction, taskId?: string) => Promise<void>) | undefined
  private readonly signal: AbortSignal | undefined

  constructor(ctx: Context, options: GateOptions) {
    this.ctx = ctx
    this.sessionID = options.sessionID
    this.source = options.source
    this.prompts = options.prompts
    this.announce = options.announce
    this.asking = options.asking
    this.signal = options.signal
  }

  async approve(input: { action: GateAction; taskId?: string; summary: string }): Promise<boolean> {
    if (this.signal?.aborted) return false
    const task = input.taskId ? ` ${input.taskId}` : ""
    const resource = input.taskId ?? "new"
    // Only a gate that has something to show registers a prompt; one with neither (plan, explore,
    // a verdict) still asks, it just has no line and no beacon of its own.
    const shown = this.announce !== undefined || this.asking !== undefined
    const release = this.prompts && shown
      ? this.prompts.watch(this.sessionID, {
        action: input.action,
        resource,
        text: formatBlock(STATE.blocked, "approval", `${input.action}${task}`, input.summary),
        announce: this.announce ?? (() => Promise.resolve()),
        ...(this.asking ? { asking: this.asking } : {}),
        ...(input.taskId ? { taskId: input.taskId } : {}),
      })
      : undefined
    try {
      const asked = this.ctx.permission.assert({
        sessionID: this.sessionID,
        action: `dev-rover.${input.action}`,
        resources: [resource],
        metadata: { summary: input.summary },
        // "Always" saves the action for every resource: the prompt offers one global choice, so the
        // same gate stops asking for the next work item instead of adding a rule per id.
        save: ["*"],
        ...(this.source ? { source: { type: "tool" as const, messageID: this.source.messageID, id: this.source.id } } : {}),
      }).then(() => true, () => false)
      if (!this.signal) return await asked
      // `/dev-rover stop` does not wait for the human to answer.
      const signal = this.signal
      const stopped = new Promise<boolean>((resolve) => signal.addEventListener("abort", () => resolve(false), { once: true }))
      return await Promise.race([asked, stopped])
    } finally {
      release?.()
    }
  }
}
