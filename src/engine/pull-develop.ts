import { allowedLayers, duration, layerModel, positiveDuration, type DevRoverConfig, type ModelRef } from "../config/index.ts"
import { frozenConfig, fromCheckpoint, latestCheckpoint, toCheckpoint } from "./checkpoint.ts"
import { selectConversation, type ConversationEntry } from "./pull-converse.ts"
import { trackerMarkerHeader } from "./presentation.ts"
import { nextPullRecord, shortSha } from "./pull.ts"
import { reviewPull } from "./pull-review.ts"
import { hasCommentSource, MalformedReportError, OMIT_ANSWERS_NOTE, parseWorkReport } from "./reports.ts"
import type {
  Brief, CheckResult, Checkpoint, ChecksPort, CiPort, Finding, ForgeConversation, ForgePort, ForgePull, GatePort, GitPort, LegRun,
  PullAnswer, PullDevTurn, PullDevelopment, PullRecord, RepoProgress, RunEvent, RunState, StorePort, Task, TrackerPort, WorkerPort,
  Workspace, WorkReport,
} from "./types.ts"

/** The line `forge.open` writes in a pull request body: the only lookup key an ownership check trusts before the checkpoint. */
const WORK_ITEM_MARKER = "Work item:"

/** The reason a run stops once its pull request is back at the merge wait. */
const WAITING_REASON = "waiting for a manual pull request merge"

const NO_CONVERSATION = "The configured forge cannot read a pull request's conversation: its module implements no conversation. Point `forge.adapter` at a forge that reads it, such as \"github\". No development turn started."
const NO_LOGIN = "GitHub did not report the account dev-rover reads the conversation as: run `gh auth login --hostname github.com` and try again. No development turn started."
const WAITING = "**Waiting** — the run is stopped at `pullRequest`, waiting for the manual merge. No comment was written on the pull request."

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
  /** A repository's effective configuration, when it differs from the project's. */
  repoConfig?: (repo: string) => DevRoverConfig
  /** The trusted directory the reviewers run in: the project, never the pull request's checkout. */
  directory: string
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
  /** True when the address step completed: the proposal rendered or the development turn finished. */
  completed?: boolean
}

/** The run that opened a pull request, resolved from the tracker checkpoint: ownership, not a guess from names. */
export interface OwnedPull {
  workItem: string
  state: RunState
  leg: number
  repo: string
  progress: RepoProgress
  workspace: Workspace
  /** The head the owning run recorded: every turn of this item keeps it current. */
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
  const fork = forkRefusal(pull, repository)
  if (fork !== undefined) return refused(fork)
  const closed = closedRefusal(pull)
  if (closed !== undefined) return refused(closed)
  const workItem = workItemOf(pull.description ?? "")
  if (workItem === undefined) {
    return refused(`pull request #${pull.number} cannot be developed: its body has no "Work item: <id>" line, so no run of this project says it opened it. A pull request no run published is read-only.`)
  }
  const latest = latestCheckpoint(await deps.tracker.markers(workItem))
  if (latest === undefined) {
    return refused(`pull request #${pull.number} cannot be developed: the work item ${workItem} has no run checkpoint, so no run of this project published it. A pull request no run published is read-only.`)
  }
  const checkpoint = latest.checkpoint
  const run = runRefusal(checkpoint, workItem, pull)
  if (run !== undefined) return refused(run)
  const found = recordedPull(checkpoint, pull)
  if (found === undefined) {
    return refused(`pull request #${pull.number} cannot be developed: no run of ${workItem} recorded it (same repository ${repository}, number ${pull.number} and branch \`${pull.headRef}\`). A pull request no run published is read-only.`)
  }
  // A parallel leg keeps its own step on the leg, while the run-level step stays at setup.
  const step = checkpoint.legs?.[found.leg]?.run?.step ?? checkpoint.step
  if (step !== "pullRequest") {
    return refused(`pull request #${pull.number} cannot be developed: the run of ${workItem} is at step "${step}", not waiting at "pullRequest".`)
  }
  const recordedHead = found.progress.pullRequest!.headSha
  if (recordedHead !== pull.headSha) {
    return refused(`pull request #${pull.number} cannot be developed: it is at head \`${shortSha(pull.headSha)}\`, but the run of ${workItem} recorded \`${shortSha(recordedHead)}\`. A head dev-rover did not write (a third-party push or a force-push) is never developed.`)
  }
  const task = await deps.tracker.fetch(workItem)
  const state = fromCheckpoint(checkpoint, task)
  // The progress the turn mutates must be the state's own object: the checkpoint is not written back.
  const progress = state.legs[found.leg]?.repos[found.repo]
  if (progress === undefined || progress.workspace === undefined) return refused(`pull request #${pull.number} cannot be developed: the run of ${workItem} no longer holds the repository ${found.repo}.`)
  const config = frozenConfig(deps.repoConfig?.(found.repo) ?? deps.config, checkpoint)
  return {
    kind: "owned",
    owned: { workItem, state, leg: found.leg, repo: found.repo, progress, workspace: progress.workspace, recordedHead, checkpoint, config },
  }
}

