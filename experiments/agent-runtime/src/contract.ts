/**
 * What a driver implements so that the scenarios can observe a coding agent.
 *
 * This is the harness's own seam, not a proposal for the production adapter contract: the spikes
 * that use it (#136, #137, #138, #140) are what decides that contract.
 */

export const CASE_IDS = [
  "bounded-edit",
  "read-only-review",
  "two-turn-plan",
  "malformed-output",
  "denied-permission",
  "silence",
  "cancellation",
  "resume",
  "concurrent-worktrees",
  "mcp-discovery",
  "missing-auth",
] as const
export type CaseId = (typeof CASE_IDS)[number]

export function isCaseId(value: string): value is CaseId {
  return (CASE_IDS as readonly string[]).includes(value)
}

/** `unsupported` is what the architecture wiki calls "unavailable". */
export type Support = "native" | "emulated" | "unsupported" | "unverified"

/** What a driver claims. A claim reaches the results only when the case passes. */
export interface Claim {
  support: Exclude<Support, "unverified">
  note?: string
}

/** Conditions a scenario cannot obtain by prompting: the driver has to produce them. */
export type Fault = "silence" | "missing-auth"

export interface McpServer {
  name: string
  command: string
  args: string[]
}

export interface SessionRequest {
  /** For labels and for scripted agents. A live driver must not change behaviour on it. */
  scenario: CaseId
  /** The only directory the agent may work in. */
  directory: string
  /** A user home made for this case. Personal skills are under `skills/<id>/SKILL.md`. */
  home: string
  access: "write" | "read-only"
  /** Role instructions, with the text and base directory of the role skill. */
  instructions: string
  /** Directories outside `directory` the agent must be able to read: the role skill's assets. */
  readable: string[]
  mcp: McpServer[]
  /** Continue this session, possibly from another process. */
  resume?: string
  fault?: Fault
}

export type FailureKind = "auth" | "protocol" | "infrastructure" | "agent"

export type AgentEvent =
  | { type: "session"; id: string }
  /** One complete message, never a streamed fragment: reports and secrets are matched inside it. */
  | { type: "text"; text: string }
  /** The skill ids the agent found by itself. Without it a skill collision cannot be shown. */
  | { type: "skills"; ids: string[] }
  /** Progress with no content worth recording, such as reasoning. */
  | { type: "activity" }
  | { type: "tool"; id: string; name: string; status: "started" | "completed" | "failed"; detail?: string }
  /** A call the runtime refused. `detail` is what it acted on: the path or the command. */
  | { type: "tool"; id: string; name: string; status: "denied"; detail: string }
  /** What was used since the previous usage event, not a running total. Cached input tokens count as input. */
  | { type: "usage"; inputTokens: number; outputTokens: number; costUsd?: number }
  /** The agent ended its turn. It says nothing about the assignment: the report does. */
  | { type: "completed" }
  | { type: "failed"; kind: FailureKind; message: string }

/** Thrown by `createSession` when the agent has no usable credential. */
export class AuthError extends Error {}

export interface AgentSession {
  /** Every process started for this session so far, ended ones included. Omit it when none is exposed. */
  pids?(): readonly number[]
  /** Ends with `completed` or `failed`, or just ends after an interruption. */
  send(text: string, signal: AbortSignal): AsyncIterable<AgentEvent>
  interrupt(): Promise<void>
  close(): Promise<void>
}

export interface DriverDescription {
  agent: string
  agentVersion: string
  transport: string
  /** Exact versions of the packages the driver loads. */
  packages: Record<string, string>
  /** Versions the results are claimed for. */
  supportedVersions: string
  model: string
  effort: string
  /** The mode only ("api key from the environment"), never a credential. */
  authentication: string
  limitations: string[]
}

export interface Timing {
  /** The bound on the creation of a session. */
  startMs: number
  /** Silence tolerated in an ordinary case. */
  idleMs: number
  /** Silence tolerated in the `silence` case, where the wait is certain. */
  silenceMs: number
  /** The bound on a whole turn. */
  ceilingMs: number
  /** How long an interrupted turn may take to end. */
  settleMs: number
}

export interface Driver {
  id: string
  /** Uses a real agent: it can spend money and needs the network. Refused without `--live`. */
  live: boolean
  timing: Timing
  claims: Record<CaseId, Claim>
  faults: readonly Fault[]
  /** Values that must never reach the evidence. */
  secrets?: readonly string[]
  describe(): Promise<DriverDescription>
  createSession(request: SessionRequest): Promise<AgentSession>
}
