import type {
  RehearsalBudgets,
  RehearsalEventStatus,
  RehearsalFindings,
  RehearsalOutcome,
  RehearsalRetries,
  RehearsalTimeline,
  RehearsalTimelineEvent,
  RehearsalTick,
} from "../../ui/contracts/index.ts"
import { fixtureById, isSingleRepositoryFixture, legDependencies } from "./fixtures.ts"
import { scenarioById } from "./scenarios.ts"
import {
  branchCiActive,
  branchNameFor,
  devBudgetMessage,
  effectiveGatePoint,
  targetCiActive,
  type RehearsalFaultTarget,
  type RehearsalFixtureDefinition,
  type RehearsalSettings,
  type RehearsalSimulationInput,
} from "./types.ts"
import {
  rehearsalDevNodeId,
  rehearsalLoopEdgeId,
  rehearsalStepNodeId,
  type RehearsalLoopId,
} from "../workflow-graph.ts"

type Phase =
  | "setup"
  | "dev"
  | "checks"
  | "check-fix"
  | "review"
  | "push-branch"
  | "branch-ci"
  | "pre-merge"
  | "gate-before-merge"
  | "merge"
  | "pr-open"
  | "pr-merge"
  | "gate-before-push"
  | "target-push"
  | "target-ci"
  | "release"
  | "cleanup"
  | "stop"
  | "wait"
  | "done"

type DevCause = "initial" | "review" | "branch-ci" | "target-ci"

interface EventDraft {
  readonly nodeId: string
  readonly loopId?: string
  readonly repo?: string
  readonly step: string
  readonly status: RehearsalEventStatus
  readonly message: string
}

interface StopSignal {
  readonly status: "stopped" | "waiting"
  readonly reason: string
}

interface StepResult {
  readonly events: EventDraft[]
  readonly stop?: StopSignal
  readonly done?: boolean
}

function chunks<T>(items: readonly T[], width: number): T[][] {
  const size = Math.max(1, width)
  const out: T[][] = []
  for (let index = 0; index < items.length; index += size) out.push(items.slice(index, index + size))
  return out
}

function checkWhere(repo: string | undefined): string {
  return repo ? ` in ${repo}` : ""
}

class LegSimulation {
  readonly legIndex: number
  devTurn = 0
  checkFixes = 0
  ciFixTurns = 0
  rounds = 0
  actionableTotal = 0
  mustFixTotal = 0
  noteTotal = 0
  reworkRounds = 0

  private readonly fixture: RehearsalFixtureDefinition
  private readonly settings: RehearsalSettings
  private readonly scenarioId: RehearsalSimulationInput["scenarioId"]
  private readonly fault: string
  private readonly target: RehearsalFaultTarget | undefined
  private readonly taskId: string
  private readonly branchName: string
  private phase: Phase = "setup"
  private readonly leg: RehearsalFixtureDefinition["legs"][number]
  private devCause: DevCause = "initial"
  private postMergeFix = false
  private pendingRepos: string[] = []
  private batchQueue: string[][] = []
  private checkPasses = 0
  private branchCiFaultInjected = false
  private targetCiFaultInjected = false
  private approvalStopInjected = false

  constructor(input: RehearsalSimulationInput, legIndex: number) {
    this.fixture = input.fixture
    this.settings = input.settings
    this.scenarioId = input.scenarioId
    this.fault = scenarioById(this.scenarioId).fault
    this.target = input.faultTarget
    this.taskId = input.taskId ?? "SIM-1"
    const slug = input.slug ?? "rehearsal-change"
    this.branchName = branchNameFor(this.settings.branchPattern, this.taskId, slug)
    this.legIndex = legIndex
    this.leg = input.fixture.legs[legIndex]!
  }

  private stepNode(stepId: string): string {
    return rehearsalStepNodeId(this.fixture, this.legIndex, stepId)
  }

  private devNode(repo: string): string {
    return rehearsalDevNodeId(this.fixture, this.legIndex, repo)
  }

  private loopNode(kind: RehearsalLoopId): string {
    return rehearsalLoopEdgeId(this.fixture, this.legIndex, kind)
  }

