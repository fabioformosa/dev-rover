import { allowedLayers, duration, layerModel, type DevRoverConfig, type ModelRef } from "../config/index.ts"
import { demoteReopenedNotes, mergeReviewFindings, tallyOf } from "./findings.ts"
import { changedLineRanges, type LineRange } from "./integrity.ts"
import { blockedReviewLine, closedPullLine, failedReviewLine, noReviewersLine, pullReviewReport, shortSha, skippedReviewLine } from "./pull.ts"
import { MalformedReportError, parseReviewReport } from "./reports.ts"
import type {
  Brief, Finding, ForgePull, GitPort, LastReview, PullCheckout, PullRecord, PullReview, PullRoleVerdict, ReviewReport, StorePort,
  WorkerPort, WorkerRole, Workspace,
} from "./types.ts"

/**
 * The review of an inbound pull request: the selected reviewers read the head in a throw-away
 * worktree, the coordinator decides on their reports, and the engine computes the verdict. Nothing
 * is written to the forge or the tracker, no local check runs, and the record is written once, only
 * when every selected role answered DONE.
 */
export interface PullReviewDeps {
  config: DevRoverConfig
  git: GitPort
  worker: WorkerPort
  store: StorePort
  /**
   * The trusted directory the reviewer sessions run in: the project. A session's location decides
   * which OpenCode configuration and `AGENTS.md` load, so a turn must never run in the pull request's
   * checkout, whose author is not trusted.
   */
  directory: string
  /** The clock the record's time comes from: a test can freeze it. */
  now?: () => Date
}

export interface PullReviewInput {
  pull: ForgePull
  /** The record as the read left it: its evidence and the fields the earlier slices wrote. */
  record: PullRecord
  /**
   * Catalog name of the checkout that owns the pull request: what `repoDir`, `repoConfig` and
   * `forgeFor` accept. The record's `owner/repo` cannot serve here — the fetch and the brief need the
   * name the git port resolves.
   */
  repo: string
  /** Redo the review of the live head even when the record says this head was already reviewed. */
  redo?: boolean
}

export interface PullReviewResult {
  /** The chat report, fixed English. */
  text: string
  /** True when a review ran and the record was written. */
  wrote: boolean
  /** True when the review completed (ran or skipped as already reviewed); blocked or failed steps are false. */
  completed?: boolean
  /**
   * Why a review that wrote nothing did not run. `no-reviewers` is a configured skip, not a failure:
   * with no reviewer selected nothing can block, so the round's outcome is a GO.
   */
  skipped?: "no-reviewers"
}

/**
 * Reviews the live head of a pull request, or explains why it did not: an already-reviewed head is
 * skipped without a worktree or a worker turn, a closed or merged pull request and a configuration
 * with no reviewer are one line each, and a blocked reviewer or coordinator writes nothing.
 */
export async function reviewPull(deps: PullReviewDeps, { pull, record, repo, redo }: PullReviewInput): Promise<PullReviewResult> {
  if (pull.merged || pull.state === "closed") return { text: closedPullLine(pull), wrote: false, completed: false }
  const roles = rolesOf(deps.config)
  if (roles.length === 0) return { text: noReviewersLine(), wrote: false, completed: false, skipped: "no-reviewers" }
  if (!redo && record.lastReviewedHead === pull.headSha) {
    return { text: skippedReviewLine({ headSha: pull.headSha, at: record.review?.at ?? record.seenAt }), wrote: false, completed: true }
  }
  let checkout: PullCheckout
  try {
    checkout = await deps.git.fetchPull({
      number: pull.number, repo, mainBranch: pull.base, headSha: pull.headSha, headRef: pull.headRef, fork: pull.fork,
    })
  } catch (error) {
    return { text: failedReviewLine(pull, messageOf(error)), wrote: false, completed: false }
  }
  try {
    let headSha: string
    try {
      headSha = await deps.git.head(checkout.workspace)
    } catch (error) {
      return { text: failedReviewLine(pull, messageOf(error)), wrote: false, completed: false }
    }
    // The forge read and the fetch are two moments: a push between them would attest one commit's
    // findings to another, and a later invocation would skip the sha never actually read.
    if (headSha !== pull.headSha) {
      return { text: failedReviewLine(pull, `the fetch checked out \`${shortSha(headSha)}\`, not the pull request head \`${shortSha(pull.headSha)}\`: run the command again`), wrote: false, completed: false }
    }
    return await runReview(deps, { pull, record, repo }, checkout, roles, headSha)
  } finally {
    // The worktree is throw-away on every path; a leftover from a crash is pruned by the next invocation.
    try {
      await deps.git.releasePull(checkout)
    } catch {
      // Nothing is left to tell the human: the head is re-fetched on the next review.
    }
  }
}

/** The reviewer roles the configured selection names, in configuration order. */
function rolesOf(config: DevRoverConfig): WorkerRole[] {
  return config.run.reviewers.map((kind) => `reviewer.${kind}` as WorkerRole)
}