/** The fork check: the pull request's head branch must be a branch of the same repository. */
function forkRefusal(pull: ForgePull, repository: string): string | undefined {
  if (pull.headRepo === undefined) {
    return `pull request #${pull.number} cannot be developed: the head repository was deleted, so its branch is not a branch of ${repository}. A head that is no longer there is read-only.`
  }
  if (!pull.fork && pull.headRepo.trim().toLowerCase() === repository.trim().toLowerCase()) return undefined
  return `pull request #${pull.number} cannot be developed: its head branch lives in \`${pull.headRepo}\`, while the pull request belongs to \`${repository}\`. A fork or a branch of another repository is read-only.`
}

/** The state check: a merged or closed pull request has nothing left to develop. */
function closedRefusal(pull: ForgePull): string | undefined {
  if (pull.merged) return `pull request #${pull.number} is merged: there is nothing left to develop.`
  if (pull.state === "closed") return `pull request #${pull.number} is closed: there is nothing left to develop.`
  return undefined
}

/** The run check: a done or active run cannot take a development turn from here. */
function runRefusal(checkpoint: Checkpoint, workItem: string, pull: ForgePull): string | undefined {
  if (checkpoint.status === "done") return `pull request #${pull.number} cannot be developed: the run of ${workItem} is done.`
  if (checkpoint.status === "active") {
    return `pull request #${pull.number} cannot be developed: the run of ${workItem} is still active in another session. Stop it before developing the pull request's comments.`
  }
  return undefined
}

/** The pull request's head repository, from its url: the form both the GitHub and the Bitbucket read share. */
function urlRepository(url: string): string | undefined {
  const match = /^https?:\/\/[^/]+\/([^/]+)\/([^/]+)\/(?:pull|pull-requests)\/\d+\/?$/i.exec(url.trim())
  return match ? `${match[1]}/${match[2]}` : undefined
}

/** The work item the body names, through the line `forge.open` writes. */
export function workItemOf(description: string): string | undefined {
  for (const line of description.split(/\r?\n/)) {
    const at = line.indexOf(WORK_ITEM_MARKER)
    if (at < 0) continue
    const id = line.slice(at + WORK_ITEM_MARKER.length).trim().split(/\s+/)[0]
    if (id) return id
  }
  return undefined
}

/** The leg and repository whose checkpoint holds exactly this pull request on exactly this branch. */
function recordedPull(checkpoint: Checkpoint, pull: ForgePull): { leg: number; repo: string; progress: RepoProgress; workspace: Workspace } | undefined {
  for (const [leg, progress] of (checkpoint.legs ?? []).entries()) {
    for (const [repo, entry] of Object.entries(progress.repos ?? {})) {
      const recorded = entry.pullRequest
      if (recorded === undefined || entry.workspace === undefined) continue
      if (recorded.number !== pull.number || recorded.url !== pull.url) continue
      if (entry.workspace.branch !== pull.headRef) continue
      return { leg, repo, progress: entry, workspace: entry.workspace }
    }
  }
  return undefined
}

function refused(reason: string): PullOwnership {
  return { kind: "refused", reason }
}

/** The new comments of this pull request: another human's, not resolved and not consumed by an earlier turn. */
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
 * The human's correction of the proposal. `answer only <numbers>` (or `answer <numbers>`) marks
 * entries as answers, `address <numbers>` marks them as work in code, `<n>: address` and
 * `<n>: answer only` do the same for one entry, and a bare line of numbers marks work in code.
 * Everything the answer does not name keeps the proposal's value, so the first correction only moves
 * what the human disagrees with.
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

const NUMBERS = /^[\d\s,]+$/
const SPLITS: Record<string, PullSplit> = {
  address: "address",
  "address in code": "address",
  answer: "answer",
  "answer only": "answer",
}

/** `address`, `address in code`, `answer`, `answer only`: the split a phrase names, if it names one. */
function splitOf(text: string): PullSplit | undefined {
  return SPLITS[text.trim().toLowerCase().replace(/\s+/g, " ")]
}

