import { resolveModel, type DevRoverConfig, type Drive, type HumanReviewPoint, type LogicalState, type ModelRef } from "../config/index.ts"
import { routeOf, templateFor, type Templates } from "../template/index.ts"
import { routeBoard } from "./board.ts"
import { fromCheckpoint, latestCheckpoint, runStatus, toCheckpoint } from "./checkpoint.ts"
import { integrityFindings } from "./integrity.ts"
import { MalformedReportError, parseReviewReport, parseWorkReport } from "./reports.ts"
import { bindSession, checkSession } from "./sessions.ts"
import {
  DEFAULT_REPO,
  type Brief, type CheckResult, type ChecksPort, type CiPort, type Finding, type GatePort, type GitPort, type Leg,
  type LegProgress, type Marker, type MarkerComment, type ReleasePort, type RepoProgress, type ReviewReport,
  type RunEvent, type RunState, type StorePort, type Task, type TrackerPort, type WorkReport, type WorkerPort,
  type WorkerRole, type Workspace,
} from "./types.ts"
import { isContainer, lastIndexOf, stateName, stateNames } from "./work-items.ts"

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
  /** Absent when no CI is configured: the loop ends after the push. */
  ci?: CiPort
  /** The work item templates say which section holds the route. Without them every work item is one leg. */
  templates?: Templates
  /** Effective configuration of a repository of the route, with its repo.jsonc. Defaults to `config`. */
  repoConfig?: (repo: string) => DevRoverConfig
  /** Publishes the legs marked [release]. Required only when a route has one. */
  release?: ReleasePort
  /** Aborted by `/dev-rover stop`: the run stops cleanly at the next step, leaving everything in place. */
  signal?: AbortSignal
  observe?: (event: RunEvent) => void
}

export class RunLockedError extends Error {
  constructor(taskId: string, status: RunState["status"], where: "local" | "tracker" = "local") {
    super(status === "stopped"
      ? `a run on ${taskId} is stopped: use /dev-rover resume ${taskId}`
      : where === "local"
        ? `a run on ${taskId} is already active`
        : `the tracker shows an active run on ${taskId}, perhaps on another machine: if it crashed, use /dev-rover resume ${taskId}`)
    this.name = "RunLockedError"
  }
}

/** Check-fixer attempts before giving up on red checks. */
const MAX_CHECK_FIXES = 2
/** Merge attempts when main keeps moving between merge and push. */
const MAX_MERGE_ATTEMPTS = 3
const ESCALATION_LADDER: Drive[] = ["eco", "cruise", "expedition"]
const STOPPED_BY_HUMAN = "stopped with /dev-rover stop"

export async function startRun(deps: EngineDeps, taskId: string): Promise<RunState> {
  await checkSession(deps.store, deps.sessionId, "run")
  const existing = await deps.store.load(taskId)
  if (existing && existing.status !== "done") throw new RunLockedError(taskId, existing.status)
  const markers = await deps.tracker.markers(taskId)
  const onTracker = runStatus(markers)
  if (onTracker === "active" || onTracker === "stopped") throw new RunLockedError(taskId, onTracker, "tracker")

  const task = await deps.tracker.fetch(taskId)
  const route = readRoute(deps, task)
  const state: RunState = {
    taskId, task, status: "active", step: "setup", phase: "pre-merge",
    devTurn: 1, fixTurns: 0, mergeAttempts: 0, seq: 0,
    route: route.legs, leg: 0, legs: route.legs.map((_, index) => newLeg(index === 0 ? "active" : "pending")),
    releaseParams: releaseParams(deps, route.legs),
    changeRequest: [], integrity: [],
  }
  const refusal = entryProblem(task, deps.config, markers)
    ?? route.problem
    ?? routeProblem(task, route.legs, deps)
    ?? (await blockerProblem(task, deps))
    ?? (await releaseCheckProblem(state, deps))
  if (refusal) return { ...state, status: "stopped", stopReason: refusal }
  await bindSession(deps.store, deps.sessionId, "run")
  await deps.store.save(state)
  return new Run(deps, state).drive()
}

/**
 * Resumes from the tracker's latest checkpoint, so it works from any machine. The local copy is used
 * instead only while it is the same run at the same checkpoint: it then knows the steps done since.
 */