async function runReview(deps: PullReviewDeps, { pull, record, repo }: PullReviewInput, checkout: PullCheckout, roles: WorkerRole[], headSha: string): Promise<PullReviewResult> {
  const workspace = checkout.workspace
  const previousHead = record.lastReviewedHead
  let reachable = false
  try {
    reachable = previousHead !== undefined && previousHead !== headSha && await deps.git.contains(workspace, previousHead)
  } catch (error) {
    return { text: failedReviewLine(pull, messageOf(error)), wrote: false, completed: false }
  }
  // The previous head is the delta when it is still readable; a force-pushed head makes this a full review, said so.
  const reviewFrom = reachable ? previousHead : undefined
  const fullReview = previousHead !== undefined && previousHead !== headSha && !reachable ? { droppedHead: previousHead } : undefined
  const previous = previousReviewOf(record, repo)
  const model = reviewModel(deps.config)
  const limits = { idle: duration(deps.config.run.turn_idle_timeout), ceiling: duration(deps.config.run.turn_ceiling) }
  let answered: Array<{ role: WorkerRole; report: ReviewReport }>
  let coordinator: ReviewReport
  try {
    answered = await Promise.all(roles.map(async (role) => ({
      role,
      report: parseReviewReport(await deps.worker.run({
        role, name: `${role} PR #${pull.number}`, model, workspaces: [workspace], directory: deps.directory,
        brief: briefOf(role, repo, pull, workspace, reviewFrom, previous), limits,
      })),
    })))
    const blocked = answered.find((entry) => entry.report.status === "BLOCKED")
    if (blocked) return blockerOf(blocked.report)
    coordinator = parseReviewReport(await deps.worker.run({
      role: "coordinator", name: `coordinator PR #${pull.number}`, model, workspaces: [workspace], directory: deps.directory,
      brief: { ...briefOf("coordinator", repo, pull, workspace, reviewFrom, previous), reviews: answered }, limits,
    }))
  } catch (error) {
    if (error instanceof MalformedReportError) return { text: failedReviewLine(pull, `the report is malformed: ${error.message}`), wrote: false, completed: false }
    return { text: failedReviewLine(pull, messageOf(error)), wrote: false, completed: false }
  }
  if (coordinator.status === "BLOCKED") return blockerOf(coordinator)

  const merged = mergeReviewFindings(coordinator.findings, answered, coordinator.dropped ?? [])
  const findings = await demoteNotes(deps, workspace, reviewFrom ?? workspace.baseSha, merged.findings, previous?.findings)
  // The engine computes the verdict: GO only when no MUST-FIX survived the coordinator.
  const verdict = tallyOf(findings).verdict
  const verdicts = answered.map(({ role, report }): PullRoleVerdict => ({ role, ...tallyOf(report.findings, report.verdict) }))
  const at = (deps.now?.() ?? new Date()).toISOString()
  const review: PullReview = { headSha, at, verdict, roles: verdicts, findings }
  await deps.store.savePull({ ...record, lastReviewedHead: headSha, review })
  return {
    text: pullReviewReport({ pull, verdicts, findings, summary: coordinator.summary, verdict, ...(fullReview ? { fullReview } : {}) }),
    wrote: true,
    completed: true,
  }
}

/** The review that opened this one: what to verify and the files it touched. */
function previousReviewOf(record: PullRecord, repo: string): LastReview | undefined {
  if (!record.review) return undefined
  const head = record.lastReviewedHead ?? record.review.headSha
  return { heads: { [repo]: head }, findings: record.review.findings }
}

/** A re-opened note stays a note when the delta did not cover its line; an unreadable delta demotes nothing. */
async function demoteNotes(deps: PullReviewDeps, workspace: Workspace, from: string, findings: Finding[], previous: Finding[] | undefined): Promise<Finding[]> {
  if (!previous) return findings
  let ranges: Map<string, LineRange[]> | undefined
  try {
    ranges = changedLineRanges(await deps.git.diff(workspace, from))
  } catch {
    ranges = undefined
  }
  return demoteReopenedNotes(findings, previous, ranges).findings
}

/** The model of a review: the highest layer the drive mode allows, as for a run, without a router or escalation. */
function reviewModel(config: DevRoverConfig): ModelRef | "inherit" {
  const layers = allowedLayers(config.drive_mode)
  const top = layers.at(-1)
  return (top ? layerModel(config.drive_mode, top) : undefined) ?? "inherit"
}

/** The brief of one turn: the pull request is the requirement, and an empty `verified` block says no check ran. */
function briefOf(role: WorkerRole, repo: string, pull: ForgePull, workspace: Workspace, reviewFrom: string | undefined, previous: LastReview | undefined): Brief {
  return {
    role,
    task: { id: `PR-${pull.number}`, title: pull.title, description: pull.description ?? "", acceptanceCriteria: [] },
    turn: 1,
    phase: "pre-merge",
    changeRequest: [],
    verified: [],
    ...(previous ? { previousReview: previous } : {}),
    pull: { number: pull.number, url: pull.url, base: pull.base, ...(pull.headRepo !== undefined ? { headRepo: pull.headRepo } : {}) },
    repos: [{
      repo,
      path: workspace.path,
      branch: workspace.branch,
      baseSha: workspace.baseSha,
      ...(reviewFrom !== undefined ? { reviewFrom } : {}),
    }],
  }
}

function blockerOf(report: ReviewReport): PullReviewResult {
  return { text: blockedReviewLine(report.blocker ?? report.summary, report.action), wrote: false, completed: false }
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