  private isFaultLeg(): boolean {
    return this.target?.legIndex === this.legIndex
  }

  /** Mirrors engine where(repo): empty for the single-repository project, " in <repo>" otherwise. */
  private where(repo: string | undefined): string {
    if (!repo || isSingleRepositoryFixture(this.fixture)) return ""
    return ` in ${repo}`
  }

  private enterDev(cause: DevCause, repos?: readonly string[]): void {
    this.devCause = cause
    if (cause !== "target-ci") this.postMergeFix = false
    else this.postMergeFix = true
    if (cause === "initial") this.devTurn = 1
    const selected = repos && repos.length > 0 ? [...repos] : [...this.leg.repos]
    this.batchQueue = chunks(selected, this.settings.parallelRepos)
    this.phase = "dev"
  }

  private loopForCause(): string | undefined {
    if (this.devCause === "review") return this.loopNode("review")
    if (this.devCause === "branch-ci") return this.loopNode("branch-ci")
    if (this.devCause === "target-ci") return this.loopNode("target-ci")
    return undefined
  }

  /** Advances this leg by exactly one logical tick. */
  next(): StepResult {
    for (let guard = 0; guard < 100; guard++) {
      switch (this.phase) {
        case "setup": {
          this.enterDev("initial")
          return {
            events: [{
              nodeId: this.stepNode("branch"),
              step: "branch",
              status: "done",
              message: `Leg ${this.legIndex + 1} setup: created task branch ${this.branchName} and worktree for ${this.leg.repos.join(", ")}.`,
            }],
          }
        }
        case "dev": {
          if (this.batchQueue.length === 0) {
            this.phase = "checks"
            continue
          }
          const batch = this.batchQueue.shift()!
          return { events: batch.map((repo) => this.devEvent(repo)) }
        }
        case "checks": {
          if (!this.settings.localChecks) {
            this.phase = "review"
            continue
          }
          return this.checkTick()
        }
        case "check-fix": {
          this.checkFixes++
          this.phase = "checks"
          const repo = this.isFaultLeg() ? this.target?.repo : undefined
          return {
            events: [{
              nodeId: this.stepNode("checks"),
              loopId: this.loopNode("checks"),
              ...(repo ? { repo } : {}),
              step: "checks",
              status: "rework",
              message: `Check-fixer attempt ${this.checkFixes} of ${this.settings.maxCheckFixes}: fixing local-checks${checkWhere(repo)} (does not consume development turns).`,
            }],
          }
        }
        case "review":
          return this.reviewTick()
        case "push-branch": {
          const prMode = this.settings.mergeMode === "pull-request"
          if (prMode || branchCiActive(this.settings)) {
            this.phase = branchCiActive(this.settings) ? "branch-ci" : "pre-merge"
            return {
              events: [{
                nodeId: this.stepNode("push"),
                step: "push",
                status: "done",
                message: `Published task branch ${this.branchName} for ${prMode ? "the pull request" : "branch CI"}.`,
              }],
            }
          }
          this.phase = "pre-merge"
          continue
        }
        case "branch-ci":
          return this.branchCiTick()
        case "pre-merge": {
          const gatePoint = effectiveGatePoint(this.legIndex, this.fixture.legs.length, this.settings)
          if (this.settings.mergeMode === "pull-request") {
            this.phase = gatePoint !== "never" ? "gate-before-merge" : "pr-open"
          } else {
            this.phase = gatePoint === "before-merge" ? "gate-before-merge" : "merge"
          }
          continue
        }
        case "gate-before-merge": {
          const gatePoint = effectiveGatePoint(this.legIndex, this.fixture.legs.length, this.settings)
          const prMode = this.settings.mergeMode === "pull-request"
          if (this.fault === "approval" && this.isFaultLeg() && !this.approvalStopInjected) {
            this.approvalStopInjected = true
            this.phase = "stop"
            const reason = "merge not approved by the human"
            return {
              events: [{
                nodeId: this.stepNode("checkpoint"),
                step: "checkpoint",
                status: "stopped",
                message: reason,
              }],
              stop: { status: "stopped", reason },
            }
          }
          this.phase = prMode ? "pr-open" : "merge"
          return {
            events: [{
              nodeId: this.stepNode("checkpoint"),
              step: "checkpoint",
              status: "gate",
              message: `Human approved ${prMode ? "opening a pull request" : "merging"} at the gate (run.human_review_point: ${gatePoint}).`,
            }],
          }
        }
        case "merge": {
          if (this.settings.mergeMode === "pull-request") {
            this.phase = "pr-open"
            continue
          }
          const gatePoint = effectiveGatePoint(this.legIndex, this.fixture.legs.length, this.settings)
          const wasPostMerge = this.postMergeFix
          this.phase = wasPostMerge ? "target-push" : gatePoint === "before-push" ? "gate-before-push" : "target-push"
          return {
            events: [{
              nodeId: this.stepNode("merge"),
              step: "merge",
              status: "done",
              message: wasPostMerge
                ? `Merged the ci-fixer change into ${this.settings.mainBranch} with ${this.settings.mergeStrategy}.`
                : `Merged task branch ${this.branchName} into ${this.settings.mainBranch} with ${this.settings.mergeStrategy}.`,
            }],
          }
        }
        case "pr-open": {
          const repo = this.target?.repo ?? this.leg.repos[0]!
          if (this.fault === "manual-pr-wait" && this.isFaultLeg()) {
            this.phase = "wait"
            const reason = `waiting for a manual pull request merge: https://forge.invalid/${repo}/pull/1`
            return {
              events: [{
                nodeId: this.stepNode("merge"),
                ...(this.isFaultLeg() ? { repo } : {}),
                step: "merge",
                status: "wait",
                message: reason,
              }],
              stop: { status: "waiting", reason },
            }
          }
          this.phase = "pr-merge"
          return {
            events: [{
              nodeId: this.stepNode("merge"),
              step: "merge",
              status: "info",
              message: `Opened pull request on ${this.settings.forgeAdapter} for ${this.branchName}; assuming the PR is manually merged and resumed.`,
            }],
          }
        }
        case "pr-merge": {
          this.phase = "target-ci"
          return {
            events: [{
              nodeId: this.stepNode("merge"),
              step: "merge",
              status: "done",
              message: `Pull request manually merged into ${this.settings.mainBranch}; resuming the run.`,
            }],
          }
        }
        case "gate-before-push": {
          if (this.fault === "approval" && this.isFaultLeg() && !this.approvalStopInjected) {
            this.approvalStopInjected = true
            this.phase = "stop"
            const reason = "push not approved by the human"
            return {
              events: [{
                nodeId: this.stepNode("checkpoint"),
                step: "checkpoint",
                status: "stopped",
                message: reason,
              }],
              stop: { status: "stopped", reason },
            }
          }
          this.phase = "target-push"
          return {
            events: [{
              nodeId: this.stepNode("checkpoint"),
              step: "checkpoint",
              status: "gate",
              message: `Human approved pushing ${this.settings.mainBranch} at the before-push gate (run.human_review_point: before-push).`,
            }],
          }
        }
        case "target-push": {
          this.phase = "target-ci"
          return {
            events: [{
              nodeId: this.stepNode("target-push"),
              step: "target-push",
              status: "done",
              message: `Pushed ${this.settings.mainBranch} to origin.`,
            }],
          }
        }
        case "target-ci":
          return this.targetCiTick()
        case "release": {
          if (this.leg.release) {
            this.phase = "cleanup"
            return {
              events: [{
                nodeId: this.stepNode("release"),
                step: "release",
                status: "done",
                message: `Released leg ${this.legIndex + 1} (${this.leg.repos.join(", ")}) with ${this.settings.releaseAdapter}; assumed successful.`,
              }],
            }
          }
          this.phase = "cleanup"
          continue
        }
        case "cleanup": {
          this.phase = "done"
          return {
            events: [{
              nodeId: this.stepNode("cleanup"),
              step: "cleanup",
              status: "done",
              message: `Cleaned up task resources for leg ${this.legIndex + 1}.`,
            }],
            done: true,
          }
        }
        case "stop":
        case "wait":
        case "done":
          return { events: [] }
      }
    }
    return { events: [] }
  }