export async function resumeRun(deps: EngineDeps, taskId: string): Promise<RunState> {
  await checkSession(deps.store, deps.sessionId, "run")
  const markers = await deps.tracker.markers(taskId)
  const latest = latestCheckpoint(markers)
  const local = await deps.store.load(taskId)
  if (!local && !latest) throw new Error(`no run to resume for ${taskId}`)
  const config = latest ? { ...deps.config, policy: latest.checkpoint.policy } : deps.config
  // The work item may have been re-planned while the run was stopped.
  const task = await deps.tracker.fetch(taskId)

  let state: RunState
  if (local && (!latest || latest.checkpoint.seq === local.seq)) {
    state = { ...local, task }
    deps.observe?.({ type: "resumed", from: "local", step: state.step })
  } else {
    state = fromCheckpoint(latest!.checkpoint, task)
    if (state.status !== "done") await restoreWorkspaces({ ...deps, config }, state)
    deps.observe?.({ type: "resumed", from: "tracker", step: state.step })
  }
  if (state.status === "done") return state

  await bindSession(deps.store, deps.sessionId, "run")
  state.status = "active"
  delete state.stopReason
  delete state.mainRed
  const run = new Run({ ...deps, config }, state)
  run.showBoard()
  const amendment = amendmentSince(markers, latest?.index ?? -1)
  if (amendment) await run.amend(amendment)
  await deps.store.save(state)
  return run.drive()
}

/** A "Plan amendment" newer than the checkpoint the run resumes from: the requirement changed meanwhile. */
function amendmentSince(markers: MarkerComment[], checkpointIndex: number): MarkerComment | undefined {
  const index = lastIndexOf(markers, "Plan amendment")
  return index > checkpointIndex ? markers[index] : undefined
}

function entryProblem(task: Task, config: DevRoverConfig, markers: MarkerComment[]): string | undefined {
  if (isContainer(config, task.type)) {
    return `${task.id} is a ${task.type}: it holds other work items and is never developed. Run one of its work items`
  }
  const allowed = stateNames(config, config.tracker.entry_states)
  if (!allowed.includes(task.status)) {
    return `${task.id} is in "${task.status}"; dev-rover starts only from: ${allowed.join(", ")}`
  }
  // A run starts only on a work item that went through the plan: its "Planned" comment is the evidence.
  if (lastIndexOf(markers, "Planned") === -1) {
    return `${task.id} has not been planned: run /dev-rover plan ${task.id} in a separate session first`
  }
  if (config.tracker.require_acceptance_criteria && task.acceptanceCriteria.length === 0) {
    return `${task.id} has no acceptance criteria: refine it with /dev-rover plan ${task.id}`
  }
  return undefined
}

async function blockerProblem(task: Task, deps: EngineDeps): Promise<string | undefined> {
  const done = stateName(deps.config, "done")
  const blockers = await Promise.all((task.blockedBy ?? []).map((id) => deps.tracker.fetch(id)))
  const open = blockers.filter((blocker) => blocker.status !== done)
  if (open.length === 0) return undefined
  return `${task.id} is blocked by work not done yet: ${open.map((b) => `${b.id} (${b.status})`).join(", ")}`
}

// ── route ─────────────────────────────────────────────────────────────────

/** The legs written in the work item; without a route section, one leg on the repository the run resolves. */
function readRoute(deps: EngineDeps, task: Task): { legs: Leg[]; problem?: string } {
  const written = deps.templates ? routeOf(templateFor(deps.templates, task.type), task.description) : undefined
  if (!written) return { legs: [{ repos: [DEFAULT_REPO], release: false, summary: task.title }] }
  if (written.problems.length > 0) {
    return { legs: written.legs, problem: `the route of ${task.id} is not valid: ${written.problems.join("; ")}. Fix it with /dev-rover plan ${task.id}` }
  }
  return { legs: written.legs }
}

function routeProblem(task: Task, legs: Leg[], deps: EngineDeps): string | undefined {
  const named = legs.flatMap((leg) => leg.repos).filter((repo) => repo !== DEFAULT_REPO)
  if (named.length === 0) return undefined
  const catalog = deps.config.repos?.catalog ?? {}
  const unknown = named.filter((repo) => !Object.hasOwn(catalog, repo))
  if (unknown.length > 0) {
    return `the route of ${task.id} names repositories that are not in repos.catalog: ${unknown.join(", ")}. Fix the route with /dev-rover plan ${task.id}, or add them to the catalog`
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

/** Frozen at the start, like the policy: resume takes no flags. */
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
      const problem = await check({ taskId: state.taskId, repo, leg: index + 1, mainBranch: mainBranchOf(deps, repo), params: state.releaseParams[repo] ?? {} })
      if (problem) problems.push(`${repo}: ${problem}`)
    }
  }
  return problems.length > 0 ? `the release logic refuses the route of ${state.taskId}: ${problems.join("; ")}` : undefined
}

