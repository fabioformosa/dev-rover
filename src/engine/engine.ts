import path from "node:path"
import { formatWorktreeHookFailure, sharedWorktreeHooks } from "../adapters/worktree-hook.ts"
import { allowedLayers, ConfigError, driveModeProblem, duration, formatConfigIssues, formatDuration, layerModel, limitViolation, positiveDuration, type CheckConfig, type ConfigOverride, type DevRoverConfig, type DriveLayer, type HumanReviewPoint, type LogicalState, type ModelRef, type WorktreeChecksResolution } from "../config/index.ts"
import { workflowProblem } from "../config/workflow.ts"
import type { CheckReadiness } from "./check-readiness.ts"
import { dependsOn, routeOf, templateFor, type Templates } from "../template/index.ts"
import { routeBoard, routeBoardNotice } from "./board.ts"
import { fromCheckpoint, frozenConfig, latestCheckpoint, restoreTurnNo, runStatus, toCheckpoint } from "./checkpoint.ts"
import { demoteReopenedNotes, describeFinding, describeTally, findingPath, mergeReviewFindings, tallyOf } from "./findings.ts"
import { changedLineRanges, integrityFindings, type LineRange } from "./integrity.ts"
import { GreenLedger, normalizeCommand, type GreenEntry, type Greens } from "./ledger.ts"
import { trackerMarkerHeader } from "./presentation.ts"
import { hasCommentSource, MalformedReportError, OMIT_ANSWERS_NOTE, parseReviewReport, parseWorkReport } from "./reports.ts"
import { bindSession, checkSession, WorkerPlacementError } from "./sessions.ts"
import {
  DEFAULT_REPO,
  type Brief, type CheckResult, type ChecksPort, type CiPort, type DroppedFinding, type Evidence, type Finding, type ForgePort, type GatePort, type GitPort, type Leg,
  HookRejected, type LaunchInput, type LegProgress, type LegRun, type Marker, type MarkerComment, type MissingProof, type Proof,
  type ReleasePort, type RepoProgress, type RepoRef, type RepoWorkflow, type ReviewReport, type ReviewRound, type RouterPort,
  type RunEvent, type RunState, type StorePort, type Task, type TaskWorktreeHook, type TrackerPort, type VerifiedCheck, type WorkReport, type WorkerPort,
  type WorkerRole, type Workspace, type WorktreeHookContext, type WorktreeHookPort,
} from "./types.ts"
import { isContainer, isFinished, lastIndexOf, stateNames } from "./work-items.ts"

export interface EngineDeps {
  config: DevRoverConfig
  tracker: TrackerPort
  git: GitPort
  checks: ChecksPort
  worker: WorkerPort
  gate: GatePort
  store: StorePort
  /** The OpenCode session the command was given in: it must not have hosted another phase. */
  sessionId: string
  /** The project/hub root: the `recon` role reads it before any worktree exists. */
  directory?: string
  /** The repository's main checkout, handed to its worktree hook context. Defaults to `directory`. */
  mainWorktree?: (repo: string) => string
  /** Runs the repository worktree hooks. Defaults to the process-wide manager shared with the plugin. */
  worktreeHooks?: WorktreeHookPort
  /** A workspace hub: a work item without a route discovers its repositories instead of using the project. */
  hub?: boolean
  /** Absent when no CI is configured: the loop ends after the push. */
  ci?: CiPort
  forgeFor?: (repo: string) => ForgePort | undefined
  /** The work item templates say which section holds the route. Without them every work item is one leg. */
  templates?: Templates
  /** Effective configuration of a repository of the route, with its repo.jsonc. Defaults to `config`. */
  repoConfig?: (repo: string) => DevRoverConfig
  /**
   * Resolves a repository's effective `checks` from its task worktree working tree, with the project
   * directory still the main project root. Absent keeps the startup configuration's checks.
   */
  worktreeChecks?: (repo: string, worktree: string) => WorktreeChecksResolution | Promise<WorktreeChecksResolution>
  /** Whether a repository may enter the run, checked on its main checkout before the worktree. */
  readiness?: (repo: string) => CheckReadiness
  /** The repositories the project found on disk: what a Route can name. */
  repos?: RepoRef[]
  /** Publishes the legs marked [release]. Required only when a route has one. */
  release?: ReleasePort
  /** Picks each assignment's model up to the drive mode. Without it every assignment gets the drive mode's own model. */
  router?: RouterPort
  /** Aborted by `/dev-rover stop`: the run stops cleanly at the next step, leaving everything in place. */
  signal?: AbortSignal
  /** `--check-timeout` of this launch, when it names one: an override that must survive resume. */
  checkTimeoutFlag?: string
  observe?: (event: RunEvent) => void
}

export class RunLockedError extends Error {
  constructor(taskId: string, status: RunState["status"], where: "local" | "tracker" = "local") {
    super(lockMessage(taskId, status, where))
    this.name = "RunLockedError"
  }
}

function lockMessage(taskId: string, status: RunState["status"], where: "local" | "tracker"): string {
  if (status === "stopped") return `a run on ${taskId} is stopped: use /dev-rover resume ${taskId}`
  if (where === "local") return `a run on ${taskId} is already active`
  return `the tracker shows an active run on ${taskId}, perhaps on another machine: if it crashed, use /dev-rover resume ${taskId}`
}

/** The check id a failing worktree preparation occupies in the check-fixer loop. */
export const WORKTREE_HOOK_CHECK = "worktree-hook"

/** Merge attempts when main keeps moving between merge and push. */
const MAX_MERGE_ATTEMPTS = 3
/** Consecutive conflicts that make no progress before the alignment stops the run. */
const MAX_STALLED_ALIGNMENTS = 3
/** The stop reason of a run the human stopped: everything stays in place, nothing waits for an answer. */
export const STOPPED_BY_HUMAN = "stopped with /dev-rover stop"
/** The plugin unloaded (its own sources changed, a restart, an update): the run stops where it is. */
export const PLUGIN_RELOADED = "the dev-rover plugin reloaded"
/** The turn that started the run was interrupted (Esc, a cancelled tool call): the run stops where it is. */
export const TURN_INTERRUPTED = "the turn was interrupted"

/** Why development goes again: only an alignment is charged to the running turn instead of the budget. */
type ReworkCause = "review" | "branch-ci" | "alignment"

/**
 * Per aligned repository, the files that differ from the main commit of the failed merge. `undefined`
 * means the alignment cannot tell (no main commit, or an unreadable diff): nothing is demoted.
 */
type AlignmentScope = Map<string, ReadonlySet<string> | undefined>

/**
 * The words of a stop for an exhausted `run.max_dev_turns`, and of the refusal to resume it: the
 * next value to pass, or the project limit that forbids it.
 */
function devBudgetMessage(taskId: string, spent: number, limits: DevRoverConfig["limits"]): string {
  const next = spent + 1
  const rule = limits["run.max_dev_turns"]
  const violation = rule ? limitViolation(next, rule) : undefined
  if (violation) {
    return `the development budget is spent, and the project limit limits["run.max_dev_turns"] forbids ${next} (${violation}): raise that limit, then resume`
  }
  return `the development budget is spent: continue with \`/dev-rover resume ${taskId} --max-dev-turns=${next}\``
}

/**
 * The reason recorded when the run's signal aborted. Whoever aborts carries the reason (a `/dev-rover
 * stop`, the plugin unloading, an interrupted turn), so the card says what happened instead of blaming
 * a human stop for every abort; a signal aborted without one is still the human's stop.
 */
export function abortedBy(signal?: AbortSignal): string {
  const reason = signal?.reason
  return typeof reason === "string" && reason ? reason : STOPPED_BY_HUMAN
}

/** What the launch adds to a fresh run state: the answers, the pin and the check-timeout flag. */
function launchState(launch: LaunchInput, deps: EngineDeps): Pick<RunState, "answers" | "pin" | "check_timeout_flag"> {
  const flag = launch.checkTimeoutFlag ?? deps.checkTimeoutFlag
  return {
    ...(launch.answers && Object.keys(launch.answers).length > 0 ? { answers: structuredClone(launch.answers) } : {}),
    ...(launch.pin && Object.keys(launch.pin).length > 0 ? { pin: structuredClone(launch.pin) } : {}),
    ...(flag !== undefined ? { check_timeout_flag: flag } : {}),
  }
}

export async function startRun(deps: EngineDeps, taskId: string, launch: LaunchInput = {}): Promise<RunState> {
  await checkSession(deps.store, deps.sessionId, "run")
  const existing = await deps.store.load(taskId)
  if (existing && existing.status !== "done") throw new RunLockedError(taskId, existing.status)
  const markers = await deps.tracker.markers(taskId)
  const onTracker = runStatus(markers)
  if (onTracker === "active" || onTracker === "stopped") throw new RunLockedError(taskId, onTracker, "tracker")

  const task = await deps.tracker.fetch(taskId)
  const route = readRoute(deps, task)
  const launched = launchState(launch, deps)
  requireCheckTimeout(launched.check_timeout_flag, deps.config)
  const state: RunState = {
    taskId, task, status: "active", step: "setup", phase: "pre-merge",
    devTurn: 1, turnNo: 1, fixTurns: 0, mergeAttempts: 0, seq: 0,
    route: route.legs, leg: 0,
    legs: route.legs.length > 0 ? route.legs.map((_, index) => newLeg(index === 0 ? "active" : "pending")) : [newLeg("active")],
    releaseParams: releaseParams(deps, route.legs),
    ...launched,
    changeRequest: [], integrity: [],
  }
  const refusal = driveModeProblem(deps.config.drive_mode)
    ?? await entryProblem(task, deps.config, deps.tracker, markers)
    ?? route.problem
    ?? routeProblem(task, route.legs, deps)
  if (refusal) return { ...state, status: "stopped", stopReason: refusal }
  const mains = await resolveMainBranches(state, deps)
  const workflow = mains.problem ?? configureWorkflows(state, deps, mains.branches)
  if (workflow) return { ...state, status: "stopped", stopReason: workflow }
  const blocked = await blockerProblem(task, deps)
  if (blocked) return { ...state, status: "stopped", stopReason: blocked }
  try {
    const releaseProblem = await releaseCheckProblem(state, deps)
    if (releaseProblem) return { ...state, status: "stopped", stopReason: releaseProblem }
  } catch (error) {
    if (!(error instanceof WorkerPlacementError)) throw error
    state.releaseCheckPending = true
    await bindSession(deps.store, deps.sessionId, "run")
    await new Run(deps, state).stop(error.message)
    await deps.store.save(state)
    return state
  }
  await bindSession(deps.store, deps.sessionId, "run")
  await deps.store.save(state)
  return driveRoute(deps, state)
}

/**
 * Resumes from the tracker's latest checkpoint, so it works from any machine. The local copy is used
 * instead only while it is the same run at the same checkpoint: it then knows the steps done since.
 * The settings of the launch win, except `overrides`: the flags this resume gives again.
 */
export async function resumeRun(deps: EngineDeps, taskId: string, overrides: readonly ConfigOverride[] = []): Promise<RunState> {
  await checkSession(deps.store, deps.sessionId, "run")
  const markers = await deps.tracker.markers(taskId)
  const latest = latestCheckpoint(markers)
  const local = await deps.store.load(taskId)
  if (!local && !latest) throw new Error(`no run to resume for ${taskId}`)
  const config = latest ? frozenConfig(deps.config, latest.checkpoint, overrides.map((override) => override.path)) : deps.config
  requireDriveMode(config, taskId)
  // The work item may have been re-planned while the run was stopped.
  const task = await deps.tracker.fetch(taskId)
  const state = resumedState(deps, config, task, local, latest)
  const checkTimeout = overrides.find((override) => override.path === "run.check_timeout")?.value ?? deps.checkTimeoutFlag
  if (checkTimeout !== undefined) state.check_timeout_flag = String(checkTimeout)
  requireCheckTimeout(state.check_timeout_flag, config)
  if (state.status === "done") return state
  if (state.invalidatedPullRequests) throw new Error(`the plan of ${taskId} changed after a pull request was prepared: do not merge the old plan; handle the amendment manually`)
  refuseSpentDevBudget(config, state)
  const resumedDeps = { ...deps, config }
  await prepareResumedRoute(resumedDeps, state)
  if (!sameCheckpoint(local, latest)) await restoreWorkspaces(resumedDeps, state)

  await bindSession(deps.store, deps.sessionId, "run")
  state.status = "active"
  delete state.stopReason
  delete state.stopAction
  delete state.mainRed
  const run = new Run(resumedDeps, state)
  run.showBoard()
  if (!(await applyPendingReleaseCheck(resumedDeps, run, state))) return state
  const amendment = amendmentSince(markers, latest?.index ?? -1)
  if (amendment) await run.amend(amendment)
  await deps.store.save(state)
  return driveRoute(resumedDeps, state)
}

/** The settings of a run resumed from a checkpoint must map a model here. */
function requireDriveMode(config: DevRoverConfig, taskId: string): void {
  if (!driveModeProblem(config.drive_mode)) return
  const drive = config.drive_mode.default
  throw new Error(`${taskId} runs in drive mode "${drive}", which maps no model here: set drive_mode.${drive} to "provider/model#effort" (/dev-rover init proposes one)`)
}

/**
 * A run stopped because its `run.max_dev_turns` budget was spent cannot resume on the same budget:
 * the next review would stop it again before a worker turn. Only a higher value continues, and it
 * clears the marker; a resume that gives none keeps the frozen value the stop used, and refuses.
 */
function refuseSpentDevBudget(config: DevRoverConfig, state: RunState): void {
  const spent = state.devBudgetSpent
  if (spent === undefined) return
  if (config.run.max_dev_turns > spent) {
    delete state.devBudgetSpent
    return
  }
  throw new Error(`${state.taskId} stopped with its development budget spent: ${devBudgetMessage(state.taskId, spent, config.limits)}`)
}

/** A flag or a frozen ceiling above the team limit is refused, never clamped: the value and the limit are named. */
function requireCheckTimeout(value: string | undefined, config: DevRoverConfig): void {
  const rule = config.limits["run.check_timeout"]
  if (!rule) return
  const ceiling = value ?? config.run.check_timeout
  const violation = limitViolation(ceiling, rule)
  if (!violation) return
  throw new ConfigError([{
    source: "the run state",
    path: "run.check_timeout",
    message: `the check ceiling ${JSON.stringify(ceiling)} is not allowed by the project limits: ${violation}`,
  }])
}

/** The local copy when it is the same run at the same checkpoint; otherwise the tracker's checkpoint. */
function resumedState(deps: EngineDeps, config: DevRoverConfig, task: Task, local: RunState | undefined, latest: ReturnType<typeof latestCheckpoint>): RunState {
  if (sameCheckpoint(local, latest)) {
    const state = { ...local!, task }
    restoreTurnNo(state)
    deps.observe?.({ type: "resumed", from: "local", step: state.step, config: { run: config.run, drive_mode: config.drive_mode } })
    return state
  }
  const state = fromCheckpoint(latest!.checkpoint, task)
  deps.observe?.({ type: "resumed", from: "tracker", step: state.step, config: { run: config.run, drive_mode: config.drive_mode } })
  return state
}

function sameCheckpoint(local: RunState | undefined, latest: ReturnType<typeof latestCheckpoint>): boolean {
  return local !== undefined && (!latest || latest.checkpoint.seq === local.seq)
}

async function prepareResumedRoute(deps: EngineDeps, state: RunState): Promise<void> {
  const mains = await resolveMainBranches(state, deps)
  const problem = mains.problem ?? configureWorkflows(state, deps, mains.branches)
  if (problem) throw new Error(problem)
}