  private devEvent(repo: string): EventDraft {
    const nodeId = this.devNode(repo)
    const loopId = this.loopForCause()
    if (this.devCause === "target-ci") {
      return {
        nodeId,
        ...(loopId ? { loopId } : {}),
        repo,
        step: "develop",
        status: "rework",
        message: `ci-fixer fix turn ${this.ciFixTurns} of ${this.settings.maxFixTurns}: addressing red target CI in ${repo}.`,
      }
    }
    if (this.devCause === "review") {
      return {
        nodeId,
        ...(loopId ? { loopId } : {}),
        repo,
        step: "develop",
        status: "rework",
        message: `Development turn ${this.devTurn} of ${this.settings.maxDevTurns}: addressing review findings in ${repo}.`,
      }
    }
    if (this.devCause === "branch-ci") {
      return {
        nodeId,
        ...(loopId ? { loopId } : {}),
        repo,
        step: "develop",
        status: "rework",
        message: `Development turn ${this.devTurn} of ${this.settings.maxDevTurns}: addressing red branch CI in ${repo}.`,
      }
    }
    return {
      nodeId,
      repo,
      step: "develop",
      status: "done",
      message: `Development turn ${this.devTurn} of ${this.settings.maxDevTurns}: dev session in ${repo}.`,
    }
  }

