import path from "node:path"
import type { Plugin } from "@opencode/plugin"
import { parseCommand, USAGE, type Command } from "../command/parse.ts"
import { ConfigError, type ConfigOverride } from "../config/index.ts"
import { routeBoard } from "../engine/board.ts"
import { resumeRun, startRun, type EngineDeps } from "../engine/engine.ts"
import { startExplore, submitExplore, type ExploreDeps, type ExploreOutcome } from "../engine/explore.ts"
import { startPlan, submitPlan, type PlanDeps, type PlanOutcome } from "../engine/plan.ts"
import { checkSession } from "../engine/sessions.ts"
import type { RunState } from "../engine/types.ts"
import { routeOf, templateFor } from "../template/index.ts"
import { doctor } from "./doctor.ts"
import { PermissionGate, type ToolSource } from "./gate.ts"
import { initProject, initRepo } from "./init.ts"
import { Notifier } from "./notify.ts"
import { findProjectDir, openProject, type Project } from "./project.ts"
import { phaseContext } from "./prompts.ts"
import { PluginStore } from "./store.ts"
import { SessionWorker } from "./worker.ts"

export type Context = Pick<Plugin.Context, "session" | "permission" | "storage" | "location" | "model" | "skill">

/** What a phase hands back to the human when it cannot go on: a message, never a crash. */
class Refusal extends Error {}

/**
 * The plugin's runtime: one per OpenCode location. It turns `/dev-rover` commands and the delivery
 * tools of explore and plan into engine calls, and keeps the runs started here so that
 * `/dev-rover stop` can reach them.
 */
export class DevRover {
  private ctx: Context
  private active = new Map<string, AbortController>()
  /** Settled when a detached run ends: tests wait on it, the plugin cleanup aborts what is left. */
  readonly running = new Set<Promise<void>>()

  constructor(ctx: Context) {
    this.ctx = ctx
  }

  async command(sessionID: string, text: string, delivery?: "steer" | "queue"): Promise<void> {
    const notifier = new Notifier(this.ctx, sessionID)
    try {
      await this.dispatch(sessionID, parseCommand(text), notifier, delivery)
    } catch (error) {
      await notifier.say(describeError(error))
    }
  }

  /** Stops every run of this location when the plugin unloads; they resume from the tracker. */
  dispose() {
    for (const controller of this.active.values()) controller.abort()
  }

  private async dispatch(sessionID: string, command: Command, notifier: Notifier, delivery?: "steer" | "queue"): Promise<void> {
    switch (command.kind) {
      case "help":
        return notifier.say(`\`\`\`text\n${USAGE}\n\`\`\``)
      case "init": {
        const dir = await this.sessionDir(sessionID)
        const notes = command.repo ? await initRepo(path.resolve(dir, command.repo)) : await initProject(dir)
        return notifier.say(`**dev-rover init**\n\n${notes.map((n) => `- ${n}`).join("\n")}\n\nThen \`/dev-rover doctor\`.`)
      }
      case "config":
        return notifier.say(configTable(await this.project(sessionID), command.key))
      case "doctor": {
        const project = await this.project(sessionID)
        const location = { directory: project.dir }
        const models = (await this.ctx.model.list({ location })).data.map((m) => `${m.providerID}/${m.id}`)
        const skills = (await this.ctx.skill.list({ location })).data.map((s) => String(s.id))
        return notifier.say(`**dev-rover doctor**\n\n\`\`\`text\n${(await doctor({ project, models, skills })).join("\n")}\n\`\`\``)
      }
      case "status":
        return notifier.say(await this.status(await this.project(sessionID), command.task))
      case "stop": {
        const project = await this.project(sessionID)
        const controller = this.active.get(`${project.key}/${command.task}`)
        if (!controller) return notifier.say(`No run of ${command.task} is active in this OpenCode: \`/dev-rover status ${command.task}\` shows where it is.`)
        controller.abort()
        return notifier.say(`Stopping ${command.task} at the next step: the work stays where it is.`)
      }
      case "plan":
        return this.startPlan(sessionID, command.task, delivery)
      case "explore":
        return this.startExplore(sessionID, command.source, delivery)
      case "run":
        return this.launch(sessionID, command.task, notifier, async (deps, project) => {
          await this.confirm(deps, project, command.task, command.overrides, command.yes)
          return startRun(deps, command.task)
        }, command.overrides)
      case "resume":
        return this.launch(sessionID, command.task, notifier, (deps) => resumeRun(deps, command.task))
    }
  }

