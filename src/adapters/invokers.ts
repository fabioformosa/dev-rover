import { shell, tail } from "./exec.ts"
import { expand, lookup, type Invoker, type Step } from "./operations.ts"

/** Calls the tools of MCP servers configured in OpenCode. The plugin provides it. */
export interface ToolCaller {
  call(server: string, tool: string, args: unknown): Promise<unknown>
  /** The tools a server offers; empty when the server is not configured or not connected. */
  tools(server: string): Promise<string[]>
}

/** Steps as tools of one MCP server: `tool` and `args`. */
export class McpInvoker implements Invoker {
  private readonly caller: ToolCaller | undefined
  private readonly server: string

  constructor(caller: ToolCaller | undefined, server: string) {
    this.caller = caller
    this.server = server
  }

  async invoke(step: Step, call: { args: unknown }): Promise<unknown> {
    if (!step.tool) throw new Error(`a step of an "mcp" adapter needs "tool"`)
    if (!this.caller) throw new Error("this OpenCode cannot call MCP tools")
    return this.caller.call(this.server, step.tool, call.args)
  }
}

/** A word that is safe to put in a command line as it is. */
const PLAIN = /^[\w.:/@+=,-]*$/

/**
 * Steps as shell commands: `run`, with `{name}` interpolation of plain words only; the scope goes
 * on stdin as JSON (or `stdin`), and the answer is read from stdout. A non-zero exit fails the step.
 */
export class CommandInvoker implements Invoker {
  private readonly cwd: string
  private readonly signal: AbortSignal | undefined

  constructor(cwd: string, signal?: AbortSignal) {
    this.cwd = cwd
    this.signal = signal
  }

  async invoke(step: Step, call: { stdin?: string; cwd?: string; scope: Record<string, unknown> }): Promise<unknown> {
    if (!step.run) throw new Error(`a step of a "command" adapter needs "run"`)
    const unsafe = [...step.run.matchAll(/\{([A-Za-z_$][\w$]*(?:\.[\w$]+)*)\}/g)]
      .map((match) => match[1]!)
      .filter((path) => {
        const value = lookup(call.scope, path)
        if (value === undefined || value === null) return false
        if (typeof value !== "string" && typeof value !== "number" && typeof value !== "boolean") return true
        return !PLAIN.test(String(value))
      })
    if (unsafe.length > 0) throw new Error(`{${unsafe.join("}, {")}} cannot go into a command line as it is: read it from stdin (JSON) instead`)
    const command = String(await expand(step.run, call.scope))
    const result = await shell(command, {
      cwd: call.cwd ?? this.cwd,
      input: call.stdin ?? JSON.stringify(call.scope),
      ...(step.timeout ? { timeout: step.timeout * 1000 } : {}),
      ...(this.signal ? { signal: this.signal } : {}),
    })
    if (result.cleanupFailed) {
      throw new Error(`\`${command}\` cleanup failed: ${result.cleanupDiagnostic ?? "containment cleanup failed"}`)
    }
    if (result.code !== 0) throw new Error(`\`${command}\` exited with ${result.code}: ${tail(result.stderr || result.stdout, 10)}`)
    return result.stdout
  }
}