/** `2: answer only`: the entry a line names and the split it gives it. */
function perEntry(value: string): { number: number; split: string } | undefined {
  const colon = value.indexOf(":")
  if (colon <= 0) return undefined
  const head = value.slice(0, colon).trim()
  if (!/^\d+$/.test(head)) return undefined
  return { number: Number(head), split: value.slice(colon + 1).trim() }
}

function readSplitLine(value: string, count: number, split: Map<number, PullSplit>): string | undefined {
  const entry = perEntry(value)
  if (entry !== undefined) {
    const chosen = splitOf(entry.split)
    if (chosen === undefined) return `Entry ${entry.number} must say \`address in code\` or \`answer only\`.`
    return assign(split, entry.number, chosen, count)
  }
  const space = value.search(/\s/)
  const head = (space < 0 ? value : value.slice(0, space)).toLowerCase()
  if (head === "answer" || head === "address") {
    const rest = space < 0 ? "" : value.slice(space + 1)
    return assignAll(split, withoutQualifier(rest, head === "answer" ? "only" : "in code"), head, count)
  }
  if (NUMBERS.test(value)) return assignAll(split, value, "address", count)
  return `"${value}" is not part of the split: name the entries to leave as answers (\`answer only 2,3\`), or one entry per line (\`2: answer only\`).`
}

/** The numbers after a qualifier: `only 2` gives `2`, while `onlytwo` is not a qualifier at all. */
function withoutQualifier(text: string, qualifier: string): string {
  const value = text.trim()
  if (!value.toLowerCase().startsWith(qualifier)) return value
  const rest = value.slice(qualifier.length)
  return rest.length === 0 || /^\s/.test(rest) ? rest.trim() : value
}

function assign(split: Map<number, PullSplit>, number: number, value: PullSplit, count: number): string | undefined {
  if (!Number.isSafeInteger(number) || number < 1 || number > count) {
    return `Entry ${number} does not exist: ${count === 1 ? "1 comment was" : count + " comments were"} proposed.`
  }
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
  lines.push(
    "",
    `Mark the comments to leave as answers with \`answer only <numbers>\` — for example \`/dev-rover pr ${input.pull.number} address answer only 2\` — or put one back in code with \`address <numbers>\`. Nothing changes until you confirm.`,
  )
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
  if (ownership.kind === "refused") return { text: `**Refused** - ${ownership.reason}`, wrote: false, completed: false }
  const owned = ownership.owned
  if (input.conversation === undefined) return { text: NO_CONVERSATION, wrote: false, completed: false }
  const login = input.conversation.login.trim()
  if (login.length === 0) return { text: NO_LOGIN, wrote: false, completed: false }
  const entries = newComments(input.conversation, input.record)
  if (entries.length === 0) return { text: `${nothingNew(owned, input.record)}\n\nThe pull request stays where it is: no development turn started.`, wrote: false, completed: false }
  if (input.answer.trim().length === 0) return { text: pullProposal({ pull: input.pull, entries }), wrote: false, completed: true }
  const parsed = parseSplit(input.answer, entries)
  if (parsed.kind === "error") return { text: parsed.message, wrote: false, completed: false }
  const addressed = entries.filter((_, index) => parsed.split.get(index + 1) === "address")
  const answerOnly = entries.filter((_, index) => parsed.split.get(index + 1) === "answer")
  if (addressed.length === 0) {
    return { text: `No comment was marked **address in code**: ${count(answerOnly.length, "comment")} stay answers only, and no development turn started.`, wrote: false, completed: false }
  }
  const loop = loopOf(owned.state, owned.leg)
  const max = owned.config.run.max_dev_turns
  if (loop.devTurn >= max) return { text: `**Refused** - ${budgetText(owned.workItem, loop.devTurn, max)} No turn started.`, wrote: false, completed: false }
  const approved = await deps.gate.approve({
    action: "run",
    taskId: owned.workItem,
    summary: pullConfirmation({
      pull: input.pull, workItem: owned.workItem, turn: loop.turnNo + 1, max, entries, split: parsed.split,
      branch: owned.workspace.branch, checks: owned.config.run.local_checks !== "off",
    }),
  })
  if (!approved) return { text: "The development turn was not confirmed: no turn ran, nothing was pushed and the record is unchanged.", wrote: false, completed: false }
  try {
    return await runDevelopment(deps, input, owned, addressed, answerOnly)
  } catch (error) {
    owned.state.stopReason = `the development turn failed: ${messageOf(error)}`
    await saveCheckpoint(deps, owned, "Stopped", owned.state.stopReason).catch(() => undefined)
    return { text: `**Stopped** - ${owned.state.stopReason}`, wrote: true, completed: false }
  }
}

