import { spawn } from "node:child_process"
import path from "node:path"
import { fileURLToPath } from "node:url"
import type { Plugin } from "@opencode/plugin"
import { UiRuntime, type UiHost, type UiRuntimeOptions } from "../ui/server/index.ts"
import { packageRoot, readPackageVersion } from "./bot.ts"
import { UI_REPLY_KEY } from "./prompts.ts"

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

/** Implements the host port from the running OpenCode plugin context. */
export function createOpenCodeUiHost(ctx: Pick<Plugin.Context, "location" | "model" | "skill">): UiHost {
  const directory = ctx.location.project.directory
  const cleanup = new Set<() => void | Promise<void>>()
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
    doctor: {
      models: async () => (await ctx.model.list({ location: { directory } })).data.map((model) => `${model.providerID}/${model.id}`),
      skills: async () => (await ctx.skill.list({ location: { directory } })).data.map((skill) => String(skill.id)),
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
export function createDevRoverUi(ctx: Pick<Plugin.Context, "session" | "location" | "model" | "skill">): DevRoverUi {
  const host = createOpenCodeUiHost(ctx)
  return registerDevRoverUi(ctx, host)
}