/** A release check that was pending when the run stopped; false when it stopped the run again. */
async function applyPendingReleaseCheck(deps: EngineDeps, run: Run, state: RunState): Promise<boolean> {
  if (!state.releaseCheckPending) return true
  let problem: string | undefined
  try {
    problem = await releaseCheckProblem(state, deps)
  } catch (error) {
    if (!(error instanceof WorkerPlacementError)) throw error
    problem = error.message
  }
  if (!problem) {
    delete state.releaseCheckPending
    return true
  }
  await run.stop(problem)
  await deps.store.save(state)
  return false
}

/** A "Plan amendment" newer than the checkpoint the run resumes from: the requirement changed meanwhile. */
function amendmentSince(markers: MarkerComment[], checkpointIndex: number): MarkerComment | undefined {
  const index = lastIndexOf(markers, "Plan amendment")
  return index > checkpointIndex ? markers[index] : undefined
}

async function entryProblem(task: Task, config: DevRoverConfig, tracker: TrackerPort, markers: MarkerComment[]): Promise<string | undefined> {
  if (await isContainer(config, tracker, task)) {
    return `${task.id} is a ${task.type}: it holds other work items and is never developed. Run one of its work items`
  }
  const allowed = stateNames(config, config.tracker.entry_states)
  if (!allowed.includes(task.status)) {
    return `${task.id} is in "${task.status}"; dev-rover starts only from: ${allowed.join(", ")}`
  }
  // A run starts only on a work item that went through the plan: its "Planned" comment is the evidence.
  if (lastIndexOf(markers, "Planned") === -1) {
    return `${task.id} has not been planned: its tracker carries no "[dev-rover] Planned" comment, and only a submitted plan writes one. Run /dev-rover plan ${task.id} in a separate session and submit the plan`
  }
  if (config.tracker.require_acceptance_criteria && task.acceptanceCriteria.length === 0) {
    return `${task.id} has no acceptance criteria: refine it with /dev-rover plan ${task.id}`
  }
  return undefined
}

async function blockerProblem(task: Task, deps: EngineDeps): Promise<string | undefined> {
  const blockers = await Promise.all((task.blockedBy ?? []).map((id) => deps.tracker.fetch(id)))
  const open = blockers.filter((blocker) => !isFinished(deps.config, blocker.status))
  if (open.length === 0) return undefined
  return `${task.id} is blocked by work not done yet: ${open.map(blockerLabel).join(", ")}`
}

function blockerLabel(blocker: Task): string {
  return `${blocker.id} (${blocker.status})`
}

// ── route ─────────────────────────────────────────────────────────────────

/**
 * The legs written in the work item. A single-repository project without a route is one leg on the
 * project itself. A hub without a route starts with no leg: `setup` runs the recon role to discover
 * the repositories before any worktree exists.
 */
function readRoute(deps: EngineDeps, task: Task): { legs: Leg[]; problem?: string } {
  const written = deps.templates ? routeOf(templateFor(deps.templates, task.type), task.description, deps.tracker.descriptionFormat) : undefined
  if (!written) {
    if (deps.hub) return { legs: [] }
    return { legs: [{ repos: [DEFAULT_REPO], release: false, summary: task.title }] }
  }
  if (written.problems.length > 0) {
    return { legs: written.legs, problem: `the route of ${task.id} is not valid: ${written.problems.join("; ")}. Fix it with /dev-rover plan ${task.id}` }
  }
  return { legs: written.legs }
}

function routeProblem(task: Task, legs: Leg[], deps: EngineDeps): string | undefined {
  const named = legs.flatMap((leg) => leg.repos).filter((repo) => repo !== DEFAULT_REPO)
  if (named.length === 0) return undefined
  const known = new Set((deps.repos ?? []).flatMap((repo) => [repo.name, ...(repo.names ?? [])]).map((name) => name.toLowerCase()))
  const unknown = named.filter((repo) => !known.has(repo.toLowerCase()))
  if (unknown.length > 0) {
    return `the route of ${task.id} names repositories that were not found under repos.discovery.roots: ${unknown.join(", ")}. Clone them or add their root in repos.discovery.roots, then plan again with /dev-rover plan ${task.id}`
  }
  for (const repo of named) {
    try {
      configFor(deps, repo)
    } catch (error) {
      // Ambiguous (two clones with the same name) or a path that moved since the plan: stop before any worktree.
      return `the repository "${repo}" of ${task.id} cannot be resolved: ${error instanceof Error ? error.message : String(error)}`
    }
  }
  for (const [index, leg] of legs.entries()) {
    if (!leg.release) continue
    const missing = leg.repos.filter((repo) => !deps.release || configFor(deps, repo).release.adapter === "none")
    if (missing.length > 0) {
      return `leg ${index + 1} of ${task.id} publishes ${missing.join(", ")}, but no release adapter is configured for it: set "release" in the repository's .dev-rover/repo.jsonc or in the project`
    }
  }
  return undefined
}

/** Frozen at the start, like the policy: a resume cannot change them. */
function releaseParams(deps: EngineDeps, legs: Leg[]): Record<string, Record<string, unknown>> {
  const params: Record<string, Record<string, unknown>> = {}
  for (const repo of legs.filter((leg) => leg.release).flatMap((leg) => leg.repos)) {
    params[repo] = structuredClone(configFor(deps, repo).release?.params ?? {})
  }
  return params
}

/** Asks the release logic, before anything starts, whether each repository can be released as requested. */
async function releaseCheckProblem(state: RunState, deps: EngineDeps): Promise<string | undefined> {
  const check = deps.release?.check?.bind(deps.release)
  if (!check) return undefined
  const problems: string[] = []
  for (const [index, leg] of state.route.entries()) {
    if (!leg.release) continue
    for (const repo of leg.repos) {
      const mainBranch = state.workflows?.[repo]?.mainBranch ?? mainBranchOf(deps, repo)
      const problem = await check({ taskId: state.taskId, repo, leg: index + 1, mainBranch, params: state.releaseParams[repo] ?? {} })
      if (problem) problems.push(`${repo}: ${problem}`)
    }
  }
  return problems.length > 0 ? `the release logic refuses the route of ${state.taskId}: ${problems.join("; ")}` : undefined
}

async function restoreWorkspaces(deps: EngineDeps, state: RunState) {
  for (const leg of state.legs.filter((leg) => leg.status === "active")) {
    for (const [repo, progress] of Object.entries(leg.repos)) await restoreWorkspace(deps, state, repo, progress)
  }
}

async function restoreWorkspace(deps: EngineDeps, state: RunState, repo: string, progress: RepoProgress) {
  if (!progress.workspace) return
  const workflow = state.workflows![repo]!
  if (!workflow.pushBranch) throw new Error(`the task branch of ${repo} is local-only; resume on the machine that started this run`)
  // A human merge can delete the task branch. Verify the PR before restoring from the target.
  if (progress.prHeadSha && !progress.pushedSha) return
  progress.workspace = await deps.git.restoreWorkspace(progress.workspace, workflow.mainBranch, progress.pullRequest ? progress.pushedSha : undefined)
  const { path, branch } = progress.workspace
  deps.observe?.({ type: "workspace", repo, path, branch, target: workflow.mainBranch, action: "restored" })
  await prepareTaskWorktree(deps, state, repo, progress.workspace)
}

function hooksOf(deps: EngineDeps): WorktreeHookPort {
  return deps.worktreeHooks ?? sharedWorktreeHooks
}

function hookContextOf(deps: EngineDeps, state: RunState, repo: string, workspace: Workspace): WorktreeHookContext {
  const mainWorktree = deps.mainWorktree?.(repo) ?? deps.directory ?? workspace.path
  return {
    worktree: path.resolve(workspace.path),
    mainWorktree: path.resolve(mainWorktree),
    repo,
    baseSha: workspace.baseSha,
    branch: workspace.branch,
    mainBranch: state.workflows?.[repo]?.mainBranch ?? configFor(deps, repo).vcs.main_branch ?? "main",
  }
}

function hookSignal(deps: EngineDeps): { signal?: AbortSignal } {
  return deps.signal && !deps.signal.aborted ? { signal: deps.signal } : {}
}

async function prepareTaskWorktree(deps: EngineDeps, state: RunState, repo: string, workspace: Workspace): Promise<void> {
  const config = configFor(deps, repo).worktree
  if (!config) return
  const result = await hooksOf(deps).prepare(config, hookContextOf(deps, state, repo, workspace), hookSignal(deps))
  if (result.ok) return
  const label = repo === DEFAULT_REPO ? "the project" : repo
  deps.observe?.({
    type: "warning",
    message: `worktree hook prepare failed for ${label}: ${formatWorktreeHookFailure("prepare", result)}. It is retried before the next shell call or local check.`,
  })
}

/**
 * The branch each repository integrates into. A frozen workflow lines up with the worktree already
 * created for that repository; an explicit `vcs.main_branch` wins next; otherwise the remote's HEAD
 * decides, so a route that spans repositories on `main` and on the historical `master` needs no
 * per-repository configuration. A frozen branch with no worktree behind it is re-resolved: a run
 * stopped before setup must not repeat a target branch the remote does not have.
 */
async function resolveMainBranches(state: RunState, deps: EngineDeps): Promise<{ branches: Record<string, string>; problem?: string }> {
  const branches: Record<string, string> = {}
  const unknown: string[] = []
  for (const repo of new Set(state.route.flatMap((leg) => leg.repos))) {
    const worked = state.legs.some((leg) => leg.repos[repo]?.workspace !== undefined)
    const fixed = (worked ? state.workflows?.[repo]?.mainBranch : undefined) ?? configFor(deps, repo).vcs.main_branch
    if (fixed) branches[repo] = fixed
    else unknown.push(repo)
  }
  // One remote query per repository, at the same time: a route can span many.
  const answered = await Promise.allSettled(unknown.map(async (repo) => [repo, await deps.git.defaultBranch(repo)] as const))
  for (const [index, outcome] of answered.entries()) {
    if (outcome.status === "fulfilled") {
      branches[outcome.value[0]] = outcome.value[1]
      continue
    }
    const repo = unknown[index]!
    const where = repo === DEFAULT_REPO ? "the project" : `${repo}'s .dev-rover/repo.jsonc`
    const detail = outcome.reason instanceof Error ? outcome.reason.message : String(outcome.reason)
    return { branches, problem: `the target branch of ${repo} cannot be read, and vcs.main_branch is not set: ${detail}. Set "vcs": { "main_branch": "..." } in ${where}` }
  }
  return { branches }
}

function configureWorkflows(state: RunState, deps: EngineDeps, mains: Record<string, string> = {}): string | undefined {
  const workflows = (state.workflows ??= {})
  for (const repo of new Set(state.route.flatMap((leg) => leg.repos))) {
    const problem = configureWorkflow(deps, repo, workflows, mains)
    if (problem) return problem
  }
  return undefined
}

function configureWorkflow(deps: EngineDeps, repo: string, workflows: NonNullable<RunState["workflows"]>, mains: Record<string, string>): string | undefined {
  const config = configFor(deps, repo)
  const frozen = workflows[repo]
  if (frozen && frozen.ciAdapter !== config.ci.adapter) return `${repo}: restore the run's CI adapter "${frozen.ciAdapter}" before resuming`
  const vcs = workflowVcs(config, frozen)
  const run_on = frozen?.ciTargets ?? deps.config.run.ci.run_on
  const problem = workflowProblem({ ...config, vcs, run: { ...deps.config.run, ci: { ...deps.config.run.ci, run_on } } })
  if (problem) return `${repo}: ${problem}`
  if (config.ci.adapter !== "none" && run_on.length > 0 && !deps.ci) return `${repo}: no CI adapter is available`
  const forge = pullRequestProblem(deps, repo, vcs)
  if (forge) return forge
  workflows[repo] ??= {
    pushBranch: vcs.push_branch, mergeMode: vcs.merge.mode, mainBranch: mainBranchOf(deps, repo, mains),
    ciAdapter: config.ci.adapter, ciTargets: [...run_on],
  }
  // A branch re-resolved because no worktree was ever made for this repository replaces the frozen one.
  const branch = mains[repo]
  if (branch) workflows[repo]!.mainBranch = branch
  return undefined
}

/** A run frozen on "local-push" merges locally now: the push is a step of its own. */
function workflowVcs(config: DevRoverConfig, frozen: RepoWorkflow | undefined) {
  if (!frozen) return config.vcs
  return {
    ...config.vcs,
    push_branch: frozen.pushBranch,
    merge: { ...config.vcs.merge, mode: frozen.mergeMode === "local-push" ? "local-merge" as const : frozen.mergeMode },
  }
}

function pullRequestProblem(deps: EngineDeps, repo: string, vcs: DevRoverConfig["vcs"]): string | undefined {
  if (vcs.merge.mode !== "pull-request") return undefined
  try {
    return deps.forgeFor?.(repo) ? undefined : `${repo}: no PR-capable forge adapter is available`
  } catch (error) {
    return `${repo}: ${error instanceof Error ? error.message : String(error)}`
  }
}

function configFor(deps: EngineDeps, repo: string): DevRoverConfig {
  return (repo !== DEFAULT_REPO ? deps.repoConfig?.(repo) : undefined) ?? deps.config
}

function mainBranchOf(deps: EngineDeps, repo: string, mains: Record<string, string> = {}): string {
  return mains[repo] ?? configFor(deps, repo).vcs.main_branch ?? "main"
}

function newLeg(status: LegProgress["status"]): LegProgress {
  return { status, repos: {} }
}

function freshLegRun(): LegRun {
  return { step: "setup", phase: "pre-merge", devTurn: 1, turnNo: 1, fixTurns: 0, mergeAttempts: 0, changeRequest: [], integrity: [] }
}

/** The leg's own loop, created on first use: with legs one at a time the run state holds it. */
function legRunOf(state: RunState, leg: number): LegRun {
  const progress = state.legs[leg]!
  progress.run ??= freshLegRun()
  return progress.run
}

function greensOf(state: RunState): Greens {
  state.greens ??= {}
  return state.greens
}

/** The heads the reviewers saw, kept for the next review's delta: only the repositories git could read. */
function headsOf(round: ReviewRound): Record<string, string> {
  const heads: Record<string, string> = {}
  for (const [repo, evidence] of Object.entries(round.repos ?? {})) {
    if (evidence.head) heads[repo] = evidence.head
  }
  return heads
}

/** One green check as the review brief shows it: the ledger's evidence, plus the head it was read at. */
function verifiedCheck(repo: string, check: CheckConfig, head: string | undefined, green: GreenEntry): VerifiedCheck {
  return {
    repo,
    check: check.id,
    command: check.run,
    fingerprint: green.fingerprint,
    ...(head ? { head } : {}),
    at: green.at,
    ...(green.tail ? { tail: green.tail } : {}),
    ...(green.logPath ? { logPath: green.logPath } : {}),
  }
}

/** Legs go in parallel when the policy allows more than one at a time and the route has several. */
function parallelLegs(config: DevRoverConfig, state: RunState): boolean {
  return (config.run.parallel?.legs ?? 1) > 1 && state.route.length > 1
}

/**
 * The run's loop. One leg at a time, the run state is the loop of the current leg. With legs in
 * parallel, every leg whose legs before it (`after`) are done gets a loop of its own, up to
 * `run.parallel.legs` at a time; the run closes when every leg is done. A stop in one leg stops
 * the run: the other legs end their loop after the step they are in.
 */
async function driveRoute(deps: EngineDeps, state: RunState): Promise<RunState> {
  if (!parallelLegs(deps.config, state)) return new Run(deps, state).drive()
  await driveParallelRoute(deps, state)
  await deps.store.save(state)
  return state
}

