import type { Plugin } from "@opencode/plugin"
import type { ModelRef } from "../config/index.ts"
import type { WorkerInput, WorkerPort, WorkerRole } from "../engine/types.ts"
import { extractReport, workerContext, workerKickoff } from "./prompts.ts"

type Context = Pick<Plugin.Context, "session">

type Rule = { action: string; resource: string; effect: "allow" | "deny" | "ask" }

/** Nobody watches a worker session: it cannot ask, delegate, or touch the main branch. */
const UNATTENDED: Rule[] = [
  { action: "question", resource: "*", effect: "deny" },
  { action: "subagent", resource: "*", effect: "deny" },
  { action: "shell", resource: "git push *", effect: "deny" },
  { action: "shell", resource: "git reset --hard *", effect: "deny" },
]
const READ_ONLY: Rule[] = [{ action: "edit", resource: "*", effect: "deny" }]
const OFFLINE: Rule[] = [
  { action: "webfetch", resource: "*", effect: "deny" },
  { action: "websearch", resource: "*", effect: "deny" },
]

export function permissionsFor(role: WorkerRole): Rule[] {
  if (role.startsWith("reviewer.") || role === "coordinator") return [...UNATTENDED, ...READ_ONLY]
  if (role === "check-fixer") return [...UNATTENDED, ...OFFLINE]
  return UNATTENDED
}

/** What a stopped run's worker answers: the engine sees the stop and records it. */
const STOPPED = { status: "BLOCKED", summary: "the run was stopped", blocker: "stopped with /dev-rover stop" }

/** Whether a session is a dev-rover worker, from the metadata it was created with. */
export async function isWorkerSession(ctx: Context, sessionID: string): Promise<boolean> {
  try {
    const session = await ctx.session.get({ sessionID })
    return typeof session.metadata?.devRover === "object" && session.metadata.devRover !== null
  } catch {
    return false
  }
}

export interface SessionWorkerOptions {
  /** The session the command was given in: its model is the one "inherit" means. */
  mainSessionID: string
  signal?: AbortSignal
  /** A turn that runs longer is interrupted and reported BLOCKED. Default 60 minutes. */
  turnTimeout?: number
  /** Called with the id of every worker session, for the status board. */
  started?: (role: WorkerRole, turn: number, sessionID: string) => void
}

/**
 * Every turn is a fresh, independent session in the worktree: not a child of the main session, so
 * its end does not wake the main session's model. It gets its playbook and brief as instructions,
 * and answers with a JSON report that the engine validates.
 */
export class SessionWorker implements WorkerPort {
  private ctx: Context
  private options: SessionWorkerOptions

  constructor(ctx: Context, options: SessionWorkerOptions) {
    this.ctx = ctx
    this.options = options
  }

  async run(input: WorkerInput): Promise<unknown> {
    const { role, brief, workspaces } = input
    const { signal } = this.options
    if (signal?.aborted) return STOPPED
    const model = await this.model(input.model)
    const session = await this.ctx.session.create({
      title: `dev-rover · ${brief.task.id} · ${role} #${brief.turn}`,
      location: { directory: workspaces[0]!.path },
      ...(model ? { model } : {}),
      metadata: { devRover: { task: brief.task.id, role, turn: brief.turn, phase: brief.phase } },
      permissions: permissionsFor(role),
    })
    this.options.started?.(role, brief.turn, session.id)
    const stop = () => void this.ctx.session.interrupt({ sessionID: session.id, resume: false }).catch(() => {})
    const timeout = this.options.turnTimeout ?? 60 * 60_000
    let timedOut = false
    const timer = setTimeout(() => {
      timedOut = true
      stop()
    }, timeout)
    signal?.addEventListener("abort", stop, { once: true })
    try {
      if (signal?.aborted) return STOPPED
      await this.ctx.session.instructions.entry.put({ sessionID: session.id, key: "dev-rover", value: workerContext(role, brief, workspaces) })
      await this.ctx.session.prompt({ sessionID: session.id, text: workerKickoff(role, brief) })
      await this.ctx.session.wait({ sessionID: session.id })
      if (timedOut) {
        return { status: "BLOCKED", summary: "the turn ran out of time", blocker: `the ${role} did not finish within ${Math.round(timeout / 60_000)} minutes: see session ${session.id}` }
      }
      return extractReport(lastAssistantText(await this.ctx.session.context({ sessionID: session.id })))
    } finally {
      clearTimeout(timer)
      signal?.removeEventListener("abort", stop)
    }
  }

  private async model(ref: ModelRef | "inherit"): Promise<{ providerID: string; id: string; variant?: string } | undefined> {
    if (ref !== "inherit") return { providerID: ref.providerID, id: ref.id, ...(ref.variant ? { variant: ref.variant } : {}) }
    const main = await this.ctx.session.get({ sessionID: this.options.mainSessionID })
    return main.model ? { providerID: main.model.providerID, id: main.model.id, ...(main.model.variant ? { variant: main.model.variant } : {}) } : undefined
  }
}

/** The text of the last assistant message that has any. */
export function lastAssistantText(messages: readonly unknown[]): string {
  for (let index = messages.length - 1; index >= 0; index--) {
    const message = messages[index] as { type?: string; content?: Array<{ type: string; text?: string }> }
    if (message.type !== "assistant" || !Array.isArray(message.content)) continue
    const text = message.content.filter((part) => part.type === "text" && part.text).map((part) => part.text).join("\n").trim()
    if (text) return text
  }
  return ""
}
