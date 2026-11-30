import path from "node:path"
import { contentFingerprint } from "../adapters/fingerprint.ts"
import type { GreenLedger } from "../engine/ledger.ts"
import type { Workspace } from "../engine/types.ts"

/** The tool a worker's `shell` call is rerouted to when its check already passed on this content. */
export const REPLAY_TOOL = "dev_rover_replay"
export const SHELL_TOOL = "shell"

/** What a worker session of a run knows about the checks: the run's ledger and its worktrees. */
export interface WorkerChecks {
  ledger: GreenLedger
  workspaces: Workspace[]
  /** The session's directory: the cwd of a `shell` call that names none. */
  directory: string
  /** Told when a check is answered with its earlier green result instead of running. */
  onReplay?: (command: string, at: string) => void
}

interface Pending {
  ledger: GreenLedger
  repo: string
  dir: string
  command: string
  fingerprint: string
}

export interface ToolCallBefore {
  tool: string
  readonly sessionID: string
  readonly id: string
  input: unknown
}

export interface ToolCallAfter {
  readonly tool: string
  readonly id: string
  readonly status: "completed" | "error"
  readonly result?: { output?: unknown; content?: unknown }
}

/**
 * Keeps a worker from running again a check that already passed on exactly the content of its
 * worktree, e.g. because a repository skill says "run all the tests before finishing", and records
 * the checks a worker runs green. Only the `shell` calls of dev-rover's worker sessions whose
 * command is one of the repository's checks are looked at; everything else runs untouched.
 */
export class CheckReplay {
  private readonly sessions = new Map<string, WorkerChecks>()
  private readonly pending = new Map<string, Pending>()
  private readonly fingerprint: (dir: string) => Promise<string>

  constructor(fingerprint: (dir: string) => Promise<string> = (dir) => contentFingerprint(dir)) {
    this.fingerprint = fingerprint
  }

  /** For the time of a worker's turn; the returned function ends it. */
  watch(sessionID: string, checks: WorkerChecks): () => void {
    this.sessions.set(sessionID, checks)
    return () => {
      if (this.sessions.get(sessionID) === checks) this.sessions.delete(sessionID)
    }
  }

  async before(event: ToolCallBefore): Promise<void> {
    if (event.tool !== SHELL_TOOL) return
    const checks = this.sessions.get(event.sessionID)
    if (!checks) return
    const input = event.input as { command?: unknown; workdir?: unknown; cwd?: unknown } | undefined
    if (typeof input?.command !== "string") return
    let where = "."
    if (typeof input.workdir === "string") where = input.workdir
    else if (typeof input.cwd === "string") where = input.cwd
    const cwd = path.resolve(checks.directory, where)
    // A check runs from the repository root: the same command elsewhere is another command.
    const workspace = checks.workspaces.find((ws) => samePath(ws.path, cwd))
    if (!workspace || !checks.ledger.isCheck(workspace.repo, input.command)) return
    let fingerprint: string
    try {
      fingerprint = await this.fingerprint(workspace.path)
    } catch {
      return // never block a call on a fingerprint that cannot be taken
    }
    const green = checks.ledger.green(workspace.repo, input.command, fingerprint)
    if (green) {
      event.tool = REPLAY_TOOL
      event.input = { command: input.command, answer: replayAnswer(input.command, green.at, green.tail) }
      checks.onReplay?.(input.command, green.at)
      return
    }
    this.pending.set(event.id, { ledger: checks.ledger, repo: workspace.repo, dir: workspace.path, command: input.command, fingerprint })
  }

  async after(event: ToolCallAfter): Promise<void> {
    const pending = this.pending.get(event.id)
    if (!pending) return
    this.pending.delete(event.id)
    if (event.status !== "completed" || exitCode(event.result) !== 0) return
    try {
      // A command that changed the files (a formatter, `lint --fix`) passed on another content.
      if ((await this.fingerprint(pending.dir)) !== pending.fingerprint) return
    } catch {
      return
    }
    pending.ledger.record(pending.repo, pending.command, pending.fingerprint, outputOf(event.result))
  }
}

/**
 * One per process: OpenCode sets up the plugin once per location, and a worker's `shell` calls
 * reach the instance of its worktree, not the one of the run that registered it.
 */
export const sharedReplay = new CheckReplay()

export function replayAnswer(command: string, at: string, tail?: string): string {
  return [
    `dev-rover: \`${command}\` already passed on exactly the content of this worktree (${at}); it was not run again.`,
    "Exit code: 0. Change a file and it runs again.",
    ...(tail ? ["Last lines of that run:", tail] : []),
  ].join("\n")
}

function exitCode(result: ToolCallAfter["result"]): number | undefined {
  const output = result?.output as { exitCode?: unknown } | undefined
  return typeof output?.exitCode === "number" ? output.exitCode : undefined
}

function outputOf(result: ToolCallAfter["result"]): string | undefined {
  const output = result?.output as { output?: unknown } | undefined
  return typeof output?.output === "string" ? output.output : undefined
}

function samePath(a: string, b: string): boolean {
  const norm = (p: string) => {
    const resolved = path.resolve(p)
    let end = resolved.length
    while (end > 0 && (resolved[end - 1] === "/" || resolved[end - 1] === "\\")) end--
    return resolved.slice(0, end)
  }
  return process.platform === "win32" ? norm(a).toLowerCase() === norm(b).toLowerCase() : norm(a) === norm(b)
}