/** Where the charged turns are: the findings of the turn, the comments it consumes and what the chat has said. */
interface DevelopmentState {
  findings: Finding[]
  commentIds: number[]
  base: PullRecord
  first: boolean
  blocks: string[]
}

/**
 * The charged turns: the yes charges the first one, and the loop runs dev → checks → check-fixer →
 * publish → branch CI on the pull request's repository, adopts the head every time, then reviews the
 * new content. A blocking finding under `run.review_gate` charges another turn, until a GO (the run
 * waits for the manual merge again) or the budget ends.
 */
async function runDevelopment(
  deps: PullDevelopDeps,
  input: PullDevelopInput,
  owned: OwnedPull,
  addressed: readonly ConversationEntry[],
  answerOnly: readonly ConversationEntry[],
): Promise<PullDevelopResult> {
  const progress: DevelopmentState = {
    findings: addressed.map(findingOf),
    commentIds: addressed.map((entry) => entry.commentId),
    base: input.record,
    first: true,
    blocks: [],
  }
  charge(owned, progress.findings)
  for (;;) {
    const pushed = await pushedTurn(deps, input, owned, progress, answerOnly)
    if (pushed.kind === "blocked") return stopped(deps, owned, progress.blocks, pushed.reason, pushed.action)
    const outcome = await afterPush(deps, input, owned, progress, pushed)
    if (outcome !== undefined) return outcome
  }
}

/**
 * One charged turn up to its push: the dev worker, the checks and the check-fixer, the publish and
 * the branch CI. The call that pushed adopts the head and records what the turn consumed.
 */
async function pushedTurn(
  deps: PullDevelopDeps,
  input: PullDevelopInput,
  owned: OwnedPull,
  progress: DevelopmentState,
  answerOnly: readonly ConversationEntry[],
): Promise<TurnResult & { fresh?: ForgePull }> {
  const loop = loopOf(owned.state, owned.leg)
  const result = await runTurn(deps, owned, progress.findings, loop.turnNo)
  if (result.kind === "blocked") {
    const warnings = warningLines(result.warnings)
    if (warnings.length > 0) progress.blocks.push(warnings.join("\n"))
    return result
  }
  adoptHead(owned, result.head)
  appendTurn(owned, progress.base, progress.commentIds, result.head, result.report)
  const fresh = await reread(deps, input.pull)
  progress.base = await savePullRecord(deps, fresh ?? { ...input.pull, headSha: result.head }, progress.base)
  const lines = [
    ...(progress.first ? answerOnlyLines(answerOnly) : []),
    ...developmentLines(progress.findings, result.report),
    ...warningLines(result.warnings),
  ]
  if (lines.length > 0) progress.blocks.push(lines.join("\n"))
  progress.blocks.push(`**Pushed** — head \`${shortSha(result.head)}\` on \`${owned.workspace.branch}\`.`)
  await saveCheckpoint(deps, owned, "Change request", changeBody(owned, input.pull.number, loop.turnNo, result.head))
  return { ...result, fresh }
}

/**
 * What follows a push: a stop when the pull request moved, another charged turn on a red branch CI
 * or a blocking re-review, or the wait for the manual merge. Undefined means a turn was charged and
 * the loop goes on.
 */
