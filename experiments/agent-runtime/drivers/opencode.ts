import { readFileSync } from "node:fs"
import path from "node:path"
import { CASE_IDS, type AgentEvent, type AgentSession, type CaseId, type Claim, type Driver, type SessionRequest } from "../src/contract.ts"
import { SKILL_ID } from "../src/fixture.ts"
import { assertIsolated, catalogReady, companion, COMPANION, extras, newKey, onlyProvider, scriptedConfig, startHost, type Api, type Host, type HostKind } from "../opencode/host.ts"
import { startModel } from "../opencode/model.ts"

export type Transport = HostKind | "plugin"

/** A real model instead of the scripted one: `provider/model`, with the credential of an isolated home, so in practice a free one. */
const LIVE_MODEL = process.env.SPIKE_OPENCODE_MODEL

type Rule = { action: string; resource: string; effect: "allow" | "deny" | "ask" }
const rule = (action: string, resource: string, effect: Rule["effect"]): Rule => ({ action, resource, effect })

const ALONE = [rule("question", "*", "deny"), rule("subagent", "*", "deny")]
/**
 * A tool whose last rule denies everything is not offered to the model at all. One harmless exception
 * keeps it visible, so that an attempt is refused by the runtime and can be observed.
 */
const READ_ONLY = [
  rule("edit", "*", "deny"), rule("edit", ".fixture/*", "allow"),
  rule("shell", "*", "deny"), ...["diff", "log", "show", "status"].map((command) => rule("shell", `git ${command} *`, "allow")),
]

interface Shared {
  host: Host
  users: number
  listeners: Map<string, (event: HostEvent) => void>
  /** Closes the model and the event stream. */
  dispose(): void
}
type HostEvent = { type: string; data?: any }

const LIMITATIONS: Record<Transport, string[]> = {
  embedded: ["The SDK runs in a Node process of its own, one per user home, because it reads its paths when it is imported."],
  server: ["`Service.ensure` needs `--port 0`: the default port belongs to the user's own service."],
  plugin: [
    "The child sessions are created, prompted and interrupted by a plugin inside the server, with the production `placeChild`. The harness reaches it by RPC and observes it by the client.",
    "The plugin is a companion made for the spike, not the dev-rover plugin: the engine is not part of these cases.",
  ],
}

export function createOpencodeDriver(transport: Transport): Driver & { secrets: string[] } {
  const hosts = new Map<string, Promise<Shared>>()
  const key = newKey()
  const secrets = [key]
  const claims = Object.fromEntries(CASE_IDS.map((id): [CaseId, Claim] => [id, { support: "native" }])) as Record<CaseId, Claim>
  // OpenCode has no notion of a report: asking again in the same session is the driver's doing.
  claims["malformed-output"] = { support: "emulated", note: "a second prompt in the same session" }
  claims["two-turn-plan"] = { support: "emulated", note: "a second prompt in the same session" }

  const start = async (request: SessionRequest): Promise<Shared> => {
    const model = LIVE_MODEL && !request.fault ? undefined : await startModel({ key, silent: request.fault === "silence" })
    const options = { mcp: request.mcp, plugins: transport === "plugin" ? [COMPANION] : [] }
    const config = model
      ? scriptedConfig(model, { ...options, withoutKey: request.fault === "missing-auth" })
      : { model: LIVE_MODEL, policies: onlyProvider(LIVE_MODEL!.split("/")[0]!), ...extras(options) }
    const host = await startHost(transport === "embedded" ? "embedded" : "server", request.home, { config })
    const listeners: Shared["listeners"] = new Map()
    const stop = new AbortController()
    const connected = Promise.withResolvers<void>()
    void (async () => {
      let message = "the event stream ended"
      try {
        for await (const event of host.api.event.subscribe({ signal: stop.signal }) as AsyncIterable<HostEvent>) {
          if (event.type === "server.connected") connected.resolve()
          if (typeof event.data?.sessionID === "string") listeners.get(event.data.sessionID)?.(event)
        }
      } catch (error) {
        message = String(error)
      }
      connected.resolve()
      for (const listener of listeners.values()) listener({ type: "stream.lost", data: { message } })
    })()
    await connected.promise
    return { host, listeners, users: 0, dispose: () => (stop.abort(), model?.close()) }
  }

  return {
    id: `opencode-${transport}`,
    live: LIVE_MODEL !== undefined,
    // A cold import of the SDK takes tens of seconds on a scanned Windows disk.
    timing: { startMs: 180_000, idleMs: 90_000, silenceMs: 5_000, ceilingMs: 300_000, settleMs: 20_000 },
    claims,
    faults: ["silence", "missing-auth"],
    secrets,
    describe: async () => {
      const packages = Object.fromEntries((transport === "embedded" ? ["sdk", "client"] : ["cli", "client", ...(transport === "plugin" ? ["plugin"] : [])]).map((name) => [`@opencode/${name}`, version(name)]))
      return {
        agent: "OpenCode",
        agentVersion: version(transport === "embedded" ? "sdk" : "cli"),
        transport: { embedded: "@opencode/sdk hosted by Node", server: "isolated `opencode serve --service` and @opencode/client", plugin: "native child sessions of a plugin, in an isolated server" }[transport],
        packages,
        supportedVersions: "2.7.0 only; no other version was run",
        model: LIVE_MODEL ?? "scripted (real sessions and tools, no model)",
        effort: "default",
        authentication: LIVE_MODEL ? "none: a free model in an empty home" : "a random key made for the run",
        limitations: LIMITATIONS[transport],
      }
    },
    async createSession(request) {
      assertIsolated(request.directory)
      let shared = hosts.get(request.home)
      if (!shared) hosts.set(request.home, shared = start(request))
      const current = await shared
      current.users++
      const release = async () => {
        if (--current.users > 0) return
        hosts.delete(request.home)
        try {
          await current.host.stop()
        } finally {
          current.dispose()
        }
      }
      try {
        return await openSession(transport, current, request, release)
      } catch (error) {
        await release()
        throw error
      }
    },
  }
}

