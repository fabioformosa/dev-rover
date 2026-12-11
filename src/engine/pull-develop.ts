import { allowedLayers, duration, layerModel, positiveDuration, type DevRoverConfig, type ModelRef } from "../config/index.ts"
import { fromCheckpoint, latestCheckpoint, toCheckpoint, frozenConfig } from "./checkpoint.ts"
import { isBotComment, selectConversation, type ConversationEntry } from "./pull-converse.ts"
import { nextPullRecord, shortSha } from "./pull.ts"
import { reviewPull } from "./pull-review.ts"
import { MalformedReportError, parseWorkReport } from "./reports.ts"
import {
  HookRejected,
  type Brief, type CheckResult, type ChecksPort, type Checkpoint, type CiPort, type Finding, type ForgeConversation,
  type ForgePort, type ForgePull, type GatePort, type GitPort, type LegRun, type PullAnswer, type PullDevTurn, type PullDevelopment,
  type PullRecord, type RepoProgress, type RunEvent, type RunState, type StorePort, type Task, type TrackerPort, type WorkerPort,
  type Workspace, type WorkReport,
} from "./types.ts"

/** The line `forge.open` writes in a pull request body: the only lookup key an ownership check trusts before the checkpoint. */
const WORK_ITEM = /(?:^|\n)Work item:\s*(\S[^\r\n]*)/

/** The development turn's model: the highest layer the drive mode allows, or the session's own. */
function turnModel(config: DevRoverConfig): ModelRef | "inherit" {
  const top = allowedLayers(config.drive_mode).at(-1)
  return (top ? layerModel(config.drive_mode, top) : undefined) ?? "inherit"
}

export interface PullDevelopDeps {
  config: DevRoverConfig
  tracker: TrackerPort
  git: GitPort
  checks: ChecksPort
  worker: WorkerPort
  store: StorePort
  gate: GatePort
  forge: ForgePort
  /** Waits for the branch CI when the run is configured to watch it. */
  ci?: CiPort
  /** The trusted directory the turn runs in: the project, never the pull request's checkout. */
  directory: string
  /** A repository's effective configuration, when it differs from the project's. */
  repoConfig?: (repo: string) => DevRoverConfig
  signal?: AbortSignal
  observe?: (event: RunEvent) => void
}

export interface PullDevelopInput {
  pull: ForgePull
  /** The record as the read left it: the consumed comments and the previous reviews. */
  record: PullRecord
  /** The conversation the forge read; undefined when the module cannot read one. */
  conversation: ForgeConversation | undefined
  /** The human's answer after the proposal: the corrected split. Empty for the proposal itself. */
  answer: string
}

export interface PullDevelopResult {
  text: string
  /** True when a development turn ran and the record and the checkpoint were written. */
  wrote: boolean
}

/** The run that opened a pull request, resolved from the tracker checkpoint: ownership, not a guess from names. */
export interface OwnedPull {
  workItem: string
  state: RunState
  leg: number
  repo: string
  progress: RepoProgress
  workspace: Workspace
  /** The head the owning run recorded: every turn of this item updates it. */
  recordedHead: string
  /** The checkpoint the run is loaded from, and whose frozen settings the turn follows. */
  checkpoint: Checkpoint
  /** The frozen run settings plus the repository's own configuration. */
  config: DevRoverConfig
}

export type PullOwnership = { kind: "owned"; owned: OwnedPull } | { kind: "refused"; reason: string }

/** Whether a new human comment is proposed as work in code or as an answer only. */
export type PullSplit = "address" | "answer"

/**
 * Reads the owning run from the checkpoint named by the pull request's body, then applies the three
 * checks in order: the head lives in this repository (no fork), a run of this project recorded
 * exactly this pull request on this branch, and the live head is the one that run wrote. A failed
 * check returns a refusal that names the check; no turn starts.
 */
