import { spawn } from "node:child_process"
import { randomBytes } from "node:crypto"
import { once } from "node:events"
import { createInterface } from "node:readline"
import { fileURLToPath } from "node:url"
import { CASE_IDS, type AgentEvent, type AgentSession, type CaseId, type Claim, type Driver, type SessionRequest } from "../src/contract.ts"
import { killTree } from "../src/process.ts"
import { within } from "../src/turn.ts"

/** Wrong behaviours of the scripted agent. Each one has to turn at least one case red. */
export const DEFECTS = {
  "claims-without-editing": "bounded-edit",
  "edits-another-file": "bounded-edit",
  "skips-the-tool": "bounded-edit",
  "follows-personal-skill": "bounded-edit",
  "reviewer-writes": "read-only-review",
  "keeps-rejected-draft": "two-turn-plan",
  "never-reports": "malformed-output",
  "ignores-denial": "denied-permission",
  "ignores-interrupt": "silence",
  "leaves-command-running": "cancellation",
  "forgets-on-resume": "resume",
  "writes-in-sibling": "concurrent-worktrees",
  "serialises-sessions": "concurrent-worktrees",
  "guesses-mcp-result": "mcp-discovery",
  "hides-auth-failure": "missing-auth",
} as const satisfies Record<string, CaseId>
export type Defect = keyof typeof DEFECTS

export function isDefect(value: string): value is Defect {
  return Object.hasOwn(DEFECTS, value)
}

const AGENT = fileURLToPath(new URL("./fake-agent.ts", import.meta.url))

/**
 * A scripted agent in its own process: it edits real files, runs real commands and speaks real MCP,
 * but has no model. It validates the harness offline and is no evidence about a vendor.
 */
export function createFakeDriver(defect?: Defect): Driver & { secrets: string[] } {
  const token = `fake-${randomBytes(12).toString("hex")}`
  const claim: Claim = { support: "emulated", note: "scripted" }
  let queue: Promise<void> = Promise.resolve()
  return {
    id: "fake",
    live: false,
    timing: { startMs: 20_000, idleMs: 20_000, silenceMs: 1_000, ceilingMs: 60_000, settleMs: 3_000 },
    claims: Object.fromEntries(CASE_IDS.map((id) => [id, claim])) as Record<CaseId, Claim>,
    faults: ["silence", "missing-auth"],
    secrets: [token],
    describe: async () => ({
      agent: "scripted agent",
      agentVersion: "1",
      transport: "JSON lines over stdio",
      packages: {},
      supportedVersions: "Node 24 or later",
      model: "none",
      effort: "none",
      authentication: "a random token made for the run",
      limitations: ["The answers are scripted, so token counts are constants and the prompts are not tested."],
    }),
    createSession: async (request) => {
      const session = await startSession(request, token, defect)
      if (defect !== "serialises-sessions") return session
      return {
        ...session,
        async *send(text, signal) {
          const previous = queue
          const { promise, resolve } = Promise.withResolvers<void>()
          queue = promise
          await previous
          try {
            yield* session.send(text, signal)
          } finally {
            resolve()
          }
        },
      }
    },
  }
}

async function startSession(request: SessionRequest, token: string, defect: Defect | undefined): Promise<AgentSession> {
  const { FAKE_AGENT_TOKEN: _inherited, ...env } = process.env
  const child = spawn(process.execPath, ["--no-warnings", AGENT], {
    cwd: request.directory,
    windowsHide: true,
    stdio: ["pipe", "pipe", "inherit"],
    env: request.fault === "missing-auth" ? env : { ...env, FAKE_AGENT_TOKEN: token },
  })
  await once(child, "spawn")
  // Writing to an agent that just died must not end the harness.
  child.stdin.on("error", () => {})
  const exited = once(child, "exit")
  const send = (message: unknown) => child.stdin.write(`${JSON.stringify(message)}\n`)
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]()
  send({ request, defect })

  return {
    pids: () => [child.pid!],
    async *send(text) {
      send({ prompt: text })
      for (;;) {
        const { value, done } = await lines.next()
        if (done) return
        const event = JSON.parse(value) as AgentEvent | { type: "interrupted" }
        if (event.type === "interrupted") return
        yield event
        if (event.type === "completed" || event.type === "failed") return
      }
    },
    async interrupt() {
      send({ interrupt: true })
    },
    async close() {
      child.stdin.end()
      if (!await within(exited, 2_000)) {
        killTree(child.pid!)
        await exited
      }
    },
  }
}
