import { createServer } from "node:http"
import type { AddressInfo } from "node:net"
import { CASE_IDS, type AgentSession, type CaseId, type Claim, type Driver, type SessionRequest } from "../../src/contract.ts"
import { eventMapper } from "./events.ts"
import { mockApi } from "./mock-api.ts"
import { scriptedModel } from "./script.ts"
import { cleanEnvironment, open, SDK_VERSION, versionOf, type Launch, type Transport } from "./launch.ts"

/** A full name: an alias such as `haiku` is a different model in each version of Claude Code. */
const MODEL = process.env.CLAUDE_PROBE_MODEL ?? "claude-haiku-4-5-20251001"
/** A bound for a session that goes astray, far above what a case needs. */
const MAX_BUDGET_USD = 0.5

const SHELL = ["Bash", "PowerShell"]
const READ = ["Read", "Glob", "Grep"]

/** What a role may do. A call that nothing here approves is refused, because nobody can answer a prompt. */
export function profile(access: SessionRequest["access"]): Pick<Launch, "permissionMode" | "allowedTools" | "disallowedTools"> {
  if (access === "write") return { permissionMode: "dontAsk", allowedTools: [...READ, "Edit", "Write", ...SHELL, "Skill"] }
  // The writing tools stay visible, so that a refusal can be observed. A real reviewer should not have them at all.
  return { permissionMode: "dontAsk", allowedTools: READ }
}

/** The credential of the current environment. Only its name ever reaches the evidence. */
function credential(): { name: string; value: string; label: string } | undefined {
  const { ANTHROPIC_API_KEY, CLAUDE_CODE_OAUTH_TOKEN } = process.env
  if (ANTHROPIC_API_KEY) return { name: "ANTHROPIC_API_KEY", value: ANTHROPIC_API_KEY, label: "API key from the environment" }
  if (CLAUDE_CODE_OAUTH_TOKEN) return { name: "CLAUDE_CODE_OAUTH_TOKEN", value: CLAUDE_CODE_OAUTH_TOKEN, label: "subscription token of `claude setup-token`, from the environment" }
  return undefined
}

/** The cases whose verdict needs the judgement of a model: a script can only show that the parts work together. */
const MODEL_DECIDES: readonly CaseId[] = ["bounded-edit", "read-only-review", "two-turn-plan", "malformed-output"]

/** With `scripted`, the real Claude Code talks to a scripted endpoint on this machine: no account and no cost. */
export function createClaudeDriver(id: string, transport: Transport, executable: () => string, note: string, scripted = false): Driver {
  const secret = scripted ? undefined : credential()
  const claim: Claim = { support: "native" }
  return {
    id,
    live: true,
    timing: { startMs: 60_000, idleMs: 120_000, silenceMs: 15_000, ceilingMs: 300_000, settleMs: 15_000 },
    claims: {
      ...Object.fromEntries(CASE_IDS.map((name) => [name, claim])) as Record<CaseId, Claim>,
      ...(transport === "cli" ? {
        "two-turn-plan": { support: "native", note: "a new process per turn, with --resume" },
        "malformed-output": { support: "native", note: "a new process per turn, with --resume" },
        silence: { support: "emulated", note: "the driver ends the process tree" },
        cancellation: { support: "emulated", note: "the driver ends the process tree" },
      } : {}),
      ...(scripted ? Object.fromEntries(MODEL_DECIDES.map((name): [CaseId, Claim] => [name, { support: "emulated", note: "the script decides, so only the mechanics are shown" }])) : {}),
    },
    faults: ["silence", "missing-auth"],
    secrets: secret ? [secret.value] : [],
    describe: async () => {
      const version = versionOf(executable())
      return {
        agent: "Claude Code",
        agentVersion: version,
        transport: transport === "sdk" ? `TypeScript Agent SDK, streaming input, ${note}` : `claude -p with stream-json output, ${note}`,
        packages: (transport === "sdk" ? { "@anthropic-ai/claude-agent-sdk": SDK_VERSION } : {}) as Record<string, string>,
        supportedVersions: `only Claude Code ${version} was run`,
        model: scripted ? "none: scripted answers" : MODEL,
        effort: "not set",
        authentication: scripted ? "a dummy key for the scripted endpoint" : secret?.label ?? "none",
        limitations: [
          ...(scripted ? ["Claude Code is real, the model is a script. How a real model follows the instructions is not shown, and token counts are constants."] : []),
          "The user home is redirected with CLAUDE_CONFIG_DIR, so a login stored in the real home was not tested.",
          "`silence` uses a local endpoint that never answers and a dummy key; no request reaches Anthropic.",
          "The cost is an estimate that Claude Code makes on the client. With a subscription it is not billed.",
          ...(process.platform === "win32" ? ["Only Windows was tested."] : []),
        ],
      }
    },
    createSession: (request) => createSession(transport, executable(), request, secret, scripted),
  }
}

async function createSession(transport: Transport, executable: string, request: SessionRequest, secret: ReturnType<typeof credential>, scripted: boolean): Promise<AgentSession> {
  const mute = request.fault === "silence" ? await muteEndpoint() : undefined
  const script = scripted && !request.fault ? await mockApi(scriptedModel(request)) : undefined
  const endpoint = mute ?? script
  const access: Record<string, string> = endpoint
    ? { ANTHROPIC_BASE_URL: endpoint.url, ANTHROPIC_API_KEY: "dummy-key-for-a-local-endpoint" }
    : secret && request.fault !== "missing-auth" ? { [secret.name]: secret.value } : {}
  const { permissionMode, allowedTools = [] } = profile(request.access)
  const session = open(transport, executable, {
    directory: request.directory,
    env: cleanEnvironment(request.home, access),
    model: MODEL,
    instructions: request.instructions,
    // Not "project": a repository would then run its own hooks inside the worker.
    settingSources: ["user"],
    permissionMode,
    allowedTools: [...allowedTools, ...request.mcp.map((server) => `mcp__${server.name}`)],
    readable: request.readable,
    mcpServers: Object.fromEntries(request.mcp.map(({ name, command, args }) => [name, { type: "stdio" as const, command, args }])),
    maxBudgetUsd: MAX_BUDGET_USD,
    ...(request.resume ? { resume: request.resume } : {}),
  })
  const map = eventMapper()
  return {
    pids: session.pids,
    interrupt: session.interrupt,
    async *send(text) {
      for await (const message of session.send(text)) {
        // With no endpoint to answer, start-up messages are not progress of the model.
        if (!mute || message.type === "result") yield* map(message)
      }
    },
    async close() {
      await session.close()
      endpoint?.close()
    },
  }
}

/** Accepts every request and never answers it. */
async function muteEndpoint(): Promise<{ url: string; close(): void }> {
  const server = createServer(() => {})
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    close() {
      server.closeAllConnections()
      server.close()
    },
  }
}