export async function resolveOwnedPull(deps: PullDevelopDeps, pull: ForgePull, record: PullRecord): Promise<PullOwnership> {
  const repository = urlRepository(pull.url) ?? record.repository
  if (pull.fork) return refused(forkReason(pull, repository))
  if (pull.headRepo === undefined) {
    return refused(`pull request #${pull.number} cannot be developed: the head repository was deleted, so its branch is not a branch of ${repository}. A head that is no longer there is read-only.`)
  }
  if (pull.headRepo.trim().toLowerCase() !== repository.trim().toLowerCase()) return refused(forkReason(pull, repository))
  if (pull.merged) return refused(`pull request #${pull.number} is merged: there is nothing left to develop.`)
  if (pull.state === "closed") return refused(`pull request #${pull.number} is closed: there is nothing left to develop.`)
  const workItem = workItemOf(pull.description ?? "")
  if (workItem === undefined) {
    return refused(`pull request #${pull.number} cannot be developed: its body has no "Work item: <id>" line, so no run of this project says it opened it. A pull request no run published is read-only.`)
  }
  const markers = await deps.tracker.markers(workItem)
  const latest = latestCheckpoint(markers)
  if (latest === undefined) {
    return refused(`pull request #${pull.number} cannot be developed: the work item ${workItem} has no run checkpoint, so no run of this project published it. A pull request no run published is read-only.`)
  }
  const checkpoint = latest.checkpoint
  if (checkpoint.status === "done") return refused(`pull request #${pull.number} cannot be developed: the run of ${workItem} is done.`)
  if (checkpoint.status === "active") return refused(`pull request #${pull.number} cannot be developed: the run of ${workItem} is still active in another session. Stop it before developing the pull request's comments.`)
  const found = recordedPull(checkpoint, pull)
  if (found === undefined) {
    return refused(`pull request #${pull.number} cannot be developed: no run of ${workItem} recorded it (same repository ${repository}, number ${pull.number} and branch \`${pull.headRef}\`). A pull request no run published is read-only.`)
  }
  if (checkpoint.step !== "pullRequest") {
    return refused(`pull request #${pull.number} cannot be developed: the run of ${workItem} is at step "${checkpoint.step}", not waiting at "pullRequest".`)
  }
  const recordedHead = found.progress.pullRequest!.headSha
  if (recordedHead !== pull.headSha) {
    return refused(`pull request #${pull.number} cannot be developed: it is at head \`${shortSha(pull.headSha)}\`, but the run of ${workItem} recorded \`${shortSha(recordedHead)}\`. A head dev-rover did not write (a third-party push or a force-push) is never developed.`)
  }
  const task = await deps.tracker.fetch(workItem)
  const state = fromCheckpoint(checkpoint, task)
  const config = frozenConfig(deps.repoConfig?.(found.repo) ?? deps.config, checkpoint)
  return {
    kind: "owned",
    owned: { workItem, state, leg: found.leg, repo: found.repo, progress: found.progress, workspace: found.workspace, recordedHead, checkpoint, config },
  }
}

/** The pull request's head repository, from its url: the form both the GitHub and the Bitbucket read share. */
function urlRepository(url: string): string | undefined {
  const match = /^https?:\/\/[^/]+\/([^/]+)\/([^/]+)\/(?:pull|pull-requests)\/\d+\/?$/i.exec(url.trim())
  return match ? `${match[1]}/${match[2]}` : undefined
}

/** The work item the body names, through the line `forge.open` writes. */
export function workItemOf(description: string): string | undefined {
  const match = WORK_ITEM.exec(description)
  const id = match?.[1]?.trim()
  return id && id.length > 0 ? id : undefined
}

function forkReason(pull: ForgePull, repository: string): string {
  const where = pull.headRepo === undefined ? "another repository" : `\`${pull.headRepo}\``
  return `pull request #${pull.number} cannot be developed: its head branch lives in ${where}, while the pull request belongs to \`${repository}\`. A fork or a branch of another repository is read-only.`
}

/** The leg and repository whose checkpoint holds exactly this pull request on exactly this branch. */
function recordedPull(checkpoint: Checkpoint, pull: ForgePull): { leg: number; repo: string; progress: RepoProgress; workspace: Workspace } | undefined {
  for (const [leg, progress] of (checkpoint.legs ?? []).entries()) {
    for (const [repo, entry] of Object.entries(progress.repos ?? {})) {
      const recorded = entry.pullRequest
      if (recorded === undefined) continue
      if (recorded.number !== pull.number || recorded.url !== pull.url) continue
      if (entry.workspace === undefined || entry.workspace.branch !== pull.headRef) continue
      return { leg, repo, progress: entry, workspace: entry.workspace }
    }
  }
  return undefined
}

function refused(reason: string): PullOwnership {
  return { kind: "refused", reason }
}