async function restoreWorkspaces(deps: EngineDeps, state: RunState) {
  for (const [repo, progress] of Object.entries(state.legs[state.leg]?.repos ?? {})) {
    if (progress.workspace) progress.workspace = await deps.git.restoreWorkspace(progress.workspace, mainBranchOf(deps, repo))
  }
}

function configFor(deps: EngineDeps, repo: string): DevRoverConfig {
  return (repo !== DEFAULT_REPO ? deps.repoConfig?.(repo) : undefined) ?? deps.config
}

function mainBranchOf(deps: EngineDeps, repo: string): string {
  return configFor(deps, repo).vcs.main_branch ?? "main"
}

function newLeg(status: LegProgress["status"]): LegProgress {
  return { status, repos: {} }
}

function sameRepos(a: Leg, b: Leg | undefined): boolean {
  return b !== undefined && a.repos.length === b.repos.length && a.repos.every((repo) => b.repos.includes(repo))
}

class Run {
  private mergeApproved = false
  private deps: EngineDeps
  private state: RunState

  constructor(deps: EngineDeps, state: RunState) {
    this.deps = deps
    this.state = state
  }

  async drive(): Promise<RunState> {
    while (this.state.status === "active") {
      if (this.deps.signal?.aborted) {
        await this.stop(STOPPED_BY_HUMAN)
        break
      }
      const turn = this.state.phase === "post-merge" ? this.state.fixTurns : this.state.devTurn
      this.emit({ type: "step", step: this.state.step, turn, phase: this.state.phase, leg: this.state.leg + 1 })
      await this[this.state.step]()
      await this.deps.store.save(this.state)
    }
    return this.state
  }

  /**
   * The plan changed while the run was stopped. Before the merge of the current leg, the next
   * development turn addresses the amendment; it does not count as a rework turn, because the
   * requirement changed, not the quality of the code. After the merge it is new work. The legs not
   * started yet follow the amended route; the legs done or under way keep their repositories.
   */
  async amend(amendment: MarkerComment) {
    if (Object.values(this.progress.repos).some((repo) => repo.pushedSha)) {
      return this.stop(`the plan of ${this.state.taskId} changed after the merge: plan the change as a new work item`)
    }
    const fresh = readRoute(this.deps, this.state.task)
    if (fresh.problem) return this.stop(fresh.problem)
    const changed = this.state.route.slice(0, this.state.leg + 1).findIndex((leg, index) => !sameRepos(leg, fresh.legs[index]))
    if (changed !== -1) {
      return this.stop(`the plan amendment changes the repositories of leg ${changed + 1}, which is done or under way: plan the change as a new work item`)
    }
    const problem = routeProblem(this.state.task, fresh.legs, this.deps)
    if (problem) return this.stop(problem)
    this.state.route = fresh.legs
    this.state.legs = fresh.legs.map((_, index) => (index <= this.state.leg ? this.state.legs[index]! : newLeg("pending")))
    this.state.releaseParams = { ...releaseParams(this.deps, fresh.legs), ...this.state.releaseParams }

    this.state.phase = "pre-merge"
    this.state.changeRequest = [{
      severity: "MUST-FIX",
      title: "the plan changed: address the plan amendment",
      detail: amendment.body,
      source: "plan-amendment",
    }]
    this.state.step = "dev"
    for (const repo of Object.values(this.progress.repos)) delete repo.mergedSha
    await this.transition("in_progress")
  }

  showBoard() {
    if (this.multiLeg) this.emit({ type: "board", text: this.board() })
  }

  private get config() {
    return this.deps.config
  }

  private get leg(): Leg {
    return this.state.route[this.state.leg]!
  }

  private get progress(): LegProgress {
    return this.state.legs[this.state.leg]!
  }

  private get multiLeg(): boolean {
    return this.state.route.length > 1
  }

  private get lastLeg(): boolean {
    return this.state.leg === this.state.route.length - 1
  }

  private repo(repo: string): RepoProgress {
    return (this.progress.repos[repo] ??= {})
  }

  private workspace(repo: string): Workspace {
    const workspace = this.progress.repos[repo]?.workspace
    if (!workspace) throw new Error(`the run has no workspace for ${repo}`)
    return workspace
  }