  private checkTick(): StepResult {
    const nodeId = this.stepNode("checks")
    const repo = this.isFaultLeg() ? this.target?.repo : undefined
    const localFault = this.fault === "local-checks" || this.fault === "budget-check-fixes"
    const failing = localFault && this.isFaultLeg() && (this.fault === "budget-check-fixes" || this.checkPasses === 0)
    this.checkPasses++
    if (!failing) {
      this.phase = "review"
      return {
        events: [{
          nodeId,
          step: "checks",
          status: "done",
          message: `Local checks passed${checkWhere(repo)} (check-fixer attempts ${this.checkFixes} of ${this.settings.maxCheckFixes}).`,
        }],
      }
    }
    if (this.checkFixes >= this.settings.maxCheckFixes) {
      const reason = `checks still failing${this.where(repo)} after ${this.settings.maxCheckFixes} fix attempts: local-checks`
      this.phase = "stop"
      return {
        events: [{
          nodeId,
          loopId: this.loopNode("checks"),
          ...(repo ? { repo } : {}),
          step: "checks",
          status: "stopped",
          message: reason,
        }],
        stop: { status: "stopped", reason },
      }
    }
    this.phase = "check-fix"
    return {
      events: [{
        nodeId,
        loopId: this.loopNode("checks"),
        ...(repo ? { repo } : {}),
        step: "checks",
        status: "failed",
        message: `Blocking local check local-checks failed${checkWhere(repo)}; starting check-fixer attempt ${this.checkFixes + 1} of ${this.settings.maxCheckFixes}.`,
      }],
    }
  }