async function driveParallelRoute(deps: EngineDeps, state: RunState): Promise<void> {
  const width = deps.config.run.parallel.legs
  const running = new Map<number, Promise<void>>()
  const start = (index: number) => {
    const progress = state.legs[index]!
    progress.status = "active"
    const loop = new Run(deps, state, index).driveLeg().finally(() => running.delete(index))
    running.set(index, loop)
  }
  for (;;) {
    startReadyLegs(deps, state, running, width, start)
    if (running.size === 0) break
    await Promise.race(running.values())
  }
  if (deps.signal?.aborted && state.status === "active") await new Run(deps, state, 0).stop(abortedBy(deps.signal))
  if (state.status === "active" && state.legs.every((leg) => leg.status === "done")) await new Run(deps, state, state.route.length - 1).closeRoute()
}

/** Legs under way first (a resume), then the legs whose predecessors are done, up to the allowed width. */
function startReadyLegs(deps: EngineDeps, state: RunState, running: Map<number, Promise<void>>, width: number, start: (index: number) => void): void {
  if (state.status !== "active" || deps.signal?.aborted) return
  for (const [index, leg] of state.legs.entries()) {
    if (running.size >= width) break
    if (leg.status === "active" && !running.has(index)) start(index)
  }
  for (const [index, leg] of state.legs.entries()) {
    if (running.size >= width) break
    if (leg.status === "pending" && dependsOn(state.route, index).every((d) => state.legs[d]!.status === "done")) start(index)
  }
}

function sameRepos(a: Leg, b: Leg | undefined): boolean {
  return a.repos.length === b?.repos.length && a.repos.every((repo) => b.repos.includes(repo))
}

class Run {
  private mergeApproved = false
  /** The layer of the last development turn: the reviews of that change never go below it. */
  private devLayer: DriveLayer | undefined
  private readonly deps: EngineDeps
  private readonly state: RunState
  /** Where this loop keeps its step and counters: the run state, or its leg's own with legs in parallel. */
  private readonly s: LegRun
  /** The leg of this loop with legs in parallel; otherwise the run's current leg. */
  private readonly fixedLeg: number | undefined

  /** The checks already green, shared by every loop of the run and by its workers. */
  private readonly ledger: GreenLedger
  /** The declared checks of each repository, as the last worktree resolution read them. */
  private readonly resolvedChecks = new Map<string, CheckConfig[]>()
  /** Repositories whose launch answers were already reported as superseded by a worktree file. */
  private readonly supersededAnswers = new Set<string>()

  constructor(deps: EngineDeps, state: RunState, leg?: number) {
    this.deps = deps
    this.state = state
    this.fixedLeg = leg
    this.s = leg === undefined ? state : legRunOf(state, leg)
    this.ledger = new GreenLedger(greensOf(state), () => (this.multiLeg ? JSON.stringify(this.upstream()) : ""), (repo) => this.resolvedChecks.get(repo) ?? this.repoConfig(repo).checks)
  }

  private get at(): number {
    return this.fixedLeg ?? this.state.leg
  }

  private set at(value: number) {
    this.state.leg = value
  }

  async drive(): Promise<RunState> {
    while (this.state.status === "active") {
      if (this.deps.signal?.aborted) {
        await this.stop(abortedBy(this.deps.signal))
        break
      }
      await this.step()
    }
    return this.state
  }

  /** With legs in parallel: this leg's loop, until it is on main (and published) or the run stops. */
  async driveLeg(): Promise<void> {
    this.showBoard()
    while (this.state.status === "active" && this.progress.status !== "done") {
      if (this.deps.signal?.aborted) {
        await this.stop(abortedBy(this.deps.signal))
        break
      }
      await this.step()
    }
  }

  private async step() {
    const postMerge = this.s.phase === "post-merge"
    // The human sees the running turn; the bound only fits when charged turns and running turns agree.
    const turn = postMerge ? this.s.fixTurns : this.s.turnNo
    let max: number | undefined
    if (postMerge) max = this.config.run.ci.max_fix_turns
    else if (this.s.turnNo === this.s.devTurn) max = this.config.run.max_dev_turns
    this.emit({ type: "step", step: this.s.step, turn, phase: this.s.phase, leg: this.at + 1, ...(max !== undefined ? { max } : {}) })
    try {
      await this[this.s.step]()
    } catch (error) {
      // A step killed by the human's stop surfaces as a failure of the command it interrupted
      // (git reports a killed command as an error). That is a clean stop, not a crash: report it
      // as one, so that the run is not left "broken off" with a resume to ask for.
      if (this.deps.signal?.aborted) await this.stop(abortedBy(this.deps.signal))
      else if (error instanceof WorkerPlacementError) await this.stop(error.message, this.s.phase === "post-merge")
      else throw error
    }
    await this.deps.store.save(this.state)
  }

  /**
   * The plan changed while the run was stopped. Before the merge of the legs under way, their next
   * development turn addresses the amendment; it does not count as a rework turn, because the
   * requirement changed, not the quality of the code. After a merge it is new work. The legs not
   * started yet follow the amended route; the legs done or under way keep their repositories.
   */
  async amend(amendment: MarkerComment) {
    const live = this.state.legs.flatMap((leg, index) => (leg.status === "active" ? [index] : []))
    if (this.amendedAfterMerge(live)) return this.stop(`the plan of ${this.state.taskId} changed after the merge: plan the change as a new work item`)
    if (this.amendedAfterPullRequest(live)) {
      this.state.invalidatedPullRequests = true
      return this.stop(`the plan of ${this.state.taskId} changed while a pull request is open: do not merge the old plan; handle the amendment manually`)
    }
    const fresh = readRoute(this.deps, this.state.task)
    if (fresh.problem) return this.stop(fresh.problem)
    const started = this.state.legs.flatMap((leg, index) => (leg.status !== "pending" ? [index] : []))
    const problem = await this.applyAmendedRoute(fresh.legs, started)
    if (problem) return this.stop(problem)
    for (const index of live) this.restartLeg(index, amendment)
    await this.transition("in_progress")
  }

  private amendedAfterMerge(live: number[]): boolean {
    return live.some((index) => Object.values(this.state.legs[index]!.repos).some((repo) => repo.pushedSha))
  }

  private amendedAfterPullRequest(live: number[]): boolean {
    return live.some((index) => Object.values(this.state.legs[index]!.repos).some((repo) => repo.prHeadSha))
  }

  /**
   * The legs not started yet follow the amended route; the legs done or under way keep their
   * repositories. A hub run without a route keeps the ones the recon chose.
   */
  private async applyAmendedRoute(legs: Leg[], started: number[]): Promise<string | undefined> {
    if (legs.length === 0) return undefined
    const changed = started.find((index) => !sameRepos(this.state.route[index]!, legs[index]))
    if (changed !== undefined) return `the plan amendment changes the repositories of leg ${changed + 1}, which is done or under way: plan the change as a new work item`
    const problem = routeProblem(this.state.task, legs, this.deps)
    if (problem) return problem
    this.state.route = legs
    this.state.legs = legs.map((_, index) => (started.includes(index) ? this.state.legs[index]! : newLeg("pending")))
    this.state.releaseParams = { ...releaseParams(this.deps, legs), ...this.state.releaseParams }
    const amended = await resolveMainBranches(this.state, this.deps)
    if (amended.problem) return amended.problem
    return configureWorkflows(this.state, this.deps, amended.branches)
  }

  /** The requirement changed: the next development turn addresses it, without counting as a rework. */
  private restartLeg(index: number, amendment: MarkerComment) {
    const run = parallelLegs(this.config, this.state) ? legRunOf(this.state, index) : this.state
    run.phase = "pre-merge"
    run.changeRequest = [{
      severity: "MUST-FIX",
      title: "the plan changed: address the plan amendment",
      detail: amendment.body,
      source: "plan-amendment",
    }]
    run.step = "dev"
    // The requirement changed: what the reviewers said of the old one no longer stands.
    delete run.reviews
    delete run.lastReview
    delete run.proofs
    delete run.devEvidence
    for (const repo of Object.values(this.state.legs[index]!.repos)) delete repo.mergedSha
    this.emit({ type: "rework", name: `dev turn #${run.turnNo}`, turn: run.turnNo, why: "the plan changed while the run was stopped" })
  }

  showBoard() {
    if (this.multiLeg) this.emit({ type: "board", text: routeBoardNotice(this.state, this.config.run.legs) })
  }

  private get config() {
    return this.deps.config
  }

  private get leg(): Leg {
    return this.state.route[this.at]!
  }

  private get progress(): LegProgress {
    return this.state.legs[this.at]!
  }

  private get multiLeg(): boolean {
    return this.state.route.length > 1
  }

  private get lastLeg(): boolean {
    return this.at === this.state.route.length - 1
  }

  private repo(repo: string): RepoProgress {
    const progress = this.progress.repos[repo] ?? {}
    this.progress.repos[repo] = progress
    return progress
  }

  private workspace(repo: string): Workspace {
    const workspace = this.progress.repos[repo]?.workspace
    if (!workspace) throw new Error(`the run has no workspace for ${repo}`)
    return workspace
  }

  /** The repository's settings, with what a human answered at launch for the ones it does not state. */
  private repoConfig(repo: string): DevRoverConfig {
    const config = configFor(this.deps, repo)
    const checks = this.state.answers?.[repo]?.checks
    return checks ? { ...config, checks } : config
  }

  /**
   * Resolves the effective checks of a repository from its task worktree working tree and refreshes
   * the ledger for them (pruning greens no longer declared). A worktree `.dev-rover/repo.jsonc` is
   * the source of truth after preflight: launch answers for checks apply only when the worktree has
   * no `.dev-rover/repo.jsonc` layer at all, and differing answers are ignored with a warning when
   * the file exists. A missing file has no repository layer: normal layering falls through to
   * project/derived checks. An unreadable, malformed or invalid file stops the run before any check
   * runs or any reviewer/coordinator is called, naming the repository, file and validation issues.
   * Undefined means the run stopped.
   */
  private async resolveRepoChecks(repo: string): Promise<CheckConfig[] | undefined> {
    const workspace = this.workspace(repo)
    const fallbackFile = path.join(workspace.path, ".dev-rover", "repo.jsonc")
    const callback = this.deps.worktreeChecks
    let resolved: WorktreeChecksResolution
    if (!callback) {
      resolved = { ok: true, checks: this.repoConfig(repo).checks, hasRepositoryFile: false, file: fallbackFile, warnings: [] }
    } else {
      try {
        resolved = await callback(repo, workspace.path)
      } catch (error) {
        resolved = { ok: false, file: fallbackFile, issues: [{ source: fallbackFile, message: error instanceof Error ? error.message : String(error) }] }
      }
    }
    if (!resolved.ok) {
      const named = repo === DEFAULT_REPO ? `the project (${DEFAULT_REPO})` : repo
      await this.stop(`${named}: the worktree check file ${resolved.file} is invalid: ${formatConfigIssues(resolved.issues)}`)
      return undefined
    }
    const answers = this.state.answers?.[repo]?.checks
    let checks = resolved.checks
    if (!resolved.hasRepositoryFile && answers !== undefined) {
      checks = answers
    } else if (resolved.hasRepositoryFile && answers !== undefined && !sameChecks(answers, resolved.checks)) {
      this.warnAnswersSuperseded(repo, resolved.file)
    }
    this.resolvedChecks.set(repo, checks)
    this.ledger.declareChecks(repo, checks)
    return checks
  }

  /** Resolves every repository of a round before any check runs or any reviewer is called. */
  private async resolveRoundChecks(repos: string[]): Promise<Map<string, CheckConfig[]> | undefined> {
    const resolved = new Map<string, CheckConfig[]>()
    for (const repo of repos) {
      const checks = await this.resolveRepoChecks(repo)
      if (!checks) return undefined
      resolved.set(repo, checks)
    }
    return resolved
  }

  private warnAnswersSuperseded(repo: string, file: string): void {
    if (this.supersededAnswers.has(repo)) return
    this.supersededAnswers.add(repo)
    const named = repo === DEFAULT_REPO ? `the project (${DEFAULT_REPO})` : repo
    this.emit({ type: "warning", message: `${named}: the checks in ${file} superseded the checks answered at launch; the launch answers were ignored` })
  }

  /** The pipelines a human named at launch, when the project's rule did not find them. */
  private pipelines(repo: string): { pipelines?: string[] } {
    const pipelines = this.state.answers?.[repo]?.pipelines
    return pipelines ? { pipelines } : {}
  }

  private mainBranch(repo: string): string {
    return this.workflow(repo).mainBranch
  }

  private workflow(repo: string): RepoWorkflow {
    return this.state.workflows![repo]!
  }

  private watches(repo: string, target: "branch" | "main"): boolean {
    const workflow = this.workflow(repo)
    return workflow.ciAdapter !== "none" && workflow.ciTargets.includes(target)
  }

  /** The repositories of the leg not yet green on main: all of them before the merge, the red ones after. */
  private activeRepos(): string[] {
    return this.leg.repos.filter((repo) => !this.progress.repos[repo]?.green)
  }

  private developmentRepos(): string[] {
    // A leg may include both direct-push and PR repositories. Never edit a confirmed PR's checkout.
    return this.activeRepos().filter((repo) => !this.repo(repo).pullRequest)
  }

  /** " in <repo>" when the work item names its repositories. */
  private where(repo: string): string {
    return repo === DEFAULT_REPO ? "" : ` in ${repo}`
  }

  // ── steps ────────────────────────────────────────────────────────────────
  // Every marker carries the run's checkpoint: the state is updated before the marker is written,
  // so a resume from it never repeats the step that wrote it.

  /** The repositories the work item modifies, from a read-only recon turn in the project root. */
  private async recon(): Promise<string[] | undefined> {
    if (!this.deps.directory) {
      await this.stop("the reconnaissance needs the project directory", false, "Report this as a dev-rover bug.")
      return undefined
    }
    const report = await this.work("recon", this.reconBrief(), "work", [], "recon", this.deps.directory)
    if (!report || this.state.status !== "active") return undefined
    if (report.status === "BLOCKED") {
      await this.stop(`recon is blocked: ${report.blocker ?? report.summary}`, false, report.action)
      return undefined
    }
    const repos = await this.resolveReconRepos(report.repos ?? [])
    if (!repos) return undefined
    if (repos.length === 0) {
      await this.stop("the reconnaissance found no repository to modify", false, `Name the repositories in the plan, then resume.`)
      return undefined
    }
    return repos
  }

  private reconBrief(): Brief {
    const { id, title, description, acceptanceCriteria } = this.state.task
    return {
      role: "recon",
      task: { id, title, description, acceptanceCriteria },
      turn: 1,
      phase: "pre-merge",
      changeRequest: [],
      repos: [],
      catalog: (this.deps.repos ?? []).map((repo) => repo.name),
    }
  }

  /** Canonical names for the repositories the recon named; unknown names stop the run. */
  private async resolveReconRepos(named: string[]): Promise<string[] | undefined> {
    const known = new Map<string, string>()
    for (const repo of this.deps.repos ?? []) {
      for (const name of [repo.name, ...(repo.names ?? [])]) known.set(name.toLowerCase(), repo.name)
    }
    const result: string[] = []
    const unknown: string[] = []
    for (const raw of named) {
      const name = raw.trim()
      if (!name) continue
      if (name === DEFAULT_REPO) {
        result.push(DEFAULT_REPO)
        continue
      }
      const canonical = known.get(name.toLowerCase())
      if (canonical) result.push(canonical)
      else unknown.push(name)
    }
    if (unknown.length > 0) {
      await this.stop(`the reconnaissance named repositories that were not found under repos.discovery.roots: ${unknown.join(", ")}`, false, "Fix the work item or the catalog, then resume.")
      return undefined
    }
    return [...new Set(result)]
  }

