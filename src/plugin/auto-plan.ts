import type { Plugin } from "@opencode/plugin"
import { AutoPlanInterruptedError, type AutoPlanChildPort } from "../engine/auto-plan.ts"
import { placeChild } from "./child-session.ts"
import { autoPlanChildContext } from "./prompts.ts"
import { PHASE_SKILLS, skillsSection } from "./skills.ts"
import { Watchdog, type Stall } from "./watchdog.ts"
import { lastAssistantText, slashPath } from "./worker.ts"

type Context = Pick<Plugin.Context, "session"> & Partial<Pick<Plugin.Context, "skill">>

export type AutoPlanRole = "questioner" | "answerer"

interface Rule {
  action: string
  resource: string
  effect: "allow" | "deny" | "ask"
}

/**
 * The automatic-plan children are read-only and offline: no edit, no shell (so no push or tracker
 * CLI), no subagent, nothing that would wait for the human, no web fetch or search, and no read
 * outside their project directory. The dev-rover write tools refuse them through their `devRover`
 * metadata.
 */
export const AUTO_PLAN_PERMISSIONS: Rule[] = [
  { action: "question", resource: "*", effect: "deny" },
  { action: "subagent", resource: "*", effect: "deny" },
  { action: "edit", resource: "*", effect: "deny" },
  { action: "shell", resource: "*", effect: "deny" },
  { action: "webfetch", resource: "*", effect: "deny" },
  { action: "websearch", resource: "*", effect: "deny" },
  { action: "external_directory", resource: "*", effect: "deny" },
]

/** The child permissions with the project directory as the one scoped external read allow. */
export function autoPlanPermissions(directory: string): Rule[] {
  return [
    ...AUTO_PLAN_PERMISSIONS,
    { action: "external_directory", resource: `${slashPath(directory)}/*`, effect: "allow" },
  ]
}

const IDLE_TIMEOUT = 15 * 60_000
const TURN_CEILING = 6 * 60 * 60_000

export interface AutoPlanChildren {
  questionerSessionId: string
  answererSessionId: string
}

/** Opens exactly one questioner and one answerer as read-only linked child sessions of the main plan session. */
export async function openAutoPlanChildren(ctx: Context, input: {
  mainSessionID: string
  directory: string
  taskId: string
  /** The plan-phase skills context; computed from the project's installed skills when absent. */
  skills?: string
}): Promise<AutoPlanChildren> {
  const main = await ctx.session.get({ sessionID: input.mainSessionID })
  const model = main.model ? { providerID: main.model.providerID, id: main.model.id, ...(main.model.variant ? { variant: main.model.variant } : {}) } : undefined
  const skills = input.skills ?? (ctx.skill
    ? skillsSection(PHASE_SKILLS.plan, (await ctx.skill.list({ location: { directory: input.directory } })).data.map((s) => ({ id: String(s.id), path: String(s.path), content: s.content })))
    : "")
  const open = async (role: AutoPlanRole) => {
    const session = await placeChild(ctx.session, input.mainSessionID, input.directory, `auto-plan ${role}`, {
      title: `dev-rover · ${input.taskId} · auto-plan ${role}`,
      ...(model ? { model } : {}),
      metadata: { devRover: { task: input.taskId, role: `auto-plan.${role}`, phase: "plan" } },
      permissions: autoPlanPermissions(input.directory),
    })
    await ctx.session.instructions.entry.put({ sessionID: session.id, key: "dev-rover", value: autoPlanChildContext(role, input.taskId, skills) })
    return session.id
  }
  const questionerSessionId = await open("questioner")
  const answererSessionId = await open("answerer")
  return { questionerSessionId, answererSessionId }
}

/**
 * Stops a helper mid-turn without leaving a cancelled subagent report behind: a cancelled linked
 * child would wake the plan session with a report it must never act on. The short-lived closed
 * worker marker makes OpenCode settle the cancellation without a report; the helper's own metadata
 * is restored right after and the child stays the same stable session.
 */
async function stopChild(ctx: Context, sessionID: string): Promise<void> {
  const { session } = ctx
  const child = await session.get({ sessionID }).catch(() => undefined)
  if (!child) {
    await session.interrupt({ sessionID, resume: false }).catch(() => {})
    return
  }
  const metadata = child.metadata ?? {}
  try {
    await session.update({ sessionID, metadata: { ...metadata, codemodeAgent: { childID: sessionID, structured: false, closed: true } } })
  } catch {
    // Best effort: the interruption still stops the child if the metadata update is refused.
  }
  try {
    await session.interrupt({ sessionID, resume: false }).catch(() => {})
    await session.wait({ sessionID }).catch(() => {})
  } finally {
    await session.update({ sessionID, metadata }).catch(() => {})
  }
}

/** Sends one prompt to an existing child session and returns its last assistant text. */
async function askChild(ctx: Context, sessionID: string, role: AutoPlanRole, prompt: string, signal?: AbortSignal): Promise<string> {
  const { session } = ctx
  let stall: Stall | undefined
  let stalled!: (stall: Stall) => void
  const stalledPromise = new Promise<Stall>((resolve) => { stalled = resolve })
  let stopping: Promise<void> | undefined
  const stop = () => { stopping ??= stopChild(ctx, sessionID) }
  const watchdog = new Watchdog({
    sessionID,
    session,
    idle: IDLE_TIMEOUT,
    ceiling: TURN_CEILING,
    onStall: (found) => {
      stall = found
      stalled(found)
      stop()
    },
  })
  signal?.addEventListener("abort", stop, { once: true })
  const throwIfAborted = async () => {
    if (!signal?.aborted) return
    stop()
    await stopping?.catch(() => {})
    throw new AutoPlanInterruptedError()
  }
  watchdog.start()
  try {
    await throwIfAborted()
    await session.prompt({ sessionID, text: prompt })
    const outcome = await Promise.race([
      session.wait({ sessionID }).then(() => "done" as const),
      stalledPromise.then(() => "stalled" as const),
    ])
    await throwIfAborted()
    if (outcome === "stalled" && stall) {
      stop()
      await stopping?.catch(() => {})
      const why = stall.why === "idle"
        ? `the ${role} produced nothing for ${Math.round(stall.silentFor / 60_000)} minutes`
        : `the ${role} was still working after ${Math.round(stall.after / 3_600_000)} hours`
      throw new Error(`${why}: see session ${sessionID}`)
    }
    return lastAssistantText(await session.context({ sessionID }))
  } finally {
    watchdog.stop()
    signal?.removeEventListener("abort", stop)
    await stopping?.catch(() => {})
  }
}

export function createAutoPlanChildPort(ctx: Context, children: AutoPlanChildren, options: { signal?: AbortSignal } = {}): AutoPlanChildPort {
  return {
    askQuestioner: (prompt) => askChild(ctx, children.questionerSessionId, "questioner", prompt, options.signal),
    askAnswerer: (prompt) => askChild(ctx, children.answererSessionId, "answerer", prompt, options.signal),
  }
}