  private reviewTick(): StepResult {
    this.rounds++
    const reviewersConfigured = this.settings.reviewers.length > 0
    let mustFix = 0
    let note = 0
    if (reviewersConfigured && this.isFaultLeg()) {
      if (this.fault === "reviewer-findings" && this.rounds === 1) {
        mustFix = 1
        note = 1
      } else if (this.fault === "budget-dev-turns") {
        mustFix = 1
      }
    }
    const gate = this.settings.reviewGate
    const actionable = gate === "none" ? 0 : gate === "all" ? mustFix + note : mustFix
    this.mustFixTotal += mustFix
    this.noteTotal += note
    this.actionableTotal += actionable
    const nodeId = this.stepNode("review")
    if (actionable === 0) {
      this.phase = this.postMergeFix ? "merge" : "push-branch"
      const message = mustFix + note > 0
        ? `Review round ${this.rounds}: ${mustFix} MUST-FIX, ${note} NOTE; review_gate ${gate} selects 0 actionable finding(s) - no rework.`
        : `Review round ${this.rounds}: passed with 0 actionable findings (review_gate ${gate}).`
      return { events: [{ nodeId, step: "review", status: "done", message }] }
    }
    const loopId = this.loopNode("review")
    if (this.devTurn >= this.settings.maxDevTurns) {
      const reason = `the review still requires changes after ${this.devTurn} development turns: ${devBudgetMessage(this.taskId, this.devTurn, this.settings.limits)}`
      this.phase = "stop"
      return {
        events: [{ nodeId, loopId, step: "review", status: "stopped", message: reason }],
        stop: { status: "stopped", reason },
      }
    }
    this.devTurn++
    this.reworkRounds++
    this.enterDev("review")
    return {
      events: [{
        nodeId,
        loopId,
        step: "review",
        status: "rework",
        message: `Review round ${this.rounds}: ${mustFix} MUST-FIX, ${note} NOTE; review_gate ${gate} selects ${actionable} actionable finding(s) -> development turn ${this.devTurn} of ${this.settings.maxDevTurns}.`,
      }],
    }
  }

  private branchCiTick(): StepResult {
    const nodeId = this.stepNode("branch-ci")
    const repo = this.isFaultLeg() ? (this.target?.repo ?? this.leg.repos[0]!) : undefined
    const faultHere = this.fault === "branch-ci" && this.isFaultLeg() && !this.branchCiFaultInjected
    if (!faultHere) {
      this.phase = "pre-merge"
      return {
        events: [{
          nodeId,
          step: "branch-ci",
          status: "done",
          message: `Branch CI passed on ${this.settings.ciAdapter} for ${this.branchName}.`,
        }],
      }
    }
    this.branchCiFaultInjected = true
    const targetRepo = repo ?? this.leg.repos[0]!
    const reason = `branch CI is still red on ${this.branchName}${this.where(targetRepo)}`
    const loopId = this.loopNode("branch-ci")
    if (this.devTurn >= this.settings.maxDevTurns) {
      const stopReason = `${reason} after ${this.devTurn} development turns: ${devBudgetMessage(this.taskId, this.devTurn, this.settings.limits)}`
      this.phase = "stop"
      return {
        events: [{ nodeId, loopId, repo: targetRepo, step: "branch-ci", status: "stopped", message: stopReason }],
        stop: { status: "stopped", reason: stopReason },
      }
    }
    this.devTurn++
    this.enterDev("branch-ci", [targetRepo])
    return {
      events: [{
        nodeId,
        loopId,
        repo: targetRepo,
        step: "branch-ci",
        status: "rework",
        message: `Branch CI failed on ${this.branchName} in ${targetRepo}; returning to development turn ${this.devTurn} of ${this.settings.maxDevTurns}.`,
      }],
    }
  }

