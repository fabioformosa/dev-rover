import { resolveModel, type DevRoverConfig, type Drive, type LogicalState, type ModelRef } from "../config/index.ts"
import { fromCheckpoint, latestCheckpoint, runStatus, toCheckpoint } from "./checkpoint.ts"
import { integrityFindings } from "./integrity.ts"
import { MalformedReportError, parseReviewReport, parseWorkReport } from "./reports.ts"
import { bindSession, checkSession } from "./sessions.ts"
import type {
  Brief, CheckResult, ChecksPort, CiPort, Finding, GatePort, GitPort, Marker, MarkerComment, ReviewReport, RunEvent,
  RunState, StorePort, Task, TrackerPort, WorkReport, WorkerPort, WorkerRole, Workspace,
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

export async function startRun(deps: EngineDeps, taskId: string): Promise<RunState> {
  await checkSession(deps.store, deps.sessionId, "run")
  const existing = await deps.store.load(taskId)
  if (existing && existing.status !== "done") throw new RunLockedError(taskId, existing.status)
  const markers = await deps.tracker.markers(taskId)
  const onTracker = runStatus(markers)
  if (onTracker === "active" || onTracker === "stopped") throw new RunLockedError(taskId, onTracker, "tracker")

  const task = await deps.tracker.fetch(taskId)
  const state: RunState = {
    taskId, task, status: "active", step: "setup", phase: "pre-merge",
    devTurn: 1, fixTurns: 0, mergeAttempts: 0, seq: 0, changeRequest: [], integrity: [],
  }
  const refusal = entryProblem(task, deps.config, markers) ?? (await blockerProblem(task, deps))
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
    if (state.workspace && state.status !== "done") state.workspace = await deps.git.restoreWorkspace(state.workspace, config.vcs.main_branch ?? "main")
    deps.observe?.({ type: "resumed", from: "tracker", step: state.step })
  }
  if (state.status === "done") return state

  await bindSession(deps.store, deps.sessionId, "run")
  state.status = "active"
  delete state.stopReason
  delete state.mainRed
  const run = new Run({ ...deps, config }, state)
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
      const turn = this.state.phase === "post-merge" ? this.state.fixTurns : this.state.devTurn
      this.emit({ type: "step", step: this.state.step, turn, phase: this.state.phase })
      await this[this.state.step]()
      await this.deps.store.save(this.state)
    }
    return this.state
  }

  /**
   * The plan changed while the run was stopped. Before the merge, the next development turn
   * addresses the amendment; it does not count as a rework turn, because the requirement changed,
   * not the quality of the code. After the merge it is new work.
   */
  async amend(amendment: MarkerComment) {
    if (this.state.pushedSha) {
      return this.stop(`the plan of ${this.state.taskId} changed after the merge: plan the change as a new work item`)
    }
    this.state.phase = "pre-merge"
    this.state.changeRequest = [{
      severity: "MUST-FIX",
      title: "the plan changed: address the plan amendment",
      detail: amendment.body,
      source: "plan-amendment",
    }]
    this.state.step = "dev"
    delete this.state.mergedSha
    await this.transition("in_progress")
  }

  private get config() {
    return this.deps.config
  }

  private get workspace(): Workspace {
    if (!this.state.workspace) throw new Error("the run has no workspace")
    return this.state.workspace
  }

  private get mainBranch(): string {
    return this.config.vcs.main_branch ?? "main"
  }

  // ── steps ────────────────────────────────────────────────────────────────
  // Every marker carries the run's checkpoint: the state is updated before the marker is written,
  // so a resume from it never repeats the step that wrote it.

  private async setup() {
    this.state.workspace = await this.deps.git.createWorkspace({
      taskId: this.state.taskId,
      branch: branchName(this.config.vcs.branch, this.state.task),
      mainBranch: this.mainBranch,
    })
    this.state.step = "dev"
    await this.transition("in_progress")
    await this.comment("Started", `dev-rover started on ${this.state.task.id}: ${this.state.task.title}`)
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
    const green = await this.runChecks(this.config.checks.filter((check) => check.when !== "before-merge"))
    if (!green) return
    this.state.integrity = integrityFindings(await this.deps.git.diff(this.workspace, this.diffBase()))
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
    const extra = this.config.checks.filter((check) => check.when === "before-merge")
    if (extra.length > 0 && !(await this.runChecks(extra))) return
    if (this.config.policy.human_review_point === "before-merge" && !this.mergeApproved) {
      if (!(await this.ask("merge"))) return
    }
    const result = await this.deps.git.merge(this.workspace, this.mainBranch)
    this.emit({ type: "merge", result })
    if (result.kind === "conflict") {
      const conflict: Finding = {
        severity: "MUST-FIX",
        title: `merge conflict with ${this.mainBranch}`,
        detail: `Bring the branch up to date with ${this.mainBranch} and resolve the conflicts in: ${result.files.join(", ")}`,
        source: "merge",
      }
      return this.requestRework([conflict], "merge conflicts remain")
    }
    if (result.kind === "merge-commit") {
      const results = await this.deps.checks.run(this.workspace, this.config.checks)
      this.emit({ type: "checks", results })
      const failing = blockingFailures(results)
      if (failing.length > 0) return this.stop(`checks fail on the merge with ${this.mainBranch}: ${failing.map((r) => r.id).join(", ")}`)
    }
    this.state.mergedSha = result.sha
    this.state.step = "push"
  }

  private async push() {
    if (this.config.policy.human_review_point === "before-push" && !(await this.ask("push"))) return
    const sha = this.state.mergedSha!
    const result = await this.deps.git.push(this.workspace, sha, this.mainBranch)
    this.emit({ type: "push", sha, ok: result.ok })
    if (!result.ok) {
      if (result.reason === "rejected") return this.stop(`push to ${this.mainBranch} rejected: ${result.detail}`)
      this.state.mergeAttempts++
      if (this.state.mergeAttempts >= MAX_MERGE_ATTEMPTS) {
        return this.stop(`${this.mainBranch} kept moving: ${MAX_MERGE_ATTEMPTS} merge attempts failed to push`)
      }
      this.state.step = "merge"
      return
    }
    this.state.pushedSha = sha
    this.state.mergeAttempts = 0
    this.state.step = this.deps.ci && this.config.ci.adapter !== "none" ? "ci" : "close"
    if (this.state.phase === "post-merge") await this.comment("Post-merge fix", `Fix for the red CI pushed to ${this.mainBranch} as ${sha}`)
    else await this.comment("Merged", `${this.state.task.id} merged into ${this.mainBranch} as ${sha}`)
  }

  private async ci() {
    const sha = this.state.pushedSha!
    const result = await this.deps.ci!.waitFor({ sha, branch: this.mainBranch })
    this.emit({ type: "ci", result })
    const where = result.url ? ` (${result.url})` : ""
    if (result.result === "success") {
      this.state.step = "close"
      return
    }
    if (result.result !== "failure") return this.stop(`CI gave no result for ${sha}: ${result.result}${where}`)

    const policy = this.config.policy.ci
    if (policy.on_red_main !== "fix-forward" || this.state.fixTurns >= policy.max_fix_turns) {
      const why = policy.on_red_main === "fix-forward" ? `${this.state.fixTurns} fix turn(s) used` : `on_red_main is ${policy.on_red_main}`
      return this.stop(`main is red: CI failed on ${sha}${where}; ${why}`, true)
    }
    this.state.fixTurns++
    this.state.phase = "post-merge"
    this.state.changeRequest = [{
      severity: "MUST-FIX",
      title: `CI is red on ${this.mainBranch}`,
      source: "ci",
      ...(result.logTail ? { detail: result.logTail } : {}),
      ...(result.url ? { location: result.url } : {}),
    }]
    await this.transition("in_progress")
    this.state.step = "dev"
  }

  private async close() {
    this.state.status = "done"
    await this.transition("done")
    await this.comment("Closed", `${this.state.task.id} merged into ${this.mainBranch} as ${this.state.pushedSha}`)
    try {
      await this.deps.git.cleanup(this.workspace, this.config.vcs.cleanup)
    } catch (error) {
      this.emit({ type: "warning", message: `cleanup failed: ${String(error)}` })
    }
    this.emit({ type: "done" })
  }

  // ── helpers ──────────────────────────────────────────────────────────────

  /** Runs the checks, letting the check-fixer repair blocking failures a bounded number of times. */
  private async runChecks(checks: DevRoverConfig["checks"]): Promise<boolean> {
    for (let attempt = 0; ; attempt++) {
      const results = await this.deps.checks.run(this.workspace, checks)
      this.emit({ type: "checks", results })
      const failing = blockingFailures(results)
      if (failing.length === 0) return true
      if (attempt === MAX_CHECK_FIXES) {
        await this.stop(`checks still failing after ${MAX_CHECK_FIXES} fix attempts: ${failing.map(describeCheck).join("; ")}`)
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
    this.state.changeRequest = findings
    this.state.step = "dev"
    await before?.()
    await this.comment("Change request", findings.map((f, i) => `${i + 1}. ${describeFinding(f)}`).join("\n"))
    await this.transition("in_progress")
  }

  private async ask(action: "merge" | "push"): Promise<boolean> {
    const summary = `${this.state.task.id}: ${action} ${this.workspace.branch} into ${this.mainBranch}`
    await this.comment("Merge ready", summary)
    const approved = await this.deps.gate.approve({ action, taskId: this.state.taskId, summary })
    this.emit({ type: "gate", action, approved })
    if (!approved) await this.stop(`${action} not approved by the human`)
    else this.mergeApproved = true
    return approved
  }

  private async work(role: WorkerRole, brief: Brief, kind: "work" | "review" = "work"): Promise<WorkReport | undefined> {
    const model = this.modelFor(role)
    const raw = await this.deps.worker.run({ role, model, workspace: this.workspace, brief })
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
    return {
      role,
      task: { id, title, description, acceptanceCriteria },
      turn: this.state.phase === "post-merge" ? this.state.fixTurns : this.state.devTurn,
      phase: this.state.phase,
      changeRequest: this.state.changeRequest,
      baseSha: this.diffBase(),
    }
  }

  /** Before the merge the change is the whole branch; after it, only the fix on top of what was pushed. */
  private diffBase(): string {
    return this.state.phase === "post-merge" && this.state.pushedSha ? this.state.pushedSha : this.workspace.baseSha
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

  /** Writes a marker with the run's checkpoint, publishing the task branch first so another machine can resume. */
  private async comment(marker: Marker, body: string) {
    if (this.config.tracker.comments === "none") return
    this.state.seq++
    const { workspace, phase, mergedSha } = this.state
    if (workspace && phase === "pre-merge" && !mergedSha) await this.deps.git.publish(workspace)
    const data = toCheckpoint(this.state, this.config.policy) as unknown as Record<string, unknown>
    const { url } = await this.deps.tracker.comment(this.state.taskId, marker, `**[dev-rover] ${marker}**\n\n${body}`, data)
    this.emit({ type: "comment", marker, ...(url ? { url } : {}) })
  }

  private async stop(reason: string, mainRed = false) {
    this.state.status = "stopped"
    this.state.stopReason = reason
    if (mainRed) this.state.mainRed = true
    this.emit({ type: "stopped", reason, mainRed })
    try {
      await this.transition("blocked")
      await this.comment("Stopped", `${reason}\n\nResume with \`/dev-rover resume ${this.state.taskId}\`.`)
    } catch (error) {
      this.emit({ type: "warning", message: `could not record the stop on the tracker: ${String(error)}` })
    }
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
