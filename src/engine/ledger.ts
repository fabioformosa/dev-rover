import { createHash } from "node:crypto"
import type { CheckConfig } from "../config/index.ts"

/** A check that passed: on which content, when, and the last lines and full log of its output. */
export interface GreenEntry {
  fingerprint: string
  at: string
  tail?: string
  /** The full log of that run; absent on a checkpoint written before the brief carried it. */
  logPath?: string
  /** How long the command ran when it passed, in milliseconds. */
  durationMs?: number
}

/** Repository -> normalized command -> its last green run. Kept in the run state, so it survives resume. */
export type Greens = Record<string, Record<string, GreenEntry>>

/** The same command written another way: spacing, and npm's aliases of `npm test` and `npm run`. */
export function normalizeCommand(command: string): string {
  return command.trim().replace(/\s+/g, " ")
    .replace(/^npm run-script /, "npm run ")
    .replace(/^npm (?:run test|t|tst)(?= |$)/, "npm test")
}

/**
 * The checks that already passed on a content. A green is never repeated on the same content,
 * whoever runs it in the run: the engine's gate or a worker following a repository's instructions.
 * Red results are never kept: a failure always runs again, so a flaky test can be retried.
 */
export class GreenLedger {
  private readonly greens: Greens
  private readonly salt: () => string
  private readonly checksOf: (repo: string) => CheckConfig[]
  /** The checks declared for each repository, as the last worktree refresh resolved them. */
  private readonly declared = new Map<string, readonly CheckConfig[]>()

  /**
   * `salt`: what the content does not show but the checks build against, e.g. the artifacts the
   * earlier legs published; a change makes every green stale.
   */
  constructor(greens: Greens, salt: () => string, checksOf: (repo: string) => CheckConfig[]) {
    this.greens = greens
    this.salt = salt
    this.checksOf = checksOf
  }

  /** Whether the command is one of the repository's checks: only those are looked up. */
  isCheck(repo: string, command: string): boolean {
    const wanted = normalizeCommand(command)
    const checks = this.declared.get(repo) ?? this.checksOf(repo)
    return checks.some((check) => normalizeCommand(check.run) === wanted)
  }

  /**
   * Refreshes the checks declared for a repository and prunes the greens whose normalized command
   * is no longer among them: a removed or modified check leaves nothing behind.
   */
  declareChecks(repo: string, checks: readonly CheckConfig[]): void {
    this.declared.set(repo, [...checks])
    const entries = this.greens[repo]
    if (!entries) return
    const declared = new Set(checks.map((check) => normalizeCommand(check.run)))
    for (const command of Object.keys(entries)) {
      if (!declared.has(command)) delete entries[command]
    }
    if (Object.keys(entries).length === 0) delete this.greens[repo]
  }

  green(repo: string, command: string, tree: string): GreenEntry | undefined {
    const entry = this.greens[repo]?.[normalizeCommand(command)]
    return entry?.fingerprint === this.key(tree) ? entry : undefined
  }

  record(repo: string, command: string, tree: string, tail?: string, logPath?: string, durationMs?: number): void {
    const entry: GreenEntry = {
      fingerprint: this.key(tree),
      at: new Date().toISOString(),
      ...(tail ? { tail: lastLines(tail, 5) } : {}),
      ...(logPath ? { logPath } : {}),
      ...(durationMs !== undefined ? { durationMs } : {}),
    }
    this.greens[repo] ??= {}
    this.greens[repo][normalizeCommand(command)] = entry
  }

  private key(tree: string): string {
    const salt = this.salt()
    return salt ? `${tree}:${createHash("sha1").update(salt).digest("hex").slice(0, 12)}` : tree
  }
}

function lastLines(text: string, count: number): string {
  return text.trimEnd().split(/\r?\n/).slice(-count).join("\n")
}