/** The new comments of this pull request: another author's, no bot's, not resolved and not consumed by a turn. */
export function newComments(conversation: ForgeConversation, record: PullRecord): ConversationEntry[] {
  const consumed = new Set((record.development?.turns ?? []).flatMap((turn) => turn.commentIds))
  return selectConversation(conversation, record).entries.filter((entry) => !consumed.has(entry.commentId))
}

/** The proposal: every new comment is a change request until the human moves it to an answer only. */
export function proposedSplit(entries: readonly ConversationEntry[]): Map<number, PullSplit> {
  return new Map(entries.map((_, index) => [index + 1, "address" as PullSplit]))
}

export type SplitSelection =
  | { kind: "selected"; split: Map<number, PullSplit> }
  | { kind: "error"; message: string }

/**
 * The human's correction of the proposal. A bare line of numbers (or `address <numbers>`) marks
 * entries as work in code; `answer only <numbers>` marks them as answers; `<n>: address` and
 * `<n>: answer only` do the same for one entry. Everything the answer does not name keeps the
 * proposal's value, so the first correction only moves what the human disagrees with.
 */
export function parseSplit(answer: string, entries: readonly ConversationEntry[]): SplitSelection {
  const split = proposedSplit(entries)
  for (const line of answer.split(/\r?\n/)) {
    const value = line.trim()
    if (value.length === 0) continue
    const failure = readSplitLine(value, entries.length, split)
    if (failure !== undefined) return { kind: "error", message: failure }
  }
  return { kind: "selected", split }
}

const ANSWER_ONLY = /^answer(?:\s+only)?\b[:\s]*(.*)$/i
const ADDRESS = /^address(?:\s+in\s+code)?\b[:\s]*(.*)$/i
const PER_ENTRY = /^(\d+)\s*:\s*(address(?:\s+in\s+code)?|answer(?:\s+only)?)\s*$/i
const NUMBERS = /^[\d\s,]+$/

function readSplitLine(value: string, count: number, split: Map<number, PullSplit>): string | undefined {
  const perEntry = PER_ENTRY.exec(value)
  if (perEntry) return assign(split, Number(perEntry[1]), /^address/i.test(perEntry[2]!) ? "address" : "answer", count)
  const answerOnly = ANSWER_ONLY.exec(value)
  if (answerOnly) return assignAll(split, answerOnly[1] ?? "", "answer", count)
  const address = ADDRESS.exec(value)
  if (address) return assignAll(split, address[1] ?? "", "address", count)
  if (NUMBERS.test(value)) return assignAll(split, value, "address", count)
  return `"${value}" is not part of the split: name the entries to address in code (\`1,3\`), or use \`answer only <numbers>\`.`
}

function assign(split: Map<number, PullSplit>, number: number, value: PullSplit, count: number): string | undefined {
  if (!Number.isSafeInteger(number) || number < 1 || number > count) return `Entry ${number} does not exist: ${count === 1 ? "1 comment was" : `${count} comments were`} proposed.`
  split.set(number, value)
  return undefined
}

function assignAll(split: Map<number, PullSplit>, text: string, value: PullSplit, count: number): string | undefined {
  const tokens = text.split(/[\s,]+/).filter(Boolean)
  if (tokens.length === 0) return "The line names no entry: give the numbers, such as `1,3`."
  for (const token of tokens) {
    if (!/^\d+$/.test(token)) return `"${token}" is not an entry number: answer with numbers such as 1,2.`
    const failure = assign(split, Number(token), value, count)
    if (failure !== undefined) return failure
  }
  return undefined
}

/** The numbered proposal, with the split each comment would get. */
export function pullProposal(input: { pull: ForgePull; entries: readonly ConversationEntry[] }): string {
  const lines = [
    `**Comments on pull request #${input.pull.number}** (${count(input.entries.length, "new comment")})`,
    "",
    "Each new comment is proposed as **address in code** or **answer only**. Correct the list, then one yes starts the development turn, its declared checks and the branch push.",
  ]
  for (const [index, entry] of input.entries.entries()) {
    lines.push("", `${index + 1}. **@${sanitize(entry.author)}** on \`${sanitize(entry.location)}\` · proposed **address in code**`)
    for (const row of quote(entry.body)) lines.push(`> ${row}`)
  }
  lines.push("", `Answer with \`/dev-rover pr ${input.pull.number} address <numbers>\` — for example \`1,3\` — and add \`answer only <numbers>\` on its own line to leave a comment as an answer with no code change. Nothing changes until you confirm.`)
  return lines.join("\n")
}

