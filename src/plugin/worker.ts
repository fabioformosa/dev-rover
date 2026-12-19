import type { Plugin } from "@opencode/plugin"
import type { SkillRun, SkillRunner } from "../adapters/release.ts"
import { sharedWorktreeHooks, type WorktreeHooks } from "../adapters/worktree-hook.ts"
import { parseModelRef, type ModelRef } from "../config/index.ts"
import { MalformedReportError, parseReviewReport, parseWorkReport } from "../engine/reports.ts"
import type { TaskWorktreeHook, WorkerInput, WorkerPort, WorkerRole, Workspace } from "../engine/types.ts"
import type { CheckReplay, WorkerChecks } from "./check-replay.ts"
import { placeChild } from "./child-session.ts"
import { extractReport, releaserContext, releaserKickoff, workerContext, workerKickoff } from "./prompts.ts"
import { ROLE_SKILLS, skillsSection } from "./skills.ts"
import { Watchdog, type Stall } from "./watchdog.ts"

type Context = Pick<Plugin.Context, "session" | "skill">

type Rule = { action: string; resource: string; effect: "allow" | "deny" | "ask" }

/** Nobody watches a worker session: it cannot ask or delegate. */
const ALONE: Rule[] = [
  { action: "question", resource: "*", effect: "deny" },
  { action: "subagent", resource: "*", effect: "deny" },
]
/** ...and it cannot touch the main branch: the engine merges and pushes. */
const UNATTENDED: Rule[] = [
  ...ALONE,
  { action: "shell", resource: "git push *", effect: "deny" },
  { action: "shell", resource: "git reset --hard *", effect: "deny" },
]
const READ_ONLY: Rule[] = [{ action: "edit", resource: "*", effect: "deny" }]
const OFFLINE: Rule[] = [
  { action: "webfetch", resource: "*", effect: "deny" },
  { action: "websearch", resource: "*", effect: "deny" },
]

/** The reviewer and coordinator turn: no edit, and a shell limited to read-only git (see readOnlyGit). */
export function isReviewRole(role: WorkerRole): boolean {
  return role.startsWith("reviewer.") || role === "coordinator"
}

/** Only these roles run checks: a review reads the green evidence in its brief instead. */
const CHECK_ROLES: ReadonlySet<WorkerRole> = new Set(["dev", "check-fixer", "ci-fixer"])

const READ_ONLY_GIT = new Set(["diff", "log", "show", "status", "rev-parse", "merge-base", "blame", "ls-files"])

/**
 * What a review session may run: only one read-only git command, as `git <subcommand> …`. OpenCode
 * asks permission for every parsed sub-command of a shell line; a review is allowed only when each
 * one passes, so `git diff && npm test` is denied on the second. Arguments that write or execute are
 * rejected too (`--output`, `-o`, `--ext-diff`). A role rule, not a sandbox.
 */
export function readOnlyGit(command: string): boolean {
  return isSingleCommand(command) && isReadOnlyGit(command)
}

/**
 * Whether the shell reads the line as one plain command. A quoted span is matched whole, escapes
 * included, so the shell's quote state decides what is literal: text inside single quotes cannot run
 * anything, while a `$`, a backtick or a backslash inside double quotes still does. A leftover quote,
 * a separator or a redirect means the line is not one plain command.
 */
