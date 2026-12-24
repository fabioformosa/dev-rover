import { spawn } from "node:child_process"
import path from "node:path"
import { fileURLToPath } from "node:url"
import type { Plugin } from "@opencode/plugin"
import {
  UiRuntime,
  type HostMcpServer,
  type HostMcpStatus,
  type HostProvider,
  type HostSkill,
  type UiHost,
  type UiRuntimeOptions,
} from "../ui/server/index.ts"
import { packageRoot, readPackageVersion } from "./bot.ts"
import { UI_REPLY_KEY } from "./prompts.ts"
import { OpenCodeTools } from "./tools.ts"

export const UI_COMMAND = "dev-rover-ui"
export const UI_USAGE = "Usage: /dev-rover-ui — opens the local dev-rover UI and prints its one-time URL. It takes no arguments or flags."

/** The built browser bundle, resolved relative to the installed dev-rover plugin module. */
export function resolveUiAssetRoot(moduleUrl = import.meta.url): string {
  const from = moduleUrl.startsWith("file:") ? path.dirname(fileURLToPath(moduleUrl)) : path.dirname(moduleUrl)
  return path.join(packageRoot(from), "dist", "ui")
}

/** Launches the user's default browser with the loopback URL. Best-effort; the runtime swallows failures. */
export function openDefaultBrowser(url: string): Promise<void> {
  return new Promise((resolve, reject) => {
    let command: string
    let args: string[]
    if (process.platform === "win32") {
      command = "cmd"
      args = ["/c", "start", "", url]
    } else if (process.platform === "darwin") {
      command = "open"
      args = [url]
    } else {
      command = "xdg-open"
      args = [url]
    }
    try {
      const child = spawn(command, args, { stdio: "ignore", detached: true, windowsHide: true })
      child.once("error", reject)
      child.once("spawn", () => {
        child.unref()
        resolve()
      })
    } catch (error) {
      reject(error instanceof Error ? error : new Error(String(error)))
    }
  })
}

type OpenCodeEnvironmentContext = Partial<Pick<Plugin.Context, "mcp" | "tool" | "skill" | "model" | "provider">>

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function hostMcpStatus(raw: unknown): HostMcpStatus {
  switch (raw) {
    case "connected": return "connected"
    case "pending": return "pending"
    case "disabled": return "disabled"
    case "failed": return "failed"
    case "needs_auth": return "auth_required"
    case "auth_required": return "auth_required"
    default: return "unknown"
  }
}

function rawMcpError(server: Record<string, unknown>, rawStatus: unknown): string | undefined {
  if (isRecord(rawStatus) && typeof rawStatus.error === "string") return rawStatus.error
  return typeof server.error === "string" ? server.error : undefined
}

function mapMcpServer(server: unknown): HostMcpServer | undefined {
  if (!isRecord(server)) return undefined
  const name = typeof server.name === "string" ? server.name : ""
  if (!name) return undefined
  const rawStatus = server.status
  const status = isRecord(rawStatus) ? rawStatus.status : rawStatus
  const errorValue = rawMcpError(server, rawStatus)
  const title = typeof server.title === "string" && server.title.length > 0 ? server.title : undefined
  return {
    name,
    ...(title ? { title } : {}),
    status: hostMcpStatus(status),
    ...(errorValue && errorValue.length > 0 ? { error: errorValue } : {}),
  }
}

function mcpEnvironment(ctx: OpenCodeEnvironmentContext, location: { directory: string }): Pick<UiHost, "listMcpServers"> {
  const mcp = ctx.mcp
  if (typeof mcp?.list !== "function") return {}
  return {
    listMcpServers: async () => {
      const result = await mcp.list({ location })
      return (result.data ?? []).map(mapMcpServer).filter((server): server is HostMcpServer => server !== undefined)
    },
  }
}

function toolEnvironment(
  ctx: OpenCodeEnvironmentContext,
  sessionID: () => string | undefined,
): Pick<UiHost, "listMcpTools" | "callMcpTool"> {
  const tool = ctx.tool
  if (typeof tool?.list !== "function") return {}
  return {
    listMcpTools: async () => {
      const list = await tool.list()
      const grouped: Record<string, string[]> = {}
      for (const entry of list) {
        const namespace = entry.options?.namespace
        if (typeof namespace !== "string" || namespace.length === 0) continue
        const name = typeof entry.name === "string" ? entry.name : String(entry.name ?? "")
        if (!name) continue
        const tools = grouped[namespace] ?? []
        if (!tools.includes(name)) tools.push(name)
        grouped[namespace] = tools
      }
      return grouped
    },
    callMcpTool: async (server, name, args) => {
      const id = sessionID()
      if (!id) throw new Error("Run /dev-rover-ui from a session before calling an MCP tool from the Connect connection tests.")
      return new OpenCodeTools({ tool } as Pick<Plugin.Context, "tool">, id).call(server, name, args)
    },
  }
}

function skillEnvironment(ctx: OpenCodeEnvironmentContext, location: { directory: string }): Pick<UiHost, "listSkills"> {
  const skill = ctx.skill
  if (typeof skill?.list !== "function") return {}
  return {
    listSkills: async (): Promise<HostSkill[]> => {
      const result = await skill.list({ location })
      return (result.data ?? []).map((entry) => ({
        id: String(entry.id),
        name: String(entry.name),
        ...(typeof entry.description === "string" && entry.description.length > 0 ? { description: entry.description } : {}),
      }))
    },
  }
}