  private async setup() {
    // A hub without a route: discover the repositories before any worktree exists. A read-only
    // repository never gets one; the check gate below runs only for the repositories it names.
    if (!this.state.route[this.at]) {
      const repos = await this.recon()
      if (!repos) return
      const problem = await this.installDiscoveredRoute(repos)
      if (problem) return this.stop(problem)
    }
    // Every repository is gated before any worktree exists: a blocked repository must not leave
    // the others half-prepared. The check file is a repo fact the developer commits on the base
    // branch; the run never writes it.
    if (!(await this.gateReadiness())) return
    await this.createWorkspaces()
    this.progress.status = "active"
    this.s.step = "dev"
    await this.transition("in_progress")
    this.emit({ type: "leg", leg: this.at + 1, status: "started" })
    await this.announceStart()
    this.showBoard()
  }

  private async installDiscoveredRoute(repos: string[]): Promise<string | undefined> {
    this.state.route[this.at] = { repos, release: false, summary: this.state.task.title }
    this.state.releaseParams = { ...releaseParams(this.deps, this.state.route), ...this.state.releaseParams }
    const mains = await resolveMainBranches(this.state, this.deps)
    if (mains.problem) return mains.problem
    return configureWorkflows(this.state, this.deps, mains.branches)
  }

  /** False when a repository blocks the run: the stop is already recorded. */
  private async gateReadiness(): Promise<boolean> {
    for (const repo of this.leg.repos) {
      const readiness = this.deps.readiness?.(repo)
      if (readiness?.blocking) {
        await this.stop(`${repo === DEFAULT_REPO ? "the project" : repo}: ${readiness.message}`, false,
          "Set the check in the repository's main checkout, commit it on the base branch, then resume.")
        return false
      }
      if (readiness && (readiness.status === "custom" || readiness.status === "disabled")) {
        this.emit({ type: "warning", message: `${repo}: ${readiness.message}` })
      }
    }
    return true
  }

  private async createWorkspaces(): Promise<void> {
    for (const repo of this.leg.repos) {
      const progress = this.repo(repo)
      const input = {
        taskId: this.state.taskId,
        repo,
        branch: branchName(this.config.vcs.branch, this.state.task),
        mainBranch: this.mainBranch(repo),
      }
      try {
        await this.createWorkspace(repo, progress, input)
      } catch (error) {
        // A git failure names no repository by itself, and a route can span many.
        throw new Error(`${repo === DEFAULT_REPO ? "the project" : repo}: ${error instanceof Error ? error.message : String(error)}`)
      }
    }
  }

  private async createWorkspace(repo: string, progress: RepoProgress, input: Parameters<GitPort["createWorkspace"]>[0]): Promise<void> {
    if (progress.workspace) return
    progress.workspace = await this.deps.git.createWorkspace(input)
    const { path, branch } = progress.workspace
    this.emit({ type: "workspace", repo, path, branch, target: input.mainBranch, action: "created" })
    await prepareTaskWorktree(this.deps, this.state, repo, progress.workspace)
  }

  private async announceStart(): Promise<void> {
    const { id, title } = this.state.task
    if (!this.multiLeg) {
      await this.comment("Started", `dev-rover started on ${id}: ${title}`, "the run started")
      return
    }
    const route = this.at === 0 ? `\n\n${this.board()}` : ""
    await this.comment("Started", `dev-rover started leg ${this.at + 1} of ${this.state.route.length} of ${id}: ${this.leg.summary}${route}`, `leg ${this.at + 1} started`)
  }

  private async dev() {
    const role: WorkerRole = this.s.phase === "post-merge" ? "ci-fixer" : "dev"
    const repos = this.developmentRepos()
    const width = Math.max(1, this.config.run.parallel?.repos ?? 1)
    if (role === "dev" && width > 1 && repos.length > 1) return this.devInParallel(repos, width)
    const report = await this.work(role, this.brief(role))
    if (!report) return
    if (report.status === "BLOCKED") return this.stop(`${role} is blocked: ${report.blocker ?? report.summary}`, false, report.action)
    this.recordProofs(report)
    if (role === "dev") this.recordEvidence(report.evidence)
    this.s.changeRequest = []
    this.mergeApproved = false
    this.s.step = "checks"
  }

  /**
   * One dev session per repository of the leg, up to `width` at a time; the review that follows sees
   * the whole leg. On a rework, a repository gets the findings that name it, plus those that name
   * none; a repository with nothing to address waits.
   */
  private async devInParallel(repos: string[], width: number) {
    const findings = new Map(repos.map((repo) => [repo, this.s.changeRequest.filter((finding) => {
      const named = repos.filter((r) => namesRepo(finding, r))
      return named.length === 0 || named.includes(repo)
    })]))
    const turn = this.s.changeRequest.length === 0 ? repos : repos.filter((repo) => findings.get(repo)!.length > 0)
    const queue = [...turn]
    const blocked: { reason: string; action?: string }[] = []
    const evidence = new Map<string, Evidence[]>()
    const one = async (repo: string) => {
      const brief: Brief = { ...this.brief("dev"), changeRequest: findings.get(repo)!, parallel: { repos: repos.filter((r) => r !== repo) } }
      brief.repos = brief.repos.filter((r) => r.repo === repo)
      const report = await this.work("dev", brief, "work", [repo], `dev turn #${brief.turn}${this.where(repo)}`)
      if (report?.status === "BLOCKED") blocked.push({ reason: `dev in ${repo} is blocked: ${report.blocker ?? report.summary}`, ...(report.action ? { action: report.action } : {}) })
      else if (report) {
        this.recordProofs(report)
        if (report.evidence && report.evidence.length > 0) evidence.set(repo, report.evidence)
      }
    }
    await Promise.all(Array.from({ length: Math.min(width, queue.length) }, async () => {
      for (let repo = queue.shift(); repo !== undefined && this.state.status === "active"; repo = queue.shift()) await one(repo)
    }))
    if (this.state.status !== "active") return
    if (blocked.length > 0) return this.stop(blocked.map((item) => item.reason).join("; "), false, blocked.find((item) => item.action)?.action)
    this.recordEvidence(turn.flatMap((repo) => evidence.get(repo) ?? []))
    this.s.changeRequest = []
    this.mergeApproved = false
    this.s.step = "checks"
  }

  private async checks() {
    const repos = this.developmentRepos()
    const checks = await this.resolveRoundChecks(repos)
    if (!checks) return
    if (this.config.run.local_checks !== "off") {
      for (const repo of repos) {
        const green = await this.runChecks(repo, checks.get(repo)!)
        if (!green) return
      }
    }
    const integrity = (await Promise.all(repos.map(async (repo) => {
      const found = integrityFindings(await this.deps.git.diff(this.workspace(repo), this.diffBase(repo)))
      return found.map((f) => (repo === DEFAULT_REPO ? f : { ...f, location: `${repo}: ${f.location}` }))
    }))).flat()
    this.s.integrity = integrity
    this.s.step = "review"
  }

  private async review() {
    await this.transition("in_review")
    const roles = this.config.run.reviewers.map((kind) => `reviewer.${kind}` as WorkerRole)
    const round = await this.reviewRound()
    if (!round) return
    const known = round.reports.length
    const reports = await Promise.all(roles.map((role) => this.reviewOf(round, role)))
    if (this.state.status !== "active") return
    const reviews = roles.map((role, index) => ({ role, report: reports[index] as ReviewReport }))
    // The reviewers' own verdicts go on the work item before the coordinator merges them, so a
    // resume finds them there, whatever stopped the run next.
    if (round.reports.length > known) await this.comment("Reviews", reviewersReport(reviews), "the reviewers reported")
    // One read of each open alignment's delta: it narrows the findings below.
    const scope = await this.alignmentScope()
    const verdict = (await this.work("coordinator", { ...this.brief("coordinator"), reviews }, "review")) as ReviewReport | undefined
    if (!verdict) return
    const blocked = [...reviews.map((r) => r.report), verdict].find((report) => report.status === "BLOCKED")
    if (blocked) return this.stop(`review is blocked: ${blocked.blocker ?? blocked.summary}`, false, blocked.action)

    const merged = mergeReviewFindings(verdict.findings, reviews, verdict.dropped ?? [])
    const kept = await this.demoteNotes(merged.findings)
    // After an alignment, a finding in a file identical to main is a follow-up, never a blocker:
    // the work item did not write it.
    const reviewerFindings = this.fromMainFollowUps(kept.findings, scope)
    const integrity = this.fromMainFollowUps(this.s.integrity, scope)
    this.s.integrity = integrity.findings
    const findings = [...reviewerFindings.findings, ...integrity.findings]
    const followUps = [...reviewerFindings.followUps, ...integrity.followUps]
    // The gate selects among the review's findings only: the integrity guard always blocks, while a
    // follow-up from main never does, whatever the gate says.
    const actionable = [
      ...selectActionable(reviewerFindings.findings.filter((finding) => !finding.fromMain), this.config.run.review_gate),
      ...integrity.findings.filter((finding) => !finding.fromMain),
    ]
    const report = reviewReport(verdict, reviewerFindings.findings, integrity.findings, actionable, kept.demoted, merged.drops, followUps)
    const tally = tallyOf(findings, actionable.length === 0 ? "GO" : "NO-GO")
    this.emit({ type: "review", ...tally, actionable: actionable.length })
    // Every round leaves the review that opened the next turn, a GO included: a later merge conflict
    // or red CI reads the delta from these heads instead of re-judging the whole branch.
    this.s.lastReview = { heads: headsOf(round), findings }
    await this.deps.store.save(this.state)
    if (actionable.length === 0) {
      this.s.step = "merge"
      await this.comment("Review report", report, `review ${describeTally(tally)}`)
      return
    }
    await this.requestRework(actionable, "the review still requires changes", () => this.comment("Review report", report, `review ${describeTally(tally)}`))
  }

  /**
   * A MUST-FIX the reviewer re-opened on an accepted note is demoted when no changed line range of
   * the delta since the remembered review, on the previous head's side, covers the note's line: its
   * severity then stands. A range that covers it, a location with no line, an unreadable diff or an
   * unknown head keeps the reviewer's MUST-FIX: the reviewer's word stands.
   */
  private async demoteNotes(findings: Finding[]): Promise<{ findings: Finding[]; demoted: Finding[] }> {
    const previous = this.s.lastReview
    if (!previous) return { findings, demoted: [] }
    const ranges = new Map<string, LineRange[]>()
    for (const repo of this.developmentRepos()) {
      const from = previous.heads[repo]
      if (!from) {
        this.emit({ type: "warning", message: `no review delta for ${repo}: the review's head is unknown, so the reviewer's MUST-FIX stands and a re-opened note is not demoted` })
        return { findings, demoted: [] }
      }
      try {
        const delta = changedLineRanges(await this.deps.git.diff(this.workspace(repo), from))
        if (delta === undefined) {
          this.emit({ type: "warning", message: `could not read the changed lines in the review delta of ${repo} since ${from}: the reviewer's MUST-FIX stands and a re-opened note is not demoted` })
          return { findings, demoted: [] }
        }
        for (const [path, spans] of delta) ranges.set(path, [...(ranges.get(path) ?? []), ...spans])
      } catch (error) {
        this.emit({ type: "warning", message: `could not read the review delta of ${repo} since ${from}: the reviewer's MUST-FIX stands and a re-opened note is not demoted (${error instanceof Error ? error.message : String(error)})` })
        return { findings, demoted: [] }
      }
    }
    return demoteReopenedNotes(findings, previous.findings, ranges)
  }

  /**
   * The files each open alignment changed against the main commit of its failed merge, read once per
   * repository. An alignment without a main commit, or whose delta cannot be read, stays `undefined`:
   * no finding is demoted and the run warns, the conservative rule the re-opened notes already use.
   */
  private async alignmentScope(): Promise<AlignmentScope> {
    const scope: AlignmentScope = new Map()
    for (const repo of this.developmentRepos()) {
      const alignment = this.repo(repo).alignment
      if (!alignment) continue
      if (!alignment.main) {
        this.emit({
          type: "warning",
          message: `alignment.main of ${repo} is unknown: the review reads the whole branch and no finding is demoted for content from main`,
        })
        scope.set(repo, undefined)
        continue
      }
      try {
        const changed = changedLineRanges(await this.deps.git.diff(this.workspace(repo), alignment.main))
        if (changed === undefined) {
          this.emit({
            type: "warning",
            message: `could not read the alignment delta of ${repo} since ${alignment.main}: the reviewer's MUST-FIX stands and no finding is demoted for content from main`,
          })
          scope.set(repo, undefined)
          continue
        }
        scope.set(repo, new Set(changed.keys()))
      } catch (error) {
        this.emit({
          type: "warning",
          message: `could not read the alignment delta of ${repo} since ${alignment.main}: the reviewer's MUST-FIX stands and no finding is demoted for content from main (${error instanceof Error ? error.message : String(error)})`,
        })
        scope.set(repo, undefined)
      }
    }
    return scope
  }

  /**
   * A finding whose file does not differ from main under an open alignment. A finding that names no
   * repository in a multi-repository run, one whose repository is not aligned, one whose delta could
   * not be read, and one whose location cannot be resolved to a repository-relative path are all
   * kept: the engine never demotes what it cannot attribute.
   */
  private pointsAtContentFromMain(finding: Finding, scope: AlignmentScope): boolean {
    if (finding.fromMain) return true
    if (scope.size === 0) return false
    const repo = this.findingRepo(finding, this.developmentRepos())
    if (repo === undefined) return false
    const files = scope.get(repo)
    if (files === undefined) return false
    const path = this.repoRelativePath(finding.location, repo)
    return path !== undefined && !files.has(path)
  }