const QUOTED = /"(?:[^"\\]|\\.)*"|'[^']*'/gs
/** What the shell acts on before git sees the word. */
const EVALUATED = /[`\\$]/
/** A separator or a redirect starts another command. */
const SEPARATOR = /[\n;&|<>]/

function isSingleCommand(command: string): boolean {
  // The ordered alternation reads a quoted span whole, so an apostrophe inside double quotes is
  // literal and cannot pair with a later one and hide `$(npm test)` from the checks below.
  const structural = command.replace(QUOTED, "")
  if (/["']/.test(structural)) return false
  const evaluated = command.replace(QUOTED, (span) => (span.startsWith("'") ? "" : span))
  return !EVALUATED.test(evaluated) && !SEPARATOR.test(structural)
}

function isReadOnlyGit(command: string): boolean {
  const words = shellWords(command)
  const [program, subcommand] = words
  return program === "git" && READ_ONLY_GIT.has(subcommand ?? "") && !words.some(writesOrExecutes)
}

/** The reason a review session reads when its shell call is not read-only git. */
export const REVIEW_SHELL_DENIAL = [
  "dev-rover: a review session is read-only: it does not run builds or tests.",
  "The declared checks already run on exactly this content are the brief's `verified` block: one entry per check, with its command, fingerprint, head, timestamp, tail and `logPath`. Use those as the evidence. An empty `verified` block means no declared check has run on this content.",
  "The brief's `proofs` is one entry per acceptance criterion: the developer's test and mutation, or `missing`. Open the declared test and check by reading that its mutation would make it fail; a missing or false proof is a MUST-FIX under its criterion.",
  "The brief's `evidence` block is what the latest development turn reported it ran for its change request: one entry per finding with `finding`, `command` and `result`. Read it before judging those findings.",
  "A MUST-FIX about a test names the mutation it must catch and requires the real mechanism (the real shell, hook or host, never a copy of it); text dev-rover sends to a model needs a positive and a negative assertion, present then gone. A required behaviour is an acceptance criterion or a security property.",
  "When a finding needs a check the declared ones do not give, report it as a MUST-FIX with `needsCheck` (the id or command line as `.dev-rover/repo.jsonc` writes it, declared or not): the reviewer may name any check it needs and never runs it itself. A declared check runs with the next development turn; for an undeclared command the coordinator decides whether to ask the development (`dev`) agent to collect that evidence or to drop the finding through `dropped` with a reason. The review does not stop for an undeclared check.",
  "Only read-only git is allowed here: git diff, log, show, status, rev-parse, merge-base, blame, ls-files.",
].join("\n")

function writesOrExecutes(word: string): boolean {
  return word === "-o"
    || (word.startsWith("-o") && word.length > 2 && !word.startsWith("--"))
    || word === "--output"
    || word.startsWith("--output=")
    || word === "--ext-diff"
}

/** The words of one command, quoted by the shell as a whole or spliced: the quotes are gone by then. */
function shellWords(segment: string): string[] {
  return segment.trim().split(/\s+/).filter(Boolean).map((word) => word.replace(/['"]/g, ""))
}

export function permissionsFor(role: WorkerRole, workspaces: readonly Workspace[] = []): Rule[] {
  if (role === "recon") return [...UNATTENDED, ...READ_ONLY, ...OFFLINE]
  if (isReviewRole(role)) return [...UNATTENDED, ...READ_ONLY, ...reviewedCheckouts(workspaces)]
  if (role === "check-fixer") return [...UNATTENDED, ...OFFLINE]
  return UNATTENDED
}

/**
 * A review reads only the checkouts the engine handed it. A run's review sits in its worktree
 * already, so the closed boundary only ever fires for a directory the turn was not given; a review
 * of an inbound pull request runs in the trusted project and needs the throw-away head checkout
 * opened, with one scoped allow per worktree. OpenCode's default agent allows every action, so the
 * boundary has to be stated here or the review could read any directory on the machine.
 */
function reviewedCheckouts(workspaces: readonly Workspace[]): Rule[] {
  return [
    { action: "external_directory", resource: "*", effect: "deny" },
    ...workspaces.map((workspace) => ({
      action: "external_directory",
      resource: `${slashPath(workspace.path)}/*`,
      effect: "allow" as const,
    })),
  ]
}

/** The directory as OpenCode matches it: forward slashes, no trailing separator. */
export function slashPath(directory: string): string {
  let end = directory.length
  while (end > 0 && (directory[end - 1] === "/" || directory[end - 1] === "\\")) end--
  return directory.slice(0, end).replaceAll("\\", "/")
}

/**
 * The release skill publishes: it may push tags and the release commit, which is exactly what the
 * other roles may not do. Its preview and check only read.
 */
export function releaserPermissions(operation: SkillRun["operation"]): Rule[] {
  return operation === "publish" ? [...ALONE, { action: "shell", resource: "git reset --hard *", effect: "deny" }] : [...UNATTENDED, ...READ_ONLY]
}

/** What a stopped run's worker answers: the engine sees the stop and records it. */
const STOPPED = { status: "BLOCKED", summary: "the run was stopped", blocker: "stopped with /dev-rover stop" }

/**
 * A model can end its turn on a progress note instead of the report, typically while a command it
 * started in the background is still running. The turn is not over for the engine: ask again in the
 * same session, so the context and the work done so far are kept.
 */
const REPORT_NUDGE = "Your last message is not the JSON report the engine waits for. Stop any background work, finish the turn and answer with the JSON report only: one object with \"status\" (\"DONE\" or \"BLOCKED\") and \"summary\"; a BLOCKED report also carries \"blocker\" (why) and \"action\" (the one step the human must take); a review also carries \"verdict\" and \"findings\"."
/** Two more chances, then the malformed report stops the run as before. */
const MAX_NUDGES = 2

/** The complete field rules of a role's report, for the nudge that follows a strict validation error. */
function reportFieldRules(role: WorkerRole): string {
  const rules = [
    'one JSON object with "status" ("DONE" or "BLOCKED") and "summary"',
    'optional "proofs": an array of { "criterion": positive integer, "test": string, "mutation": string } or { "criterion": positive integer, "none": reason }',
    'optional "answers": an array of { "source": "comment:<id>", "addressed": true or false, "what": string }, only when the change request names a pull-request comment source "comment:<id>"; omit "answers" otherwise',
    'optional "evidence": an array of { "finding": string, "command": string, "result": string }',
    'a BLOCKED report also carries "blocker" (why) and "action" (the one step the human must take)',
  ]
  if (role === "dev") {
    rules.push('for a finding asking to collect evidence from a command not declared in `.dev-rover/repo.jsonc`, run it once in the worktree, do not add it to the repository config, fix code if it shows a defect, and report it in "evidence"')
  }
  if (role === "recon") rules.push('"repos": an array of repository names')
  if (isReviewRole(role)) {
    rules.push(
      '"verdict": "GO" or "NO-GO"',
      '"findings": an array of { "severity": "MUST-FIX", "NOTE-SMALL" or "NOTE-LARGE", "title": string, optional "detail", "location" and "needsCheck" }',
    )
  }
  if (role === "coordinator") {
    rules.push('"dropped": an array of { "role": string, "title": string, "reason": string } entries for reviewer MUST-FIX findings it dropped')
  }
  return rules.join("; ")
}

function reportNudge(role: WorkerRole, rejection: string): string {
  return `Your last message is not a valid JSON report: ${rejection}. Stop any background work, finish the turn and answer with the JSON report only: ${reportFieldRules(role)}.`
}

/** Accepts a worker's last message only when its role's parser validates it in strict mode. */
export function reportSettle(role: WorkerRole): (text: string) => { ok: true } | { ok: false; nudge: string } {
  const parse = isReviewRole(role) ? parseReviewReport : parseWorkReport
  return (text) => {
    const extracted = extractReport(text)
    if (typeof extracted !== "object" || extracted === null || Array.isArray(extracted)) return { ok: false, nudge: REPORT_NUDGE }
    try {
      parse(extracted, { strict: true })
      return { ok: true }
    } catch (error) {
      if (!(error instanceof MalformedReportError)) throw error
      return { ok: false, nudge: reportNudge(role, error.message) }
    }
  }
}

/** A turn that produces nothing for this long is a stall: a provider that stopped, a session stuck. */
const IDLE_TIMEOUT = 15 * 60_000
/** The guard against an agent that is active and useless: it ends the turn whatever it is doing. */
const TURN_CEILING = 6 * 60 * 60_000

/** The dev-rover metadata a worker session was created with, when the session is one. */
async function devRoverMetadata(ctx: Pick<Plugin.Context, "session">, sessionID: string): Promise<Record<string, unknown> | undefined> {
  try {
    const session = await ctx.session.get({ sessionID })
    const metadata = session.metadata?.devRover
    return typeof metadata === "object" && metadata !== null ? metadata as Record<string, unknown> : undefined
  } catch {
    return undefined
  }
}

/** Whether a session is a dev-rover worker, from the metadata it was created with. */
export async function isWorkerSession(ctx: Pick<Plugin.Context, "session">, sessionID: string): Promise<boolean> {
  return (await devRoverMetadata(ctx, sessionID)) !== undefined
}

/** The role of a dev-rover worker session, as `SessionWorker` wrote it: undefined for any other session. */
export async function workerRole(ctx: Pick<Plugin.Context, "session">, sessionID: string): Promise<WorkerRole | undefined> {
  const metadata = await devRoverMetadata(ctx, sessionID)
  return typeof metadata?.role === "string" ? metadata.role as WorkerRole : undefined
}

export interface SessionWorkerOptions {
  /** The session the command was given in: its model is the one "inherit" means. */
  mainSessionID: string
  signal?: AbortSignal
  /** A turn that produces nothing for this long is interrupted and reported BLOCKED. Default 15 minutes. */
  idleTimeout?: number
  /** A turn that runs this long is interrupted even while it works: the guard against an agent busy doing nothing. Default 6 hours. */
  turnCeiling?: number
  /** What happens in the turns, for the run's card: started, nudged, quiet, stalled, a check replayed, finished. */
  notice?: (notice: WorkerNotice) => void
  /** Answers the checks a worker runs again on unchanged content, and records the ones it runs green. */
  replay?: CheckReplay
  /** Guards shell calls of task sessions against their repository worktree hook. Shared by default. */
  hooks?: WorktreeHooks
}

/** What a worker turn tells the card while it runs; `name` is the turn as the human reads it ("dev turn #2"). */
export type WorkerNotice =
  | { type: "started"; name: string; session: string; model?: string }
  | { type: "finished"; name: string }
  /** The turn ended without its JSON report: it is asked again, `attempt` of `max`. */
  | { type: "nudged"; name: string; attempt: number; max: number }
  /** Nothing new for `silentFor`; at `idle` the turn is interrupted. */
  | { type: "quiet"; name: string; silentFor: number; idle: number }
  | { type: "stalled"; name: string; stall: Stall }
  /** The worker ran a check again on unchanged content: it got the green result of `at` instead. */
  | { type: "replayed"; name: string; command: string; at: string }

interface Turn {
  title: string
  directory: string
  model: ModelRef | "inherit"
  metadata: Record<string, string | number>
  permissions: Rule[]
  skills: string[]
  context: (skills: string) => string
  kickoff: string
  /** The turn as the human reads it: "dev turn #2", "releaser publish". */
  name: string
  /** What the turn must end with. While the last message is not accepted, the returned nudge is sent and the turn waits again. */
  settle?: (text: string) => { ok: true } | { ok: false; nudge: string }
  /** The run's checks, for the time of the turn: see CheckReplay. */
  checks?: Omit<WorkerChecks, "directory">
  /** The task worktrees whose hook guards this turn's shell calls. */
  worktreeHooks?: TaskWorktreeHook[]
  /** Silence tolerated, and the ceiling on the whole turn: see Watchdog. */
  idle: number
  ceiling: number
}

type TurnResult = { text: string } | { stopped: true } | { stalled: true; sessionID: string; stall: Stall }

/**
 * Every turn is a fresh native child in its assigned directory. It gets its playbook, the skills of its role and
 * its brief as instructions, and answers with a JSON report that the engine validates.
 */
export class SessionWorker implements WorkerPort, SkillRunner {
  private readonly ctx: Context
  private readonly options: SessionWorkerOptions

  constructor(ctx: Context, options: SessionWorkerOptions) {
    this.ctx = ctx
    this.options = options
  }

  async run(input: WorkerInput): Promise<unknown> {
    const { role, brief, workspaces } = input
    const idle = input.limits?.idle ?? this.options.idleTimeout ?? IDLE_TIMEOUT
    const ceiling = input.limits?.ceiling ?? this.options.turnCeiling ?? TURN_CEILING
    const name = input.name ?? `${role} turn #${brief.turn}`
    const result = await this.turn({
      title: `dev-rover · ${brief.task.id} · ${name}`,
      directory: input.directory ?? workspaces[0]!.path,
      model: input.model,
      metadata: { task: brief.task.id, role, turn: brief.turn, phase: brief.phase },
      permissions: permissionsFor(role, workspaces),
      skills: ROLE_SKILLS[role],
      context: (skills) => workerContext(role, brief, workspaces, skills),
      kickoff: workerKickoff(role, brief),
      idle,
      ceiling,
      name,
      settle: reportSettle(role),
      // A review never runs the checks: its brief carries the green evidence instead.
      ...(input.ledger && CHECK_ROLES.has(role) ? { checks: { ledger: input.ledger, workspaces } } : {}),
      ...(input.worktreeHooks && CHECK_ROLES.has(role) ? { worktreeHooks: input.worktreeHooks } : {}),
    })
    if ("stopped" in result) return STOPPED
    if ("stalled" in result) {
      const { stall } = result
      // The two stalls read differently on the card: one names minutes of silence, the other hours of work.
      return stall.why === "idle"
        ? { status: "BLOCKED", summary: "the turn stopped making progress", blocker: `the ${role} produced nothing for ${Math.round(stall.silentFor / 60_000)} minutes: see session ${result.sessionID}` }
        : { status: "BLOCKED", summary: "the turn ran too long", blocker: `the ${role} was still working after ${Math.round(stall.after / 3_600_000)} hours: see session ${result.sessionID}` }
    }
    return extractReport(result.text)
  }

  /** One operation of a release skill, in a fresh session; throws when it does not answer. */
  async runSkill(run: SkillRun): Promise<unknown> {
    const result = await this.turn({
      title: run.title,
      directory: run.directory,
      model: run.model ? parseModelRef(run.model) : "inherit",
      metadata: { task: run.input.taskId, role: "releaser", operation: run.operation, repo: run.input.repo },
      permissions: releaserPermissions(run.operation),
      skills: [run.skill],
      context: (skills) => releaserContext(run, skills),
      kickoff: releaserKickoff(run),
      idle: run.timeout,
      ceiling: run.timeout,
      name: `releaser ${run.operation}`,
    })
    if ("stopped" in result) throw new Error("the run was stopped")
    if ("stalled" in result) throw new Error(`the release skill produced nothing for ${Math.round(run.timeout / 60_000)} minutes: see session ${result.sessionID}`)
    return extractReport(result.text)
  }

  private async turn(turn: Turn): Promise<TurnResult> {
    const { signal } = this.options
    if (signal?.aborted) return { stopped: true }
    const model = await this.model(turn.model)
    const session = await placeChild(this.ctx.session, this.options.mainSessionID, turn.directory, turn.name, {
      title: turn.title,
      ...(model ? { model } : {}),
      metadata: { devRover: turn.metadata },
      permissions: turn.permissions,
    })
    const tell = this.teller()
    const { name } = turn
    tell({ type: "started", name, session: session.id, ...modelNotice(model) })
    const unwatch = turn.checks && this.options.replay
      ? this.options.replay.watch(session.id, { ...turn.checks, directory: turn.directory, onReplay: (command, at) => tell({ type: "replayed", name, command, at }) })
      : undefined
    const hooks = this.options.hooks ?? sharedWorktreeHooks
    const unwatchHooks = turn.worktreeHooks
      ? hooks.watch(session.id, { directory: turn.directory, worktrees: turn.worktreeHooks })
      : undefined
    const stop = () => void this.ctx.session.interrupt({ sessionID: session.id, resume: false }).catch(() => {})
    // The turn is bounded by its progress, not by the clock: a long and busy turn is left alone.
    let stall: Stall | undefined
    const watchdog = new Watchdog({
      sessionID: session.id,
      session: this.ctx.session,
      idle: turn.idle,
      ceiling: turn.ceiling,
      onStall: (found) => {
        stall = found
        tell({ type: "stalled", name, stall: found })
        stop()
      },
      onQuiet: (silentFor) => tell({ type: "quiet", name, silentFor, idle: turn.idle }),
    })
    signal?.addEventListener("abort", stop, { once: true })
    try {
      if (signal?.aborted) return { stopped: true }
      const skills = await this.skills(turn.directory, turn.skills)
      await this.ctx.session.instructions.entry.put({ sessionID: session.id, key: "dev-rover", value: turn.context(skills) })
      if (signal?.aborted) return { stopped: true }
      watchdog.start()
      await this.ctx.session.prompt({ sessionID: session.id, text: turn.kickoff })
      await this.ctx.session.wait({ sessionID: session.id })
      if (signal?.aborted) return { stopped: true }
      if (stall) return { stalled: true, sessionID: session.id, stall }
      const result = await this.settleTurn(turn, session.id, tell, () => stall)
      return result
    } finally {
      watchdog.stop()
      signal?.removeEventListener("abort", stop)
      unwatch?.()
      unwatchHooks?.()
      tell({ type: "finished", name })
    }
  }

  /** The card is never a reason for a turn to fail. */
  private teller(): (notice: WorkerNotice) => void {
    return (notice) => {
      try {
        this.options.notice?.(notice)
      } catch {
        // A broken card must not stop the turn.
      }
    }
  }

  /**
   * The report the turn ends with: while the last message is not it, ask again in the same session,
   * so the context and the work done so far are kept.
   */
  private async settleTurn(turn: Turn, sessionID: string, tell: (notice: WorkerNotice) => void, stalled: () => Stall | undefined): Promise<TurnResult> {
    let text = lastAssistantText(await this.ctx.session.context({ sessionID }))
    const settle = turn.settle
    if (!settle) return { text }
    for (let nudge = 0; nudge < MAX_NUDGES; nudge++) {
      const checked = settle(text)
      if (checked.ok) break
      tell({ type: "nudged", name: turn.name, attempt: nudge + 1, max: MAX_NUDGES })
      await this.ctx.session.prompt({ sessionID, text: checked.nudge })
      await this.ctx.session.wait({ sessionID })
      if (this.options.signal?.aborted) return { stopped: true }
      const stall = stalled()
      if (stall) return { stalled: true, sessionID, stall }
      text = lastAssistantText(await this.ctx.session.context({ sessionID }))
    }
    return { text }
  }

  /** The skills of the role, as OpenCode resolves them from the worktree: global, project and configured ones. */
  private async skills(directory: string, ids: string[]): Promise<string> {
    if (ids.length === 0) return ""
    const available = (await this.ctx.skill.list({ location: { directory } })).data.map((s) => ({ id: String(s.id), path: String(s.path), content: s.content }))
    return skillsSection(ids, available)
  }

  private async model(ref: ModelRef | "inherit"): Promise<{ providerID: string; id: string; variant?: string } | undefined> {
    if (ref !== "inherit") return { providerID: ref.providerID, id: ref.id, ...(ref.variant ? { variant: ref.variant } : {}) }
    const main = await this.ctx.session.get({ sessionID: this.options.mainSessionID })
    return main.model ? { providerID: main.model.providerID, id: main.model.id, ...(main.model.variant ? { variant: main.model.variant } : {}) } : undefined
  }
}

/** The model as the card names it, with its reasoning variant when the turn has one. */
function modelNotice(model: { providerID: string; id: string; variant?: string } | undefined): { model?: string } {
  if (!model) return {}
  const variant = model.variant ? `#${model.variant}` : ""
  return { model: `${model.providerID}/${model.id}${variant}` }
}

/** The text of the last assistant message that has any. */
export function lastAssistantText(messages: readonly unknown[]): string {
  for (let index = messages.length - 1; index >= 0; index--) {
    const message = messages[index] as { type?: string; content?: Array<{ type: string; text?: string }> }
    if (message.type !== "assistant" || !Array.isArray(message.content)) continue
    const text = message.content.filter((part) => part.type === "text" && part.text).map((part) => part.text).join("\n").trim()
    if (text) return text
  }
  return ""
}