type ProviderGroup = { providerID: string; name?: string; models: Array<{ id: string; name?: string }> }

function providerNames(providers: ReadonlyArray<{ readonly id: unknown; readonly name?: unknown }>): Map<string, string> {
  const names = new Map<string, string>()
  for (const provider of providers) {
    const id = String(provider.id)
    if (typeof provider.name === "string" && provider.name.length > 0) names.set(id, provider.name)
  }
  return names
}

function addProviderModel(grouped: Map<string, ProviderGroup>, entry: { providerID: unknown; id: unknown; name?: unknown }, names: Map<string, string>): void {
  const providerID = String(entry.providerID)
  let group = grouped.get(providerID)
  if (!group) {
    const name = names.get(providerID)
    group = { providerID, ...(name ? { name } : {}), models: [] }
    grouped.set(providerID, group)
  }
  const id = String(entry.id)
  const name = typeof entry.name === "string" && entry.name.length > 0 ? entry.name : undefined
  group.models.push({ id, ...(name ? { name } : {}) })
}

function providerEnvironment(ctx: OpenCodeEnvironmentContext, location: { directory: string }): Pick<UiHost, "listProviders"> {
  const model = ctx.model
  if (typeof model?.list !== "function") return {}
  return {
    listProviders: async (): Promise<HostProvider[]> => {
      const [models, providers] = await Promise.all([
        model.list({ location }),
        typeof ctx.provider?.list === "function" ? ctx.provider.list({ location }) : Promise.resolve({ data: [] }),
      ])
      const names = providerNames(providers.data ?? [])
      const grouped = new Map<string, ProviderGroup>()
      for (const entry of models.data ?? []) addProviderModel(grouped, entry, names)
      return [...grouped.values()]
    },
  }
}

export interface OpenCodeUiHostOptions {
  /** The session the `/dev-rover-ui` command runs in; safe MCP tool calls are made for it. */
  readonly sessionID?: () => string | undefined
}

/** Implements the host port from the running OpenCode plugin context. */
export function createOpenCodeUiHost(
  ctx: Pick<Plugin.Context, "location"> & OpenCodeEnvironmentContext,
  options: OpenCodeUiHostOptions = {},
): UiHost {
  const directory = ctx.location.project.directory
  const location = { directory }
  const cleanup = new Set<() => void | Promise<void>>()
  const environment = {
    ...mcpEnvironment(ctx, location),
    ...toolEnvironment(ctx, options.sessionID ?? (() => undefined)),
    ...skillEnvironment(ctx, location),
    ...providerEnvironment(ctx, location),
  }

  return {
    project: {
      directory,
      name: path.basename(path.resolve(directory)) || "project",
    },
    version: readPackageVersion(),
    assetRoot: resolveUiAssetRoot(),
    openBrowser: (url) => openDefaultBrowser(url),
    registerDisposal(dispose) {
      cleanup.add(dispose)
      return () => cleanup.delete(dispose)
    },
    ...environment,
    doctor: {
      ...(ctx.model
        ? { models: async () => (await ctx.model!.list({ location: { directory } })).data.map((model) => `${model.providerID}/${model.id}`) }
        : {}),
      ...(ctx.skill
        ? { skills: async () => (await ctx.skill!.list({ location: { directory } })).data.map((skill) => String(skill.id)) }
        : {}),
    },
  }
}

export interface UiCommandDefinition {
  readonly name: string
  readonly description: string
  readonly execute: (input: { sessionID: string; prompt: { text: string } }) => Promise<void>
}

export interface DevRoverUi {
  readonly command: UiCommandDefinition
  readonly host: UiHost
  readonly runtime: UiRuntime
  dispose(): Promise<void>
}

/** Builds the `/dev-rover-ui` command around a host and runtime. */
export function registerDevRoverUi(
  ctx: Pick<Plugin.Context, "session">,
  host: UiHost,
  options: UiRuntimeOptions = {},
): DevRoverUi {
  const runtime = new UiRuntime(host, options)
  const command: UiCommandDefinition = {
    name: UI_COMMAND,
    description: "Open the embedded dev-rover UI: starts a loopback-only local server, prints the one-time URL and opens the default browser. Takes no arguments or flags.",
    async execute(input) {
      const text = input.prompt.text.trim()
      let reply: string
      if (text.length > 0) {
        reply = UI_USAGE
      } else {
        try {
          const result = await runtime.open()
          reply = `dev-rover UI: ${result.url}`
        } catch {
          reply = "dev-rover UI could not start."
        }
      }
      try {
        await ctx.session.synthetic({
          sessionID: input.sessionID,
          text: reply,
          description: reply,
          resume: false,
          metadata: { [UI_REPLY_KEY]: true },
        })
      } catch (error) {
        console.error(`[dev-rover] could not print the UI address: ${String(error)}`)
      }
    },
  }
  return { command, host, runtime, dispose: () => runtime.dispose() }
}

/** Creates the OpenCode-hosted UI command and its cleanup. */
export function createDevRoverUi(ctx: Pick<Plugin.Context, "session" | "location"> & OpenCodeEnvironmentContext): DevRoverUi {
  let sessionID: string | undefined
  const host = createOpenCodeUiHost(ctx, { sessionID: () => sessionID })
  const ui = registerDevRoverUi(ctx, host)
  const execute = ui.command.execute
  return {
    command: {
      ...ui.command,
      async execute(input) {
        sessionID = input.sessionID
        await execute(input)
      },
    },
    host: ui.host,
    runtime: ui.runtime,
    dispose: ui.dispose,
  }
}