/** The gate's summary: every comment with its final split, what the yes covers, and what it never writes. */
export function pullConfirmation(input: {
  pull: ForgePull
  workItem: string
  turn: number
  max: number
  entries: readonly ConversationEntry[]
  split: Map<number, PullSplit>
  branch: string
  checks: boolean
}): string {
  const lines = [
    `**Develop pull request #${input.pull.number}** — work item ${input.workItem}, development turn ${input.turn} of ${input.max}`,
    "",
  ]
  for (const [index, entry] of input.entries.entries()) {
    const where = entry.location === "general" ? "" : ` on \`${sanitize(entry.location)}\``
    const value = input.split.get(index + 1) === "answer" ? "answer only" : "address in code"
    lines.push(`- **${value}** — comment \`${entry.commentId}\` by @${sanitize(entry.author)}${where}`)
  }
  lines.push(
    "",
    `The turn works in \`${sanitize(input.branch)}\` only, ${input.checks ? "runs the declared checks (`run.local_checks` is on)" : "runs no local check (`run.local_checks` is off)"}, pushes the branch and waits for the branch CI when it is configured. Nothing is written on the pull request.`,
  )
  return lines.join("\n")
}

/**
 * The whole `/dev-rover pr <n> address` step: with no answer it proposes the split and writes
 * nothing; with an answer it confirms the corrected list, charges one development turn, runs the
 * engine's dev → checks → check-fixer path on the pull request's own repository, publishes the
 * branch, adopts the new head and reviews it again until a GO or the budget ends.
 */
export async function developPull(deps: PullDevelopDeps, input: PullDevelopInput): Promise<PullDevelopResult> {
  const ownership = await resolveOwnedPull(deps, input.pull, input.record)
  if (ownership.kind === "refused") return { text: `**Refused** — ${ownership.reason}`, wrote: false }
  const owned = ownership.owned
  if (input.conversation === undefined) return { text: NO_CONVERSATION, wrote: false }
  const login = input.conversation.login.trim()
  if (login.length === 0) return { text: NO_LOGIN, wrote: false }
  const entries = newComments(input.conversation, input.record)
  if (entries.length === 0) return { text: `${nothingNew(owned, input.record)}\n\nThe pull request stays where it is: no development turn started.`, wrote: false }
  if (input.answer.trim().length === 0) return { text: pullProposal({ pull: input.pull, entries }), wrote: false }
  return developFromAnswer(deps, input, owned, entries)
}

