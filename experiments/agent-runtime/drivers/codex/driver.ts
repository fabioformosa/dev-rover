import { execFileSync, spawn } from "node:child_process"
import { globSync, mkdirSync, readFileSync } from "node:fs"
import { disposeFixture } from "../../src/run.ts"
import path from "node:path"
import { Codex, type ModelReasoningEffort } from "@openai/codex-sdk"
import { CASE_IDS, type AgentEvent, type AgentSession, type Driver, type McpServer, type SessionRequest } from "../../src/contract.ts"
import { Fixture, SKILL_ID } from "../../src/fixture.ts"
import { failure, streamEvent } from "./events.ts"
import { connect, manage, openServer, type Selection } from "./server.ts"
import { localResponses } from "./local.ts"

type Mode = "app" | "sdk" | "exec"
const modules = path.resolve(import.meta.dirname, "../../node_modules/@openai")

export function binary(): string {
  if (process.env.CODEX_PROBE_BIN) return path.resolve(process.env.CODEX_PROBE_BIN)
  const name = process.platform === "win32" ? "codex.exe" : "codex"
  const [file] = globSync(`codex-${process.platform}-${process.arch}/vendor/*/bin/${name}`, { cwd: modules })
  if (!file) throw Error("Install the experiment dependencies or set CODEX_PROBE_BIN to the native binary")
  return path.join(modules, file)
}

export function overrides(servers: McpServer[]) {
  return servers.flatMap(({ name, command, args }) => [
    `mcp_servers.${name}.command=${JSON.stringify(command)}`,
    `mcp_servers.${name}.args=${JSON.stringify(args)}`,
    ...(name === "fixture" ? ['mcp_servers.fixture.tools.fixture_lookup.approval_mode="approve"'] : []),
  ])
}

function config(args: string[]) { return args.flatMap(value => ["-c", value]) }
function sandbox(request: SessionRequest): "workspace-write" | "read-only" { return request.access === "write" ? "workspace-write" : "read-only" }
function settings(request: SessionRequest) {
  return [...overrides(request.mcp), `developer_instructions=${JSON.stringify(request.instructions)}`]
}

export function execArgs(request: SessionRequest, selection: Selection, resume?: string) {
  return ["exec", "--json", "--cd", request.directory, "--sandbox", sandbox(request), "--model", selection.model,
    ...config([...settings(request), 'approval_policy="never"', `model_reasoning_effort=${JSON.stringify(selection.effort)}`]),
    ...(resume ? ["resume", "--", resume] : []), "-"]
}

function launch(args: string[], cwd: string, env = environment()) {
  return spawn(binary(), args, { cwd, env, windowsHide: true, detached: process.platform !== "win32" })
}

// Use the runtime's local login. No API key fallback, no copying the login into a worktree.
function environment(isolatedHome?: string, scratch = isolatedHome) {
  const env: Record<string, string> = {}
  for (const [key, value] of Object.entries(process.env)) {
    if (value && /^(PATH|PATHEXT|HOME|USERPROFILE|APPDATA|LOCALAPPDATA|SYSTEMROOT|WINDIR|COMSPEC|TEMP|TMP|TMPDIR|LANG|SHELL|CODEX_HOME)$/i.test(key)) env[key] = value
  }
  if (isolatedHome) env.CODEX_HOME = env.HOME = env.USERPROFILE = isolatedHome
  if (scratch) {
    env.TEMP = env.TMP = env.TMPDIR = path.join(scratch, "tmp")
    mkdirSync(env.TMP, { recursive: true })
  }
  return env
}

export async function checkEmptyProfile(): Promise<never> {
  const fixture = new Fixture()
  try {
    const child = launch(["app-server", "-c", 'cli_auth_credentials_store="file"'], fixture.project, environment(fixture.home))
    const rpc = await connect(child, undefined, "empty")
    await rpc.close()
    throw Error("Unexpected authenticated profile")
  } finally { await disposeFixture(fixture) }
}

function localConfig(url: string) {
  return ['cli_auth_credentials_store="file"', 'model_provider="fixture"',
    `model_providers.fixture={ name="fixture", base_url="${url}", wire_api="responses", requires_openai_auth=false, request_max_retries=0, stream_max_retries=0 }`,
    ...(process.platform === "win32" ? ['windows.sandbox="unelevated"'] : []),
    'analytics.enabled=false', 'check_for_update_on_startup=false', 'web_search="disabled"']
}