async function afterPush(
  deps: PullDevelopDeps,
  input: PullDevelopInput,
  owned: OwnedPull,
  progress: DevelopmentState,
  pushed: Extract<TurnResult, { kind: "pushed" }> & { fresh?: ForgePull },
): Promise<PullDevelopResult | undefined> {
  const fresh = pushed.fresh
  if (fresh === undefined) {
    return { text: [...progress.blocks, "**Stopped** — the pull request could not be read again after the push."].join("\n\n"), wrote: true, completed: false }
  }
  if (fresh.headSha !== pushed.head) {
    return {
      text: [...progress.blocks, `**Stopped** — pull request #${input.pull.number} is at head \`${shortSha(fresh.headSha)}\` after the push of \`${shortSha(pushed.head)}\`: a head dev-rover did not write is never reviewed or developed.`].join("\n\n"),
      wrote: true,
      completed: false,
    }
  }
  if (pushed.ci !== undefined) {
    if (!chargeAnother(owned)) return budgetStopped(deps, owned, progress.blocks)
    progress.blocks.push(`**Turn ${loopOf(owned.state, owned.leg).turnNo}** — the branch CI is red, so another turn starts.`)
    nextTurn(progress, [pushed.ci], owned)
    return undefined
  }
  // Review only what the push changed: an unchanged head is the round already read.
  if (progress.base.lastReviewedHead === fresh.headSha) return waiting(deps, owned, progress.blocks)
  const reviewed = await reviewHead(deps, input, owned, fresh, progress.base)
  progress.blocks.push(reviewed.text)
  progress.base = reviewed.record
  // A configuration with no reviewer selected is not a failure: nothing can block, so the round's
  // outcome is a GO, and an earlier head's review in the record must not decide this head.
  if (reviewed.skipped === "no-reviewers") return waiting(deps, owned, progress.blocks)
  // Only a completed review of this head says GO: a blocked reviewer, a failed fetch or a malformed
  // report wrote nothing, and the record still holds an earlier head's review.
  if (!reviewed.wrote && reviewed.record.lastReviewedHead !== fresh.headSha) {
    return stopped(deps, owned, progress.blocks, `the review of head \`${shortSha(fresh.headSha)}\` did not run: ${sanitize(reviewed.text)}`)
  }
  const blocking = actionable(reviewed.record.review?.findings ?? [], owned.config.run.review_gate)
  if (blocking.length === 0) return waiting(deps, owned, progress.blocks)
  if (!chargeAnother(owned)) return budgetStopped(deps, owned, progress.blocks)
  progress.blocks.push(`**Turn ${loopOf(owned.state, owned.leg).turnNo}** — the review of head \`${shortSha(fresh.headSha)}\` still requires changes.`)
  nextTurn(progress, blocking, owned)
  return undefined
}

/** The review of the new head, and the record it left: what the next gate decision reads. */
async function reviewHead(
  deps: PullDevelopDeps,
  input: PullDevelopInput,
  owned: OwnedPull,
  fresh: ForgePull,
  record: PullRecord,
): Promise<{ text: string; record: PullRecord; wrote: boolean; skipped?: "no-reviewers" }> {
  const review = await reviewPull(
    { config: owned.config, git: deps.git, worker: deps.worker, store: deps.store, directory: deps.directory },
    { pull: fresh, record, repo: owned.repo },
  )
  const stored = await deps.store.loadPull(record.repository, input.pull.number) ?? record
  return { text: review.text, record: stored, wrote: review.wrote, ...(review.skipped !== undefined ? { skipped: review.skipped } : {}) }
}

/** The next charged turn's change request: no comment is consumed twice. */
function nextTurn(progress: DevelopmentState, findings: Finding[], owned: OwnedPull): void {
  progress.findings = findings
  progress.commentIds = []
  progress.first = false
  loopOf(owned.state, owned.leg).changeRequest = findings
}

/**
 * The first charged turn: `devTurn` and `turnNo` advance exactly as a review-driven rework does.
 */
function charge(owned: OwnedPull, findings: Finding[]): void {
  const loop = loopOf(owned.state, owned.leg)
  loop.devTurn++
  loop.turnNo++
  loop.changeRequest = findings
  loop.step = "dev"
  loop.phase = "pre-merge"
  owned.state.step = "dev"
  owned.state.phase = "pre-merge"
}

