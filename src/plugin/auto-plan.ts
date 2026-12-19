import { randomBytes } from "node:crypto"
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

/**
 * A native child that holds a dialogue under the engine's control rather than reporting back as a
 * subagent. OpenCode's `ses_aut_` run-session prefix keeps a completed turn from waking the main
 * plan session with a subagent report; the child stays linked to its parent through `parentID`.
 */
function autoPlanSessionID(): string {
  return `ses_aut_${randomBytes(12).toString("hex")}`
}

export interface AutoPlanChildren {
  questionerSessionId: string
  answererSessionId: string
}

/** Opens exactly one questioner and one answerer as native read-only children of the main plan session. */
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
      id: autoPlanSessionID(),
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

/** Sends one prompt to an existing child session and returns its last assistant text. */
async function askChild(ctx: Context, sessionID: string, role: AutoPlanRole, prompt: string, signal?: AbortSignal): Promise<string> {
  const { session } = ctx
  let stall: Stall | undefined
  let stalled!: (stall: Stall) => void
  const stalledPromise = new Promise<Stall>((resolve) => { stalled = resolve })
  const watchdog = new Watchdog({
    sessionID,
    session,
    idle: IDLE_TIMEOUT,
    ceiling: TURN_CEILING,
    onStall: (found) => {
      stall = found
      stalled(found)
      void session.interrupt({ sessionID, resume: false }).catch(() => {})
    },
  })
  const stop = () => void session.interrupt({ sessionID, resume: false }).catch(() => {})
  signal?.addEventListener("abort", stop, { once: true })
  watchdog.start()
  try {
    if (signal?.aborted) throw new AutoPlanInterruptedError()
    await session.prompt({ sessionID, text: prompt })
    const outcome = await Promise.race([
      session.wait({ sessionID }).then(() => "done" as const),
      stalledPromise.then(() => "stalled" as const),
    ])
    if (signal?.aborted) throw new AutoPlanInterruptedError()
    if (outcome === "stalled" && stall) {
      const why = stall.why === "idle"
        ? `the ${role} produced nothing for ${Math.round(stall.silentFor / 60_000)} minutes`
        : `the ${role} was still working after ${Math.round(stall.after / 3_600_000)} hours`
      throw new Error(`${why}: see session ${sessionID}`)
    }
    return lastAssistantText(await session.context({ sessionID }))
  } finally {
    watchdog.stop()
    signal?.removeEventListener("abort", stop)
  }
}

export function createAutoPlanChildPort(ctx: Context, children: AutoPlanChildren, options: { signal?: AbortSignal } = {}): AutoPlanChildPort {
  return {
    askQuestioner: (prompt) => askChild(ctx, children.questionerSessionId, "questioner", prompt, options.signal),
    askAnswerer: (prompt) => askChild(ctx, children.answererSessionId, "answerer", prompt, options.signal),
  }
}