  // ── explore and plan: the main session's model interviews the human ─────

  private async startPlan(sessionID: string, id: string, delivery?: "steer" | "queue") {
    const project = await this.project(sessionID)
    const brief = await startPlan(this.planDeps(project, sessionID), id)
    await this.ctx.session.instructions.entry.put({ sessionID, key: "dev-rover", value: phaseContext("plan", brief) })
    await this.ctx.session.prompt({
      sessionID,
      text: `/dev-rover plan ${id}: start the plan of this work item. Follow the dev-rover plan playbook in the dev-rover context, from the echo; deliver with the dev_rover_plan tool.`,
      ...(delivery ? { delivery } : {}),
    })
  }

  private async startExplore(sessionID: string, source: Extract<Command, { kind: "explore" }>["source"], delivery?: "steer" | "queue") {
    const project = await this.project(sessionID)
    const brief = await startExplore(this.exploreDeps(project, sessionID), source)
    await this.ctx.session.instructions.entry.put({ sessionID, key: "dev-rover", value: phaseContext("explore", brief) })
    const what = source.kind === "work-item" ? source.id : source.idea ? `the idea "${source.idea}"` : "a new idea (ask the human for it)"
    await this.ctx.session.prompt({
      sessionID,
      text: `/dev-rover explore: explore ${what}. Follow the dev-rover explore playbook in the dev-rover context, from the echo; deliver with the dev_rover_explore tool.`,
      ...(delivery ? { delivery } : {}),
    })
  }

  /** The dev_rover_plan tool: validation, the human gate, the write. */
  async planTool(input: unknown, call: { sessionID: string } & ToolSource): Promise<string> {
    try {
      const project = await this.project(call.sessionID)
      return describePlan(await submitPlan(this.planDeps(project, call.sessionID, call), input))
    } catch (error) {
      return describeError(error)
    }
  }

  /** The dev_rover_explore tool. */
  async exploreTool(input: unknown, call: { sessionID: string } & ToolSource): Promise<string> {
    try {
      const project = await this.project(call.sessionID)
      return describeExplore(await submitExplore(this.exploreDeps(project, call.sessionID, call), input))
    } catch (error) {
      return describeError(error)
    }
  }

  private planDeps(project: Project, sessionID: string, source?: ToolSource): PlanDeps {
    return {
      config: project.config, templates: project.templates, tracker: project.tracker, store: this.store(project), sessionId: sessionID,
      gate: new PermissionGate(this.ctx, { sessionID, ...(source ? { source } : {}) }),
    }
  }

  private exploreDeps(project: Project, sessionID: string, source?: ToolSource): ExploreDeps {
    return {
      config: project.config, templates: project.exploreTemplates, tracker: project.tracker, store: this.store(project), sessionId: sessionID,
      gate: new PermissionGate(this.ctx, { sessionID, ...(source ? { source } : {}) }),
    }
  }

  // ── run: detached from the command, reporting to the main session ──────