/** The next charged turn, or false after recording the budget stop in the run state. */
function chargeAnother(owned: OwnedPull): boolean {
  const loop = loopOf(owned.state, owned.leg)
  const max = owned.config.run.max_dev_turns
  if (loop.devTurn >= max) {
    owned.state.devBudgetSpent = loop.devTurn
    owned.state.stopReason = budgetText(owned.workItem, loop.devTurn, max)
    owned.state.stopAction = `Raise the run's development budget with \`/dev-rover resume ${owned.workItem} --max-dev-turns=${loop.devTurn + 1}\`, then run the command again.`
    return false
  }
  loop.devTurn++
  loop.turnNo++
  loop.step = "dev"
  return true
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
  | { kind: "blocked"; reason: string; action?: string; warnings?: string[] }
  | { kind: "pushed"; head: string; report: WorkReport; ci?: Finding; warnings?: string[] }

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
    workspace = await deps.git.restoreWorkspace(recorded, main)
  } catch (error) {
    return { kind: "blocked", reason: `the branch \`${recorded.branch}\` could not be restored from origin: ${messageOf(error)}. Restore the branch, then run the command again.` }
  }
  // The restore checks the worktree out at the branch head on origin: a head dev-rover did not write
  // (a third-party push or a force-push since the ownership check) must never become the base.
  try {
    const restored = await deps.git.head(workspace)
    if (restored !== owned.recordedHead) {
      return {
        kind: "blocked",
        reason: `the branch \`${workspace.branch}\` was restored at head \`${shortSha(restored)}\`, but the run of ${owned.workItem} recorded \`${shortSha(owned.recordedHead)}\`. A head dev-rover did not write (a third-party push or a force-push) is never developed.`,
      }
    }
  } catch (error) {
    return { kind: "blocked", reason: `the head of \`${workspace.branch}\` could not be read after restoring it: ${messageOf(error)}. Restore the branch, then run the command again.` }
  }
  owned.workspace = workspace
  owned.progress.workspace = workspace
  const brief: Brief = {
    role: "dev",
    task: taskOf(state),
    turn,
    phase: "pre-merge",
    changeRequest,
    pull: { number: owned.progress.pullRequest!.number, url: owned.progress.pullRequest!.url, base: main },
    repos: [{ repo, path: workspace.path, branch: workspace.branch, baseSha: workspace.baseSha }],
  }
  if (!hasCommentSource(changeRequest)) brief.reportNotes = [OMIT_ANSWERS_NOTE]
  const report = await devReport(deps, config, workspace, brief, turn)
  if (report.kind === "blocked") return report
  const checked = await runChecks(deps, owned, workspace, brief, turn)
  if (checked.kind === "blocked") {
    const warnings = [...(report.report.warnings ?? []), ...(checked.warnings ?? [])]
    return withWarnings<TurnResult>(checked, warnings)
  }
  const warnings = [...(report.report.warnings ?? []), ...checked.warnings]
  let head: string
  try {
    head = await deps.git.publish(workspace, main)
  } catch (error) {
    return withWarnings<TurnResult>({ kind: "blocked", reason: `the branch could not be pushed: ${messageOf(error)}` }, warnings)
  }
  deps.observe?.({ type: "publish", repo, branch: workspace.branch, sha: head, why: `pull request #${owned.progress.pullRequest!.number}` })
  const ci = await waitForBranchCi(deps, owned, head, workspace.branch)
  if (ci.kind === "blocked") return withWarnings<TurnResult>(ci, warnings)
  return withWarnings<TurnResult>({ kind: "pushed", head, report: report.report, ...(ci.kind === "rework" ? { ci: ci.finding } : {}) }, warnings)
}

/** Attaches the report warnings when there are any, leaving the result untouched otherwise. */
function withWarnings<T extends { warnings?: string[] }>(result: T, warnings: readonly string[]): T {
  return warnings.length > 0 ? { ...result, warnings: [...warnings] } : result
}

/** The dev worker's report, or the one line that stops the run. */
async function devReport(
  deps: PullDevelopDeps,
  config: DevRoverConfig,
  workspace: Workspace,
  brief: Brief,
  turn: number,
): Promise<{ kind: "ok"; report: WorkReport } | { kind: "blocked"; reason: string; action?: string }> {
  try {
    const report = parseWorkReport(await deps.worker.run({
      role: "dev", name: `dev turn #${turn}`, model: turnModel(config), workspaces: [workspace],
      brief, limits: { idle: duration(config.run.turn_idle_timeout ?? "15m"), ceiling: duration(config.run.turn_ceiling ?? "6h") },
    }))
    if (report.status === "BLOCKED") {
      return {
        kind: "blocked",
        reason: `dev is blocked: ${report.blocker ?? report.summary}`,
        ...(report.action !== undefined ? { action: report.action } : {}),
        ...(report.warnings !== undefined ? { warnings: report.warnings } : {}),
      }
    }
    return { kind: "ok", report }
  } catch (error) {
    if (error instanceof MalformedReportError) return { kind: "blocked", reason: `malformed report from dev: ${error.message}` }
    return { kind: "blocked", reason: `dev failed: ${messageOf(error)}` }
  }
}