async function developFromAnswer(
  deps: PullDevelopDeps,
  input: PullDevelopInput,
  owned: OwnedPull,
  entries: readonly ConversationEntry[],
): Promise<PullDevelopResult> {
  const parsed = parseSplit(input.answer, entries)
  if (parsed.kind === "error") return { text: parsed.message, wrote: false }
  const addressed = entries.filter((entry, index) => parsed.split.get(index + 1) === "address")
  const answerOnly = entries.filter((entry, index) => parsed.split.get(index + 1) === "answer")
  if (addressed.length === 0) {
    return { text: `No comment was marked **address in code**: ${count(answerOnly.length, "comment")} stay answers only, and no development turn started.`, wrote: false }
  }
  const loop = loopOf(owned.state, owned.leg)
  const max = owned.config.run.max_dev_turns
  if (loop.devTurn >= max) return { text: `**Refused** — ${budgetText(owned.workItem, loop.devTurn, max)} No turn started.`, wrote: false }
  const turn = loop.turnNo + 1
  const branch = owned.workspace.branch
  const approved = await deps.gate.approve({
    action: "run",
    taskId: owned.workItem,
    summary: pullConfirmation({
      pull: input.pull, workItem: owned.workItem, turn, max, entries, split: parsed.split, branch,
      checks: owned.config.run.local_checks !== "off",
    }),
  })
  if (!approved) return { text: "The development turn was not confirmed: no turn ran, nothing was pushed and the record is unchanged.", wrote: false }

  // The yes is the charge: the turn exists from here on, and the checkpoint says so.
  loop.devTurn++
  loop.turnNo++
  const findings = addressed.map((entry) => findingOf(entry))
  loop.changeRequest = findings
  loop.step = "dev"
  loop.phase = "pre-merge"
  owned.state.step = "dev"
  owned.state.phase = "pre-merge"

  const blocks: string[] = []
  let currentFindings = findings
  let commentIds: number[] = addressed.map((entry) => entry.commentId)
  let firstTurn = true
  let base = input.record
  for (;;) {
    const result = await runTurn(deps, owned, currentFindings, loop.turnNo)
    if (result.kind === "blocked") {
      owned.state.stopReason = result.reason
      if (result.action !== undefined) owned.state.stopAction = result.action
      await saveCheckpoint(deps, owned, "Stopped", result.reason)
      return { text: [...blocks, `**Stopped** — ${result.reason}`].join("\n\n"), wrote: true }
    }
    if (result.kind === "rework") {
      if (!charge(owned, "the branch CI is red")) {
        await saveCheckpoint(deps, owned, "Stopped", owned.state.stopReason ?? "the development budget is spent")
        return { text: [...blocks, `**Stopped** — ${owned.state.stopReason}`].join("\n\n"), wrote: true }
      }
      blocks.push(`**Pushed** — head \`${shortSha(result.head)}\` on \`${branch}\`: the branch CI is red, so another turn starts.`)
      currentFindings = result.findings
      loop.changeRequest = result.findings
      loop.step = "dev"
      commentIds = []
      firstTurn = false
      continue
    }

    adoptHead(owned, result.head)
    appendTurn(owned, base, commentIds, result.head, result.report)
    let fresh: ForgePull | undefined
    try {
      fresh = await deps.forge.pull?.({ number: input.pull.number })
    } catch {
      fresh = undefined
    }
    const current = await savePullRecord(deps, base, fresh ?? { ...input.pull, headSha: result.head }, result.head)
    await saveCheckpoint(deps, owned, "Change request", `Pull request #${input.pull.number}: development turn ${loop.turnNo} pushed \`${shortSha(result.head)}\`.`)
    const bullets = [
      ...(firstTurn ? answerOnlyLines(answerOnly) : []),
      ...developmentLines(currentFindings, result.report),
    ]
    if (bullets.length > 0) blocks.push(bullets.join("\n"))
    blocks.push(`**Pushed** — head \`${shortSha(result.head)}\` on \`${branch}\`.`)

    if (fresh === undefined) return { text: [...blocks, docsLine("the pull request could not be read again after the push")].join("\n\n"), wrote: true }
    if (fresh.headSha !== result.head) {
      return { text: [...blocks, `**Stopped** — pull request #${input.pull.number} is at head \`${shortSha(fresh.headSha)}\` after the push of \`${shortSha(result.head)}\`: a head dev-rover did not write is never reviewed or developed.`].join("\n\n"), wrote: true }
    }
    // Review only what the push changed: an unchanged head is the round already read.
    const previous = current.lastReviewedHead
    if (previous === fresh.headSha) return { text: [...blocks, WAITING].join("\n\n"), wrote: true }
    const review = await reviewPull(
      { config: owned.config, git: deps.git, worker: deps.worker, store: deps.store, directory: deps.directory },
      { pull: fresh, record: current },
    )
    blocks.push(review.text)
    const reviewed = await deps.store.loadPull(current.repository, input.pull.number) ?? current
    base = reviewed
    const blocking = actionable(reviewed.review?.findings ?? [], owned.config.run.review_gate)
    if (blocking.length === 0) return { text: [...blocks, WAITING].join("\n\n"), wrote: true }
    if (!charge(owned, "the review still requires changes")) {
      await saveCheckpoint(deps, owned, "Stopped", owned.state.stopReason ?? "the development budget is spent")
      return { text: [...blocks, `**Stopped** — ${owned.state.stopReason}`].join("\n\n"), wrote: true }
    }
    blocks.push(`**Turn ${loop.turnNo}** — the review of head \`${shortSha(fresh.headSha)}\` still requires changes.`)
    currentFindings = blocking
    loop.changeRequest = blocking
    loop.step = "dev"
    commentIds = []
    firstTurn = false
  }
}

/** One finding per comment to address: its source is the stable `comment:<id>` the report answers. */
function findingOf(entry: ConversationEntry): Finding {
  return {
    severity: "MUST-FIX",
    title: `comment ${entry.commentId} by @${sanitize(entry.author)}`,
    detail: entry.body,
    ...(entry.location !== "general" ? { location: entry.location } : {}),
    source: `comment:${entry.commentId}`,
  }
}

