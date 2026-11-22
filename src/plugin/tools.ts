import type { Plugin } from "@opencode/plugin"
import type { ToolCaller } from "../adapters/invokers.ts"

type Context = Pick<Plugin.Context, "tool">
type Tool = Awaited<ReturnType<Plugin.Context["tool"]["list"]>>[number]

export const GITHUB_ISSUES_MCP_SETUP = 'Enable the `issues` toolset and the `issue_dependencies` feature. For a remote GitHub MCP server, add `"X-MCP-Features": "issue_dependencies"` to its `headers` in `opencode.json(c)`; if that header already exists, append `issue_dependencies` to its comma-separated list. For a local server, set `GITHUB_FEATURES=issue_dependencies` (or add the feature to the existing list).'

/**
 * The MCP tools OpenCode offers, called directly by the "mcp" adapters: no model, no tokens. A tool
 * of server `jira` is found by its namespace and name, or by the id `jira_<name>`.
 */
export class OpenCodeTools implements ToolCaller {
  private ctx: Context
  private sessionID: string
  private calls = 0

  /** `sessionID`: the session the calls are made for (the main session of the command). */
  constructor(ctx: Context, sessionID: string) {
    this.ctx = ctx
    this.sessionID = sessionID
  }

  async tools(server: string): Promise<string[]> {
    return (await this.ctx.tool.list()).filter((tool) => serverOf(tool) === server).map((tool) => tool.name)
  }

  async call(server: string, name: string, args: unknown): Promise<unknown> {
    const tool = (await this.ctx.tool.list()).find((candidate) => serverOf(candidate) === server && candidate.name === name)
      ?? (await this.ctx.tool.list()).find((candidate) => candidate.id === `${server}_${name}`)
    if (!tool) throw new Error(`MCP server "${server}" has no tool "${name}" in this OpenCode: is the server configured and connected (/mcps)?`)
    const controller = new AbortController()
    const result = await tool.execute(args as never, {
      sessionID: this.sessionID as never,
      agent: "build" as never,
      messageID: `msg_dev-rover-${Date.now()}` as never,
      id: `call_dev-rover_${++this.calls}` as never,
      signal: controller.signal,
      progress: async () => {},
    })
    if (result.output !== undefined) return result.output
    if (typeof result.content === "string") return result.content
    return (result.content ?? []).map((part) => ("text" in part ? part.text : "")).join("")
  }
}

function serverOf(tool: Tool): string | undefined {
  return tool.options?.namespace
}
