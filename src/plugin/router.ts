import type { Plugin } from "@opencode/plugin"
import { DRIVE_LAYERS, layerModel, parseModelRef, type DevRoverConfig, type Drive, type ModelRef } from "../config/index.ts"
import type { RouteDecision, RouteRequest, RouterPort } from "../engine/types.ts"
import { placeChild } from "./child-session.ts"
import { extractReport, playbook } from "./prompts.ts"
import { lastAssistantText } from "./worker.ts"

type Context = Pick<Plugin.Context, "session">

/** The work item's text the router reads, at most: enough to judge, cheap to send. */
const DESCRIPTION_LIMIT = 4000

/** The router judges from what it is given: no tool, nobody to ask. */
const NO_TOOLS = [{ action: "*", resource: "*", effect: "deny" as const }]

export interface ModelRouterOptions {
  parentID: string
  /** Where the router's sessions live: the project. */
  directory: string
  signal?: AbortSignal
  /** A router that takes longer is interrupted, and the drive mode's own model is used. Default 5 minutes. */
  timeout?: number
}

/**
 * The model router: for each assignment, a fresh session of a cheap model with the facts of the
 * assignment and the layers it may pick, by the names of their models. The session keeps the
 * decision and its reason; the engine validates the answer.
 */
export class ModelRouter implements RouterPort {
  private readonly ctx: Context
  private readonly model: ModelRef | undefined
  private readonly options: ModelRouterOptions

  /** `model` undefined: OpenCode's default model. */
  constructor(ctx: Context, model: ModelRef | undefined, options: ModelRouterOptions) {
    this.ctx = ctx
    this.model = model
    this.options = options
  }

  async route(request: RouteRequest): Promise<RouteDecision> {
    const { signal } = this.options
    if (signal?.aborted) throw new Error("the run was stopped")
    const timeout = this.options.timeout ?? 5 * 60_000
    const { brief } = request
    const turn = request.name ?? (request.role === "ci-fixer" ? `ci-fixer fix turn ${brief.turn}` : `${request.role} turn #${brief.turn}`)
    const session = await placeChild(this.ctx.session, this.options.parentID, this.options.directory, `router for ${turn}`, {
      title: `dev-rover · ${brief.task.id} · router · ${turn}`,
      ...(this.model ? { model: { providerID: this.model.providerID, id: this.model.id, ...(this.model.variant ? { variant: this.model.variant } : {}) } } : {}),
      metadata: { devRover: { task: brief.task.id, role: "router", for: request.role, turn: brief.turn } },
      permissions: NO_TOOLS,
    })
    const stop = () => void this.ctx.session.interrupt({ sessionID: session.id, resume: false }).catch(() => {})
    let timedOut = false
    const timer = setTimeout(() => {
      timedOut = true
      stop()
    }, timeout)
    signal?.addEventListener("abort", stop, { once: true })
    let text: string
    try {
      if (signal?.aborted) throw new Error("the run was stopped")
      await this.ctx.session.prompt({ sessionID: session.id, text: routerPrompt(request) })
      await this.ctx.session.wait({ sessionID: session.id })
      if (timedOut) throw new Error(`no answer within ${Math.round(timeout / 60_000)} minutes (session ${session.id})`)
      text = lastAssistantText(await this.ctx.session.context({ sessionID: session.id }))
    } finally {
      clearTimeout(timer)
      signal?.removeEventListener("abort", stop)
    }
    const answer = extractReport(text)
    if (typeof answer !== "object" || answer === null || !("layer" in answer) || typeof answer.layer !== "string") {
      throw new Error(`the router did not answer { "layer": … } in session ${session.id}: ${String(text).slice(0, 200)}`)
    }
    return { layer: answer.layer as Drive, reason: "reason" in answer && typeof answer.reason === "string" ? answer.reason : "", session: session.id }
  }
}

/** The router's model: `router.model`, else the model of the lowest layer mapped; "inherit" is the main session's. */
// eslint-disable-next-line sonarjs/function-return-type -- "inherit" deliberately selects the session model.
export function routerModel(config: DevRoverConfig): ModelRef | "inherit" {
  if (config.router.model) return parseModelRef(config.router.model)
  for (const layer of DRIVE_LAYERS) {
    const model = layerModel(config.drive_mode, layer)
    if (model) return model
  }
  return "inherit"
}

export function routerPrompt(request: RouteRequest): string {
  const { brief } = request
  const description = brief.task.description.length > DESCRIPTION_LIMIT ? `${brief.task.description.slice(0, DESCRIPTION_LIMIT)}\n[…]` : brief.task.description
  const facts = {
    role: request.role,
    turn: brief.turn,
    phase: brief.phase,
    layers: request.layers.map((l) => ({ layer: l.layer, model: `${l.model.providerID}/${l.model.id}`, ...(l.model.variant ? { effort: l.model.variant } : {}) })),
    workItem: { title: brief.task.title, acceptanceCriteria: brief.task.acceptanceCriteria, description },
    repositories: brief.repos.map((r) => r.repo),
    ...(brief.leg ? { leg: brief.leg } : {}),
    diffLines: request.diffLines,
    changeRequest: brief.changeRequest.map((f) => ({ severity: f.severity, title: f.title, ...(f.source ? { source: f.source } : {}) })),
    ...(brief.failingChecks ? { failingChecks: brief.failingChecks.map((c) => ({ id: c.id, tail: c.tail?.split("\n").slice(-5).join("\n") })) } : {}),
  }
  return [playbook("router.md"), "## The assignment", "```json", JSON.stringify(facts, null, 2), "```"].join("\n\n")
}