  private targetCiTick(): StepResult {
    if (!targetCiActive(this.settings)) {
      this.phase = this.leg.release ? "release" : "cleanup"
      return this.next()
    }
    const nodeId = this.stepNode("target-ci")
    const repo = this.target?.repo ?? this.leg.repos[0]!
    const persistent = this.fault === "budget-target-ci-fixes"
    const singleFault = this.fault === "target-ci" && !this.targetCiFaultInjected
    const red = this.isFaultLeg() && (persistent || singleFault)
    if (!red) {
      this.postMergeFix = false
      this.phase = this.leg.release ? "release" : "cleanup"
      return {
        events: [{
          nodeId,
          step: "target-ci",
          status: "done",
          message: `Target CI passed on ${this.settings.ciAdapter} for ${this.settings.mainBranch}.`,
        }],
      }
    }
    if (singleFault) this.targetCiFaultInjected = true
    const sha = `sim-sha-${this.legIndex + 1}`
    const url = `https://ci.invalid/${repo}/runs/${this.legIndex + 1}`
    const base = `main is red: CI failed on ${sha}${this.where(repo)} (${url})`
    const loopId = this.loopNode("target-ci")
    if (this.settings.mergeMode === "pull-request") {
      const reason = `${base}. Rerun CI if transient, or resolve the failure through a separate PR and reconcile this work item manually. Dev-rover will not push to ${this.settings.mainBranch}.`
      this.phase = "stop"
      return {
        events: [{ nodeId, loopId, repo, step: "target-ci", status: "stopped", message: reason }],
        stop: { status: "stopped", reason },
      }
    }
    if (this.settings.onRedMain !== "fix-forward") {
      const reason = `${base}; on_red_main is ${this.settings.onRedMain}`
      this.phase = "stop"
      return {
        events: [{ nodeId, loopId, repo, step: "target-ci", status: "stopped", message: reason }],
        stop: { status: "stopped", reason },
      }
    }
    if (this.ciFixTurns >= this.settings.maxFixTurns) {
      const reason = `${base}; ${this.ciFixTurns} fix turn(s) used`
      this.phase = "stop"
      return {
        events: [{ nodeId, loopId, repo, step: "target-ci", status: "stopped", message: reason }],
        stop: { status: "stopped", reason },
      }
    }
    this.ciFixTurns++
    this.enterDev("target-ci", [repo])
    return {
      events: [{
        nodeId,
        loopId,
        repo,
        step: "target-ci",
        status: "rework",
        message: `Target CI failed on ${this.settings.mainBranch} in ${repo}; ci-fixer fix turn ${this.ciFixTurns} of ${this.settings.maxFixTurns} starts.`,
      }],
    }
  }
}

function budgetSnapshot(legs: readonly LegSimulation[], settings: RehearsalSettings): RehearsalBudgets {
  const maxOf = (getter: (leg: LegSimulation) => number) => legs.length === 0 ? 0 : Math.max(...legs.map(getter))
  return {
    devTurns: { key: "run.max_dev_turns", label: "Development turns", used: maxOf((leg) => leg.devTurn), max: settings.maxDevTurns },
    checkFixes: { key: "run.max_check_fixes", label: "Check-fixer attempts", used: maxOf((leg) => leg.checkFixes), max: settings.maxCheckFixes },
    targetCiFixes: { key: "run.ci.max_fix_turns", label: "Target CI fix turns", used: maxOf((leg) => leg.ciFixTurns), max: settings.maxFixTurns },
  }
}

function retriesSnapshot(legs: readonly LegSimulation[]): RehearsalRetries {
  const devTurns = legs.reduce((sum, leg) => sum + Math.max(0, leg.devTurn - 1), 0)
  const checkFixes = legs.reduce((sum, leg) => sum + leg.checkFixes, 0)
  const targetCiFixes = legs.reduce((sum, leg) => sum + leg.ciFixTurns, 0)
  return { devTurns, checkFixes, targetCiFixes, total: devTurns + checkFixes + targetCiFixes }
}

function findingsSnapshot(legs: readonly LegSimulation[], settings: RehearsalSettings): RehearsalFindings {
  return {
    gate: settings.reviewGate,
    rounds: legs.reduce((sum, leg) => sum + leg.rounds, 0),
    mustFix: legs.reduce((sum, leg) => sum + leg.mustFixTotal, 0),
    note: legs.reduce((sum, leg) => sum + leg.noteTotal, 0),
    actionable: legs.reduce((sum, leg) => sum + leg.actionableTotal, 0),
    reworkRounds: legs.reduce((sum, leg) => sum + leg.reworkRounds, 0),
  }
}

/**
 * Pure deterministic simulator: no clock, randomness, I/O, adapter or engine call. Identical
 * inputs yield deeply equal timelines. Every engine step or retry attempt occupies one logical tick;
 * all legs active in that tick share it.
 */