/** The declared checks, each blocking failure through the check-fixer: ok with any warnings, or the stop. */
async function runChecks(
  deps: PullDevelopDeps,
  owned: OwnedPull,
  workspace: Workspace,
  brief: Brief,
  turn: number,
): Promise<{ kind: "blocked"; reason: string; action?: string; warnings?: string[] } | { kind: "ok"; warnings: string[] }> {
  const { config, repo } = owned
  if (config.run.local_checks === "off") return { kind: "ok", warnings: [] }
  const fixes = config.run.max_check_fixes
  const timeouts = Object.fromEntries(config.checks.map((check) => [check.id, positiveDuration(config.run.check_timeout ?? "30m")]))
  const warnings: string[] = []
  for (let attempt = 0; ; attempt++) {
    const results = await deps.checks.run(workspace, config.checks, timeouts)
    deps.observe?.({ type: "checks", repo, results })
    const failing = results.filter((result) => !result.ok && result.blocking)
    if (failing.length === 0) return { kind: "ok", warnings }
    if (attempt >= fixes) {
      return {
        kind: "blocked",
        reason: `checks still failing after ${fixes} fix attempts: ${failing.map(describeCheck).join("; ")}`,
        ...(warnings.length > 0 ? { warnings } : {}),
      }
    }
    deps.observe?.({ type: "check-fix", repo, attempt: attempt + 1, max: fixes, failing: failing.map((result) => result.id) })
    const fixed = await runFixer(deps, config, workspace, brief, turn, attempt + 1, failing)
    warnings.push(...(fixed.warnings ?? []))
    if (fixed.kind === "blocked") return { ...fixed, ...(warnings.length > 0 ? { warnings } : {}) }
  }
}

/** One check-fixer turn: its BLOCKED report or failure stops the run; its warnings pass up. */
async function runFixer(
  deps: PullDevelopDeps,
  config: DevRoverConfig,
  workspace: Workspace,
  brief: Brief,
  turn: number,
  attempt: number,
  failing: CheckResult[],
): Promise<{ kind: "blocked"; reason: string; action?: string; warnings?: string[] } | { kind: "ok"; warnings?: string[] }> {
  try {
    const fix = parseWorkReport(await deps.worker.run({
      role: "check-fixer", name: `check-fixer turn #${attempt}`, model: turnModel(config), workspaces: [workspace],
      brief: { ...brief, role: "check-fixer", turn, failingChecks: failing },
    }))
    if (fix.status === "BLOCKED") {
      return {
        kind: "blocked",
        reason: `check-fixer is blocked: ${fix.blocker ?? fix.summary}`,
        ...(fix.action !== undefined ? { action: fix.action } : {}),
        ...(fix.warnings !== undefined ? { warnings: fix.warnings } : {}),
      }
    }
    return { kind: "ok", ...(fix.warnings !== undefined ? { warnings: fix.warnings } : {}) }
  } catch (error) {
    if (error instanceof MalformedReportError) return { kind: "blocked", reason: `malformed report from check-fixer: ${error.message}` }
    return { kind: "blocked", reason: `check-fixer failed: ${messageOf(error)}` }
  }
}

type CiOutcome = { kind: "ok" } | { kind: "rework"; finding: Finding } | { kind: "blocked"; reason: string }

/** The branch CI of the pushed head, when the run watches it: ok when it is green or not configured. */
async function waitForBranchCi(deps: PullDevelopDeps, owned: OwnedPull, sha: string, branch: string): Promise<CiOutcome> {
  const workflow = owned.state.workflows?.[owned.repo]
  if (workflow === undefined || workflow.ciAdapter === "none" || !workflow.ciTargets.includes("branch") || deps.ci === undefined) {
    return { kind: "ok" }
  }
  let result
  try {
    result = await deps.ci.waitFor({ repo: owned.repo, sha, branch, requireSha: true })
  } catch (error) {
    return { kind: "blocked", reason: `the branch CI could not be read for \`${branch}\`: ${messageOf(error)}. Check the CI connection, then run the command again.` }
  }
  deps.observe?.({ type: "ci", repo: owned.repo, branch, result })
  if (result.result === "success") {
    owned.progress.branchGreenSha = sha
    return { kind: "ok" }
  }
  if (result.result !== "failure") {
    return { kind: "blocked", reason: `branch CI gave no successful result for \`${branch}\` at \`${shortSha(sha)}\`: ${result.result}. Check the push trigger and branch filters against vcs.branch, then run the command again.` }
  }
  return {
    kind: "rework",
    finding: {
      severity: "MUST-FIX",
      title: `CI failed on ${branch}`,
      source: "ci",
      ...(result.logTail !== undefined ? { detail: result.logTail } : {}),
      location: result.url ?? sha,
    },
  }
}

/** The chat's stop for a BLOCKED turn: the reason, and the one step the human takes. */
async function stopped(deps: PullDevelopDeps, owned: OwnedPull, blocks: readonly string[], reason: string, action?: string): Promise<PullDevelopResult> {
  owned.state.stopReason = reason
  if (action !== undefined) owned.state.stopAction = action
  await saveCheckpoint(deps, owned, "Stopped", reason)
  const lines = action === undefined ? [] : ["", `**Next** ${action}`]
  return { text: [...blocks, `**Stopped** — ${reason}`, ...lines].join("\n\n"), wrote: true, completed: false }
}

