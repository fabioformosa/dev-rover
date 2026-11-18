import { resolveModel, type DevRoverConfig, type Drive, type LogicalState, type ModelRef } from "../config/index.ts"
import { integrityFindings } from "./integrity.ts"
import { MalformedReportError, parseReviewReport, parseWorkReport } from "./reports.ts"
import type {
  Brief, CheckResult, ChecksPort, CiPort, Finding, GatePort, GitPort, Marker, ReviewReport, RunEvent, RunState,
  StorePort, Task, TrackerPort, WorkReport, WorkerPort, WorkerRole, Workspace,
} from "./types.ts"

export interface EngineDeps {
  config: DevRoverConfig
  tracker: TrackerPort
  git: GitPort
  checks: ChecksPort
  worker: WorkerPort
  gate: GatePort
  store: StorePort
  /** Absent when no CI is configured: the loop ends after the push. */
  ci?: CiPort
  observe?: (event: RunEvent) => void
}

export class RunLockedError extends Error {
  constructor(taskId: string, status: RunState["status"]) {
    super(status === "active"
      ? `a run on ${taskId} is already active`
      : `a run on ${taskId} is stopped: use /dev-rover resume ${taskId}`)
    this.name = "RunLockedError"
  }
}

/** Check-fixer attempts before giving up on red checks. */
const MAX_CHECK_FIXES = 2
/** Merge attempts when main keeps moving between merge and push. */
const MAX_MERGE_ATTEMPTS = 3
const ESCALATION_LADDER: Drive[] = ["eco", "cruise", "expedition"]

export async function startRun(deps: EngineDeps, taskId: string): Promise<RunState> {
  const existing = await deps.store.load(taskId)
  if (existing && existing.status !== "done") throw new RunLockedError(taskId, existing.status)
  const task = await deps.tracker.fetch(taskId)
  const state: RunState = {
    taskId, task, status: "active", step: "setup", phase: "pre-merge",
    devTurn: 1, fixTurns: 0, mergeAttempts: 0, changeRequest: [], integrity: [],
  }
  const refusal = entryProblem(task, deps.config)
  if (refusal) return { ...state, status: "stopped", stopReason: refusal }
  await deps.store.save(state)
  return new Run(deps, state).drive()
}

export async function resumeRun(deps: EngineDeps, taskId: string): Promise<RunState> {
  const state = await deps.store.load(taskId)
  if (!state) throw new Error(`no run to resume for ${taskId}`)
  if (state.status === "done") return state
  state.status = "active"
  delete state.stopReason
  delete state.mainRed
  await deps.store.save(state)
  return new Run(deps, state).drive()
}

function entryProblem(task: Task, config: DevRoverConfig): string | undefined {
  const allowed = config.tracker.entry_states.map((logical) => config.tracker.states[logical] ?? logical)
  if (!allowed.includes(task.status)) {
    return `${task.id} is in "${task.status}"; dev-rover starts only from: ${allowed.join(", ")}`
  }
  if (config.tracker.require_acceptance_criteria && task.acceptanceCriteria.length === 0) {
    return `${task.id} has no acceptance criteria: refine the task before running dev-rover`
  }
  return undefined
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

  private async setup() {
    await this.transition("in_progress")
    await this.comment("Started", `dev-rover started on ${this.state.task.id}: ${this.state.task.title}`)
    this.state.workspace = await this.deps.git.createWorkspace({
      taskId: this.state.taskId,
      branch: branchName(this.config.vcs.branch, this.state.task),
      mainBranch: this.mainBranch,
    })
    this.state.step = "dev"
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
    await this.comment("Review report", reviewReport(verdict, this.state.integrity, actionable))
    if (actionable.length === 0) {
      this.state.step = "merge"
      return
    }
    await this.requestRework(actionable, "the review still requires changes")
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
    if (this.state.phase === "post-merge") await this.comment("Post-merge fix", `Fix for the red CI pushed to ${this.mainBranch} as ${sha}`)
    this.state.step = this.deps.ci && this.config.ci.adapter !== "none" ? "ci" : "close"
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
    await this.transition("done")
    await this.comment("Closed", `${this.state.task.id} merged into ${this.mainBranch} as ${this.state.pushedSha}`)
    try {
      await this.deps.git.cleanup(this.workspace, this.config.vcs.cleanup)
    } catch (error) {
      this.emit({ type: "warning", message: `cleanup failed: ${String(error)}` })
    }
    this.state.status = "done"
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

  private async requestRework(findings: Finding[], reason: string) {
    if (this.state.phase === "pre-merge") {
      if (this.state.devTurn >= this.config.policy.max_dev_turns) {
        return this.stop(`${reason} after ${this.state.devTurn} development turns`)
      }
      this.state.devTurn++
    } else {
      if (this.state.fixTurns >= this.config.policy.ci.max_fix_turns) {
        return this.stop(`main is red: ${reason} after ${this.state.fixTurns} fix turn(s)`, true)
      }
      this.state.fixTurns++
    }
    this.state.changeRequest = findings
    await this.comment("Change request", findings.map((f, i) => `${i + 1}. ${describeFinding(f)}`).join("\n"))
    await this.transition("in_progress")
    this.state.step = "dev"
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

  private async comment(marker: Marker, body: string) {
    if (this.config.tracker.comments === "none") return
    const { url } = await this.deps.tracker.comment(this.state.taskId, marker, `**[dev-rover] ${marker}**\n\n${body}`)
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
