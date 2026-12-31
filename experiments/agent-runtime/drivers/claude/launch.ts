import { query, type CanUseTool, type McpServerConfig, type Options, type SDKMessage, type SDKUserMessage } from "@anthropic-ai/claude-agent-sdk"
import { execFileSync, spawn, type ChildProcess } from "node:child_process"
import { once } from "node:events"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { createRequire } from "node:module"
import { tmpdir } from "node:os"
import path from "node:path"
import { createInterface } from "node:readline"
import { alive, killTree } from "../../src/process.ts"
import { within } from "../../src/turn.ts"

/** The options both transports accept, with the names of the SDK. */
export interface Launch {
  directory: string
  env: Record<string, string | undefined>
  model: string
  effort?: "low" | "medium" | "high" | "xhigh" | "max"
  instructions?: string
  settingSources?: Array<"user" | "project" | "local">
  permissionMode: "dontAsk" | "default" | "plan" | "acceptEdits"
  allowedTools?: string[]
  disallowedTools?: string[]
  /** The built-in tools that exist at all; without it, all of them. */
  tools?: string[]
  readable?: string[]
  mcpServers?: Record<string, McpServerConfig>
  strictMcp?: boolean
  /** SDK only. The default needs Claude Code 2.1.326; `argv` puts the servers on the command line. */
  mcpDelivery?: "initialize" | "argv"
  resume?: string
  maxBudgetUsd?: number
  schema?: Record<string, unknown>
  /** SDK only. */
  canUseTool?: CanUseTool
  /** CLI only: skips hooks, skills, CLAUDE.md and the subscription login. */
  bare?: boolean
}

export interface ClaudeSession {
  pids(): readonly number[]
  /** One turn: every message up to the `result`. It just ends after an interruption that left none. */
  send(text: string): AsyncGenerator<SDKMessage>
  interrupt(): Promise<void>
  close(): Promise<void>
  stderr(): string
}

export type Transport = "sdk" | "cli"

const require = createRequire(import.meta.url)
const SDK_MANIFEST = path.join(path.dirname(require.resolve("@anthropic-ai/claude-agent-sdk")), "package.json")
export const SDK_VERSION = (JSON.parse(readFileSync(SDK_MANIFEST, "utf8")) as { version: string }).version

/** The executable that npm installs with the SDK. */
export function bundledExecutable(): string {
  const name = process.platform === "win32" ? "claude.exe" : "claude"
  return createRequire(require.resolve("@anthropic-ai/claude-agent-sdk")).resolve(`@anthropic-ai/claude-agent-sdk-${process.platform}-${process.arch}/${name}`)
}

/** The `claude` of the user, or the one named by `CLAUDE_BIN`. */
export function installedExecutable(): string {
  if (process.env.CLAUDE_BIN) return process.env.CLAUDE_BIN
  const [command, args] = process.platform === "win32" ? ["where.exe", ["claude.exe"]] as const : ["which", ["claude"]] as const
  return execFileSync(command, [...args], { encoding: "utf8", windowsHide: true }).split(/\r?\n/)[0]!.trim()
}

export function versionOf(executable: string): string {
  return execFileSync(executable, ["--version"], { encoding: "utf8", windowsHide: true }).trim().split(" ")[0]!
}

/** The environment of the user without any Claude or Anthropic variable: each run adds what it means to test. */
export function cleanEnvironment(home: string, extra: Record<string, string> = {}): Record<string, string | undefined> {
  const inherited = Object.entries(process.env).filter(([name]) => !/^(ANTHROPIC|CLAUDE)/i.test(name))
  return {
    ...Object.fromEntries(inherited),
    CLAUDE_CONFIG_DIR: home,
    CLAUDE_CODE_DISABLE_AUTO_MEMORY: "1",
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
    DISABLE_AUTOUPDATER: "1",
    ...extra,
  }
}

export function open(transport: Transport, executable: string, launch: Launch): ClaudeSession {
  return transport === "sdk" ? openSdk(executable, launch) : openCli(executable, launch)
}

/** One process for the whole session, fed through the streaming input of `query()`. */
function openSdk(executable: string, launch: Launch): ClaudeSession {
  const children: ChildProcess[] = []
  let stderr = ""
  const input = queue<SDKUserMessage>()
  const options: Options = {
    cwd: launch.directory,
    env: launch.env,
    model: launch.model,
    permissionMode: launch.permissionMode,
    pathToClaudeCodeExecutable: executable,
    strictMcpConfig: launch.strictMcp ?? true,
    systemPrompt: { type: "preset", preset: "claude_code", ...(launch.instructions ? { append: launch.instructions } : {}) },
    // The same spawn as the default one, but it exposes the process.
    spawnClaudeCodeProcess: ({ command, args, cwd, env, signal }) => {
      const child = spawn(command, args, { cwd, env: env as NodeJS.ProcessEnv, signal, windowsHide: true, stdio: ["pipe", "pipe", "pipe"] })
      child.stderr.on("data", (chunk) => (stderr = `${stderr}${chunk}`.slice(-4_000)))
      child.on("error", () => {})
      children.push(child)
      return child
    },
    ...(launch.effort ? { effort: launch.effort } : {}),
    ...(launch.settingSources ? { settingSources: launch.settingSources } : {}),
    ...(launch.allowedTools ? { allowedTools: launch.allowedTools } : {}),
    ...(launch.disallowedTools ? { disallowedTools: launch.disallowedTools } : {}),
    ...(launch.tools ? { tools: launch.tools } : {}),
    ...(launch.readable ? { additionalDirectories: launch.readable } : {}),
    ...(launch.mcpServers ? { mcpServers: launch.mcpServers } : {}),
    ...(launch.mcpDelivery ? { mcpServersDelivery: launch.mcpDelivery } : {}),
    ...(launch.resume ? { resume: launch.resume } : {}),
    ...(launch.maxBudgetUsd ? { maxBudgetUsd: launch.maxBudgetUsd } : {}),
    ...(launch.schema ? { outputFormat: { type: "json_schema", schema: launch.schema } } : {}),
    ...(launch.canUseTool ? { canUseTool: launch.canUseTool } : {}),
  }
  const session = query({ prompt: input, options })
  return {
    pids: () => children.flatMap((child) => child.pid ?? []),
    stderr: () => stderr,
    async *send(text) {
      input.push({ type: "user", message: { role: "user", content: text }, parent_tool_use_id: null })
      for (;;) {
        // Not `for await`: leaving that loop would close the session after the first turn.
        const { value, done } = await session.next()
        if (done) return
        yield value
        if (value.type === "result") return
      }
    },
    async interrupt() {
      await session.interrupt()
    },
    async close() {
      input.end()
      session.close()
      await within(Promise.all(children.map(ended)), 10_000)
      children.forEach((child) => child.pid && killTree(child.pid))
    },
  }
}

