import { randomUUID } from "node:crypto"
import type { Plugin } from "@opencode/plugin"
import type { SkillRun, SkillRunner } from "../adapters/release.ts"
import { parseModelRef, type ModelRef } from "../config/index.ts"
import type { WorkerInput, WorkerPort, WorkerRole } from "../engine/types.ts"
import { placeChild } from "./child-session.ts"
import { extractReport, releaserContext, releaserKickoff, workerContext, workerKickoff } from "./prompts.ts"
import { ROLE_SKILLS, skillsSection } from "./skills.ts"

type Context = Pick<Plugin.Context, "session" | "skill">

type Rule = { action: string; resource: string; effect: "allow" | "deny" | "ask" }

/** Nobody watches a worker session: it cannot ask or delegate. */
const ALONE: Rule[] = [
  { action: "question", resource: "*", effect: "deny" },
  { action: "subagent", resource: "*", effect: "deny" },
]
/** ...and it cannot touch the main branch: the engine merges and pushes. */
const UNATTENDED: Rule[] = [
  ...ALONE,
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

/**
 * The release skill publishes: it may push tags and the release commit, which is exactly what the
 * other roles may not do. Its preview and check only read.
 */
export function releaserPermissions(operation: SkillRun["operation"]): Rule[] {
  return operation === "publish" ? [...ALONE, { action: "shell", resource: "git reset --hard *", effect: "deny" }] : [...UNATTENDED, ...READ_ONLY]
}

/** What a stopped run's worker answers: the engine sees the stop and records it. */
const STOPPED = { status: "BLOCKED", summary: "the run was stopped", blocker: "stopped with /dev-rover stop" }

/** Whether a session is a dev-rover worker, from the metadata it was created with. */
export async function isWorkerSession(ctx: Pick<Plugin.Context, "session">, sessionID: string): Promise<boolean> {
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
  started?: (role: string, turn: number, sessionID: string) => void
  kickoffs?: SessionKickoffs
  kickoffStarted?: (input: WorkerInput) => void
}

/** Match the exact kickoff delivery, then wait for the freshly created child's primary step. */
export class SessionKickoffs {
  private pending = new Map<string, { id: string; delivered: boolean; started: () => void }>()

  watch(sessionID: string, id: string, started: () => void): () => void {
    this.pending.set(sessionID, { id, delivered: false, started })
    return () => this.pending.delete(sessionID)
  }

  delivered(sessionID: string, id: string) {
    const kickoff = this.pending.get(sessionID)
    if (kickoff?.id === id) kickoff.delivered = true
  }

  stepStarted(sessionID: string) {
    const kickoff = this.pending.get(sessionID)
    if (!kickoff?.delivered) return
    this.pending.delete(sessionID)
    kickoff.started()
  }
}

interface Turn {
  title: string
  directory: string
  model: ModelRef | "inherit"
  metadata: Record<string, string | number>
  permissions: Rule[]
  skills: string[]
  context: (skills: string) => string
  kickoff: string
  timeout: number
  label: string
  turn: number
  onKickoff?: () => void
}

type TurnResult = { text: string } | { stopped: true } | { timedOut: true; sessionID: string }

/**
 * Every turn is a fresh native child in its assigned directory. It gets its playbook, the skills of its role and
 * its brief as instructions, and answers with a JSON report that the engine validates.
 */
export class SessionWorker implements WorkerPort, SkillRunner {
  private ctx: Context
  private options: SessionWorkerOptions

  constructor(ctx: Context, options: SessionWorkerOptions) {
    this.ctx = ctx
    this.options = options
  }

  async run(input: WorkerInput): Promise<unknown> {
    const { role, brief, workspaces } = input
    const timeout = this.options.turnTimeout ?? 60 * 60_000
    const result = await this.turn({
      title: `dev-rover · ${brief.task.id} · ${role} #${brief.turn}`,
      directory: workspaces[0]!.path,
      model: input.model,
      metadata: { task: brief.task.id, role, turn: brief.turn, phase: brief.phase },
      permissions: permissionsFor(role),
      skills: ROLE_SKILLS[role],
      context: (skills) => workerContext(role, brief, workspaces, skills),
      kickoff: workerKickoff(role, brief),
      timeout,
      label: role,
      turn: brief.turn,
      ...((role.startsWith("reviewer.") || role === "coordinator") && this.options.kickoffStarted
        ? { onKickoff: () => this.options.kickoffStarted?.(input) } : {}),
    })
    if ("stopped" in result) return STOPPED
    if ("timedOut" in result) {
      return { status: "BLOCKED", summary: "the turn ran out of time", blocker: `the ${role} did not finish within ${Math.round(timeout / 60_000)} minutes: see session ${result.sessionID}` }
    }
    return extractReport(result.text)
  }

  /** One operation of a release skill, in a fresh session; throws when it does not answer. */
  async runSkill(run: SkillRun): Promise<unknown> {
    const result = await this.turn({
      title: run.title,
      directory: run.directory,
      model: run.model ? parseModelRef(run.model) : "inherit",
      metadata: { task: run.input.taskId, role: "releaser", operation: run.operation, repo: run.input.repo },
      permissions: releaserPermissions(run.operation),
      skills: [run.skill],
      context: (skills) => releaserContext(run, skills),
      kickoff: releaserKickoff(run),
      timeout: run.timeout,
      label: `releaser ${run.operation}`,
      turn: 1,
    })
    if ("stopped" in result) throw new Error("the run was stopped")
    if ("timedOut" in result) throw new Error(`the release skill did not finish within ${Math.round(run.timeout / 60_000)} minutes: see session ${result.sessionID}`)
    return extractReport(result.text)
  }

  private async turn(turn: Turn): Promise<TurnResult> {
    const { signal } = this.options
    if (signal?.aborted) return { stopped: true }
    const model = await this.model(turn.model)
    const session = await placeChild(this.ctx.session, this.options.mainSessionID, turn.directory, turn.label, {
      title: turn.title,
      ...(model ? { model } : {}),
      metadata: { devRover: turn.metadata },
      permissions: turn.permissions,
    })
    this.options.started?.(turn.label, turn.turn, session.id)
    const stop = () => void this.ctx.session.interrupt({ sessionID: session.id, resume: false }).catch(() => {})
    let timedOut = false
    const timer = setTimeout(() => {
      timedOut = true
      stop()
    }, turn.timeout)
    signal?.addEventListener("abort", stop, { once: true })
    let unwatch: (() => void) | undefined
    try {
      if (signal?.aborted) return { stopped: true }
      const skills = await this.skills(turn.directory, turn.skills)
      await this.ctx.session.instructions.entry.put({ sessionID: session.id, key: "dev-rover", value: turn.context(skills) })
      if (signal?.aborted) return { stopped: true }
      if (timedOut) return { timedOut: true, sessionID: session.id }
      const id = turn.onKickoff ? `msg_${randomUUID()}` : undefined
      if (id) unwatch = this.options.kickoffs?.watch(session.id, id, () => {
        if (!signal?.aborted && !timedOut) turn.onKickoff?.()
      })
      await this.ctx.session.prompt({ sessionID: session.id, text: turn.kickoff, ...(id ? { id } : {}) })
      await this.ctx.session.wait({ sessionID: session.id })
      if (signal?.aborted) return { stopped: true }
      if (timedOut) return { timedOut: true, sessionID: session.id }
      return { text: lastAssistantText(await this.ctx.session.context({ sessionID: session.id })) }
    } finally {
      unwatch?.()
      clearTimeout(timer)
      signal?.removeEventListener("abort", stop)
    }
  }

  /** The skills of the role, as OpenCode resolves them from the worktree: global, project and configured ones. */
  private async skills(directory: string, ids: string[]): Promise<string> {
    if (ids.length === 0) return ""
    const available = (await this.ctx.skill.list({ location: { directory } })).data.map((s) => ({ id: String(s.id), path: String(s.path), content: s.content }))
    return skillsSection(ids, available)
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