  private repoConfig(repo: string): DevRoverConfig {
    return configFor(this.deps, repo)
  }

  private mainBranch(repo: string): string {
    return mainBranchOf(this.deps, repo)
  }

  /** The repositories of the leg not yet green on main: all of them before the merge, the red ones after. */
  private activeRepos(): string[] {
    return this.leg.repos.filter((repo) => !this.progress.repos[repo]?.green)
  }

  /** " in <repo>" when the work item names its repositories. */
  private where(repo: string): string {
    return repo === DEFAULT_REPO ? "" : ` in ${repo}`
  }

  // ── steps ────────────────────────────────────────────────────────────────
  // Every marker carries the run's checkpoint: the state is updated before the marker is written,
  // so a resume from it never repeats the step that wrote it.

  private async setup() {
    for (const repo of this.leg.repos) {
      const progress = this.repo(repo)
      progress.workspace ??= await this.deps.git.createWorkspace({
        taskId: this.state.taskId,
        repo,
        branch: branchName(this.config.vcs.branch, this.state.task),
        mainBranch: this.mainBranch(repo),
      })
    }
    this.progress.status = "active"
    this.state.step = "dev"
    await this.transition("in_progress")
    this.emit({ type: "leg", leg: this.state.leg + 1, status: "started" })
    const { id, title } = this.state.task
    if (!this.multiLeg) {
      await this.comment("Started", `dev-rover started on ${id}: ${title}`)
    } else {
      const route = this.state.leg === 0 ? `\n\n${this.board()}` : ""
      await this.comment("Started", `dev-rover started leg ${this.state.leg + 1} of ${this.state.route.length} of ${id}: ${this.leg.summary}${route}`)
    }
    this.showBoard()
  }

  private async dev() {
    const role: WorkerRole = this.state.phase === "post-merge" ? "ci-fixer" : "dev"
    const report = await this.work(role, this.brief(role))
    if (!report) return
    if (report.status === "BLOCKED") return this.stop(`${role} is blocked: ${report.blocker ?? report.summary}`)
    this.state.changeRequest = []
    this.mergeApproved = false
    this.state.step = "checks"
  }

  private async checks() {
    for (const repo of this.activeRepos()) {
      const green = await this.runChecks(repo, this.repoConfig(repo).checks.filter((check) => check.when !== "before-merge"))
      if (!green) return
    }
    const integrity: Finding[] = []
    for (const repo of this.activeRepos()) {
      const found = integrityFindings(await this.deps.git.diff(this.workspace(repo), this.diffBase(repo)))
      integrity.push(...found.map((f) => (repo === DEFAULT_REPO ? f : { ...f, location: `${repo}: ${f.location}` })))
    }
    this.state.integrity = integrity
    this.state.step = "review"
  }

  private async review() {
    await this.transition("in_review")
    const roles = this.config.policy.reviewers.map((kind) => `reviewer.${kind}` as WorkerRole)
    const reports = await Promise.all(roles.map((role) => this.work(role, this.brief(role), "review")))
    if (this.state.status !== "active") return
    const reviews = roles.map((role, index) => ({ role, report: reports[index] as ReviewReport }))
    const verdict = (await this.work("coordinator", { ...this.brief("coordinator"), reviews }, "review")) as ReviewReport | undefined
    if (!verdict) return
    const blocked = [...reviews.map((r) => r.report), verdict].find((report) => report.status === "BLOCKED")
    if (blocked) return this.stop(`review is blocked: ${blocked.blocker ?? blocked.summary}`)

    const actionable = [...selectActionable(verdict.findings, this.config.policy.review_gate), ...this.state.integrity]
    const report = reviewReport(verdict, this.state.integrity, actionable)
    if (actionable.length === 0) {
      this.state.step = "merge"
      await this.comment("Review report", report)
      return
    }
    await this.requestRework(actionable, "the review still requires changes", () => this.comment("Review report", report))
  }