/** One process per turn: `claude -p`, then `claude -p --resume <id>`. */
function openCli(executable: string, launch: Launch): ClaudeSession {
  const scratch = mkdtempSync(path.join(tmpdir(), "claude-cli-"))
  const file = (name: string, content: string) => {
    const target = path.join(scratch, name)
    writeFileSync(target, content)
    return target
  }
  const children: ChildProcess[] = []
  let stderr = ""
  let resume = launch.resume
  let interrupted = false
  const base = [
    "-p", "--output-format", "stream-json", "--verbose",
    "--model", launch.model,
    "--permission-mode", launch.permissionMode,
    ...(launch.strictMcp ?? true ? ["--strict-mcp-config"] : []),
    ...(launch.bare ? ["--bare"] : []),
    ...(launch.effort ? ["--effort", launch.effort] : []),
    ...(launch.settingSources ? ["--setting-sources", launch.settingSources.join(",")] : []),
    ...(launch.allowedTools?.length ? ["--allowedTools", launch.allowedTools.join(",")] : []),
    ...(launch.disallowedTools?.length ? ["--disallowedTools", launch.disallowedTools.join(",")] : []),
    ...(launch.tools ? ["--tools", launch.tools.join(",")] : []),
    ...(launch.readable?.length ? ["--add-dir", ...launch.readable] : []),
    ...(launch.maxBudgetUsd ? ["--max-budget-usd", String(launch.maxBudgetUsd)] : []),
    ...(launch.schema ? ["--json-schema", JSON.stringify(launch.schema)] : []),
    // Files, because a Windows command line is limited to 32,767 characters.
    ...(launch.instructions ? ["--append-system-prompt-file", file("instructions.md", launch.instructions)] : []),
    ...(launch.mcpServers ? ["--mcp-config", file("mcp.json", JSON.stringify({ mcpServers: launch.mcpServers }))] : []),
  ]
  return {
    pids: () => children.flatMap((child) => child.pid ?? []),
    stderr: () => stderr,
    async *send(text) {
      // The transcript of the previous turn is complete only once its process has ended.
      await Promise.all(children.map(ended))
      interrupted = false
      const child = spawn(executable, [...base, ...(resume ? ["--resume", resume] : [])], { cwd: launch.directory, env: launch.env as NodeJS.ProcessEnv, windowsHide: true, stdio: ["pipe", "pipe", "pipe"] })
      children.push(child)
      child.stdin.on("error", () => {})
      child.stderr.on("data", (chunk) => (stderr = `${stderr}${chunk}`.slice(-4_000)))
      child.stdin.end(text)
      let finished = false
      for await (const line of createInterface({ input: child.stdout })) {
        if (!line.startsWith("{")) continue
        const message = JSON.parse(line) as SDKMessage
        if ("session_id" in message && message.session_id) resume = message.session_id
        yield message
        if (message.type === "result") {
          finished = true
          break
        }
      }
      if (finished || interrupted) return
      await ended(child)
      throw new Error(`claude exited with ${child.exitCode} and no result: ${stderr.trim() || "nothing on stderr"}`)
    },
    async interrupt() {
      interrupted = true
      const child = children.at(-1)
      if (!child?.pid) return
      // Windows has no signal to deliver: the tree is ended by force.
      if (process.platform === "win32") killTree(child.pid)
      else child.kill("SIGINT")
    },
    async close() {
      if (!await within(Promise.all(children.map(ended)), 10_000)) children.forEach((child) => child.pid && killTree(child.pid))
      await Promise.all(children.map(ended))
      rmSync(scratch, { recursive: true, force: true })
    },
  }
}

async function ended(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null || !child.pid || !alive(child.pid)) return
  await once(child, "exit")
}

function queue<T>(): AsyncIterable<T> & { push(item: T): void; end(): void } {
  const items: T[] = []
  let over = false
  let wake = () => {}
  return {
    push(item) {
      items.push(item)
      wake()
    },
    end() {
      over = true
      wake()
    },
    async *[Symbol.asyncIterator]() {
      for (;;) {
        while (items.length > 0) yield items.shift()!
        if (over) return
        await new Promise<void>((resolve) => (wake = resolve))
      }
    },
  }
}
