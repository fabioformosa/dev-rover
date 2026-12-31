import { spawn, spawnSync } from "node:child_process"
import { randomBytes } from "node:crypto"
import { once } from "node:events"
import { existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import path from "node:path"
import { createInterface } from "node:readline"
import { fileURLToPath } from "node:url"
import { OpenCode, type OpenCodeClient } from "@opencode/client"
import { Service } from "@opencode/client/service"
import type { McpServer } from "../src/contract.ts"
import { alive, killTree } from "../src/process.ts"
import { within } from "../src/turn.ts"

export type HostKind = "embedded" | "server"
export type Api = OpenCodeClient

/** A directory: OpenCode skips a configured plugin that is a single file, and says nothing. */
export const COMPANION = fileURLToPath(new URL("./companion", import.meta.url))
const EMBEDDED = fileURLToPath(new URL("./embedded-host.ts", import.meta.url))
const EXECUTABLE = fileURLToPath(new URL("../node_modules/@opencode/cli/bin/opencode.exe", import.meta.url))

export interface HostOptions {
  /** Written as the user's global configuration, so that both hosts have to discover it. */
  config: Record<string, unknown>
  /** Embedded only: keep the durable events, which `session.log` replays. The CLI has no such option. */
  persistEvents?: boolean
  /** Configuration of the runtime, not of the user: it wins over every discovered file and touches none. */
  overlay?: Record<string, unknown>
  /** A second host on the same home, next to the first: its own state directory and, if named, its own database. */
  second?: { database?: string }
}

export interface Host {
  kind: HostKind
  api: Api
  pid: number
  startupMs: number
  /**
   * The way the package offers: `Service.stop` or the close of the SDK. On Windows `Service.stop` is a
   * SIGTERM, which ends the process at once: only on POSIX does the server get to clean up.
   * Returns what was left of its process tree.
   */
  stop(): Promise<{ outlived: string[] }>
  /** As if it had crashed: no cleanup, and its children are left alone. */
  crash(): Promise<void>
  /** Ended by one of the above. Its pid may belong to another process by now. */
  ended(): boolean
}

/** Whatever happens to the experiment, its hosts end with it: a service is detached and would stay. */
const running = new Set<number>()
process.on("exit", () => {
  for (const pid of running) killTree(pid)
})
for (const signal of ["SIGINT", "SIGTERM"] as const) process.once(signal, () => process.exit(130))

/** Ends what a host left behind, so that one probe cannot disturb the next, and names it. */
async function sweep(children: Array<{ pid: number; name: string }>): Promise<string[]> {
  await waitUntil(() => !children.some((child) => alive(child.pid)), 2_000)
  const outlived = children.filter((child) => alive(child.pid))
  for (const child of outlived) killTree(child.pid)
  return outlived.map((child) => child.name).sort()
}

async function waitUntil(done: () => boolean, limitMs: number): Promise<boolean> {
  const deadline = performance.now() + limitMs
  while (!done()) {
    if (performance.now() > deadline) return false
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
  return true
}

/** The real user's OpenCode, its home, its service and this session's variables must not be reachable. */
export function isolatedEnv(home: string): Record<string, string> {
  return {
    HOME: home,
    USERPROFILE: home,
    OPENCODE_TEST_HOME: home,
    XDG_CONFIG_HOME: path.join(home, ".config"),
    XDG_DATA_HOME: path.join(home, ".local", "share"),
    XDG_STATE_HOME: path.join(home, ".local", "state"),
    XDG_CACHE_HOME: path.join(home, ".cache"),
    APPDATA: path.join(home, "AppData", "Roaming"),
    LOCALAPPDATA: path.join(home, "AppData", "Local"),
  }
}

/** What a host may inherit. OpenCode takes provider keys from the environment, and a model can read it with the shell. */
const INHERITED = /^(PATH|PATHEXT|SYSTEMROOT|SYSTEMDRIVE|WINDIR|COMSPEC|OS|TEMP|TMP|TMPDIR|HOME|USERPROFILE|USERNAME|USER|LOGNAME|SHELL|LANG|LC_\w+|TERM|PROGRAMFILES.*|PROGRAMDATA|NUMBER_OF_PROCESSORS|PROCESSOR_\w+|SPIKE_OPENCODE_MODEL)$/i

/** `Service.ensure` starts its process with this one's environment, so the variables have to go from here. */
export function scrubEnvironment(): void {
  for (const name of Object.keys(process.env)) if (!INHERITED.test(name)) delete process.env[name]
}

const DISCOVERED = [".opencode", ".claude", ".agents", "opencode.json", "opencode.jsonc", "AGENTS.md", "CLAUDE.md"]

/**
 * OpenCode looks for configuration and skills in every directory up to the root of the disk. A fixture
 * under the real home would load the real user's skills, so it is refused instead of measured.
 */
export function assertIsolated(directory: string): void {
  const machine = process.platform === "win32" ? path.join(process.env.SystemDrive ?? "C:", "\\ProgramData", "opencode") : "/etc/opencode"
  if (existsSync(machine)) throw new Error(`${machine} configures every OpenCode of this machine, the experiment included: run it elsewhere`)
  for (let current = path.dirname(directory); ; current = path.dirname(current)) {
    const found = DISCOVERED.find((name) => existsSync(path.join(current, name)))
    if (found) throw new Error(`${path.join(current, found)} would leak into the experiment: set TEMP (TMPDIR on POSIX) to a directory outside ${homedir()} and of any repository`)
    if (current === path.dirname(current)) return
  }
}

export const registrationFile = (home: string, state = "state") => path.join(home, ".local", state, "opencode", "service.json")
const databaseFile = (home: string, name = "opencode") => path.join(home, ".local", "share", "opencode", `${name}.db`)

export async function startHost(kind: HostKind, home: string, options: HostOptions): Promise<Host> {
  scrubEnvironment()
  const config = path.join(home, ".config", "opencode")
  mkdirSync(config, { recursive: true })
  writeFileSync(path.join(config, "opencode.json"), JSON.stringify({ update: "disable", snapshots: false, ...options.config }, null, 2))
  // The harness keeps personal skills in `skills/`; OpenCode looks for them here.
  if (existsSync(path.join(home, "skills")) && !existsSync(path.join(config, "skills"))) symlinkSync(path.join(home, "skills"), path.join(config, "skills"), "junction")
  return kind === "server" ? startServer(home, options) : startEmbedded(home, options)
}

async function startServer(home: string, options: HostOptions): Promise<Host> {
  const file = registrationFile(home, options.second ? "second-state" : "state")
  const env = {
    ...isolatedEnv(home),
    // The `file` of `ensure` says where to look, not where the service registers itself.
    ...(options.second ? { XDG_STATE_HOME: path.join(home, ".local", "second-state") } : {}),
    ...(options.overlay ? { OPENCODE_CONFIG_CONTENT: JSON.stringify(options.overlay) } : {}),
    ...(options.second?.database ? { OPENCODE_DB: databaseFile(home, options.second.database) } : {}),
  }
  const started = performance.now()
  // Without `--port 0` a second service of the same user asks for the port of the first one and fails.
  const registered = () => (existsSync(file) ? (JSON.parse(readFileSync(file, "utf8")) as { pid: number }).pid : undefined)
  const endpoint = await Service.ensure({ file, env, command: [EXECUTABLE, "serve", "--service", "--port", "0"] }).catch((error: unknown) => {
    const late = registered()
    if (late) killTree(late)
    throw error
  })
  const api = connect(endpoint)
  const { pid } = await api.server.info()
  running.add(pid)
  const rival = registered()
  if (rival !== pid) {
    // Stopping "the service" would then stop the other one and leave this one, and its turns, running.
    if (rival) killTree(rival)
    await kill(pid)
    throw new Error("one start left two servers: the one that answers is not the registered one")
  }
  const slowStart = performance.now() - started > 4_000
  return {
    kind: "server",
    api,
    pid,
    startupMs: Math.round(performance.now() - started),
    async stop() {
      const children = descendants(pid)
      await Service.stop({ file })
      const ended = await waitUntil(() => !alive(pid), 15_000)
      if (!ended) killTree(pid)
      running.delete(pid)
      const outlived = await sweep(children)
      // After 5 s without an answer `ensure` starts a second process, and that one can register now.
      if (slowStart && await waitUntil(() => registered() !== undefined, 5_000)) {
        await Service.stop({ file })
        outlived.push("a second server of the same start")
      }
      if (!ended) throw new Error("the server did not end within 15 s of its stop")
      return { outlived }
    },
    ended: () => !running.has(pid),
    crash: () => kill(pid),
  }
}

export function connect(endpoint: { url: string }): Api {
  const headers = Service.headers(endpoint as Parameters<typeof Service.headers>[0])
  return OpenCode.make({ baseUrl: endpoint.url, ...(headers ? { headers } : {}) })
}

async function kill(pid: number): Promise<void> {
  try {
    process.kill(pid, "SIGKILL")
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error
  }
  await waitUntil(() => !alive(pid), 15_000)
  running.delete(pid)
}

/** The tree below a process. */
export function descendants(root: number): Array<{ pid: number; name: string }> {
  const [command, args] = process.platform === "win32"
    ? ["powershell", ["-NoProfile", "-Command", "Get-CimInstance Win32_Process | ForEach-Object { \"$($_.ProcessId) $($_.ParentProcessId) $($_.Name)\" }"]] as const
    : ["ps", ["-Ao", "pid=,ppid=,comm="]] as const
  const listed = spawnSync(command, [...args], { encoding: "utf8", windowsHide: true })
  if (listed.status !== 0) throw new Error(`the processes cannot be listed: ${listed.error?.message ?? listed.stderr}`)
  const rows = listed.stdout.split("\n").flatMap((line) => {
    const match = /^\s*(\d+)\s+(\d+)\s+(.+?)\s*$/.exec(line)
    return match ? [{ pid: Number(match[1]), parent: Number(match[2]), name: match[3]! }] : []
  })
  const found = new Set([root])
  for (let size = 0; size !== found.size;) {
    size = found.size
    for (const row of rows) if (found.has(row.parent)) found.add(row.pid)
  }
  return rows.filter((row) => row.pid !== root && found.has(row.pid)).map(({ pid, name }) => ({ pid, name }))
}

type Reply = { id: number; value?: unknown; error?: { name: string; message: string }; next?: unknown; done?: true }

/**
 * The SDK in a Node process of its own: its paths are fixed when it is imported, so one process cannot
 * serve two homes, and a host that is closed or killed must not take the harness with it.
 */
async function startEmbedded(home: string, options: HostOptions): Promise<Host> {
  const started = performance.now()
  const child = spawn(process.execPath, ["--no-warnings", EMBEDDED], {
    windowsHide: true,
    stdio: ["pipe", "pipe", "inherit"],
    env: { ...process.env, ...isolatedEnv(home) },
  })
  running.add(child.pid!)
  child.stdin.on("error", () => {})
  const exited = once(child, "exit")
  void exited.then(() => running.delete(child.pid!))
  const pending = new Map<number, (reply: Reply) => void>()
  const send = (message: unknown) => child.stdin.write(`${JSON.stringify(message)}\n`)
  createInterface({ input: child.stdout }).on("line", (line) => {
    const reply = JSON.parse(line) as Reply
    pending.get(reply.id)?.(reply)
  })
  void exited.then(() => {
    for (const settle of pending.values()) settle({ id: 0, error: { name: "HostClosed", message: "the embedded host ended" } })
  })

  let calls = 0
  const call = (method: string[], args: unknown[]) => new Promise<unknown>((resolve, reject) => {
    const id = ++calls
    pending.set(id, (reply) => {
      pending.delete(id)
      if (reply.error) reject(Object.assign(new Error(reply.error.message), { name: reply.error.name }))
      else resolve(reply.value)
    })
    send({ id, method, args })
  })
  // `subscribe` takes its signal with the input, `log` as a request option.
  async function* stream(method: string[], [input, request]: Array<{ signal?: AbortSignal } | undefined>) {
    const id = ++calls
    const queue: Reply[] = []
    let wake = () => {}
    pending.set(id, (reply) => {
      queue.push(reply)
      wake()
    })
    const signal = input?.signal ?? request?.signal
    const cancel = () => queue.push({ id, done: true }) && wake()
    signal?.addEventListener("abort", cancel, { once: true })
    send({ id, method, args: [{ ...input, signal: undefined }] })
    try {
      for (;;) {
        const reply = queue.shift()
        if (!reply) await new Promise<void>((resolve) => (wake = resolve))
        else if (reply.done) return
        else if (reply.error) throw Object.assign(new Error(reply.error.message), { name: reply.error.name })
        else yield reply.next
      }
    } finally {
      pending.delete(id)
      signal?.removeEventListener("abort", cancel)
      send({ cancel: id })
    }
  }
  const proxy = (method: string[]): unknown => new Proxy(() => {}, {
    // Not a promise, although every other name is a method.
    get: (_, name) => (typeof name === "string" && name !== "then" ? proxy([...method, name]) : undefined),
    apply: (_, __, args: unknown[]) => (["subscribe", "log"].includes(method.at(-1)!) ? stream(method, args as never) : call(method, args)),
  })

  const api = proxy([]) as Api
  try {
    // Without a path the SDK keeps its database in memory, and every session ends with the host.
    await call(["start"], [{ database: { path: databaseFile(home, options.second?.database) }, events: { persist: options.persistEvents ?? false }, ...(options.overlay ? { config: { content: JSON.stringify(options.overlay) } } : {}) }])
  } catch (error) {
    killTree(child.pid!)
    throw error
  }
  return {
    kind: "embedded",
    api,
    pid: child.pid!,
    startupMs: Math.round(performance.now() - started),
    async stop() {
      const children = descendants(child.pid!)
      child.stdin.end()
      if (await within(exited, 15_000)) return { outlived: await sweep(children) }
      killTree(child.pid!)
      throw new Error("the embedded host did not end within 15 s of its close")
    },
    crash: () => kill(child.pid!),
    ended: () => !running.has(child.pid!),
  }
}

export interface ModelEndpoint {
  url: string
  key: string
}

/** Whatever else OpenCode finds on the machine, only this provider is called. */
export const onlyProvider = (id: string) => [{ action: "provider.use", resource: "*", effect: "deny" }, { action: "provider.use", resource: id, effect: "allow" }]

/** The user's configuration for the scripted model. Two variants, to see which one a session gets. */
export function scriptedConfig(model: ModelEndpoint, options: { mcp?: McpServer[]; plugins?: string[]; withoutKey?: boolean } = {}): Record<string, unknown> {
  return {
    model: "scripted/main",
    policies: onlyProvider("scripted"),
    providers: {
      scripted: {
        name: "Scripted",
        package: "@opencode/ai/providers/openai-compatible",
        settings: { baseURL: model.url, ...(options.withoutKey ? {} : { apiKey: model.key }) },
        models: Object.fromEntries(["main", "other"].map((id) => [id, {
          name: id,
          capabilities: { tools: true, input: ["text"], output: ["text"] },
          variants: [{ id: "low", body: { reasoning_effort: "low" } }, { id: "high", body: { reasoning_effort: "high" } }],
        }])),
      },
    },
    ...extras(options),
  }
}

export function extras(options: { mcp?: McpServer[]; plugins?: string[] }): Record<string, unknown> {
  return {
    ...(options.mcp?.length ? { mcp: { servers: Object.fromEntries(options.mcp.map((server) => [server.name, { type: "local", command: [server.command, ...server.args] }])) } } : {}),
    ...(options.plugins?.length ? { plugins: options.plugins } : {}),
  }
}

export const newKey = () => `scripted-${randomBytes(12).toString("hex")}`

/** Agents, skills and models fill in after the first use of a directory: a first read can be empty. */
export async function catalogReady(api: Api, directory: string, wanted: { model?: string; skill?: string }, limitMs = 60_000): Promise<{ ms: number; firstReadComplete: boolean; skills: string[] }> {
  const started = performance.now()
  const location = { directory }
  for (let reads = 0; ; reads++) {
    const [models, skills] = await Promise.all([api.model.list({ location }), api.skill.list({ location })])
    const ids = skills.data.map((skill) => String(skill.id))
    const found = (!wanted.model || models.data.some((model) => `${model.providerID}/${model.id}` === wanted.model)) && (!wanted.skill || ids.includes(wanted.skill))
    const ms = Math.round(performance.now() - started)
    if (found) return { ms, firstReadComplete: reads === 0, skills: ids }
    if (ms > limitMs) throw new Error(`the catalog of ${directory} has no ${wanted.model ?? ""} ${wanted.skill ?? ""} after ${limitMs} ms`)
    await new Promise((resolve) => setTimeout(resolve, 50))
  }
}

/** Calls the companion plugin as loaded for a directory. Plugins load after the server answers, so an early call is repeated. */
export function companion(api: Api, directory: string, limitMs = 60_000) {
  return async (method: string, input: object): Promise<Record<string, any>> => {
    const deadline = performance.now() + limitMs
    for (;;) {
      try {
        const reply = await api.rpc.call({ rpcID: "spike-companion", method, input, location: { directory } } as never) as { output: Record<string, any> }
        return reply.output
      } catch (error) {
        if (!String(error).includes("RPC is unavailable") || performance.now() > deadline) throw error
        await new Promise((resolve) => setTimeout(resolve, 50))
      }
    }
  }
}