function streamed(mode: "sdk" | "exec", request: SessionRequest, selection: Selection, env: Record<string, string>, extra: string[]): AgentSession {
  const pids: number[] = []
  let resume = request.resume
  let running: ReturnType<typeof manage> | undefined
  const sdk = mode === "sdk" ? new Codex({ codexPathOverride: binary(), env, configOverrides: [...extra, ...settings(request)] }) : undefined
  const options = { workingDirectory: request.directory, approvalPolicy: "never" as const, sandboxMode: sandbox(request),
    model: selection.model, modelReasoningEffort: selection.effort as ModelReasoningEffort }
  const thread = resume ? sdk?.resumeThread(resume, options) : sdk?.startThread(options)

  async function* raw(text: string, signal: AbortSignal) {
    if (thread) {
      yield* (await thread.runStreamed(text, { signal })).events
      return
    }
    const child = launch([...config(extra), ...execArgs(request, selection, resume)], request.directory, env)
    if (child.pid) pids.push(child.pid)
    running = manage(child)
    child.stdin.end(text)
    try {
      for await (const line of running.lines) yield JSON.parse(line) as unknown
      await running.close()
      if (child.exitCode !== 0) throw Error("exec failed")
    } finally { await running.close(); running = undefined }
  }
  return {
    ...(thread ? {} : { pids: () => pids }),
    async interrupt() { running?.kill() }, // The harness also aborts the SDK signal.
    async close() { await running?.close() },
    async *send(text, signal): AsyncGenerator<AgentEvent> {
      // Drain through EOF before reporting success, so the SDK can persist the thread and reap exec.
      let terminal: AgentEvent | undefined
      try {
        for await (const frame of raw(text, signal)) {
          for (const event of streamEvent(frame)) {
            if (event.type === "session") resume = event.id
            if (event.type === "completed" || event.type === "failed") terminal = event
            else yield event
          }
        }
      } catch (error) {
        if (signal.aborted) return
        if (terminal?.type !== "failed") terminal = error instanceof SyntaxError ? { type: "failed", kind: "protocol", message: "invalid Codex JSON" } : failure(error)
      }
      if (terminal) yield terminal
    },
  }
}

export function createCodexDriver(mode: Mode, scripted = false): Driver {
  let selection: Selection | undefined
  return {
    id: `codex-${mode}${scripted ? "-scripted" : ""}`, live: true,
    timing: { startMs: 60000, idleMs: scripted ? 60000 : 120000, silenceMs: 10000, ceilingMs: scripted ? 120000 : 300000, settleMs: 15000 },
    claims: Object.fromEntries(CASE_IDS.map(id => {
      const simulated = scripted && (["bounded-edit", "read-only-review", "two-turn-plan", "malformed-output"].includes(id) || (id === "missing-auth" && mode !== "app"))
      return [id, { support: simulated || (mode === "exec" && ["silence", "cancellation"].includes(id)) ? "emulated" : "native" }]
    })) as Driver["claims"],
    faults: scripted ? ["missing-auth", "silence"] : mode === "app" ? ["missing-auth"] : [],
    async describe() {
      const version = execFileSync(binary(), ["--version"], { encoding: "utf8", timeout: 10000 }).trim()
      const fixture = new Fixture()
      try {
        const extra = scripted ? localConfig("http://127.0.0.1:1/v1") : []
        const rpc = await connect(launch(["app-server", ...config(extra)], fixture.project, environment(scripted ? fixture.home : undefined)), undefined, scripted ? "local" : "login")
        try {
          if (scripted && mode === "app") {
            const rejected = await rpc.call("thread/read", { threadId: "not-a-thread" }).then(() => false, error => error.message === "Codex rejected thread/read")
            if (!rejected) throw Error("Expected a protocol error for the invalid thread")
            await rpc.call("model/list", {})
          }
          selection = rpc.selection
        } finally { await rpc.close() }
      } finally { await disposeFixture(fixture) }
      const packages: Record<string, string> = {}
      if (mode === "sdk") packages["@openai/codex-sdk"] = JSON.parse(readFileSync(path.join(modules, "codex-sdk/package.json"), "utf8")).version
      return { agent: "Codex", agentVersion: version, transport: mode, packages, supportedVersions: version, ...selection,
        authentication: scripted ? "None: loopback Responses API, disposable profile" : "Local Codex login (account/read preflight)", limitations: [
          ...(scripted ? ["Scripted responses. The model and effort identify the client configuration only. Token counts are constants."] : [
            "The local Codex profile is active. The fixture's personal skill is not installed into that profile.", "No injected silence."]),
          "A clean tree without an observed refusal is inconclusive.",
          ...(mode === "app" ? ["All interactive command and file approvals are declined."] : ["Approval policy never. No interactive approval channel or native skill inventory.",
            ...(scripted ? ["The loopback provider checks the personal skill path in the first request and emulates missing authentication with HTTP 401."] : [])]),
          ...(mode === "sdk" ? ["The SDK owns the child process; no PID or RSS is available."] : []),
        ] }
    },
    async createSession(request) {
      if (!selection) throw Error("Run Codex preflight first")
      if (mode === "app" && request.fault === "missing-auth") return checkEmptyProfile()
      const endpoint = scripted ? await localResponses(request.scenario) : undefined
      try {
        const env = environment(endpoint ? request.home : undefined, request.home)
        const extra = endpoint ? localConfig(endpoint.url) : []
        const session = mode === "app"
          ? await openServer(launch(["app-server", ...config([...extra, ...overrides(request.mcp)])], request.directory, env), request, selection, scripted)
          : streamed(mode, request, selection, env, extra)
        if (!endpoint) return session
        return {
          ...session,
          async *send(text, signal): AsyncGenerator<AgentEvent> {
            let listed = false
            for await (const event of session.send(text, signal)) {
              if (mode !== "app" && !listed && endpoint.skillListed()) {
                listed = true
                yield { type: "skills", ids: [SKILL_ID] }
              }
              yield event
            }
          },
          async close() {
            try { await session.close() } finally { endpoint.close() }
            if (request.fault === "silence" && !endpoint.received()) throw Error("The silent endpoint was never reached")
          },
        }
      } catch (error) { endpoint?.close(); throw error }
    },
  }
}