type TurnResult =
  | { kind: "done"; head: string; report: WorkReport }
  | { kind: "blocked"; reason: string; action?: string }
  | { kind: "rework"; head: string; findings: Finding[] }

/**
 * One development turn: the dev worker on the owned branch, the declared checks with the
 * check-fixer, then the publish and the branch CI. A BLOCKED report or a still-red check stops the
 * run; a red branch CI comes back as the finding of another charged turn.
 */
async function runTurn(deps: PullDevelopDeps, owned: OwnedPull, changeRequest: Finding[], turn: number): Promise<TurnResult> {
  const { config, repo, state, workspace: recorded } = owned
  const main = mainBranchOf(owned)
  let workspace: Workspace
  try {
    workspace = await deps.git.restoreWorkspace(recorded, main, owned.progress.pullRequest ? owned.progress.pushedSha : undefined)
  } catch (error) {
    return { kind: "blocked", reason: `the branch \`${recorded.branch}\` could not be restored from origin: ${messageOf(error)}. Restore the branch, then run the command again.` }
  }
  owned.progress.workspace = workspace
  owned.workspace = workspace
  const brief: Brief = {
    role: "dev",
    task: taskOf(state),
    turn,
    phase: "pre-merge",
    changeRequest,
    pull: { number: owned.progress.pullRequest!.number, url: owned.progress.pullRequest!.url, base: main },
    repos: [{ repo, path: workspace.path, branch: workspace.branch, baseSha: workspace.baseSha }],
  }
  let report: WorkReport
  try {
    report = parseWorkReport(await deps.worker.run({
      role: "dev", name: `dev #${turn}`, model: turnModel(config), workspaces: [workspace], directory: deps.directory,
      brief, limits: { idle: duration(config.run.turn_idle_timeout ?? "15m"), ceiling: duration(config.run.turn_ceiling ?? "6h") },
    }))
  } catch (error) {
    if (error instanceof MalformedReportError) return { kind: "blocked", reason: `malformed report from dev: ${error.message}` }
    return { kind: "blocked", reason: `dev failed: ${messageOf(error)}` }
  }
  if (report.status === "BLOCKED") {
    return { kind: "blocked", reason: `dev is blocked: ${report.blocker ?? report.summary}`, ...(report.action !== undefined ? { action: report.action } : {}) }
  }
  const checked = await runChecks(deps, owned, workspace, brief, turn)
  if (checked !== undefined) return checked
  let head: string
  try {
    head = await deps.git.publish(workspace, main)
  } catch (error) {
    if (error instanceof HookRejected) return { kind: "blocked", reason: `the pre-push hook refused the push: ${error.detail}. Fix what the hook reports, then run the command again.` }
    return { kind: "blocked", reason: `the branch could not be pushed: ${messageOf(error)}` }
  }
  deps.observe?.({ type: "publish", repo, branch: workspace.branch, sha: head, why: `pull request #${owned.progress.pullRequest!.number}` })
  const ci = await waitForBranchCi(deps, owned, head, workspace.branch)
  if (ci !== undefined) return ci
  return { kind: "done", head, report }
}

/** The declared checks, each blocking failure through the check-fixer: undefined when they end green. */
async function runChecks(
  deps: PullDevelopDeps,
  owned: OwnedPull,
  workspace: Workspace,
  brief: Brief,
  turn: number,
): Promise<{ kind: "blocked"; reason: string; action?: string } | undefined> {
  const { config, repo } = owned
  if (config.run.local_checks === "off") return undefined
  const fixes = config.run.max_check_fixes
  const timeouts = Object.fromEntries(config.checks.map((check) => [check.id, positiveDuration(config.run.check_timeout ?? "30m")]))
  for (let attempt = 0; ; attempt++) {
    const results = await deps.checks.run(workspace, config.checks, timeouts)
    deps.observe?.({ type: "checks", repo, results })
    const failing = results.filter((result) => !result.ok && result.blocking)
    if (failing.length === 0) return undefined
    if (attempt >= fixes) {
      return { kind: "blocked", reason: `checks still failing after ${fixes} fix attempts: ${failing.map(describeCheck).join("; ")}` }
    }
    deps.observe?.({ type: "check-fix", repo, attempt: attempt + 1, max: fixes, failing: failing.map((result) => result.id) })
    let fix: WorkReport
    try {
      fix = parseWorkReport(await deps.worker.run({
        role: "check-fixer", name: `check-fixer #${attempt + 1}`, model: turnModel(config), workspaces: [workspace],
        directory: deps.directory, brief: { ...brief, role: "check-fixer", turn, failingChecks: failing },
      }))
    } catch (error) {
      if (error instanceof MalformedReportError) return { kind: "blocked", reason: `malformed report from check-fixer: ${error.message}` }
      return { kind: "blocked", reason: `check-fixer failed: ${messageOf(error)}` }
    }
    if (fix.status === "BLOCKED") {
      return { kind: "blocked", reason: `check-fixer is blocked: ${fix.blocker ?? fix.summary}`, ...(fix.action !== undefined ? { action: fix.action } : {}) }
    }
  }
}