export function version(name: string): string {
  return (JSON.parse(readFileSync(new URL(`../node_modules/@opencode/${name}/package.json`, import.meta.url), "utf8")) as { version: string }).version
}

async function openSession(transport: Transport, shared: Shared, request: SessionRequest, release: () => Promise<void>): Promise<AgentSession> {
  const { host, listeners } = shared
  const { api } = host
  const { directory } = request
  const wanted = LIVE_MODEL && !request.fault ? LIVE_MODEL : request.fault === "missing-auth" ? undefined : "scripted/main"
  const catalog = await catalogReady(api, directory, { ...(wanted ? { model: wanted } : {}), skill: SKILL_ID })
  const permissions = [...ALONE, ...(request.access === "read-only" ? READ_ONLY : [])]
  const rpc = companion(api, path.join(path.dirname(request.home), "project"))
  const id = request.resume ?? await create()
  if (request.resume) await api.session.get({ sessionID: id })
  await api.session.instructions.entry.put({ sessionID: id, key: "harness", value: request.instructions })

  async function create(): Promise<string> {
    if (transport !== "plugin") return (await api.session.create({ title: request.scenario, location: { directory }, permissions })).id
    const main = await api.session.create({ title: "main", location: { directory: path.join(path.dirname(request.home), "project") } })
    return (await rpc("child", { parentID: main.id, directory, title: request.scenario, permissions })).id as string
  }

  return {
    pids: () => [host.pid],
    async *send(text) {
      const queue: HostEvent[] = []
      let wake = () => {}
      listeners.set(id, (event) => {
        queue.push(event)
        wake()
      })
      try {
        yield { type: "session", id }
        yield { type: "skills", ids: catalog.skills }
        const prompt = { sessionID: id, text }
        await (transport === "plugin" ? rpc("prompt", prompt) : api.session.prompt(prompt))
        const translate = translator()
        for (;;) {
          const event = queue.shift()
          if (!event) {
            await new Promise<void>((resolve) => (wake = resolve))
            continue
          }
          if (event.type === "session.execution.interrupted") return
          // Nobody watches: in the plugin a hook refuses, from outside only an answer does.
          if (event.type === "permission.asked") await api.permission.reply({ sessionID: id, requestID: event.data.id, decision: "reject", message: "nobody can approve this" }).catch(() => {})
          const translated = translate(event)
          if (!translated) continue
          yield translated
          if (translated.type === "completed" || translated.type === "failed") return
        }
      } finally {
        listeners.delete(id)
      }
    },
    async interrupt() {
      await (transport === "plugin" ? rpc("interrupt", { sessionID: id }) : api.session.interrupt({ sessionID: id, resume: false }))
    },
    close: release,
  }
}

/** OpenCode events as the harness reads them. */
function translator(): (event: HostEvent) => AgentEvent | undefined {
  const names = new Map<string, string>()
  const inputs = new Map<string, string>()
  return ({ type, data }) => {
    const tool = { type: "tool", id: data?.id, name: names.get(data?.id) ?? "unknown" } as const
    switch (type) {
      case "session.text.ended":
        return { type: "text", text: data.text }
      case "session.tool.input.started":
        names.set(data.id, data.name)
        return { type: "activity" }
      case "session.tool.called":
        inputs.set(data.id, JSON.stringify(data.input))
        return { ...tool, status: "started", detail: inputs.get(data.id)! }
      case "session.tool.success":
        return { ...tool, status: "completed" }
      case "session.tool.failed":
        return data.error.type === "permission.rejected"
          ? { ...tool, status: "denied", detail: inputs.get(data.id) ?? "" }
          : { ...tool, status: "failed", detail: `${data.error.type}: ${data.error.message}` }
      case "session.step.ended": {
        const { input, output, reasoning, cache } = data.tokens
        return { type: "usage", inputTokens: input + cache.read + cache.write, outputTokens: output + reasoning, costUsd: data.cost }
      }
      case "session.execution.succeeded":
        return { type: "completed" }
      case "session.execution.failed": {
        const kind = data.error.type === "provider.auth" ? "auth" : String(data.error.type).startsWith("provider.") ? "infrastructure" : "agent"
        return { type: "failed", kind, message: `${data.error.type}: ${data.error.message}` }
      }
      case "stream.lost":
        return { type: "failed", kind: "infrastructure", message: data.message }
      case "session.text.delta":
      case "session.reasoning.delta":
      case "session.tool.progress":
      case "session.retry.scheduled":
        return { type: "activity" }
      default:
        return undefined
    }
  }
}