/** The chat's stop of a spent budget, with the checkpoint that says where the run is. */
async function budgetStopped(deps: PullDevelopDeps, owned: OwnedPull, blocks: readonly string[]): Promise<PullDevelopResult> {
  const reason = owned.state.stopReason ?? "the development budget is spent"
  await saveCheckpoint(deps, owned, "Stopped", reason)
  return { text: [...blocks, `**Stopped** — ${reason}`].join("\n\n"), wrote: true, completed: false }
}

/** A GO: the run is back at the pull request, stopped, waiting for the manual merge. */
async function waiting(deps: PullDevelopDeps, owned: OwnedPull, blocks: readonly string[]): Promise<PullDevelopResult> {
  const loop = loopOf(owned.state, owned.leg)
  loop.step = "pullRequest"
  owned.state.step = "pullRequest"
  owned.state.stopReason = WAITING_REASON
  await saveCheckpoint(deps, owned, "Stopped", WAITING_REASON)
  return { text: [...blocks, WAITING].join("\n\n"), wrote: true, completed: true }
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
  return owned.state.workflows?.[owned.repo]?.mainBranch ?? owned.config.vcs.main_branch ?? "main"
}

function taskOf(state: RunState): Task {
  return state.task
}

/** The turn adopted the head it pushed: the next ownership check compares the live head with this one. */
function adoptHead(owned: OwnedPull, sha: string): void {
  owned.progress.prHeadSha = sha
  owned.progress.pullRequest = { ...owned.progress.pullRequest!, headSha: sha }
  owned.recordedHead = sha
}

/** The turn's comments and head go into the per-pull-request record, once per turn. */
function appendTurn(owned: OwnedPull, record: PullRecord, commentIds: number[], headSha: string, report: WorkReport): void {
  const previous = record.development
  const development: PullDevelopment = previous ?? { workItem: owned.workItem, turns: [] }
  const turns: PullDevTurn[] = [...development.turns, { commentIds: [...commentIds], headSha }]
  const answers = { ...(development.answers ?? {}) }
  for (const answer of report.answers ?? []) {
    answers[answer.source] = { addressed: answer.addressed, what: answer.what } satisfies PullAnswer
  }
  record.development = {
    ...development,
    workItem: owned.workItem,
    turns,
    ...(Object.keys(answers).length > 0 ? { answers } : {}),
  }
}

/** The record after the read of the pushed head, with what the turn consumed and answered. */
async function savePullRecord(deps: PullDevelopDeps, pull: ForgePull, base: PullRecord): Promise<PullRecord> {
  const current = nextPullRecord(base, pull, base.repository, new Date().toISOString())
  current.development = base.development
  await deps.store.savePull(current)
  return current
}

/** The run's checkpoint, written after every turn so another machine resumes from the same place. */
async function saveCheckpoint(deps: PullDevelopDeps, owned: OwnedPull, marker: "Change request" | "Stopped", body: string): Promise<void> {
  owned.state.seq++
  await deps.store.save(owned.state)
  // The frozen settings are the checkpoint's, never this machine's current configuration.
  const data = toCheckpoint(owned.state, owned.config) as unknown as Record<string, unknown>
  const header = trackerMarkerHeader(owned.config.tracker["dev-rover-signature"], marker)
  await deps.tracker.comment(owned.state.taskId, marker, `${header}\n\n${body}`, data)
}

/** The change-request checkpoint body: the turn, its head and the findings it addressed. */
function changeBody(owned: OwnedPull, number: number, turn: number, head: string): string {
  return `Pull request #${number}: development turn ${turn} pushed \`${shortSha(head)}\` on \`${owned.workspace.branch}\`.`
}

/** One visible line per report warning the engine accepted: names what was dropped or ignored and why. */
function warningLines(warnings: readonly string[] | undefined): string[] {
  return (warnings ?? []).map((message) => `**Warning** — ${message}`)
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

async function reread(deps: PullDevelopDeps, pull: ForgePull): Promise<ForgePull | undefined> {
  try {
    return await deps.forge.pull?.({ number: pull.number })
  } catch {
    return undefined
  }
}

function describeCheck(result: CheckResult): string {
  if (!result.tail) return result.id
  return `${result.id} (${result.tail.split("\n").at(-1) ?? ""})`
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function quote(body: string): string[] {
  return body.split(/\r?\n/)
}

function sanitize(text: string): string {
  return text.replace(/[\r\n]+/g, " ").replaceAll("`", "'")
}

function count(n: number, what: string): string {
  return `${n} ${what}${n === 1 ? "" : "s"}`
}