export function simulateRehearsalTimeline(input: RehearsalSimulationInput): RehearsalTimeline {
  const legStates = input.fixture.legs.map((leg) => ({
    index: leg.index,
    status: "pending" as "pending" | "active" | "done",
    sim: undefined as LegSimulation | undefined,
  }))
  const started: LegSimulation[] = []
  const ticks: RehearsalTick[] = []
  const flatEvents: RehearsalTimelineEvent[] = []
  let outcome: RehearsalOutcome | undefined
  let tickIndex = 0

  while (outcome === undefined && tickIndex < 1000) {
    const width = Math.max(1, input.settings.parallelLegs)
    let activeCount = legStates.filter((state) => state.status === "active").length
    for (const state of legStates) {
      if (state.status !== "pending") continue
      if (activeCount >= width) break
      const deps = legDependencies(input.fixture, state.index)
      if (!deps.every((dep) => legStates[dep]?.status === "done")) continue
      state.status = "active"
      state.sim = new LegSimulation(input, state.index)
      started.push(state.sim)
      activeCount++
    }
    const active = legStates.filter((state) => state.status === "active" && state.sim !== undefined)
    if (active.length === 0) {
      if (legStates.every((state) => state.status === "done")) {
        outcome = { status: "done", message: "Run finished: every leg is done." }
      } else {
        outcome = { status: "stopped", reason: "No leg could start from the route dependencies.", message: "No leg could start from the route dependencies." }
      }
      break
    }
    const results = active.map((state) => ({ state, result: state.sim!.next() }))
    const budgets = budgetSnapshot(started, input.settings)
    const retries = retriesSnapshot(started)
    const tickEvents: RehearsalTimelineEvent[] = []
    const activeNodeIds: string[] = []
    const activeLoopIds: string[] = []
    let stopSignal: StopSignal | undefined
    for (const { state, result } of results) {
      if (result.stop && stopSignal === undefined) stopSignal = result.stop
      if (result.done) state.status = "done"
      for (const draft of result.events) {
        if (!activeNodeIds.includes(draft.nodeId)) activeNodeIds.push(draft.nodeId)
        if (draft.loopId && !activeLoopIds.includes(draft.loopId)) activeLoopIds.push(draft.loopId)
        const event: RehearsalTimelineEvent = {
          id: `t${tickIndex}:${tickEvents.length}`,
          tick: tickIndex,
          nodeId: draft.nodeId,
          ...(draft.loopId ? { loopId: draft.loopId } : {}),
          legIndex: state.index,
          ...(draft.repo ? { repo: draft.repo } : {}),
          step: draft.step,
          status: draft.status,
          message: draft.message,
          budgets,
          retries,
        }
        tickEvents.push(event)
        flatEvents.push(event)
      }
    }
    if (tickEvents.length > 0) {
      ticks.push({
        index: tickIndex,
        activeNodeIds,
        activeLoopIds,
        events: tickEvents,
        budgets,
        retries,
      })
      tickIndex++
    }
    if (stopSignal) {
      outcome = stopSignal.status === "waiting"
        ? { status: "waiting", reason: stopSignal.reason, message: stopSignal.reason }
        : { status: "stopped", reason: stopSignal.reason, message: stopSignal.reason }
      break
    }
    if (legStates.every((state) => state.status === "done")) {
      outcome = { status: "done", message: "Run finished: every leg is done." }
    }
  }

  return {
    fixtureId: input.fixture.id,
    scenarioId: input.scenarioId,
    ticks,
    events: flatEvents,
    outcome: outcome ?? { status: "stopped", reason: "Simulation did not finish.", message: "Simulation did not finish." },
    budgets: budgetSnapshot(started, input.settings),
    retries: retriesSnapshot(started),
    findings: findingsSnapshot(started, input.settings),
  }
}

/** Convenience entry that resolves the fixture catalog entry by id. */
export function simulateRehearsalFixture(
  input: Omit<RehearsalSimulationInput, "fixture" | "scenarioId"> & {
    fixtureId: RehearsalSimulationInput["fixture"]["id"]
    scenarioId: RehearsalSimulationInput["scenarioId"]
  },
): RehearsalTimeline {
  return simulateRehearsalTimeline({
    settings: input.settings,
    fixture: fixtureById(input.fixtureId),
    scenarioId: input.scenarioId,
    ...(input.faultTarget ? { faultTarget: input.faultTarget } : {}),
    ...(input.taskId ? { taskId: input.taskId } : {}),
    ...(input.slug ? { slug: input.slug } : {}),
  })
}