  private async merge() {
    const repos = this.activeRepos().filter((repo) => !this.repo(repo).mergedSha)
    for (const repo of repos) {
      const extra = this.repoConfig(repo).checks.filter((check) => check.when === "before-merge")
      if (extra.length > 0 && !(await this.runChecks(repo, extra))) return
    }
    if (this.gatePoint() === "before-merge" && !this.mergeApproved) {
      if (!(await this.ask("merge"))) return
    }
    for (const repo of repos) {
      const main = this.mainBranch(repo)
      const result = await this.deps.git.merge(this.workspace(repo), main)
      this.emit({ type: "merge", repo, result })
      if (result.kind === "conflict") {
        const conflict: Finding = {
          severity: "MUST-FIX",
          title: `merge conflict with ${main}${this.where(repo)}`,
          detail: `Bring the branch up to date with ${main} and resolve the conflicts in: ${result.files.join(", ")}`,
          source: "merge",
        }
        return this.requestRework([conflict], "merge conflicts remain")
      }
      if (result.kind === "merge-commit") {
        const results = await this.deps.checks.run(this.workspace(repo), this.repoConfig(repo).checks)
        this.emit({ type: "checks", repo, results })
        const failing = blockingFailures(results)
        if (failing.length > 0) return this.stop(`checks fail on the merge with ${main}${this.where(repo)}: ${failing.map((r) => r.id).join(", ")}`)
      }
      this.repo(repo).mergedSha = result.sha
    }
    this.state.step = "push"
  }

  private async push() {
    if (this.gatePoint() === "before-push" && !(await this.ask("push"))) return
    const repos = this.activeRepos().filter((repo) => {
      const progress = this.repo(repo)
      return progress.mergedSha !== undefined && progress.mergedSha !== progress.pushedSha
    })
    for (const repo of repos) {
      const progress = this.repo(repo)
      const sha = progress.mergedSha!
      const main = this.mainBranch(repo)
      const result = await this.deps.git.push(this.workspace(repo), sha, main)
      this.emit({ type: "push", repo, sha, ok: result.ok })
      if (!result.ok) {
        if (result.reason === "rejected") return this.stop(`push to ${main}${this.where(repo)} rejected: ${result.detail}`)
        this.state.mergeAttempts++
        if (this.state.mergeAttempts >= MAX_MERGE_ATTEMPTS) {
          return this.stop(`${main}${this.where(repo)} kept moving: ${MAX_MERGE_ATTEMPTS} merge attempts failed to push`)
        }
        delete progress.mergedSha
        this.state.step = "merge"
        return
      }
      progress.pushedSha = sha
    }
    this.state.mergeAttempts = 0
    const ci = this.deps.ci !== undefined && this.config.ci.adapter !== "none"
    if (!ci) for (const repo of repos) this.repo(repo).green = true
    this.state.step = ci ? "ci" : this.afterGreen()
    const pushed = repos.map((repo) => `${repo === DEFAULT_REPO ? "" : `${repo} `}into ${this.mainBranch(repo)} as ${this.repo(repo).pushedSha}`).join("; ")
    if (this.state.phase === "post-merge") await this.comment("Post-merge fix", `Fix for the red CI pushed: ${pushed}`)
    else await this.comment("Merged", `${this.state.task.id}${this.multiLeg ? `, leg ${this.state.leg + 1},` : ""} merged ${pushed}`)
  }

  private async ci() {
    for (const repo of this.activeRepos()) {
      const progress = this.repo(repo)
      const sha = progress.pushedSha!
      const main = this.mainBranch(repo)
      const result = await this.deps.ci!.waitFor({ repo, sha, branch: main })
      this.emit({ type: "ci", repo, result })
      if (result.result === "success") {
        progress.green = true
        continue
      }
      const where = result.url ? ` (${result.url})` : ""
      if (result.result !== "failure") return this.stop(`CI gave no result for ${sha}${this.where(repo)}: ${result.result}${where}`)

      const policy = this.config.policy.ci
      if (policy.on_red_main !== "fix-forward" || this.state.fixTurns >= policy.max_fix_turns) {
        const why = policy.on_red_main === "fix-forward" ? `${this.state.fixTurns} fix turn(s) used` : `on_red_main is ${policy.on_red_main}`
        return this.stop(`main is red: CI failed on ${sha}${this.where(repo)}${where}; ${why}`, true)
      }
      this.state.fixTurns++
      this.state.phase = "post-merge"
      this.state.changeRequest = [{
        severity: "MUST-FIX",
        title: `CI is red on ${main}${this.where(repo)}`,
        source: "ci",
        ...(result.logTail ? { detail: result.logTail } : {}),
        ...(result.url ? { location: result.url } : {}),
      }]
      delete progress.mergedSha
      await this.transition("in_progress")
      this.state.step = "dev"
      return
    }
    this.state.step = this.afterGreen()
  }