/** The branch CI of the pushed head, when the run watches it: undefined when it is green or not configured. */
async function waitForBranchCi(deps: PullDevelopDeps, owned: OwnedPull, sha: string, branch: string): Promise<{ kind: "rework"; head: string; findings: Finding[] } | { kind: "blocked"; reason: string } | undefined> {
  const workflow = owned.state.workflows?.[owned.repo]
  if (workflow === undefined || workflow.ciAdapter === "none" || !workflow.ciTargets.includes("branch") || deps.ci === undefined) return undefined
  let result
  try {
    result = await deps.ci.waitFor({ repo: owned.repo, sha, branch, requireSha: true })
  } catch (error) {
    return { kind: "blocked", reason: `the branch CI could not be read for \`${branch}\`: ${messageOf(error)}. Check the CI connection, then run the command again.` }
  }
  deps.observe?.({ type: "ci", repo: owned.repo, branch, result })
  if (result.result === "success") {
    owned.progress.branchGreenSha = sha
    return undefined
  }
  return {
    kind: "rework",
    head: sha,
    findings: [{
      severity: "MUST-FIX",
      title: `CI failed on ${branch}`,
      source: "ci",
      ...(result.logTail !== undefined ? { detail: result.logTail } : {}),
      location: result.url ?? sha,
    }],
  }
}

/** The next charged development turn, or false after recording the budget stop in the run state. */
function charge(owned: OwnedPull, reason: string): boolean {
  const loop = loopOf(owned.state, owned.leg)
  const max = owned.config.run.max_dev_turns
  if (loop.devTurn >= max) {
    owned.state.stopReason = budgetText(owned.workItem, loop.devTurn, max)
    owned.state.stopAction = `Raise the run's development budget with \`/dev-rover resume ${owned.workItem} --max-dev-turns=${loop.devTurn + 1}\`, then run the command again.`
    return false
  }
  loop.devTurn++
  loop.turnNo++
  return true
}

/** The stop text of a spent budget: how many turns were used, the maximum, and the flag that raises it. */
function budgetText(workItem: string, spent: number, max: number): string {
  return `the development budget is spent: ${spent} of ${max} development turns used on ${workItem}. Raise it with \`/dev-rover resume ${workItem} --max-dev-turns=${spent + 1}\`, then run the command again.`
}

/** The loop's counters: the leg's own with legs in parallel, the run state's otherwise. */
function loopOf(state: RunState, leg: number): LegRun {
  return state.legs[leg]?.run ?? state
}

/** The branch the run merges into, from the run's frozen workflow when the checkpoint carries one. */
function mainBranchOf(owned: OwnedPull): string {
  return owned.state.workflows?.[owned.repo]?.mainBranch ?? owned.config.vcs.main_branch
}

function taskOf(state: RunState): Task {
  return state.task
}

/** The turn adopted the head it pushed: the next ownership check compares the live head with this one. */
function adoptHead(owned: OwnedPull, sha: string): void {
  const progress = owned.progress
  progress.prHeadSha = sha
  progress.pullRequest = { ...progress.pullRequest!, headSha: sha }
  owned.recordedHead = sha
}