  private async launch(
    sessionID: string,
    taskId: string,
    notifier: Notifier,
    start: (deps: EngineDeps, project: Project) => Promise<RunState>,
    overrides: ConfigOverride[] = [],
  ) {
    const controller = new AbortController()
    const project = await this.project(sessionID, overrides, controller.signal)
    if (project.config.vcs.merge.mode === "pull-request") {
      throw new Refusal(`vcs.merge.mode "pull-request" is not available in this version of dev-rover: only "local-push"`)
    }
    const key = `${project.key}/${taskId}`
    if (this.active.has(key)) throw new Refusal(`a run of ${taskId} is already going in this OpenCode: \`/dev-rover status ${taskId}\``)
    // Registered before anything else is awaited, so that a second command cannot start it twice.
    this.active.set(key, controller)
    const store = this.store(project)
    try {
      await checkSession(store, sessionID, "run")
    } catch (error) {
      this.active.delete(key)
      throw error
    }

    let stopped = false
    const observe = notifier.observer(taskId)
    const deps: EngineDeps = {
      config: project.config,
      tracker: project.tracker,
      git: project.git,
      checks: project.checks,
      ...(project.ci ? { ci: project.ci } : {}),
      ...(project.release ? { release: project.release } : {}),
      templates: project.templates,
      repoConfig: project.repoConfig,
      store,
      sessionId: sessionID,
      signal: controller.signal,
      gate: new PermissionGate(this.ctx, { sessionID, signal: controller.signal, announce: (text) => notifier.say(text) }),
      worker: new SessionWorker(this.ctx, {
        mainSessionID: sessionID,
        signal: controller.signal,
        started: (role, turn, id) => void notifier.say(`  ${role} #${turn} working in session ${id}`),
      }),
      observe: (event) => {
        if (event.type === "stopped") stopped = true
        observe(event)
      },
    }
    // The command returns now; the run goes on, reporting to this session without waking its model.
    const run = (async () => {
      try {
        const state = await start(deps, project)
        if (state.status === "stopped" && !stopped) await notifier.say(`■ ${taskId} did not start: ${state.stopReason}`)
      } catch (error) {
        const crashed = (await deps.store.load(taskId))?.status === "active"
        await notifier.say(`■ ${taskId}: ${describeError(error)}${crashed ? `\n\nThe run broke off at its last checkpoint: \`/dev-rover resume ${taskId}\` goes on from there.` : ""}`)
        if (crashed) await notifier.title(`dev-rover · ${taskId} · broken off`)
      } finally {
        this.active.delete(key)
      }
    })()
    this.running.add(run)
    void run.finally(() => this.running.delete(run))
  }

  /** The launch confirmation: the work item as read, the route, the effective policy and its sources. */
  private async confirm(deps: EngineDeps, project: Project, taskId: string, overrides: ConfigOverride[], yes: boolean) {
    const task = await project.tracker.fetch(taskId)
    const route = routeOf(templateFor(project.templates, task.type), task.description)
    const lines = [`**${task.id}** · ${task.title}`, `${task.status}${task.url ? ` · ${task.url}` : ""}`]
    if (task.acceptanceCriteria.length > 0) lines.push("", "Acceptance criteria:", ...task.acceptanceCriteria.map((c) => `- ${c}`))
    if (route && route.legs.length > 0) {
      lines.push("", "Route:", ...route.legs.map((leg, i) => `${i + 1}. ${leg.repos.join(", ")}${leg.release ? " [release]" : ""}: ${leg.summary}`))
      if (route.legs.length > 1 && (project.sources["policy.legs"] ?? "default") === "default") {
        lines.push("", `legs: ${project.config.policy.legs} (default): a human gate at every leg. To merge the legs without stopping, answer no and relaunch with --legs=nonstop.`)
      }
    }
    lines.push("", configTable(project, "policy", false))
    if (Object.keys(project.config.release.params).length > 0) lines.push(configTable(project, "release.params", false))
    if (overrides.length > 0) lines.push(`Flags: ${overrides.map((o) => o.source.replace(/^flag /, "")).join(" ")}`)
    if (yes) return
    if (!(await deps.gate.approve({ action: "run", taskId, summary: lines.join("\n") }))) throw new Refusal(`${taskId} not started: the launch was not confirmed`)
  }

  private async status(project: Project, taskId?: string): Promise<string> {
    const store = this.store(project)
    if (!taskId) {
      const runs = (await store.runs()).filter((run) => run.status !== "done")
      if (runs.length === 0) return "No open run in this project."
      return runs.map((run) => `- ${describeState(run, this.active.has(`${project.key}/${run.taskId}`))}`).join("\n")
    }
    const state = await store.load(taskId)
    if (!state) return `This machine knows no run of ${taskId}. A run started elsewhere resumes here with \`/dev-rover resume ${taskId}\`.`
    const board = state.route.length > 1 ? `\n\n${routeBoard(state, project.config.policy.legs)}` : ""
    return `${describeState(state, this.active.has(`${project.key}/${taskId}`))}${state.stopReason ? `\n\nStopped: ${state.stopReason}` : ""}${board}`
  }

  // ── helpers ──────────────────────────────────────────────────────────────

  private async sessionDir(sessionID: string): Promise<string> {
    const session = await this.ctx.session.get({ sessionID })
    return session.location?.directory ?? this.ctx.location.directory
  }

  private async project(sessionID: string, overrides: ConfigOverride[] = [], signal?: AbortSignal): Promise<Project> {
    const dir = findProjectDir(await this.sessionDir(sessionID), this.ctx.location.project.directory)
    return openProject(dir, { overrides, ...(signal ? { signal } : {}) })
  }

  private store(project: Project): PluginStore {
    return new PluginStore(this.ctx.storage as never, project.key)
  }
}

function describeState(state: RunState, live: boolean): string {
  const leg = state.route.length > 1 ? ` · leg ${state.leg + 1} of ${state.route.length}` : ""
  const where = state.status === "done" ? "done" : `${state.status} at ${state.step}${leg} · turn ${state.devTurn}${state.fixTurns ? ` · fix ${state.fixTurns}` : ""}`
  return `**${state.taskId}** ${state.task.title} — ${where}${state.status === "active" && !live ? " (not running here: resume it)" : ""}`
}

/** The effective configuration with the source of every value, optionally under a key. */
export function configTable(project: Project, key?: string, heading = true): string {
  const rows: Array<[string, string, string]> = []
  const walk = (value: unknown, at: string) => {
    if (typeof value === "object" && value !== null && !Array.isArray(value) && Object.keys(value).length > 0) {
      for (const [name, child] of Object.entries(value)) walk(child, at ? `${at}.${name}` : name)
      return
    }
    if (key && at !== key && !at.startsWith(`${key}.`)) return
    rows.push([at, JSON.stringify(value), project.sources[at] ?? "default"])
  }
  walk(project.config, "")
  if (rows.length === 0) return `No configuration key ${key}.`
  const width = Math.max(...rows.map(([at]) => at.length))
  const valueWidth = Math.min(40, Math.max(...rows.map(([, value]) => value.length)))
  const table = rows.map(([at, value, source]) => `${at.padEnd(width)}  ${value.padEnd(valueWidth)}  ${source}`).join("\n")
  return `${heading ? `**dev-rover config${key ? ` ${key}` : ""}** — ${project.dir}\n\n` : ""}\`\`\`text\n${table}\n\`\`\``
}

function describePlan(outcome: PlanOutcome): string {
  switch (outcome.status) {
    case "rejected":
      return `Rejected: fix exactly these problems (ask the human when a fix needs a decision), then submit again.\n${outcome.problems.map((p) => `- ${p}`).join("\n")}`
    case "not-approved":
      return "The human did not approve what would be written. Ask what to change, revise, and submit again."
    case "written":
      return outcome.amendment
        ? `Written: ${outcome.id} amended. Next: \`/dev-rover resume ${outcome.id}\`.`
        : `Written: ${outcome.id} is planned and in "${outcome.state}"${outcome.url ? ` (${outcome.url})` : ""}. Next: \`/dev-rover run ${outcome.id}\` in a new session.`
  }
}

function describeExplore(outcome: ExploreOutcome): string {
  switch (outcome.status) {
    case "rejected":
      return `Rejected: fix exactly these problems (ask the human when a fix needs a decision), then submit again.\n${outcome.problems.map((p) => `- ${p}`).join("\n")}`
    case "not-approved":
      return "The human did not approve what would be written. Ask what to change, revise, and submit again."
    case "written":
      if (outcome.discarded) return "Written: the exploration is recorded as dropped."
      return `Written${outcome.root ? `: container ${outcome.root}` : ""}; work items: ${outcome.items.map((i) => `${i.key} → ${i.id}`).join(", ") || "none"}. Next: plan each work item with \`/dev-rover plan <ID>\`, each in a new session.`
  }
}

function describeError(error: unknown): string {
  if (error instanceof ConfigError) return `dev-rover configuration problems:\n${error.message}`
  return error instanceof Error ? error.message : String(error)
}