  /**
   * The repository-relative file a finding names, whatever form the reviewer wrote: a diff path, a
   * leading `./`, the absolute path of the brief's worktree, or the `<repo>/` or `<repo>:` prefix
   * `namesRepo` accepts (with or without a following space after the colon). Undefined when the
   * location stays absolute or empty: the caller keeps the finding.
   */
  private repoRelativePath(location: string | undefined, repo: string): string | undefined {
    const raw = findingPath(location)
    if (raw === undefined) return undefined
    let path = raw.replaceAll("\\", "/")
    let root = this.workspace(repo).path.replaceAll("\\", "/")
    while (root.endsWith("/")) root = root.slice(0, -1)
    if (root && path.toLowerCase().startsWith(`${root.toLowerCase()}/`)) path = path.slice(root.length + 1)
    path = path.replace(/^\.\/+/, "")
    if (repo !== DEFAULT_REPO) {
      if (path.startsWith(`${repo}:`)) path = path.slice(repo.length + 1).trimStart()
      else if (path.startsWith(`${repo}/`)) path = path.slice(repo.length + 1)
    }
    path = path.replace(/^\.\/+/, "")
    // A path that is still absolute names no repository-relative file: it cannot be attributed.
    if (path === "" || path.startsWith("/") || /^[a-z]:\//i.test(path)) return undefined
    return path
  }

  /** The findings outside the alignment surface, as non-blocking NOTE-LARGE follow-ups. */
  private fromMainFollowUps(findings: Finding[], scope: AlignmentScope): { findings: Finding[]; followUps: Finding[] } {
    const followUps: Finding[] = []
    const output = findings.map((finding) => {
      if (!this.pointsAtContentFromMain(finding, scope)) return finding
      const followUp: Finding = { ...finding, severity: "NOTE-LARGE", fromMain: true }
      followUps.push(followUp)
      return followUp
    })
    return { findings: output, followUps }
  }

  /**
   * The review of the content the reviewers have in front of them: a new content or a new declared
   * proof starts a new round. The round also keeps, per repository, the fingerprint the checks are
   * keyed on and the head seen here: the brief's `verified` reads the former, the next review's delta
   * starts from the latter.
   */
  private async reviewRound(): Promise<ReviewRound | undefined> {
    const repos = this.developmentRepos()
    const ledger = this.proofLedger()
    const devEvidence = JSON.stringify(this.s.devEvidence ?? [])
    // The resolved checks are read from the worktree before anything else: an invalid check file
    // stops the run before any reviewer or coordinator is called.
    const resolved = await this.resolveRoundChecks(repos)
    if (!resolved) return undefined
    // Without a fingerprint there is no way to tell one content from another: nothing is reused.
    const evidence: Record<string, { fingerprint: string; head?: string; checks: CheckConfig[] }> = {}
    const parts: string[] = []
    for (const repo of repos) {
      const fingerprint = await this.fingerprint(this.workspace(repo), "the review is asked again")
      if (!fingerprint) {
        delete this.s.reviews
        return { content: "unknown", ledger, evidence: devEvidence, reports: [] }
      }
      parts.push(`${repo}:${fingerprint}`)
      const head = await this.headOf(repo)
      evidence[repo] = { fingerprint, ...(head ? { head } : {}), checks: resolved.get(repo)! }
    }
    const content = parts.length === 0 ? "none" : parts.join("|")
    // A checkpoint written before the round carried the evidence reads as no evidence: same reports on resume.
    const previousEvidence = this.s.reviews?.evidence ?? "[]"
    if (this.s.reviews?.content !== content || this.s.reviews?.ledger !== ledger || previousEvidence !== devEvidence) {
      this.s.reviews = { content, ledger, evidence: devEvidence, reports: [], repos: evidence }
    }
    // Keep the resolved checks in the round's evidence: the brief's verified and a resume read the
    // same snapshot the gate used.
    else this.s.reviews.repos = evidence
    return this.s.reviews
  }

  /** A reviewer's report on this content, reused when the round already holds it: a resume never asks again. */
  private async reviewOf(round: ReviewRound, role: WorkerRole): Promise<ReviewReport | undefined> {
    const answered = round.reports.find((entry) => entry.role === role)
    if (answered) return answered.report
    const report = (await this.work(role, this.brief(role), "review")) as ReviewReport | undefined
    // A blocked reviewer is asked again on resume: the human may have removed the obstacle.
    if (report?.status !== "DONE") return report
    round.reports.push({ role, report })
    await this.deps.store.save(this.state)
    return report
  }

  /** The head of a repository of the turn, when git can tell: the base of the next review's delta. */
  private async headOf(repo: string, effect = "the next review falls back to the whole branch"): Promise<string | undefined> {
    try {
      return await this.deps.git.head(this.workspace(repo))
    } catch (error) {
      // The review still runs: without a head the next one falls back to the whole branch.
      this.emit({ type: "warning", message: `could not read the head of ${repo}: ${effect} (${error instanceof Error ? error.message : String(error)})` })
      return undefined
    }
  }

  /**
   * The declared checks already green on exactly the content under review, read from the ledger for
   * the fingerprints the round captured. Only a reviewer or the coordinator receives them.
   */
  private verifiedChecks(): VerifiedCheck[] {
    const repos = this.s.reviews?.repos
    if (!repos) return []
    return this.developmentRepos().flatMap((repo) => this.verifiedChecksOf(repo, repos[repo]))
  }

  private verifiedChecksOf(repo: string, evidence: { fingerprint: string; head?: string; checks?: CheckConfig[] } | undefined): VerifiedCheck[] {
    if (!evidence) return []
    const checks = evidence.checks ?? this.resolvedChecks.get(repo) ?? this.repoConfig(repo).checks
    return checks.flatMap((check) => {
      const green = this.ledger.green(repo, check.run, evidence.fingerprint)
      return green ? [verifiedCheck(repo, check, evidence.head, green)] : []
    })
  }

  private async merge() {
    const repos = this.activeRepos().filter((repo) => !this.repo(repo).mergedSha)
    const prs = repos.filter((repo) => this.workflow(repo).mergeMode === "pull-request")
    const heads = new Map<string, string>()
    if (!(await this.publishForMerge(repos, prs, heads))) return
    if (prs.length > 0) return this.preparePullRequests(prs, heads)
    if (this.gatePoint() === "before-merge" && !this.mergeApproved) {
      if (!(await this.ask("merge"))) return
    }
    if (!(await this.mergeRepos(repos, heads))) return
    this.s.step = "push"
  }

  /** Publishes what the merge needs a branch CI on; false when that stopped the run or opened a rework. */
  private async publishForMerge(repos: string[], prs: string[], heads: Map<string, string>): Promise<boolean> {
    for (const repo of repos) {
      if (!(await this.publishRepoForMerge(repo, prs, heads))) return false
    }
    return true
  }

  private async publishRepoForMerge(repo: string, prs: string[], heads: Map<string, string>): Promise<boolean> {
    if (this.repo(repo).pullRequest) return true
    if (!this.watches(repo, "branch") && !prs.includes(repo)) return true
    const workspace = this.workspace(repo)
    let sha: string
    try {
      sha = await this.deps.git.publish(workspace, this.mainBranch(repo))
    } catch (error) {
      if (!(error instanceof HookRejected)) throw error
      await this.hookRefused(repo, error.detail)
      return false
    }
    this.emit({ type: "publish", repo, branch: workspace.branch, sha, why: prs.includes(repo) ? "for the pull request" : "for the branch CI" })
    heads.set(repo, sha)
    if (!this.watches(repo, "branch") || this.repo(repo).branchGreenSha === sha) return true
    return this.awaitBranchCi(repo, sha, workspace.branch)
  }

  private async awaitBranchCi(repo: string, sha: string, branch: string): Promise<boolean> {
    let result
    try {
      result = await this.waitForCi(repo, sha, branch, true)
    } catch (error) {
      if (this.deps.signal?.aborted) await this.stop(abortedBy(this.deps.signal))
      else await this.stop(`branch CI check failed for ${branch}${this.where(repo)}: ${error instanceof Error ? error.message : String(error)}. Check the CI connection and the push trigger for vcs.branch, then resume.`)
      return false
    }
    if (this.deps.signal?.aborted) {
      await this.stop(abortedBy(this.deps.signal))
      return false
    }
    this.emit({ type: "ci", repo, branch, result })
    if (result.result === "success") {
      this.repo(repo).branchGreenSha = sha
      return true
    }
    if (result.result === "failure") {
      await this.requestRework([{
        severity: "MUST-FIX", title: `CI failed on ${branch}${this.where(repo)}`, source: "ci",
        ...(result.logTail ? { detail: result.logTail } : {}),
        location: `${repo}: ${result.url ?? sha}`,
      }], `branch CI is still red on ${branch}${this.where(repo)}`, undefined, "branch-ci")
      return false
    }
    const link = result.url ? ` (${result.url})` : ""
    await this.stop(`branch CI gave no successful result for ${branch}${this.where(repo)} at ${sha}: ${result.result}${link}. Check the push trigger and branch filters against vcs.branch, then resume.`)
    return false
  }

  private async preparePullRequests(prs: string[], heads: Map<string, string>): Promise<void> {
    if (this.gatePoint() !== "never" && !this.mergeApproved) {
      const approved = await this.ask("merge", "open a pull request for")
      if (!approved) return
    }
    for (const repo of prs) this.repo(repo).prHeadSha = heads.get(repo)!
    this.s.step = "pullRequest"
    await this.deps.store.save(this.state)
    await this.comment("Merge ready", "The task branches are ready for pull requests.", "the branches are ready for pull requests")
  }

  private async mergeRepos(repos: string[], heads: Map<string, string>): Promise<boolean> {
    for (const repo of repos) {
      if (!(await this.mergeRepo(repo, heads.get(repo)))) return false
    }
    return true
  }

  private async mergeRepo(repo: string, head: string | undefined): Promise<boolean> {
    const main = this.mainBranch(repo)
    const result = await this.deps.git.merge(this.workspace(repo), main, head)
    this.emit({ type: "merge", repo, result })
    if (result.kind === "conflict") {
      const alignment = await this.noteConflict(repo, result.files, result.base)
      if (alignment.stalled >= MAX_STALLED_ALIGNMENTS) {
        const named = repo === DEFAULT_REPO ? "the project" : repo
        await this.stop(`alignment with ${main} keeps stalling in ${named}: ${alignment.stalled} consecutive attempts did not advance the branch, and these files keep conflicting: ${alignment.files.join(", ")}`)
        return false
      }
      const conflict: Finding = {
        severity: "MUST-FIX",
        title: `merge conflict with ${main}${this.where(repo)}`,
        detail: `Bring the branch up to date with ${main} and resolve the conflicts in: ${result.files.join(", ")}`,
        source: "merge",
      }
      await this.requestRework([conflict], "merge conflicts remain", undefined, "alignment")
      return false
    }
    let mergedSha = result.sha
    if (result.kind === "merge-commit" && this.config.run.local_checks !== "off") {
      const checks = await this.resolveRepoChecks(repo)
      if (!checks) return false
      if (!(await this.runChecks(repo, checks))) return false
      // A check-fixer turn commits its fix on the branch: push the branch head, not the pre-fix merge commit.
      mergedSha = (await this.headOf(repo, "the pre-fix merge commit is pushed instead")) ?? result.sha
    }
    this.repo(repo).mergedSha = mergedSha
    if (result.base) this.repo(repo).mergedOn = result.base
    else delete this.repo(repo).mergedOn
    delete this.repo(repo).alignment
    return true
  }

  /**
   * Records a merge conflict: it is stalled when the branch head has not advanced since the last
   * conflict, or the same files conflict again. Progress starts the count over. The record stays
   * until the merge or a push succeeds, or the leg ends. `main` is the main commit the failed merge
   * was prepared on: the diff base of the narrowed review, dropped when this conflict cannot tell.
   */
  private async noteConflict(repo: string, files: string[], main?: string): Promise<NonNullable<RepoProgress["alignment"]>> {
    const head = await this.headOf(repo, "the alignment cannot tell whether the branch advanced")
    const previous = this.repo(repo).alignment
    const sameHead = head !== undefined && previous?.head !== undefined && head === previous.head
    const sameFiles = previous !== undefined && sameFileSet(previous.files, files)
    // The first conflict is the first attempt; progress starts a new streak at zero, so the next
    // conflict must stall three times again before the run gives up.
    let stalled = 0
    if (previous === undefined) stalled = 1
    else if (sameHead || sameFiles) stalled = previous.stalled + 1
    const alignment = { stalled, ...(head ? { head } : {}), files, ...(main ? { main } : {}) }
    this.repo(repo).alignment = alignment
    return alignment
  }

  private async pullRequest() {
    const repos = this.activeRepos().filter((repo) => this.workflow(repo).mergeMode === "pull-request" && !this.repo(repo).pushedSha)
    const waiting: string[] = []
    for (const repo of repos) {
      const progress = this.repo(repo)
      const forge = this.deps.forgeFor!(repo)!
      const head = this.workspace(repo).branch
      const base = this.mainBranch(repo)
      if (!progress.pullRequest) {
        const sha = progress.prHeadSha!
        // The target tip the pull request is opened on: a merge later resolved from git needs it.
        const baseSha = await this.deps.git.remoteTip(repo, base)
        const { id, title } = this.state.task
        const opened = await forge.open({ head, base, sha, title: `${id}: ${title}`, body: `Work item: ${id}\n\nMerge manually, then run \`/dev-rover resume ${id}\`.` })
        progress.pullRequest = { ...opened, headSha: sha, baseSha }
        await this.deps.store.save(this.state)
        await this.comment("Merge ready", `Pull request${this.where(repo)}: ${opened.url}. Merge it manually, then resume.`, `pull request opened${this.where(repo)}`)
      }
      const pr = progress.pullRequest
      const result = await forge.read({ number: pr.number, url: pr.url, head, base })
      // A forge that reports the state only has no head to compare: the recorded head is the reviewed one.
      if (result.headSha !== undefined && result.headSha !== pr.headSha) return this.stop(`pull request head changed${this.where(repo)}: ${pr.url}; expected ${pr.headSha}, got ${result.headSha}. Verify the reviewed commit before resuming.`)
      if (result.status === "closed") return this.stop(`pull request closed without merging${this.where(repo)}: ${pr.url}. Reopen it and merge it manually, then resume.`)
      if (result.status !== "merged") {
        waiting.push(pr.url)
        continue
      }
      const landed = result.mergeSha ?? await this.landingCommit(repo, pr)
      if (landed === undefined) return
      progress.workspace = await this.deps.git.restoreWorkspace(this.workspace(repo), this.mainBranch(repo), landed)
      await prepareTaskWorktree(this.deps, this.state, repo, progress.workspace)
      progress.mergedSha = landed
      progress.pushedSha = landed
      delete progress.alignment
      await this.land(repo, landed)
      await this.comment("Merged", `Pull request merged manually${this.where(repo)}: ${pr.url} (${landed})`, `pull request merged${this.where(repo)}`)
    }
    if (waiting.length > 0) return this.stop(`waiting for a manual pull request merge: ${waiting.join(", ")}`)
    const unmerged = this.activeRepos().some((repo) => !this.repo(repo).pushedSha)
    if (unmerged) this.s.step = "merge"
    else this.advanceAfterPush()
  }

  /**
   * The commit a merge landed, when the forge reported the merge without naming it: read from the
   * local repository between the recorded base tip and the reviewed head. A resolver that cannot
   * prove one landing commit stops the run with its own line, and nothing is restored or recorded.
   */
  private async landingCommit(repo: string, pr: { headSha: string; baseSha?: string; url: string }): Promise<string | undefined> {
    if (pr.baseSha === undefined) {
      await this.stop(`the run did not record the target tip this pull request opened on${this.where(repo)}: ${pr.url}. Merge it manually into ${this.mainBranch(repo)} and resume on a machine that has it, or read the pull request again from a forge that names the merge commit.`)
      return undefined
    }
    try {
      return await this.deps.git.integratedCommit({ repo, mainBranch: this.mainBranch(repo), baseSha: pr.baseSha, headSha: pr.headSha })
    } catch (error) {
      await this.stop(`cannot tell which commit landed the reviewed head${this.where(repo)}: ${error instanceof Error ? error.message : String(error)}`)
      return undefined
    }
  }

  private async push() {
    const repos = this.activeRepos().filter((repo) => {
      const progress = this.repo(repo)
      return progress.mergedSha !== undefined && progress.mergedSha !== progress.pushedSha
    })
    if (repos.some((repo) => this.workflow(repo).mergeMode === "pull-request")) {
      return this.stop("refusing a direct push for a repository configured for pull requests")
    }
    if (this.gatePoint() === "before-push" && !(await this.ask("push"))) return
    for (const repo of repos) {
      if (!(await this.pushRepo(repo))) return
    }
    this.s.mergeAttempts = 0
    this.advanceAfterPush()
    await this.announcePush(repos)
  }

  private async pushRepo(repo: string): Promise<boolean> {
    const progress = this.repo(repo)
    const sha = progress.mergedSha!
    const main = this.mainBranch(repo)
    const result = await this.deps.git.push(this.workspace(repo), sha, main)
    this.emit({ type: "push", repo, branch: main, sha, ok: result.ok })
    if (result.ok) {
      progress.pushedSha = sha
      delete progress.alignment
      await this.land(repo, sha, progress.mergedOn)
      return true
    }
    if (result.reason === "rejected") {
      await this.stop(`push to ${main}${this.where(repo)} rejected: ${result.detail}`)
      return false
    }
    if (result.reason === "hook") {
      await this.hookRefused(repo, result.detail)
      return false
    }
    this.s.mergeAttempts++
    if (this.s.mergeAttempts >= MAX_MERGE_ATTEMPTS) {
      await this.stop(`${main}${this.where(repo)} kept moving: ${MAX_MERGE_ATTEMPTS} merge attempts failed to push`)
      return false
    }
    delete progress.mergedSha
    this.s.step = "merge"
    return false
  }

  private async announcePush(repos: string[]): Promise<void> {
    const pushed = repos.map((repo) => `${repoLabel(repo)}into ${this.mainBranch(repo)} as ${this.repo(repo).pushedSha}`).join("; ")
    const into = [...new Set(repos.map((repo) => this.mainBranch(repo)))].join(", ")
    if (this.s.phase === "post-merge") {
      await this.comment("Post-merge fix", `Fix for the red CI pushed: ${pushed}`, `the fix for the red CI is on ${into}`)
      return
    }
    const leg = this.multiLeg ? `, leg ${this.at + 1},` : ""
    await this.comment("Merged", `${this.state.task.id}${leg} merged ${pushed}`, `the change is on ${into}`)
  }

  private advanceAfterPush() {
    const repos = this.activeRepos()
    for (const repo of repos) if (!this.watches(repo, "main")) this.repo(repo).green = true
    this.s.step = this.activeRepos().length ? "ci" : this.afterGreen()
  }

  private async ci() {
    for (const repo of this.activeRepos()) {
      if (!(await this.watchRepoCi(repo))) return
    }
    this.s.step = this.afterGreen()
  }

  /** Waits for a repository's main CI; false when the run stopped or the fix went back to development. */
  private async watchRepoCi(repo: string): Promise<boolean> {
    const progress = this.repo(repo)
    const sha = progress.pushedSha!
    const main = this.mainBranch(repo)
    let result
    try {
      result = await this.waitForCi(repo, sha, main, progress.pullRequest !== undefined)
    } catch (error) {
      if (this.deps.signal?.aborted) await this.stop(abortedBy(this.deps.signal))
      else await this.stop(`CI check failed on ${main}${this.where(repo)}: ${error instanceof Error ? error.message : String(error)}. Check the CI connection and the push trigger for ${main}, then resume.`)
      return false
    }
    if (this.deps.signal?.aborted) {
      await this.stop(abortedBy(this.deps.signal))
      return false
    }
    this.emit({ type: "ci", repo, branch: main, result })
    if (result.result === "success") {
      progress.green = true
      return true
    }
    const where = result.url ? ` (${result.url})` : ""
    if (result.result !== "failure") {
      await this.stop(`CI gave no result for ${sha}${this.where(repo)}: ${result.result}${where}`)
      return false
    }
    if (progress.pullRequest) {
      await this.stop(`main is red: CI failed on ${sha}${this.where(repo)}${where}. Rerun CI if transient, or resolve the failure through a separate PR and reconcile this work item manually. Dev-rover will not push to ${main}.`, true)
      return false
    }
    const policy = this.config.run.ci
    if (policy.on_red_main !== "fix-forward" || this.s.fixTurns >= policy.max_fix_turns) {
      const why = policy.on_red_main === "fix-forward" ? `${this.s.fixTurns} fix turn(s) used` : `on_red_main is ${policy.on_red_main}`
      await this.stop(`main is red: CI failed on ${sha}${this.where(repo)}${where}; ${why}`, true)
      return false
    }
    await this.startRedMainFix(repo, main, result, where)
    return false
  }

  private async startRedMainFix(repo: string, main: string, result: { logTail?: string; url?: string }, where: string): Promise<void> {
    this.s.fixTurns++
    this.reanchorReview()
    this.s.phase = "post-merge"
    this.s.changeRequest = [{
      severity: "MUST-FIX",
      title: `CI is red on ${main}${this.where(repo)}`,
      source: "ci",
      ...(result.logTail ? { detail: result.logTail } : {}),
      ...(result.url ? { location: result.url } : {}),
    }]
    delete this.repo(repo).mergedSha
    this.emit({ type: "rework", name: `ci-fixer fix turn ${this.s.fixTurns}`, turn: this.s.fixTurns, max: this.config.run.ci.max_fix_turns, why: `CI is red on ${main}${this.where(repo)}${where}` })
    await this.transition("in_progress")
    this.s.step = "dev"
  }

  /**
   * After the merge, the review of a CI fix reads only the fix: every repository's head becomes the
   * commit that reached main, and the accepted findings stay to be verified against that delta.
   */
  private reanchorReview(): void {
    if (!this.s.lastReview) return
    const heads = { ...this.s.lastReview.heads }
    for (const [repo, progress] of Object.entries(this.progress.repos)) {
      if (progress.pushedSha) heads[repo] = progress.pushedSha
    }
    this.s.lastReview = { ...this.s.lastReview, heads }
  }

  /**
   * Publishes the leg's repositories for the legs after it, through the release logic configured
   * for each one. A failed publication is never retried automatically: tags and versions are
   * usually immutable, and only a human can tell what happened.
   */
  private async release() {
    const port = this.deps.release
    if (!port) return this.stop(`leg ${this.at + 1} must be published, but no release adapter is available`)
    for (const repo of this.leg.repos) {
      const progress = this.repo(repo)
      if (progress.publication?.status === "published") continue
      const published = await port.publish({
        taskId: this.state.taskId,
        repo,
        leg: this.at + 1,
        workspace: this.workspace(repo),
        mainBranch: this.mainBranch(repo),
        params: this.state.releaseParams[repo] ?? {},
        sha: progress.pushedSha!,
      })
      const publication = { ...published, artifacts: published.artifacts ?? [] }
      progress.publication = publication
      this.emit({ type: "release", repo, publication })
      if (publication.status !== "published") {
        const where = publication.url ? ` (${publication.url})` : ""
        return this.stop(`the release of ${repo} failed: ${publication.summary}${where}. It is not retried automatically: check what was published; resuming calls the release again for the same commit`)
      }
    }
    this.s.step = this.afterLeg()
  }

  /** The leg is on main, green and published: on to the next one (or, with legs in parallel, just done). */
  private async arrive() {
    const finished = this.at
    this.progress.status = "done"
    for (const progress of Object.values(this.progress.repos)) delete progress.alignment
    await this.cleanupLeg()
    this.emit({ type: "leg", leg: finished + 1, status: "done" })
    if (this.fixedLeg !== undefined) {
      await this.comment("Leg done", `Leg ${finished + 1} of ${this.state.route.length} of ${this.state.task.id} is on main.\n\n${this.board()}`, `leg ${finished + 1} is done`)
      return
    }
    this.at++
    this.progress.status = "active"
    this.s.phase = "pre-merge"
    this.s.devTurn = 1
    this.s.turnNo = 1
    this.s.fixTurns = 0
    this.s.mergeAttempts = 0
    this.s.changeRequest = []
    this.s.integrity = []
    delete this.s.proofs
    delete this.s.devEvidence
    delete this.s.reviews
    delete this.s.lastReview
    this.s.step = "setup"
    await this.comment("Leg done", `Leg ${finished + 1} of ${this.state.route.length} of ${this.state.task.id} is on main.\n\n${this.board()}`, `leg ${finished + 1} is done`)
  }

  /** With legs in parallel, once every leg is done. */
  async closeRoute() {
    this.state.step = "close"
    await this.close()
    await this.deps.store.save(this.state)
  }

  private async close() {
    this.state.status = "done"
    this.progress.status = "done"
    await this.transition("done")
    const { id } = this.state.task
    if (!this.multiLeg) {
      const pushed = this.leg.repos.map((repo) => `${repoLabel(repo)}into ${this.mainBranch(repo)} as ${this.repo(repo).pushedSha}`).join("; ")
      await this.comment("Closed", `${id} merged ${pushed}${this.releaseNotes()}`, "the work item is done")
    } else {
      await this.comment("Closed", `Every leg of ${id} is on main.\n\n${this.board()}${this.releaseNotes()}`, "the work item is done")
    }
    if (this.fixedLeg === undefined) await this.cleanupLeg()
    this.showBoard()
    this.emit({ type: "done" })
  }

  // ── helpers ──────────────────────────────────────────────────────────────

  /** After the CI: publish, move on to the next leg, or close. */
  private afterGreen(): RunState["step"] {
    if (this.leg.release) return "release"
    return this.afterLeg()
  }

  /** What follows a leg on main: the next leg, the close, or, with legs in parallel, the leg's end. */
  private afterLeg(): RunState["step"] {
    if (this.fixedLeg !== undefined) return "arrive"
    return this.lastLeg ? "close" : "arrive"
  }

  /**
   * Where the human gate of the current leg sits. On a route of several legs, `halt` asks at every
   * leg (at before-merge even with human_review_point never: the stop was asked for explicitly);
   * `nonstop` asks at the first leg only, and that yes covers the route.
   */
  private gatePoint(): HumanReviewPoint {
    const point = this.config.run.human_review_point
    if (!this.multiLeg) return point
    if (this.config.run.legs === "nonstop") return this.at === 0 ? point : "never"
    return point === "never" ? "before-merge" : point
  }

  /** Runs the checks of a repository, letting the check-fixer repair blocking failures a bounded number of times. */
  private async runChecks(repo: string, checks: DevRoverConfig["checks"]): Promise<boolean> {
    const fixes = this.config.run.max_check_fixes
    for (let attempt = 0; ; attempt++) {
      const startedAt = Date.now()
      const results = await this.checkOnce(repo, checks)
      this.emit({ type: "checks", repo, results, durationMs: Date.now() - startedAt })
      const failing = blockingFailures(results).map((result) => (repo === DEFAULT_REPO ? result : { ...result, repo }))
      if (failing.length === 0) return true
      if (attempt >= fixes) {
        await this.stop(this.checkStopReason(repo, failing, fixes))
        return false
      }
      this.emit({ type: "check-fix", repo, attempt: attempt + 1, max: fixes, failing: failing.map((result) => result.id) })
      const report = await this.work("check-fixer", { ...this.brief("check-fixer"), failingChecks: failing }, "work", this.developmentRepos(), `check-fixer turn #${attempt + 1}`)
      if (!report) return false
      if (report.status === "BLOCKED") {
        const hookFailure = failing.find((result) => result.id === WORKTREE_HOOK_CHECK)
        const detail = hookFailure?.tail ? `; ${hookFailure.tail.trimEnd().split(/\r?\n/).at(-1)}` : ""
        const reason = hookFailure ? `check-fixer is blocked on the ${WORKTREE_HOOK_CHECK} check` : `check-fixer is blocked`
        await this.stop(`${reason}: ${report.blocker ?? report.summary}${detail}`, false, report.action)
        return false
      }
    }
  }

  /**
   * Why the checks stop the run. A check killed at its ceiling is named as a timeout; the ordinary
   * failures keep their tail. Both consume the same check-fixer attempts.
   */
  private checkStopReason(repo: string, failing: CheckResult[], fixes: number): string {
    const timedOut = failing.filter((result) => result.timedOut)
    const ordinary = failing.filter((result) => !result.timedOut)
    if (timedOut.length === 0) {
      return `checks still failing${this.where(repo)} after ${fixes} fix attempts: ${ordinary.map(describeCheck).join("; ")}`
    }
    const where = this.where(repo)
    return [
      timedOut.map((result) => describeTimedOutCheck(result, where)).join("; "),
      ordinary.length > 0 ? `${ordinary.map(describeCheck).join("; ")} still failing` : "",
      `the run stopped after ${fixes} check-fixer attempts`,
    ].filter(Boolean).join("; ")
  }

  /**
   * One pass of the checks. The worktree hook must succeed first: its failure is a blocking check
   * and no local check runs until a later attempt prepares the worktree successfully. A check
   * already green on exactly this content is not run again: its result is reused. A check that
   * passes is recorded, unless running it changed the content.
   */
  private async checkOnce(repo: string, checks: DevRoverConfig["checks"]): Promise<CheckResult[]> {
    const hookFailure = await this.ensureWorktreeHook(repo)
    if (hookFailure) return [hookFailure]
    const workspace = this.workspace(repo)
    const before = await this.fingerprint(workspace, "the checks run without reusing an earlier result")
    const reused = this.reusedChecks(repo, checks, before)
    const pending = checks.filter((check) => !reused.has(check.id))
    if (checks.length > 0) this.emit({ type: "checks-run", repo, commands: pending.map((check) => check.run), reused: [...reused.keys()] })
    const timeouts = Object.fromEntries(pending.map((check) => [check.id, positiveDuration(this.checkTimeout(repo, check))]))
    const ran = pending.length > 0 ? await this.deps.checks.run(workspace, pending, timeouts) : []
    await this.recordGreenChecks(repo, workspace, before, pending, ran)
    return checks.map((check) => reused.get(check.id) ?? ran.find((result) => result.id === check.id)!).filter(Boolean)
  }

  /** The ceiling of one check: the launch flag, then the check's own, then the run's default. */
  private checkTimeout(repo: string, check: CheckConfig): string {
    return this.state.check_timeout_flag ?? check.timeout ?? this.repoConfig(repo).run.check_timeout ?? "30m"
  }

  /** Prepares a stale or never-prepared task worktree; a failure becomes the blocking worktree-hook check. */
  private async ensureWorktreeHook(repo: string): Promise<CheckResult | undefined> {
    const config = this.repoConfig(repo).worktree
    if (!config) return undefined
    const result = await hooksOf(this.deps).ensurePrepared(config, hookContextOf(this.deps, this.state, repo, this.workspace(repo)), hookSignal(this.deps))
    if (result.ok) return undefined
    const failure = result
    return {
      id: WORKTREE_HOOK_CHECK,
      ok: false,
      blocking: true,
      tail: formatWorktreeHookFailure("prepare", failure),
      logPath: failure.logPath,
      ...(failure.durationMs !== undefined ? { durationMs: failure.durationMs } : {}),
      ...(failure.timedOut ? { timedOut: true as const, timeoutMs: failure.timeoutMs } : {}),
    }
  }

  private reusedChecks(repo: string, checks: DevRoverConfig["checks"], before: string | undefined): Map<string, CheckResult> {
    const reused = new Map<string, CheckResult>()
    if (before === undefined) return reused
    for (const check of checks) {
      const green = this.ledger.green(repo, check.run, before)
      if (green) {
        reused.set(check.id, {
          id: check.id,
          ok: true,
          blocking: check.blocking ?? true,
          reused: true,
          ...(green.tail ? { tail: green.tail } : {}),
          ...(green.logPath ? { logPath: green.logPath } : {}),
          ...(green.durationMs !== undefined ? { durationMs: green.durationMs } : {}),
        })
      }
    }
    return reused
  }

  private async recordGreenChecks(repo: string, workspace: Workspace, before: string | undefined, pending: DevRoverConfig["checks"], ran: CheckResult[]): Promise<void> {
    if (before === undefined || !ran.some((result) => result.ok)) return
    const after = await this.fingerprint(workspace, "their result is not recorded")
    if (after !== before) return
    for (const result of ran) {
      const check = pending.find((c) => c.id === result.id)
      if (result.ok && check) this.ledger.record(repo, check.run, before, result.tail, result.logPath, result.durationMs)
    }
  }

  /**
   * The content fingerprint of a workspace, or undefined when git cannot take it. The fingerprint
   * only saves a check already green on the same content: without it every check runs and nothing
   * is recorded, so a repository git cannot read does not break the run off on its own. A stop that
   * killed the command is not a git problem and is left to the caller.
   */
  private async fingerprint(workspace: Workspace, effect: string): Promise<string | undefined> {
    try {
      return await this.deps.git.fingerprint(workspace)
    } catch (error) {
      if (this.deps.signal?.aborted) throw error
      this.emit({ type: "warning", message: `could not fingerprint ${workspace.path} (${error instanceof Error ? error.message : String(error)}): ${effect}` })
      return undefined
    }
  }

  /**
   * The pre-push hook refused a push: a red check like any other, never bypassed. The check-fixer
   * gets its output; then the checks, the review and the gate run again on the fixed content.
   */
  private async hookRefused(repo: string, detail: string) {
    const fixes = this.config.run.max_check_fixes
    const used = this.s.hookFixes ?? 0
    if (used >= fixes) {
      return this.stop(`the pre-push hook${this.where(repo)} still refuses the push after ${fixes} fix attempts: ${detail}`)
    }
    this.s.hookFixes = used + 1
    const failing = { id: "pre-push hook", ok: false, blocking: true, tail: detail, ...(repo === DEFAULT_REPO ? {} : { repo }) }
    this.emit({ type: "checks", repo, results: [failing] })
    this.emit({ type: "check-fix", repo, attempt: used + 1, max: fixes, failing: [failing.id] })
    const report = await this.work("check-fixer", { ...this.brief("check-fixer"), failingChecks: [failing] }, "work", this.developmentRepos(), `check-fixer turn #${used + 1} (pre-push hook)`)
    if (!report) return
    if (report.status === "BLOCKED") return this.stop(`check-fixer is blocked on the pre-push hook: ${report.blocker ?? report.summary}`, false, report.action)
    // A merge done locally but not pushed is redone after the fix; the human approves the new content.
    for (const other of this.activeRepos()) {
      const progress = this.repo(other)
      if (progress.mergedSha !== undefined && progress.mergedSha !== progress.pushedSha) delete progress.mergedSha
    }
    this.mergeApproved = false
    this.s.step = "checks"
  }

  /**
   * `before` records what led to the rework (e.g. the review report), once the outcome is known.
   * `cause` decides the counter: an alignment with main advances only the running turn; a review or
   * a red branch CI is a defect of the change and uses the charged budget.
   */
  private async requestRework(findings: Finding[], reason: string, before?: () => Promise<void>, cause: ReworkCause = "review") {
    if (!(await this.chargeRework(cause, reason, before))) return
    // A merge done locally but not pushed is redone after the rework.
    for (const repo of this.activeRepos()) {
      const progress = this.repo(repo)
      if (progress.mergedSha !== undefined && progress.mergedSha !== progress.pushedSha) delete progress.mergedSha
    }
    this.s.changeRequest = findings
    this.s.step = "dev"
    const preMerge = this.s.phase === "pre-merge"
    const name = this.reworkName(cause, preMerge)
    const why = reworkWhy(findings)
    const max = this.reworkBudget(cause, preMerge)
    this.emit({
      type: "rework", name, why,
      turn: preMerge ? this.s.turnNo : this.s.fixTurns,
      ...(max !== undefined ? { max } : {}),
    })
    await before?.()
    await this.comment("Change request", findings.map((f, i) => `${i + 1}. ${describeFinding(f)}`).join("\n"), `${why}, for ${name}`)
    await this.transition("in_progress")
  }

  /** Takes the turn of a rework; false when the budget stopped the run (the stop is already recorded). */
  private async chargeRework(cause: ReworkCause, reason: string, before?: () => Promise<void>): Promise<boolean> {
    if (cause === "alignment") {
      this.s.turnNo++
      return true
    }
    if (this.s.phase !== "pre-merge") {
      if (this.s.fixTurns >= this.config.run.ci.max_fix_turns) {
        await before?.()
        await this.stop(`main is red: ${reason} after ${this.s.fixTurns} fix turn(s)`, true)
        return false
      }
      this.s.fixTurns++
      return true
    }
    if (this.s.devTurn >= this.config.run.max_dev_turns) {
      await before?.()
      this.state.devBudgetSpent = this.s.devTurn
      await this.stop(`${reason} after ${this.s.devTurn} development turns: ${devBudgetMessage(this.state.taskId, this.s.devTurn, this.config.limits)}`)
      return false
    }
    this.s.devTurn++
    this.s.turnNo++
    return true
  }

  private reworkName(cause: ReworkCause, preMerge: boolean): string {
    if (cause === "alignment") return `dev turn #${this.s.turnNo} (alignment with main)`
    if (preMerge) return `dev turn #${this.s.turnNo}`
    return `ci-fixer fix turn ${this.s.fixTurns}`
  }

  /** The bound the event shows, when one bounds this kind of turn: a running turn ahead of the charged one has none. */
  private reworkBudget(cause: ReworkCause, preMerge: boolean): number | undefined {
    if (!preMerge) return this.config.run.ci.max_fix_turns
    if (cause === "alignment") return undefined
    return this.s.turnNo === this.s.devTurn ? this.config.run.max_dev_turns : undefined
  }

  private async ask(action: "merge" | "push", summaryAction: string = action): Promise<boolean> {
    const { id } = this.state.task
    const what = this.activeRepos().map((repo) => `${this.workspace(repo).branch} into ${this.mainBranch(repo)}${this.where(repo)}`).join("; ")
    const lines = [this.multiLeg ? `${id}, leg ${this.at + 1} of ${this.state.route.length}: ${summaryAction} ${what}` : `${id}: ${summaryAction} ${what}`]
    if (this.multiLeg && this.config.run.legs === "nonstop") lines.push("", "legs: nonstop — this yes also covers the merge of the next legs, which will not stop for a review.")
    const preview = this.deps.release?.preview?.bind(this.deps.release)
    if (this.leg.release && preview && this.s.phase === "pre-merge") {
      for (const repo of this.leg.repos) {
        const text = await preview({
          taskId: this.state.taskId, repo, leg: this.at + 1, workspace: this.workspace(repo),
          mainBranch: this.mainBranch(repo), params: this.state.releaseParams[repo] ?? {},
        })
        if (text.trim()) lines.push("", `Release of ${repo} after the merge:`, text)
      }
    }
    if (this.multiLeg) lines.push("", this.board())
    const summary = lines.join("\n")
    await this.comment("Merge ready", summary, `${action} approval asked`)
    this.showBoard()
    const approved = await this.deps.gate.approve({ action, taskId: this.state.taskId, summary })
    this.emit({ type: "gate", action, approved })
    if (!approved) await this.stop(this.deps.signal?.aborted ? abortedBy(this.deps.signal) : `${action} not approved by the human`)
    else this.mergeApproved = true
    return approved
  }

  /**
   * How long a worker turn may stay silent and how long it may run at all. Both are run settings; a
   * checkpoint written before they existed falls back to the defaults.
   */
  private turnLimits(): { idle: number; ceiling: number } {
    return {
      idle: duration(this.config.run.turn_idle_timeout ?? "15m"),
      ceiling: duration(this.config.run.turn_ceiling ?? "6h"),
    }
  }

  private workerInput(role: WorkerRole, name: string, model: ModelRef | "inherit", brief: Brief, workspaces: Workspace[], repos: string[], directory: string | undefined) {
    const worktreeHooks = this.worktreeHooksFor(role, repos)
    return {
      role, name, model, workspaces, ...(directory ? { directory } : {}), brief, ledger: this.ledger, limits: this.turnLimits(),
      ...(worktreeHooks.length > 0 ? { worktreeHooks } : {}),
    }
  }

  private async work(role: WorkerRole, brief: Brief, kind: "work" | "review" = "work", repos = this.developmentRepos(), name = turnName(role, brief.turn), directory?: string): Promise<WorkReport | undefined> {
    try {
      const model = await this.modelFor(role, brief, name)
      if (this.state.status !== "active") return undefined
      const workspaces = repos.map((repo) => this.workspace(repo))
      const startedAt = Date.now()
      const raw = await this.deps.worker.run(this.workerInput(role, name, model, brief, workspaces, repos, directory))
      const durationMs = Date.now() - startedAt
      if (this.deps.signal?.aborted) {
        await this.stop(abortedBy(this.deps.signal))
        return undefined
      }
      if (this.state.status !== "active") return undefined
      try {
        const report = kind === "review" ? parseReviewReport(raw) : parseWorkReport(raw)
        for (const message of report.warnings ?? []) this.emit({ type: "warning", message })
        // The coordinator's verdict is the review's own event.
        const review = kind === "review" && role !== "coordinator" && report.status === "DONE" ? tallyOf((report as ReviewReport).findings, (report as ReviewReport).verdict) : undefined
        this.emit({ type: "worker", role, name, model, status: report.status, durationMs, ...(review ? { review } : {}) })
        return report
      } catch (error) {
        if (!(error instanceof MalformedReportError)) throw error
        this.emit({ type: "worker", role, name, model, status: "MALFORMED", durationMs })
        await this.stop(`malformed report from ${role}: ${error.message}`)
        return undefined
      }
    } catch (error) {
      if (!(error instanceof WorkerPlacementError)) throw error
      await this.stop(error.message, this.s.phase === "post-merge")
      return undefined
    }
  }

  /** The repository a finding names, or the only one of the turn; undefined when it names none. */
  private findingRepo(finding: Finding, repos: string[]): string | undefined {
    const named = repos.filter((repo) => repo !== DEFAULT_REPO && namesRepo(finding, repo))
    if (named.length === 1) return named[0]
    if (named.length > 1) return undefined
    return repos.length === 1 ? repos[0] : undefined
  }

  /**
   * Keeps what the developer declared, the newest entry per acceptance criterion: a proof given at
   * turn 1 stays proven when a later turn fixes another criterion. A report without proofs changes
   * nothing.
   */
  private recordProofs(report: WorkReport): void {
    if (!report.proofs || report.proofs.length === 0) return
    const proofs = [...(this.s.proofs ?? [])]
    for (const proof of report.proofs) {
      const at = proofs.findIndex((known) => known.criterion === proof.criterion)
      if (at >= 0) proofs[at] = proof
      else proofs.push(proof)
    }
    this.s.proofs = proofs.toSorted((left, right) => left.criterion - right.criterion)
  }

  /**
   * Keeps the evidence the latest development turn reported for its change request: it replaces the
   * previous turn's entries, and a report without evidence (or with an empty list) clears them.
   */
  private recordEvidence(entries: Evidence[] | undefined): void {
    if (entries && entries.length > 0) this.s.devEvidence = entries
    else delete this.s.devEvidence
  }

  /**
   * The declared proofs as the review round keys on them: a stable serialization, ordered by
   * criterion, so two turns that declare the same proofs never open a new round and any addition or
   * replacement does.
   */
  private proofLedger(): string {
    return JSON.stringify((this.s.proofs ?? []).toSorted((left, right) => left.criterion - right.criterion))
  }

  /**
   * The proofs as a reviewer reads them: one entry per acceptance criterion, in order, the declared
   * proof or `{ criterion: n, missing: true }` for a criterion no turn declared.
   */
  private proofsForReview(): Array<Proof | MissingProof> {
    const known = new Map((this.s.proofs ?? []).map((proof) => [proof.criterion, proof]))
    return this.state.task.acceptanceCriteria.map((_, index) => {
      const criterion = index + 1
      return known.get(criterion) ?? { criterion, missing: true as const }
    })
  }

  /** The worktree hooks guarding shell calls of this turn: only dev, check-fixer and ci-fixer have them. */
  private worktreeHooksFor(role: WorkerRole, repos: string[]): TaskWorktreeHook[] {
    if (role !== "dev" && role !== "check-fixer" && role !== "ci-fixer") return []
    const hooks: TaskWorktreeHook[] = []
    for (const repo of repos) {
      const config = this.repoConfig(repo).worktree
      const workspace = this.progress.repos[repo]?.workspace
      if (config && workspace) hooks.push({ config, context: hookContextOf(this.deps, this.state, repo, workspace) })
    }
    return hooks
  }

  private brief(role: WorkerRole): Brief {
    const { id, title, description, acceptanceCriteria } = this.state.task
    // Only a review sees the review before it: the developer addresses the change request, not the history.
    const reviewing = role.startsWith("reviewer.") || role === "coordinator"
    const previous = reviewing ? this.s.lastReview : undefined
    const brief: Brief = {
      role,
      task: { id, title, description, acceptanceCriteria },
      turn: this.s.phase === "post-merge" ? this.s.fixTurns : this.s.turnNo,
      phase: this.s.phase,
      changeRequest: this.s.changeRequest,
      ...(previous ? { previousReview: previous } : {}),
      repos: this.developmentRepos().map((repo) => {
        const { path, branch } = this.workspace(repo)
        const reviewFrom = previous?.heads[repo]
        // Only a review reads the open alignment: the developer already has the conflict.
        const alignment = reviewing ? this.repo(repo).alignment : undefined
        const narrowed = alignment?.main ? { main: alignment.main, files: alignment.files } : undefined
        return {
          repo, path, branch, baseSha: this.diffBase(repo),
          ...(reviewFrom ? { reviewFrom } : {}),
          ...(narrowed ? { alignment: narrowed } : {}),
        }
      }),
    }
    // A review reads the checks already green on the content: it does not run them again.
    if (reviewing) brief.verified = this.verifiedChecks()
    // A review judges the proofs too: a MUST-FIX on a missing proof is read from the ledger, not a diff.
    if (reviewing) brief.proofs = this.proofsForReview()
    // A review reads what the latest development turn collected for its change request: always a list.
    if (reviewing) brief.evidence = [...(this.s.devEvidence ?? [])]
    // A dev turn answers only findings that carry a pull-request comment source: say when none exists.
    if (role === "dev" && !hasCommentSource(brief.changeRequest)) brief.reportNotes = [OMIT_ANSWERS_NOTE]
    if (this.multiLeg) {
      brief.leg = { number: this.at + 1, of: this.state.route.length, summary: this.leg.summary, release: this.leg.release }
      const upstream = this.upstream()
      if (upstream.length > 0) brief.upstream = upstream
    }
    return brief
  }

  /** What the earlier legs delivered: the commits on main and the artifacts to build against. */
  private upstream(): NonNullable<Brief["upstream"]> {
    return this.state.route.slice(0, this.at).flatMap((leg, index) => (this.state.legs[index]!.status !== "done" ? [] : leg.repos.map((repo) => {
      const progress = this.state.legs[index]!.repos[repo] ?? {}
      return { leg: index + 1, repo, ...(progress.pushedSha ? { sha: progress.pushedSha } : {}), artifacts: progress.publication?.artifacts ?? [] }
    })))
  }

  /** Before the merge the change is the whole branch; after it, only the fix on top of what was pushed. */
  private diffBase(repo: string): string {
    const pushed = this.progress.repos[repo]?.pushedSha
    return this.s.phase === "post-merge" && pushed ? pushed : this.workspace(repo).baseSha
  }

  /**
   * The model of an assignment. In manual mode, the model of the session, without a router.
   * Otherwise the drive mode is the ceiling: the router picks the lowest adequate layer up to it,
   * and a review never goes below the layer of the development it reviews. Then, after failed
   * turns, the layer escalates from there, still up to the drive mode. Every choice is told.
   */
  private async modelFor(role: WorkerRole, brief: Brief, name: string): Promise<ModelRef | "inherit"> {
    const modes = this.config.drive_mode
    const ladder = allowedLayers(modes)
    if (ladder.length === 0) return "inherit"
    const reviewing = role.startsWith("reviewer.") || role === "coordinator"
    const floor = reviewing && this.devLayer ? ladder.indexOf(this.devLayer) : 0
    const allowed = ladder.slice(Math.max(floor, 0))
    let layer = allowed.at(-1)!
    let reason = onlyLayerReason(floor, allowed, modes)
    let session: string | undefined
    const choice = await this.chooseModel(role, name, brief, allowed)
    if (choice) ({ layer, reason, session } = choice)
    const escalated = this.escalate(role, layer, ladder)
    if (escalated !== layer) reason = `${reason} — escalated from ${layer} after failed turns`
    if (role === "dev") this.devLayer = escalated
    const model = layerModel(modes, escalated)!
    this.emit({ type: "routed", role, name, layer: escalated, model, reason, ...(session ? { session } : {}) })
    return model
  }

  /** The router's pick when it can improve on the default; undefined keeps the default layer and reason. */
  private async chooseModel(role: WorkerRole, name: string, brief: Brief, allowed: DriveLayer[]): Promise<{ layer: DriveLayer; reason: string; session?: string } | undefined> {
    if (allowed.length <= 1) return undefined
    const decision = this.deps.router ? await this.route(role, name, brief, allowed) : undefined
    if (decision) return decision
    return { layer: allowed.at(-1)!, reason: this.deps.router ? `the router did not decide: the model of drive mode "${this.config.drive_mode.default}"` : `the model of drive mode "${this.config.drive_mode.default}"` }
  }

  /** The router's pick among `allowed`; undefined when it fails or picks outside them. */
  private async route(role: WorkerRole, name: string, brief: Brief, allowed: DriveLayer[]): Promise<{ layer: DriveLayer; reason: string; session?: string } | undefined> {
    const layers = allowed.map((layer) => ({ layer, model: layerModel(this.config.drive_mode, layer)! }))
    try {
      const decision = await this.deps.router!.route({ role, name, layers, brief, diffLines: await this.diffLines() })
      const picked = allowed.find((layer) => layer === decision.layer)
      if (!picked) {
        this.emit({ type: "warning", message: `the router picked "${decision.layer}" for ${role}, outside ${allowed.join(", ")}: ${allowed.at(-1)} is used` })
        return undefined
      }
      return { layer: picked, reason: decision.reason, ...(decision.session ? { session: decision.session } : {}) }
    } catch (error) {
      if (error instanceof WorkerPlacementError) throw error
      this.emit({ type: "warning", message: `the router could not classify ${role} (${error instanceof Error ? error.message : String(error)}): ${allowed.at(-1)} is used` })
      return undefined
    }
  }

  /** One layer of `ladder` up for every `after_failed_turns` failed turns of the role, never above the drive mode. */
  private escalate(role: WorkerRole, layer: DriveLayer, ladder: DriveLayer[]): DriveLayer {
    const { escalation } = this.config
    const failedTurns = failedTurnsOf(role, this.s)
    if (!escalation.enabled || failedTurns <= 0) return layer
    const target = ladder.indexOf(layer) + Math.floor(failedTurns / escalation.after_failed_turns)
    return ladder[Math.min(target, ladder.length - 1)]!
  }

  /** Lines added or removed so far, in the repositories of the turn: a fact for the router. */
  private async diffLines(): Promise<number> {
    const counts = await Promise.all(this.developmentRepos().map(async (repo) => {
      const diff = await this.deps.git.diff(this.workspace(repo), this.diffBase(repo))
      return diff.split("\n").filter((line) => /^[+-](?![+-]{2} )/.test(line)).length
    }))
    return counts.reduce((total, count) => total + count, 0)
  }

  private async transition(logical: LogicalState) {
    const state = this.config.tracker.states[logical]
    if (!state) return
    // With legs in parallel another leg may have stopped the run meanwhile: its state stays.
    if (this.state.status === "stopped" && logical !== "blocked") return
    await this.deps.tracker.transition(this.state.taskId, state)
    this.emit({ type: "transition", to: logical, state })
  }

  /** Writes a marker with the run's checkpoint, publishing the task branches first so another machine can resume. `why`: the reason, for the card. */
  private async comment(marker: Marker, body: string, why?: string) {
    if (this.config.tracker.comments === "none") return
    this.state.seq++
    const text = await this.publishCheckpoints(marker, body)
    const data = toCheckpoint(this.state, this.config) as unknown as Record<string, unknown>
    const header = trackerMarkerHeader(this.config.tracker["dev-rover-signature"], marker)
    const { url } = await this.deps.tracker.comment(this.state.taskId, marker, `${header}\n\n${text}`, data)
    this.emit({ type: "comment", marker, ...(url ? { url } : {}), ...(why ? { why } : {}) })
  }

  /** Publishes the task branches before a checkpoint, so another machine can resume; a hook may still refuse work in progress. */
  private async publishCheckpoints(marker: Marker, body: string): Promise<string> {
    if (this.s.phase !== "pre-merge") return body
    for (const [repo, progress] of Object.entries(this.progress.repos)) {
      if (!progress.workspace || progress.mergedSha || progress.prHeadSha || !this.workflow(repo).pushBranch) continue
      try {
        const sha = await this.deps.git.publish(progress.workspace, this.mainBranch(repo))
        this.emit({ type: "publish", repo, branch: progress.workspace.branch, sha, why: `with the ${marker} checkpoint, so another machine can resume` })
      } catch (error) {
        // Work in progress may not pass the hook yet: the checkpoint is written all the same,
        // and the branch is published at the merge, when the hook must pass.
        if (!(error instanceof HookRejected)) throw error
        body += `\n\n_The task branch${this.where(repo)} was not published with this checkpoint: the pre-push hook refused the work in progress._`
      }
    }
    return body
  }

  async stop(reason: string, mainRed = false, action?: string) {
    // With legs in parallel the first stop is the run's; the others only end their leg's loop.
    if (this.state.status === "stopped") return
    this.state.status = "stopped"
    this.state.stopReason = reason
    if (action) this.state.stopAction = action
    if (mainRed) this.state.mainRed = true
    this.emit({ type: "stopped", reason, mainRed, ...(action ? { action } : {}) })
    this.showBoard()
    try {
      await this.transition("blocked")
      const route = this.multiLeg ? `\n\n${this.board()}` : ""
      await this.comment("Stopped", `${reason}${route}\n\nResume with \`/dev-rover resume ${this.state.taskId}\`.`, "the run stopped")
    } catch (error) {
      this.emit({ type: "warning", message: `could not record the stop on the tracker: ${String(error)}` })
    }
  }

  private async cleanupLeg() {
    for (const [repo, progress] of Object.entries(this.progress.repos)) {
      if (!progress.workspace) continue
      const problem = await this.cleanupHookFailure(repo, progress.workspace)
      if (problem) {
        this.emit({ type: "warning", message: problem })
        continue
      }
      try {
        const cleanup = this.config.vcs.cleanup.filter((what) => what !== "remote-branch" || (this.workflow(repo).pushBranch && !progress.pullRequest))
        await this.deps.git.cleanup(progress.workspace, cleanup)
        if (cleanup.includes("worktree")) hooksOf(this.deps).forget(progress.workspace.path)
        if (cleanup.length > 0) this.emit({ type: "cleanup", repo, removed: cleanup.map((what) => describeCleanup(what, progress.workspace!)) })
      } catch (error) {
        this.emit({ type: "warning", message: `cleanup failed: ${String(error)}` })
      }
    }
  }

  /** The warning of a failing cleanup hook, or undefined when the hook succeeds or is not configured. */
  private async cleanupHookFailure(repo: string, workspace: Workspace): Promise<string | undefined> {
    const config = this.repoConfig(repo).worktree
    if (!config) return undefined
    const result = await hooksOf(this.deps).cleanup(config, hookContextOf(this.deps, this.state, repo, workspace), hookSignal(this.deps))
    if (result.ok) return undefined
    const label = repo === DEFAULT_REPO ? "the project" : repo
    return `cleanup hook failed for ${label}: ${formatWorktreeHookFailure("cleanup", result)}. The worktree ${workspace.path} was left in place.`
  }

  /** Waits for the CI of a commit, telling the card as soon as a pipeline run is found. */
  private waitForCi(repo: string, sha: string, branch: string, requireSha: boolean) {
    this.emit({ type: "ci-wait", repo, branch, sha })
    return this.deps.ci!.waitFor({
      repo, sha, branch, ...(requireSha ? { requireSha: true } : {}), ...this.pipelines(repo),
      onRun: (run) => this.emit({ type: "ci-run", repo, branch, run }),
    })
  }

  /**
   * Records the commits a push or a merged pull request brought to the target branch, for the
   * closing card. Reading them never stops the run: without them the card only lists less.
   */
  private async land(repo: string, sha: string, from?: string) {
    const progress = this.repo(repo)
    const branch = this.mainBranch(repo)
    try {
      const commits = await this.deps.git.log(this.workspace(repo), sha, from)
      const known = new Set((progress.landed ?? []).map((commit) => commit.sha))
      progress.landed = [...(progress.landed ?? []), ...commits.filter((commit) => !known.has(commit.sha))]
      this.emit({ type: "landed", repo, branch, commits })
    } catch (error) {
      if (this.deps.signal?.aborted) return
      this.emit({ type: "warning", message: `could not list the commits pushed to ${branch}${this.where(repo)}: ${error instanceof Error ? error.message : String(error)}` })
    }
  }

  private board(): string {
    return routeBoard(this.state, this.config.run.legs)
  }

  /** What the release logic asked to pass on, e.g. dependencies left on a snapshot. */
  private releaseNotes(): string {
    const notes = this.state.legs.flatMap((leg) => Object.entries(leg.repos).flatMap(([repo, progress]) => (progress.publication?.notes ? [`- ${repo}: ${progress.publication.notes}`] : [])))
    return notes.length > 0 ? `\n\nFrom the releases:\n${notes.join("\n")}` : ""
  }

  private emit(event: RunEvent) {
    this.deps.observe?.(event)
  }
}

/** Whether a finding points at a repository: "<repo>: …" in its location, or " in <repo>" in its title. */
function namesRepo(finding: Finding, repo: string): boolean {
  const escaped = repo.replace(/[.*+?^${}()|[\]\\]/g, String.raw`\$&`)
  return [finding.location ?? "", finding.title].some((text) => text.startsWith(`${repo}:`) || text.startsWith(`${repo}/`))
    || new RegExp(String.raw`\bin ${escaped}\b`).test(finding.title)
}

/** Two conflict file sets name the same files, in any order. */
function sameFileSet(a: string[], b: string[]): boolean {
  return a.length === b.length && a.every((file) => b.includes(file))
}

/** Whether two check lists declare the same checks, normalized for commands and defaulted fields. */
function sameChecks(left: readonly CheckConfig[], right: readonly CheckConfig[]): boolean {
  const canonical = (check: CheckConfig) => JSON.stringify({
    id: check.id,
    run: normalizeCommand(check.run),
    targeted: check.targeted ?? null,
    when: check.when ?? null,
    blocking: check.blocking ?? true,
    timeout: check.timeout ?? null,
  })
  return left.length === right.length && left.every((check, index) => canonical(check) === canonical(right[index]!))
}

function selectActionable(findings: Finding[], gate: DevRoverConfig["run"]["review_gate"]): Finding[] {
  if (gate === "none") return []
  if (gate === "all") return findings
  return findings.filter((finding) => finding.severity === "MUST-FIX")
}

function blockingFailures(results: CheckResult[]): CheckResult[] {
  return results.filter((result) => !result.ok && result.blocking)
}

function describeCheck(result: CheckResult): string {
  const duration = result.durationMs !== undefined ? ` — ${formatDuration(result.durationMs)}` : ""
  if (result.timedOut) return `${result.id} timed out after ${formatDuration(result.timeoutMs ?? result.durationMs ?? 0)}`
  return result.tail ? `${result.id} (${result.tail.split("\n").at(-1)})${duration}` : `${result.id}${duration}`
}

function describeTimedOutCheck(result: CheckResult, where: string): string {
  const log = result.logPath ? ` (full log: ${result.logPath})` : ""
  return `${result.id}${where} timed out after ${formatDuration(result.timeoutMs ?? result.durationMs ?? 0)}${log}`
}

/** A turn as the human reads it, on the card and in the title of its session. */
function turnName(role: WorkerRole, turn: number): string {
  return role === "ci-fixer" ? `ci-fixer fix turn ${turn}` : `${role} turn #${turn}`
}

/** Turns already used by the role that escalates: a review and a coordinator have none. */
function failedTurnsOf(role: WorkerRole, run: LegRun): number {
  if (role === "dev") return run.devTurn - 1
  if (role === "ci-fixer") return run.fixTurns - 1
  return 0
}

function onlyLayerReason(floor: number, allowed: DriveLayer[], modes: DevRoverConfig["drive_mode"]): string {
  if (floor > 0 && allowed.length === 1) return "a review never goes below the model of the development it reviews"
  return `the only model drive mode "${modes.default}" allows`
}

/** Why development goes again, in a few words: what the findings are and who raised them. */
function reworkWhy(findings: Finding[]): string {
  const reasons: string[] = []
  const counted = new Map<string, number>()
  for (const finding of findings) {
    if (finding.source === "ci" || finding.source === "merge" || finding.source === "plan-amendment") {
      reasons.push(finding.title)
      continue
    }
    const who = finding.source === "integrity-guard" ? "the integrity guard" : "the review"
    const key = `${finding.severity === "MUST-FIX" ? "MUST-FIX" : "notes"} from ${who}`
    counted.set(key, (counted.get(key) ?? 0) + 1)
  }
  for (const [key, count] of counted) reasons.push(`${count} ${key}`)
  return reasons.join("; ") || "changes requested"
}

function describeCleanup(what: string, workspace: Workspace): string {
  if (what === "worktree") return `worktree ${workspace.path}`
  if (what === "local-branch") return `local branch ${workspace.branch}`
  if (what === "remote-branch") return `remote branch ${workspace.branch}`
  return what
}

function reviewReport(
  verdict: ReviewReport,
  findings: Finding[],
  integrity: Finding[],
  actionable: Finding[],
  demoted: Finding[] = [],
  drops: DroppedFinding[] = [],
  followUps: Finding[] = [],
): string {
  // The follow-ups get their own section: they are main's content, not the change under review.
  const all = [...findings, ...integrity].filter((finding) => !finding.fromMain)
  const lines = [`Verdict: ${actionable.length === 0 ? "GO" : "changes requested"}`, "", verdict.summary]
  const restored = findings.filter((finding) => finding.severity === "MUST-FIX" && !finding.fromMain).length
  const answered = verdict.findings.filter((finding) => finding.severity === "MUST-FIX").length
  if (restored > answered) {
    lines.push("", "A reviewer's MUST-FIX stands: the coordinator may merge it, or drop it in `dropped` with a reason.")
  }
  if (drops.length > 0) {
    lines.push("", "Dropped by the coordinator, with the reason:", ...drops.map((drop) => `- ${drop.role}: ${drop.title} — ${drop.reason}`))
  }
  if (demoted.length > 0) {
    lines.push("", "A re-opened note stays a note: no changed line of its file since the review that accepted it covers its line.", ...demoted.map((f) => `- ${describeFinding(f)}`))
  }
  if (all.length > 0) lines.push("", ...all.map((f) => `- ${describeFinding(f)}`))
  if (followUps.length > 0) {
    lines.push("", "From main, not this work item's change: a follow-up for a human, never blocking.", ...followUps.map((f) => `- ${describeFinding(f)}`))
  }
  return lines.join("\n")
}

/** The independent reviewers' own verdicts, one line each: the record a resume reads before the coordinator. */
function reviewersReport(reviews: Array<{ role: WorkerRole; report: ReviewReport }>): string {
  return reviews.map(({ role, report }) => (report.status === "DONE"
    ? `- ${role}: ${describeTally(tallyOf(report.findings, report.verdict))}`
    : `- ${role}: BLOCKED — ${report.blocker ?? report.summary}`)).join("\n")
}

/** "<repo> " before a target branch: the project itself needs no prefix. */
function repoLabel(repo: string): string {
  return repo === DEFAULT_REPO ? "" : repo + " "
}

function branchName(template: string, task: Task): string {
  const slug = trimTrailingDashes(trimDashes(slugText(task.title)).slice(0, 40))
  return template.replaceAll("{id}", task.id).replaceAll("{slug}", slug)
}

function slugText(title: string): string {
  return title.toLowerCase().normalize("NFKD").replace(/[^a-z0-9]+/g, "-")
}

function trimDashes(text: string): string {
  let start = 0
  let end = text.length
  while (start < end && text[start] === "-") start++
  while (end > start && text[end - 1] === "-") end--
  return text.slice(start, end)
}

function trimTrailingDashes(text: string): string {
  let end = text.length
  while (end > 0 && text[end - 1] === "-") end--
  return text.slice(0, end)
}