  /**
   * Publishes the leg's repositories for the legs after it, through the release logic configured
   * for each one. A failed publication is never retried automatically: tags and versions are
   * usually immutable, and only a human can tell what happened.
   */
  private async release() {
    const port = this.deps.release
    if (!port) return this.stop(`leg ${this.state.leg + 1} must be published, but no release adapter is available`)
    for (const repo of this.leg.repos) {
      const progress = this.repo(repo)
      if (progress.publication?.status === "published") continue
      const published = await port.publish({
        taskId: this.state.taskId,
        repo,
        leg: this.state.leg + 1,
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
    this.state.step = this.lastLeg ? "close" : "arrive"
  }

  /** The leg is on main, green and published: on to the next one. */
  private async arrive() {
    const finished = this.state.leg
    this.progress.status = "done"
    await this.cleanupLeg()
    this.emit({ type: "leg", leg: finished + 1, status: "done" })
    this.state.leg++
    this.progress.status = "active"
    this.state.phase = "pre-merge"
    this.state.devTurn = 1
    this.state.fixTurns = 0
    this.state.mergeAttempts = 0
    this.state.changeRequest = []
    this.state.integrity = []
    this.state.step = "setup"
    await this.comment("Leg done", `Leg ${finished + 1} of ${this.state.route.length} of ${this.state.task.id} is on main.\n\n${this.board()}`)
  }

  private async close() {
    this.state.status = "done"
    this.progress.status = "done"
    await this.transition("done")
    const { id } = this.state.task
    if (!this.multiLeg) {
      const pushed = this.leg.repos.map((repo) => `${repo === DEFAULT_REPO ? "" : `${repo} `}into ${this.mainBranch(repo)} as ${this.repo(repo).pushedSha}`).join("; ")
      await this.comment("Closed", `${id} merged ${pushed}${this.releaseNotes()}`)
    } else {
      await this.comment("Closed", `Every leg of ${id} is on main.\n\n${this.board()}${this.releaseNotes()}`)
    }
    await this.cleanupLeg()
    this.showBoard()
    this.emit({ type: "done" })
  }

  // ── helpers ──────────────────────────────────────────────────────────────

  /** After the CI: publish, move on to the next leg, or close. */
  private afterGreen(): RunState["step"] {
    if (this.leg.release) return "release"
    return this.lastLeg ? "close" : "arrive"
  }

  /**
   * Where the human gate of the current leg sits. On a route of several legs, `halt` asks at every
   * leg (at before-merge even with human_review_point never: the stop was asked for explicitly);
   * `nonstop` asks at the first leg only, and that yes covers the route.
   */
  private gatePoint(): HumanReviewPoint {
    const point = this.config.policy.human_review_point
    if (!this.multiLeg) return point
    if (this.config.policy.legs === "nonstop") return this.state.leg === 0 ? point : "never"
    return point === "never" ? "before-merge" : point
  }

  /** Runs the checks of a repository, letting the check-fixer repair blocking failures a bounded number of times. */
  private async runChecks(repo: string, checks: DevRoverConfig["checks"]): Promise<boolean> {
    for (let attempt = 0; ; attempt++) {
      const results = await this.deps.checks.run(this.workspace(repo), checks)
      this.emit({ type: "checks", repo, results })
      const failing = blockingFailures(results).map((result) => (repo === DEFAULT_REPO ? result : { ...result, repo }))
      if (failing.length === 0) return true
      if (attempt === MAX_CHECK_FIXES) {
        await this.stop(`checks still failing${this.where(repo)} after ${MAX_CHECK_FIXES} fix attempts: ${failing.map(describeCheck).join("; ")}`)
        return false
      }
      const report = await this.work("check-fixer", { ...this.brief("check-fixer"), failingChecks: failing })
      if (!report) return false
      if (report.status === "BLOCKED") {
        await this.stop(`check-fixer is blocked: ${report.blocker ?? report.summary}`)
        return false
      }
    }
  }

  /** `before` records what led to the rework (e.g. the review report), once the outcome is known. */
  private async requestRework(findings: Finding[], reason: string, before?: () => Promise<void>) {
    if (this.state.phase === "pre-merge") {
      if (this.state.devTurn >= this.config.policy.max_dev_turns) {
        await before?.()
        return this.stop(`${reason} after ${this.state.devTurn} development turns`)
      }
      this.state.devTurn++
    } else {
      if (this.state.fixTurns >= this.config.policy.ci.max_fix_turns) {
        await before?.()
        return this.stop(`main is red: ${reason} after ${this.state.fixTurns} fix turn(s)`, true)
      }
      this.state.fixTurns++
    }
    // A merge done locally but not pushed is redone after the rework.
    for (const repo of this.activeRepos()) {
      const progress = this.repo(repo)
      if (progress.mergedSha !== undefined && progress.mergedSha !== progress.pushedSha) delete progress.mergedSha
    }
    this.state.changeRequest = findings
    this.state.step = "dev"
    await before?.()
    await this.comment("Change request", findings.map((f, i) => `${i + 1}. ${describeFinding(f)}`).join("\n"))
    await this.transition("in_progress")
  }

  private async ask(action: "merge" | "push"): Promise<boolean> {
    const { id } = this.state.task
    const what = this.activeRepos().map((repo) => `${this.workspace(repo).branch} into ${this.mainBranch(repo)}${this.where(repo)}`).join("; ")
    const lines = [this.multiLeg ? `${id}, leg ${this.state.leg + 1} of ${this.state.route.length}: ${action} ${what}` : `${id}: ${action} ${what}`]
    if (this.multiLeg && this.config.policy.legs === "nonstop") lines.push("", "legs: nonstop — this yes also covers the merge of the next legs, which will not stop for a review.")
    const preview = this.deps.release?.preview?.bind(this.deps.release)
    if (this.leg.release && preview && this.state.phase === "pre-merge") {
      for (const repo of this.leg.repos) {
        const text = await preview({
          taskId: this.state.taskId, repo, leg: this.state.leg + 1, workspace: this.workspace(repo),
          mainBranch: this.mainBranch(repo), params: this.state.releaseParams[repo] ?? {},
        })
        if (text.trim()) lines.push("", `Release of ${repo} after the merge:`, text)
      }
    }
    if (this.multiLeg) lines.push("", this.board())
    const summary = lines.join("\n")
    await this.comment("Merge ready", summary)
    this.showBoard()
    const approved = await this.deps.gate.approve({ action, taskId: this.state.taskId, summary })
    this.emit({ type: "gate", action, approved })
    if (!approved) await this.stop(this.deps.signal?.aborted ? STOPPED_BY_HUMAN : `${action} not approved by the human`)
    else this.mergeApproved = true
    return approved
  }

  private async work(role: WorkerRole, brief: Brief, kind: "work" | "review" = "work"): Promise<WorkReport | undefined> {
    const model = this.modelFor(role)
    const workspaces = this.activeRepos().map((repo) => this.workspace(repo))
    const raw = await this.deps.worker.run({ role, model, workspaces, brief })
    if (this.deps.signal?.aborted) {
      await this.stop(STOPPED_BY_HUMAN)
      return undefined
    }
    try {
      const report = kind === "review" ? parseReviewReport(raw) : parseWorkReport(raw)
      this.emit({ type: "worker", role, model, status: report.status })
      return report
    } catch (error) {
      if (!(error instanceof MalformedReportError)) throw error
      this.emit({ type: "worker", role, model, status: "MALFORMED" })
      await this.stop(`malformed report from ${role}: ${error.message}`)
      return undefined
    }
  }

  private brief(role: WorkerRole): Brief {
    const { id, title, description, acceptanceCriteria } = this.state.task
    const brief: Brief = {
      role,
      task: { id, title, description, acceptanceCriteria },
      turn: this.state.phase === "post-merge" ? this.state.fixTurns : this.state.devTurn,
      phase: this.state.phase,
      changeRequest: this.state.changeRequest,
      repos: this.activeRepos().map((repo) => {
        const { path, branch } = this.workspace(repo)
        return { repo, path, branch, baseSha: this.diffBase(repo) }
      }),
    }
    if (this.multiLeg) {
      brief.leg = { number: this.state.leg + 1, of: this.state.route.length, summary: this.leg.summary, release: this.leg.release }
      const upstream = this.state.route.slice(0, this.state.leg).flatMap((leg, index) => leg.repos.map((repo) => {
        const progress = this.state.legs[index]!.repos[repo] ?? {}
        return { leg: index + 1, repo, ...(progress.pushedSha ? { sha: progress.pushedSha } : {}), artifacts: progress.publication?.artifacts ?? [] }
      }))
      if (upstream.length > 0) brief.upstream = upstream
    }
    return brief
  }

  /** Before the merge the change is the whole branch; after it, only the fix on top of what was pushed. */
  private diffBase(repo: string): string {
    const pushed = this.progress.repos[repo]?.pushedSha
    return this.state.phase === "post-merge" && pushed ? pushed : this.workspace(repo).baseSha
  }

  private modelFor(role: WorkerRole): ModelRef | "inherit" {
    const { drive_modes, escalation, policy } = this.config
    let drive: Drive = policy.drive
    const failedTurns = role === "dev" ? this.state.devTurn - 1 : role === "ci-fixer" ? this.state.fixTurns - 1 : 0
    const from = ESCALATION_LADDER.indexOf(drive)
    const ceiling = ESCALATION_LADDER.indexOf(escalation.ceiling)
    if (escalation.enabled && from !== -1 && ceiling !== -1 && failedTurns > 0) {
      const target = Math.min(from + Math.floor(failedTurns / escalation.after_failed_turns), ceiling)
      for (let level = target; level > from; level--) {
        if (drive_modes[ESCALATION_LADDER[level]!]) {
          drive = ESCALATION_LADDER[level]!
          break
        }
      }
    }
    return resolveModel(drive_modes, drive, role)
  }

  private async transition(logical: LogicalState) {
    const state = this.config.tracker.states[logical]
    if (!state) return
    await this.deps.tracker.transition(this.state.taskId, state)
    this.emit({ type: "transition", to: logical, state })
  }

  /** Writes a marker with the run's checkpoint, publishing the task branches first so another machine can resume. */
  private async comment(marker: Marker, body: string) {
    if (this.config.tracker.comments === "none") return
    this.state.seq++
    if (this.state.phase === "pre-merge") {
      for (const progress of Object.values(this.progress.repos)) {
        if (progress.workspace && !progress.mergedSha) await this.deps.git.publish(progress.workspace)
      }
    }
    const data = toCheckpoint(this.state, this.config.policy) as unknown as Record<string, unknown>
    const { url } = await this.deps.tracker.comment(this.state.taskId, marker, `**[dev-rover] ${marker}**\n\n${body}`, data)
    this.emit({ type: "comment", marker, ...(url ? { url } : {}) })
  }

  private async stop(reason: string, mainRed = false) {
    this.state.status = "stopped"
    this.state.stopReason = reason
    if (mainRed) this.state.mainRed = true
    this.emit({ type: "stopped", reason, mainRed })
    this.showBoard()
    try {
      await this.transition("blocked")
      const route = this.multiLeg ? `\n\n${this.board()}` : ""
      await this.comment("Stopped", `${reason}${route}\n\nResume with \`/dev-rover resume ${this.state.taskId}\`.`)
    } catch (error) {
      this.emit({ type: "warning", message: `could not record the stop on the tracker: ${String(error)}` })
    }
  }

  private async cleanupLeg() {
    for (const progress of Object.values(this.progress.repos)) {
      if (!progress.workspace) continue
      try {
        await this.deps.git.cleanup(progress.workspace, this.config.vcs.cleanup)
      } catch (error) {
        this.emit({ type: "warning", message: `cleanup failed: ${String(error)}` })
      }
    }
  }

  private board(): string {
    return routeBoard(this.state, this.config.policy.legs)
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

function selectActionable(findings: Finding[], gate: DevRoverConfig["policy"]["review_gate"]): Finding[] {
  if (gate === "none") return []
  if (gate === "all") return findings
  return findings.filter((finding) => finding.severity === "MUST-FIX")
}

function blockingFailures(results: CheckResult[]): CheckResult[] {
  return results.filter((result) => !result.ok && result.blocking)
}

function describeCheck(result: CheckResult): string {
  return result.tail ? `${result.id} (${result.tail.split("\n").at(-1)})` : result.id
}

function describeFinding(finding: Finding): string {
  const where = finding.location ? ` — ${finding.location}` : ""
  const detail = finding.detail ? `\n   ${finding.detail}` : ""
  return `[${finding.severity}] ${finding.title}${where}${detail}`
}

function reviewReport(verdict: ReviewReport, integrity: Finding[], actionable: Finding[]): string {
  const all = [...verdict.findings, ...integrity]
  const lines = [`Verdict: ${actionable.length === 0 ? "GO" : "changes requested"}`, "", verdict.summary]
  if (all.length > 0) lines.push("", ...all.map((f) => `- ${describeFinding(f)}`))
  return lines.join("\n")
}

function branchName(template: string, task: Task): string {
  const slug = task.title.toLowerCase().normalize("NFKD").replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40).replace(/-+$/, "")
  return template.replaceAll("{id}", task.id).replaceAll("{slug}", slug)
}