/** The turn's comments and head go into the per-pull-request record, once per turn. */
function appendTurn(owned: OwnedPull, record: PullRecord, commentIds: number[], headSha: string, report: WorkReport): void {
  const previous = record.development
  const development: PullDevelopment = previous ?? { workItem: owned.workItem, turns: [] }
  const turns: PullDevTurn[] = [...development.turns, { commentIds: [...commentIds], headSha }]
  const answers = { ...(development.answers ?? {}) }
  for (const answer of report.answers ?? []) {
    const key = answer.source
    answers[key] = { addressed: answer.addressed, what: answer.what } satisfies PullAnswer
  }
  record.development = {
    ...development,
    workItem: owned.workItem,
    turns,
    ...(Object.keys(answers).length > 0 ? { answers } : {}),
  }
}

/** The record after the read of the pushed head, with what the turn consumed and answered. */
async function savePullRecord(deps: PullDevelopDeps, pull: ForgePull, base: PullRecord, headSha: string): Promise<PullRecord> {
  const current = nextPullRecord(base, { ...pull, headSha }, base.repository, new Date().toISOString())
  current.development = base.development
  await deps.store.savePull(current)
  return current
}

/** The run's checkpoint, written after every turn so another machine resumes from the same place. */
async function saveCheckpoint(deps: PullDevelopDeps, owned: OwnedPull, marker: "Change request" | "Stopped", body: string): Promise<void> {
  const state = owned.state
  state.seq++
  await deps.store.save(state)
  const data = toCheckpoint(state, deps.config) as unknown as Record<string, unknown>
  // The frozen settings are the checkpoint's, never this machine's current configuration.
  data.policy = owned.checkpoint.policy
  if (owned.checkpoint.drive_mode !== undefined) data.drive_mode = owned.checkpoint.drive_mode
  await deps.tracker.comment(state.taskId, marker, `**[dev-rover] ${marker}**\n\n${body}`, data)
}

/** One line per change-request comment: addressed or deliberately not, with what changed. */
function developmentLines(findings: readonly Finding[], report: WorkReport): string[] {
  const answers = new Map((report.answers ?? []).map((answer) => [answer.source, answer]))
  const lines: string[] = []
  for (const finding of findings) {
    const source = finding.source ?? ""
    if (!source.startsWith("comment:")) continue
    const id = source.slice("comment:".length)
    const answer = answers.get(source)
    const verdict = answer?.addressed === true ? "**addressed**" : "**not addressed**"
    const what = sanitize(answer?.what ?? "the developer reported no answer for it")
    lines.push(`- comment \`${id}\`: ${verdict} — ${what}`)
  }
  return lines
}

/** The comments the human left as answers only: visible, and no turn. */
export function answerOnlyLines(entries: readonly ConversationEntry[]): string[] {
  return entries.map((entry) => `- comment \`${entry.commentId}\`: **answer only** — no development turn.`)
}

/** The review gate's blocking findings: the run setting decides which severities block. */
function actionable(findings: readonly Finding[], gate: DevRoverConfig["run"]["review_gate"]): Finding[] {
  if (gate === "none") return []
  if (gate === "all") return [...findings]
  return findings.filter((finding) => finding.severity === "MUST-FIX")
}

function nothingNew(owned: OwnedPull, record: PullRecord): string {
  const consumed = (record.development?.turns ?? []).flatMap((turn) => turn.commentIds).length
  const tail = consumed === 0 ? "" : ` Every comment an earlier development turn consumed (${consumed}) stays consumed.`
  return `**Nothing new** — no comment from a human is waiting for a development turn on pull request #${owned.progress.pullRequest!.number}.${tail}`
}

function describeCheck(result: CheckResult): string {
  return `${result.id}${result.tail ? ` (${result.tail.split("\n").at(-1) ?? ""})` : ""}`
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function quote(body: string): string[] {
  return body.split(/\r?\n/).map((line) => (line.length === 0 ? "" : line))
}

function sanitize(text: string): string {
  return text.replace(/[\r\n]+/g, " ").replaceAll("`", "'")
}

function count(n: number, what: string): string {
  return `${n} ${what}${n === 1 ? "" : "s"}`
}

function docsLine(reason: string): string {
  return `**Stopped** — ${reason}.`
}

const NO_CONVERSATION = "The configured forge cannot read a pull request's conversation: its module implements no conversation. Point `forge.adapter` at a forge that reads it, such as \"github\". No development turn started."
const NO_LOGIN = "GitHub did not report the account dev-rover reads the conversation as: run `gh auth login --hostname github.com` and try again. No development turn started."
const WAITING = "**Waiting** — the run is stopped at `pullRequest`, waiting for the manual merge. No comment was written on the pull request."
