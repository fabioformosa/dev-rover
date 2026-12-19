import type { Plugin } from "@opencode/plugin"
import type { ToolCaller } from "../adapters/invokers.ts"

type Context = Pick<Plugin.Context, "tool">
type Tool = Awaited<ReturnType<Plugin.Context["tool"]["list"]>>[number]

export const GITHUB_ISSUES_MCP_SETUP = 'Enable the `issues` toolset and the `issue_dependencies` feature. For a remote GitHub MCP server, add `"X-MCP-Features": "issue_dependencies"` to its `headers` in `opencode.json(c)`; if that header already exists, append `issue_dependencies` to its comma-separated list. For a local server, set `GITHUB_FEATURES=issue_dependencies` (or add the feature to the existing list).'

/**
 * How long an MCP tool may take before dev-rover gives up on it. An MCP server can hang for its own
 * configured timeout (ten minutes for some), and the launch does these lookups *before* it asks the
 * human: a server that does not answer must not freeze a launch that nothing shows on the card.
 */
const CALL_TIMEOUT_MS = 60_000

/**
 * The MCP tools OpenCode offers, called directly by the "mcp" adapters: no model, no tokens. A tool
 * of server `jira` is found by its namespace and name, or by the id `jira_<name>`.
 */
export class OpenCodeTools implements ToolCaller {
  private readonly ctx: Context
  private readonly sessionID: string
  /** The run's signal: a stop reaches the MCP call instead of waiting for the server. */
  private readonly signal: AbortSignal | undefined
  private readonly timeout: number
  private calls = 0

  /** `sessionID`: the session the calls are made for (the main session of the command). */
  constructor(ctx: Context, sessionID: string, options: { signal?: AbortSignal; timeout?: number } = {}) {
    this.ctx = ctx
    this.sessionID = sessionID
    this.signal = options.signal
    this.timeout = options.timeout ?? CALL_TIMEOUT_MS
  }

  async tools(server: string): Promise<string[]> {
    return (await this.ctx.tool.list()).filter((tool) => serverOf(tool) === server).map((tool) => tool.name)
  }

  async call(server: string, name: string, args: unknown): Promise<unknown> {
    const stopped = () => new Error(`MCP server "${server}" did not answer tool "${name}": the run was stopped`)
    const tool = (await this.ctx.tool.list()).find((candidate) => serverOf(candidate) === server && candidate.name === name)
      ?? (await this.ctx.tool.list()).find((candidate) => candidate.id === `${server}_${name}`)
    if (!tool) throw new Error(`MCP server "${server}" has no tool "${name}" in this OpenCode: is the server configured and connected (/mcps)?`)
    if (this.signal?.aborted) throw stopped()
    const controller = new AbortController()
    const stop = () => controller.abort()
    this.signal?.addEventListener("abort", stop, { once: true })
    const timer = setTimeout(stop, this.timeout)
    timer.unref?.()
    // The signal may have aborted while the tools were being listed.
    if (this.signal?.aborted) stop()
    // The call and a bound: a server that ignores the signal would still hold the caller forever.
    const aborted = new Promise<never>((_, reject) => {
      controller.signal.addEventListener("abort", () => reject(this.signal?.aborted
        ? stopped()
        : new Error(`MCP server "${server}" did not answer tool "${name}" within ${seconds(this.timeout)}`)), { once: true })
    })
    const call = tool.execute(args as never, {
      sessionID: this.sessionID as never,
      agent: "build" as never,
      messageID: `msg_dev-rover-${Date.now()}` as never,
      id: `call_dev-rover_${++this.calls}` as never,
      signal: controller.signal,
      progress: async () => {},
      // ToolContext requires the nested call handle; an MCP tool call never calls another tool.
      tool: {
        call: () => {
          throw new Error("dev-rover never calls another tool from inside an MCP tool call")
        },
      },
    })
    call.catch(() => {})
    try {
      const result = await Promise.race([call, aborted])
      if (result.output !== undefined) return result.output
      if (typeof result.content === "string") return result.content
      return (result.content ?? []).map((part) => ("text" in part ? part.text : "")).join("")
    } finally {
      clearTimeout(timer)
      this.signal?.removeEventListener("abort", stop)
    }
  }
}

function seconds(ms: number): string {
  if (ms < 1000) return `${ms} ms`
  const value = ms / 1000
  return `${Number.isInteger(value) ? value : value.toFixed(1)} s`
}

function serverOf(tool: Tool): string | undefined {
  return tool.options?.namespace
}
