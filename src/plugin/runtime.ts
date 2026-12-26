import { execFileSync } from "node:child_process"
import { existsSync } from "node:fs"
import path from "node:path"
import type { Plugin } from "@opencode/plugin"
import { resolveExecutable } from "../adapters/exec.ts"
import { compareHook, describeOverlap, prePushHook } from "../adapters/hooks.ts"
import { sharedWorktreeHooks, type WorktreeHooks } from "../adapters/worktree-hook.ts"
import { resolveAdapter } from "../adapters/registry.ts"
import { safeTrackerTest } from "../application/integrations/safe-tracker.ts"
import { RUN_FLAGS } from "../command/flags.ts"
import { parseCommand, USAGE, type Command } from "../command/parse.ts"
import { allowedLayers, ConfigError, defaultUserConfigPath, driveModeProblem, loadChatLanguage, type ConfigOverride, type DevRoverConfig, type ModelRef } from "../config/index.ts"
import { redactCredentialFields, redactSubstitutions } from "../config/redact.ts"
import { routeBoard } from "../engine/board.ts"
import { capture } from "../engine/capture.ts"
import { checkReadiness, type CheckReadiness } from "../engine/check-readiness.ts"
import { applyDirectionsChange, directionsOpening, listDirections, loadDirections, type DirectionsEntry } from "../directions/index.ts"
import { planContainer, runContainer, type ContainerEvent, type ContainerOutcome, type ContainerPlan } from "../engine/container.ts"
import { PLUGIN_RELOADED, resumeRun, startRun, STOPPED_BY_HUMAN, TURN_INTERRUPTED, type EngineDeps } from "../engine/engine.ts"
import { startExplore, submitExplore, type ExploreDeps, type ExploreOutcome } from "../engine/explore.ts"
import { startPlan, submitPlan, validatePlanDraft, type PlanDeps, type PlanOutcome } from "../engine/plan.ts"
import { advanceAutoPlan, newAutoPlanRecord, renderAutoPlanSummary, stopAutoPlanRecord, type AutoPlanParent, type AutoPlanToolInput } from "../engine/auto-plan.ts"
import {
  batchActivate, batchComplete, batchNextChild, batchPlanned, batchStopped, newAutoPlanBatch, planContainerAuto,
  renderAutoPlanBatchOpening, renderAutoPlanBatchReport, type AutoPlanBatchRecord,
} from "../engine/plan-container.ts"
import { nextPullRecord, PULL_STEP_ACTIONS, pullActionLabel, pullExplainBrief, pullReport, pullStepBrief, resolvePullStepAction, shortSha, type PullAction, type PullStep, type PullStepAction } from "../engine/pull.ts"
import { conversationPrompt, converseReplies, converseTexts, parseDrafts } from "../engine/pull-converse.ts"
import { developPull } from "../engine/pull-develop.ts"
import { publishFindings, publishedOnLine, publishOfferFor } from "../engine/pull-publish.ts"
import { reviewPull } from "../engine/pull-review.ts"
import { bindSession, checkSession } from "../engine/sessions.ts"
import { DEFAULT_REPO, type Finding, type ForgePort, type ForgePull, type GateAction, type LaunchInput, type PullRecord, type RunEvent, type RunState, type StorePort, type Task, type VerdictAction } from "../engine/types.ts"
import {
  executeVerdict, fencedText, hasReviewOn, mergeMethodOf, refinePrompt, requiresText, takesText,
  VERDICT_ACTIONS, verdictLines, verdictStep, type ExecuteVerdictResult,
} from "../engine/verdict.ts"
import { isContainer } from "../engine/work-items.ts"
import { routeOf, templateFor } from "../template/index.ts"
import { ApprovalPrompts } from "./approvals.ts"
import { captureQuestions } from "./capture-questions.ts"
import { LAST_SEEN_KEY, lastSeenOf, packageRoot, readChangelog, readDocument, readPackageVersion, renderGreeting, whatsNew } from "./bot.ts"
import { doctor, projectFailure, renderDoctorReport, type DoctorReport } from "./doctor.ts"
import { PermissionGate, type GateOptions, type ToolSource } from "./gate.ts"
import { initDriveModes, initProject, initRepo, proposeDriveModes } from "./init.ts"
import { sharedReplay, type CheckReplay } from "./check-replay.ts"
import { elapsed, gateDetail, type Acknowledgement, firstActivity, Notifier, ToolNotifier, workerNotices } from "./notify.ts"
import { containerFinished, containerStarted, formatBlock, formatLine, MONO, routeBlock, STATE } from "./format.ts"
import { runCard, runHeader } from "./card.ts"
import { actionsBlock } from "./presentation.ts"
import { findProjectDir, openProject, type OpenOptions, type Project } from "./project.ts"
import { autoPlanContext, AUTO_PLAN_KEY, AUTO_PLAN_TRANSCRIPT_KEY, BACKGROUND_NOTICE_KEY, botContext, capturePrompt, DIRECTIONS_KEY, draftPrompt, extractReport, phaseContext, PR_ACTIONS_KEY, PR_DECISION_KEY, PR_EXPLAIN_KEY, prActionsContext, prActionsKickoff, prExplainContext, prExplainKickoff, RUN_REQUEST_KEY, type PrDecision } from "./prompts.ts"
import { createAutoPlanChildPort, openAutoPlanChildren } from "./auto-plan.ts"
import { describeDirectionsChange, DIRECTIONS_KICKOFF, directionsBrief, directionsRepositories, directionsToolInput } from "./directions.ts"
import { pullRepositories, resolvePullTarget } from "./pull-target.ts"
import { RunLog } from "./run-log.ts"
import { runProgress } from "./run-progress.ts"
import { RunStatuses } from "./run-status.ts"
import { SetupChat } from "./setup-chat.ts"
import { setup, type SetupQuestion } from "./setup.ts"
import { PHASE_SKILLS, skillsSection } from "./skills.ts"
import { PluginStore } from "./store.ts"
import { OpenCodeTools } from "./tools.ts"
import { ModelRouter, routerModel } from "./router.ts"
import { isWorkerSession, SessionWorker } from "./worker.ts"

export type Context = Pick<Plugin.Context, "session" | "event" | "permission" | "storage" | "location" | "model" | "skill" | "tool">

/**
 * How long an aborted run may take to unwind before its lock is released anyway. A run whose turn is
 * gone can hang in a session update that never returns: the lock it holds must not outlive the turn.
 */
const STOP_GRACE_MS = 15_000

/** How many lines of the previous turn a resumed run puts back in its card. */
const RESUME_TAIL_LINES = 15

/** What a phase hands back to the human when it cannot go on: a message, never a crash. */
class Refusal extends Error {}
/** The human said no to the launch: nothing waits for them afterwards. */
class NotConfirmed extends Refusal {}
/** The human stopped the turn before the launch was confirmed: not a refusal, and not their "no". */
class Stopped extends Refusal {}

interface ActiveSetup {
  controller: AbortController
  chat?: SetupChat
}

/** One `/dev-rover pr` read once it succeeded, shared by the branches that follow it. */
type PullReadRead = Extract<PullRead, { kind: "read" }>

/** What one step action needs to render, open its questions or redo its step. */
interface StepActionContext {
  sessionID: string
  project: Project
  forge: ForgePort
  store: PluginStore
  catalog: string
  repository: string
  live: ForgePull
  record: PullRecord
}

/**
 * The plugin's runtime: one per OpenCode location. It turns `/dev-rover` commands and the delivery
 * tools of explore and plan into engine calls, and keeps the runs started here so that
 * `/dev-rover stop` can reach them.
 */
export class DevRover {
  private readonly ctx: Context
  private readonly statuses: RunStatuses
  private readonly active = new Map<string, AbortController>()
  private readonly setups = new Map<string, ActiveSetup>()
  /** Automatic-plan sessions whose terminal summary was already shown, so it appears once. */
  private readonly autoPlanSummaries = new Set<string>()
  /** Runs asked for with /dev-rover run|resume, waiting for the model to start their dev_rover_run call. */
  private readonly requests = new Map<string, RunRequest>()
  /** Settled when a detached run ends: tests wait on it, the plugin cleanup aborts what is left. */
  readonly running = new Set<Promise<unknown>>()

  /** Shared by every run of this process: the worker sessions it watches carry their run's ledger. */
  readonly replay: CheckReplay
  /** Process-wide registry of task worktree hooks, guarding shell calls even from another plugin instance. */
  readonly hooks: WorktreeHooks
  /** The prompts the gates of this process expect: the `permission.asked` subscription announces them. */
  readonly approvals = new ApprovalPrompts()

  constructor(ctx: Context, replay: CheckReplay = sharedReplay, statuses = new RunStatuses(), hooks: WorktreeHooks = sharedWorktreeHooks) {
    this.ctx = ctx
    this.replay = replay
    this.statuses = statuses
    this.hooks = hooks
  }

  /** A gate of this plugin: `permission.asked` announces its prompt, the gate itself only asserts. */
  private gate(options: Omit<GateOptions, "prompts">): PermissionGate {
    return new PermissionGate(this.ctx, { ...options, prompts: this.approvals })
  }

  async command(sessionID: string, text: string, delivery?: "steer" | "queue"): Promise<void> {
    const notifier = new Notifier(this.ctx, sessionID)
    const invocation = /^\s*setup\s+answer(?:\s|$)/.test(text) ? "/dev-rover setup answer" : ["/dev-rover", text.trim()].filter(Boolean).join(" ")
    let kind: Command["kind"] | undefined
    let subject: string | undefined
    let ack: Acknowledgement | undefined
    const substitutions = new Set<string>()
    const reply = (report: string, failed = false, signal?: AbortSignal, ensureVisible = false, chatLanguage?: string) => notifier.reply(invocation, redactSubstitutions(report, substitutions), {
      title: sessionTitle(kind, subject, failed),
      summarize: kind === "init",
      ...(chatLanguage !== undefined ? { chatLanguage } : {}),
      ensureVisible: ensureVisible || kind === "setup" || kind === "setup-answer" || kind === "init" || kind === "capture",
      ...(delivery ? { delivery } : {}),
      ...(signal ? { signal } : {}),
    })
    try {
      const command = parseCommand(text)
      kind = command.kind
      subject = taskOf(command)
      // The typed command disappears when OpenCode runs it: its first line says it was received and
      // what dev-rover is doing, before any step or reply.
      const previousTitle = (await this.ctx.session.get({ sessionID })).title
      ack = notifier.acknowledge(invocation, firstActivity(command), previousTitle ? { previousTitle } : {})
      // The line is in the session before the step it announces: a turn started by the step must see it,
      // not answer a notice that arrived while it was running with every tool at its disposal.
      await ack.ready()
      await this.dispatch(sessionID, command, notifier, ack, reply, substitutions, delivery)
    } catch (error) {
      if (kind === "capture" || text.trim() === "capture") {
        return notifier.display(formatLine(STATE.blocked, "capture", `failed · ${redactSubstitutions(describeError(error), substitutions)}`))
      }
      const chatLanguage = kind === "init" ? await this.chatLanguageForSession(sessionID).catch(() => "auto") : undefined
      await reply(kind === "init" ? `**dev-rover init failed**\n\n${describeError(error)}` : describeError(error), true, undefined, false, chatLanguage)
    } finally {
      ack?.done()
    }
  }

  /** Stops every run of this location when the plugin unloads; they resume from the tracker. */
  dispose() {
    for (const controller of this.active.values()) controller.abort(PLUGIN_RELOADED)
    for (const { controller } of this.setups.values()) controller.abort()
  }

  private async dispatch(sessionID: string, command: Command, notifier: Notifier, ack: Acknowledgement, reply: CommandReply, substitutions: Set<string>, delivery?: "steer" | "queue"): Promise<void> {
    const trackSubstitution = (value: string) => { if (value) substitutions.add(value) }
    switch (command.kind) {
      case "help":
        return reply(`\`\`\`text\n${USAGE}\n\`\`\``)
      case "setup":
      case "setup-answer":
        return this.dispatchSetup(sessionID, command, notifier, reply, trackSubstitution, delivery)
      case "config":
      case "doctor":
      case "status":
      case "stop":
      case "pr":
        return this.dispatchInspect(sessionID, command, notifier, ack, reply, trackSubstitution)
      case "capture":
        return this.dispatchCapture(sessionID, command, notifier, ack, reply, trackSubstitution, delivery)
      case "bot":
        return this.startBot(sessionID, ack, delivery)
      case "directions":
        return this.startDirections(sessionID, ack, reply, trackSubstitution, delivery)
      case "init":
      case "plan":
      case "explore":
      case "run":
      case "resume":
        return this.dispatchStart(sessionID, command, ack, reply, substitutions, trackSubstitution, delivery)
    }
  }

  /** `setup`, and the answer to a question of its chat wizard. */
  private async dispatchSetup(sessionID: string, command: Extract<Command, { kind: "setup" | "setup-answer" }>, notifier: Notifier, reply: CommandReply, trackSubstitution: (value: string) => void, delivery?: "steer" | "queue"): Promise<void> {
    if (command.kind === "setup") return this.launchSetup(sessionID, command.mode ?? "chat", notifier, reply, trackSubstitution, delivery)
    const chat = this.setups.get(sessionID)?.chat
    if (!chat) return reply("No chat wizard is waiting for an answer. Open one with `/dev-rover setup chat`.")
    if (!chat.answer(command.answer)) return reply("That answer did not match an open question. Use a listed number (such as `#1`), or repeat the question with `/dev-rover setup chat`.")
  }

  /** The commands that read the project: config, doctor, status, stop and pr. */
  private async dispatchInspect(sessionID: string, command: Extract<Command, { kind: "config" | "doctor" | "status" | "stop" | "pr" }>, notifier: Notifier, ack: Acknowledgement, reply: CommandReply, trackSubstitution: (value: string) => void): Promise<void> {
    switch (command.kind) {
      case "config":
        return reply(configTable(await this.project(sessionID, { onSubstitution: trackSubstitution }), command.key, redactCredentialFields))
      case "pr":
        return this.dispatchPull(sessionID, command, notifier, ack, reply, trackSubstitution)
      case "doctor": {
        await ack.step("checking the project")
        let report: DoctorReport
        try {
          report = await this.diagnose(await this.project(sessionID, { onSubstitution: trackSubstitution }), sessionID)
        } catch (error) {
          // The project did not load: name the setting that stops it, rather than the loader's message alone.
          const dir = findProjectDir(await this.sessionDir(sessionID), this.ctx.location.project.directory)
          report = projectFailure(dir, error, { onSubstitution: trackSubstitution })
        }
        return reply(`**dev-rover doctor**\n\n${renderDoctorReport(report)}`)
      }
      case "status":
        return reply(await this.status(await this.project(sessionID, { onSubstitution: trackSubstitution }), command.task))
      case "stop": {
        const project = await this.project(sessionID, { onSubstitution: trackSubstitution })
        const controller = this.active.get(`${project.key}/${command.task}`)
        if (!controller) return reply(`No run of ${command.task} is active in this OpenCode: \`/dev-rover status ${command.task}\` shows where it is.`)
        controller.abort(STOPPED_BY_HUMAN)
        return reply(`Stopping ${command.task} at the next step: the work stays where it is.`)
      }
    }
  }

  /**
   * `/dev-rover pr`: read one pull request of the checkout its url names — the project's own origin
   * or a discovered one, whoever opened it, wherever the head branch lives — remember the evidence,
   * and report where the work stands. `publish <selection>`
   * approves the exact texts of the reviewed head's must-fix findings and posts them as one review,
   * behind the `dev-rover.publish` gate: deterministic, one forge call, and a record written only after
   * it returned. `reply [<selection>]` reads the conversation, shows each new comment with what it
   * asks and what it answers, and posts the replies the human confirms behind the `dev-rover.reply`
   * gate — the model of this session drafts them, nothing else about the step is a model turn. A
   * record that says the live head was explained and the human chose the reviewers runs them on the
   * head, in a throw-away worktree: read-only, and nothing posted to the forge or the tracker. A plain
   * read then hands the session the explanation turn: its playbook and the brief, the patches the
   * budget allowed. `decide` instead asks the verdict in a model turn, because only the model can open
   * the native questions. Every failure is one actionable line and writes nothing beyond the read, so
   * a stored record survives a forge that cannot be read exactly as it was; a failed read starts no
   * turn.
   */
  private async dispatchPull(sessionID: string, command: Extract<Command, { kind: "pr" }>, notifier: Notifier, ack: Acknowledgement, reply: CommandReply, trackSubstitution: (value: string) => void): Promise<void> {
    const read = await this.readPullTarget(sessionID, command, ack, trackSubstitution)
    if (read.kind === "error") return reply(read.message, true)
    const { project, forge, store, repository, catalog, live, record, readReport } = read
    // The approval of the exact texts: the answer comes with the command, so the invocation is
    // deterministic. Every stop — a stale head, an already published one, an empty selection, a
    // declined confirmation — writes nothing, and the one forge call happens after the confirmation.
    if (command.publish !== undefined) {
      await reply(readReport)
      await ack.step("publishing the findings")
      const outcome = await publishFindings(
        {
          config: project.config, forge, store,
          gate: this.gate({ sessionID, announce: (text) => notifier.display(text) }),
        },
        { pull: live, record, answer: command.publish },
      )
      await reply(outcome.text)
      if (outcome.completed) {
        const updated = await store.loadPull(repository, live.number) ?? record
        await this.startPullActions(sessionID, project, catalog, live, updated, "publish")
      }
      return
    }
    // The conversation: what arrived since the last answer, and the replies the human confirms. The
    // read happens in any state; a write is refused on a closed or merged pull request. The session's
    // own model drafts the explanation and the reply, and nothing here charges a development turn.
    if (command.reply !== undefined) {
      return this.dispatchPullReply(
        sessionID, command,
        { project, catalog, forge, config: project.config, store, record, live, readReport },
        notifier, ack, reply,
      )
    }
    // The comments become work: the proposal with the split, then one confirmed development turn on
    // the pull request's own repository, behind the `dev-rover.run` gate.
    if (command.address !== undefined) {
      return this.dispatchPullDevelop(
        sessionID, command,
        { project, catalog, forge, store, record, live, readReport },
        notifier, ack, reply,
      )
    }
    // Only an explanation of this very head that chose the reviewers asks for a review: a moved head
    // is explained again first, and another choice starts nothing.
    if (record.lastExplainedHead === live.headSha && record.nextAction === "review") {
      return this.dispatchPullReview(
        sessionID, repository, catalog,
        { project, store, live, record, readReport },
        ack, reply,
      )
    }
    return this.explainPull(read, command, ack, reply)
  }

  /**
   * A plain read: its report, then its explanation turn. The verdict actions are offered only when
   * `decide` asked for them; `decide` instead starts the turn that asks the verdict, because only the
   * model can open the native questions.
   */
  private async explainPull(read: PullReadRead, command: Extract<Command, { kind: "pr" }>, ack: Acknowledgement, reply: CommandReply): Promise<void> {
    const base = reviewFollowUp(read.readReport, read.record, read.live, read.project.config.pr.language, read.project.config.pr["dev-rover-signature"])
    // An adapter that cannot declare its actions offers none: the report still stands, and the reason is named.
    let actions: readonly VerdictAction[] = []
    let unavailable: string | undefined
    try {
      actions = await read.forge.actions()
    } catch (error) {
      unavailable = describeError(error)
    }
    const step = verdictStep({
      state: read.live.state, merged: read.live.merged, headSha: read.live.headSha,
      ...(read.record.verdict ? { verdict: read.record.verdict } : {}), actions, decide: command.decide === true,
    })
    // A plain read explains, so its report stays the read's: the verdict actions are offered only
    // when `decide` asked for them. A verdict already given, expired, or nothing left to decide is
    // reported either way.
    const lines = step.kind === "offer" && command.decide !== true
      ? []
      : verdictLines(step, { number: read.number, headSha: read.live.headSha })
    if (unavailable !== undefined) lines.push("", `**Verdict** unavailable: ${unavailable}`)
    const report = lines.length > 0 ? `${base}\n${lines.join("\n")}` : base
    // When a turn follows, the report has to be visible before it starts.
    const startsTurn = command.decide === true ? step.kind === "offer" : true
    await reply(report, false, undefined, startsTurn)
    if (command.decide === true) {
      if (step.kind !== "offer") return
      // The questions are native, so only the model can open them: this turn asks the action, the text
      // where the action takes one, and verbatim or refine; the tool asks the one confirmation and acts.
      await this.startVerdict(read.sessionID, {
        number: read.number,
        headSha: read.live.headSha,
        actions: step.actions,
        mergeMethod: read.forge.mergeMethod?.() ?? mergeMethodOf(read.project.repoConfig(read.catalog).forge.options),
        warnNoReview: !hasReviewOn(read.record, read.live.headSha),
        report,
        chatLanguage: read.project.config.chat.language,
      })
      return
    }
    await ack.step("starting the explanation turn")
    await this.startPullExplain(read.sessionID, read.project, read.catalog, read.live, read.previous)
  }

  /**
   * The explanation turn: the same session receives the pr-explain playbook and the brief of this
   * read. A head the last explanation covered goes without commits and patches, so the turn offers
   * the actions without repeating the seven parts; a moved head carries the one line that says what
   * changed.
   */
  private async startPullExplain(
    sessionID: string,
    project: Project,
    catalog: string,
    live: ForgePull,
    previous: PullRecord | undefined,
    options: { redo?: boolean } = {},
  ): Promise<void> {
    const brief = pullExplainBrief({
      pull: live,
      ...(previous ? { previous } : {}),
      options: project.repoConfig(catalog).forge.options,
      ...(options.redo ? { redo: true } : {}),
    })
    const entry = this.ctx.session.instructions?.entry
    if (entry?.remove) await entry.remove({ sessionID, key: PR_ACTIONS_KEY }).catch(() => undefined)
    if (entry) await entry.put({ sessionID, key: PR_EXPLAIN_KEY, value: prExplainContext(brief, project.config.chat.language) })
    // The entry is the turn: while it exists the plugin withdraws every tool but the recorder and the
    // read-only ones, because the brief carries text the pull request's author controls, and the entry
    // leaves the session when the turn ends.
    await this.ctx.session.prompt({ sessionID, text: prExplainKickoff(brief), metadata: { [PR_EXPLAIN_KEY]: true } })
  }

  /**
   * The restricted turn that ends a completed `/dev-rover pr` step: its brief carries only the
   * engine-built action table and state, no forge-authored text, and its entry narrows the tools to
   * the recorder and the read-only ones for exactly that turn. A closed or merged pull request offers
   * no action, so no turn starts.
   */
  private async startPullActions(
    sessionID: string,
    project: Project,
    _catalog: string,
    live: ForgePull,
    record: PullRecord,
    step: PullStep,
  ): Promise<void> {
    const brief = pullStepBrief({ step, pull: live, record })
    if (brief.actions.length === 0) return
    const entry = this.ctx.session.instructions?.entry
    const context = prActionsContext(brief, project.config.chat.language)
    if (entry?.remove) await entry.remove({ sessionID, key: PR_EXPLAIN_KEY }).catch(() => undefined)
    if (entry) await entry.put({ sessionID, key: PR_ACTIONS_KEY, value: context })
    // The action prompt can arrive inside the tool turn that completed the step, where a newly
    // written instruction entry is not rendered yet: carry the brief on the prompt itself too.
    const block = `<context key="${PR_ACTIONS_KEY}">\n${context}\n</context>`
    await this.ctx.session.prompt({
      sessionID,
      text: `${prActionsKickoff(brief)}\n\n${block}`,
      metadata: { [PR_ACTIONS_KEY]: true },
    })
  }

  /**
   * The read every `/dev-rover pr` step starts from: the project, the checkout the url names and its
   * forge, the live pull request and the record it writes. A stop is one line, and a failed read
   * leaves the previous record alone.
   */
  private async readPullTarget(
    sessionID: string,
    command: Extract<Command, { kind: "pr" }>,
    ack: Acknowledgement,
    trackSubstitution: (value: string) => void,
  ): Promise<PullRead> {
    await ack.step("resolving the project")
    const project = await this.project(sessionID, { onSubstitution: trackSubstitution })
    // A url names its repository: the project's own origin, or the one discovered checkout whose
    // origin does. A bare number only ever means the project's own. Anything else is one line.
    const target = resolvePullTarget(project, command)
    if (target.kind === "error") return target
    const forge = project.forgeFor(target.catalog)
    if (!forge) return { kind: "error", message: noForgeLine(target.catalog, target.repository) }
    // The record stays keyed by the url's `owner/repo`: the catalog name is only how the checkout is reached.
    const repository = target.repository
    await ack.step("reading the pull request")
    let live
    try {
      live = await forge.pull?.({ number: command.number })
    } catch (error) {
      return { kind: "error", message: describeError(error) }
    }
    // A forge module that implements open and read only answers `undefined`, never a pull request.
    if (live === undefined) {
      return { kind: "error", message: "The configured forge cannot read pull requests: its module implements open and read only. Point `forge.adapter` at a forge that reads them, such as \"github\"." }
    }
    const store = this.store(project)
    const previous = await store.loadPull(repository, command.number)
    // The conversation answers a pull request this project already read: without its record there is
    // nothing to answer on, and the reply command must not invent the record `/dev-rover pr` writes.
    if (command.reply !== undefined && previous === undefined) {
      return { kind: "error", message: converseTexts(project.config.pr.language).noRecord(command.number) }
    }
    const record = nextPullRecord(previous, live, repository, new Date().toISOString())
    // The record is written only after a successful read: a failed one leaves the previous one alone.
    // The conversation and the development turn write it themselves, once, after their work: a stop
    // after this read (declined, closed, empty, unreadable login, unexpected answer) must leave the
    // stored record untouched.
    if (command.reply === undefined && command.address === undefined) await store.savePull(record)
    const readReport = pullReport({ pull: live, record, ...(previous ? { previous } : {}) })
    return {
      kind: "read", sessionID, number: command.number, project, forge, store, repository, catalog: target.catalog, live, record, readReport,
      ...(previous ? { previous } : {}),
    }
  }

  /** The review of a head the human explained and chose: read-only, and this invocation stops at it. */
  private async dispatchPullReview(
    sessionID: string,
    repository: string,
    catalog: string,
    input: { project: Project; store: StorePort; live: ForgePull; record: PullRecord; readReport: string },
    ack: Acknowledgement,
    reply: CommandReply,
  ): Promise<void> {
    await reply(input.readReport)
    await ack.step("reviewing the pull request")
    const review = await this.reviewHead(sessionID, input.project, input.store, repository, catalog, input.live, input.record)
    await reply(review.text)
    if (review.completed) await this.startPullActions(sessionID, input.project, catalog, input.live, review.record, "review")
  }

  /**
   * One review of a live head, shared by `/dev-rover pr` and the `review` choice of `dev_rover_pr`:
   * the configured reviewers and coordinator in a throw-away worktree, read-only toward the forge,
   * then the fixed report and the publish follow-up of the updated record. A redo bypasses the
   * already-reviewed skip and writes the new review only when every role answered DONE.
   */
  private async reviewHead(
    sessionID: string,
    project: Project,
    store: StorePort,
    repository: string,
    catalog: string,
    live: ForgePull,
    record: PullRecord,
    options: { redo?: boolean } = {},
  ): Promise<{ text: string; completed: boolean; record: PullRecord }> {
    const worker = new SessionWorker(this.ctx, { mainSessionID: sessionID, hooks: this.hooks })
    const outcome = await reviewPull(
      { config: project.config, git: project.git, worker, store, directory: project.dir },
      { pull: live, record, repo: catalog, ...(options.redo ? { redo: true } : {}) },
    )
    // The review report, then what the human can do with its findings: the numbered texts to
    // publish, or the review that already holds them.
    const updated = await store.loadPull(repository, live.number) ?? record
    return {
      text: reviewFollowUp(outcome.text, updated, live, project.config.pr.language, project.config.pr["dev-rover-signature"]),
      completed: outcome.completed === true,
      record: updated,
    }
  }

  /**
   * `/dev-rover pr <n> reply`: the conversation read, the drafts of this session's model, and the
   * replies the human confirms — one forge call per entry and one record write, behind the gate.
   */
  private async dispatchPullReply(
    sessionID: string,
    command: Extract<Command, { kind: "pr" }>,
    input: { project: Project; catalog: string; forge: ForgePort; config: DevRoverConfig; store: StorePort; record: PullRecord; live: ForgePull; readReport: string },
    notifier: Notifier,
    ack: Acknowledgement,
    reply: CommandReply,
  ): Promise<void> {
    await reply(input.readReport)
    await ack.step("reading the conversation")
    let conversation
    try {
      conversation = await input.forge.conversation?.({ number: command.number })
    } catch (error) {
      return reply(describeError(error), true)
    }
    await ack.step("drafting the replies")
    const outcome = await converseReplies(
      {
        config: input.config, forge: input.forge, store: input.store,
        gate: this.gate({ sessionID, announce: (text) => notifier.display(text) }),
        draft: async (entries, language) => {
          const { text } = await this.ctx.session.generate({
            sessionID,
            prompt: conversationPrompt({ number: command.number, entries, language }),
          })
          return parseDrafts(text, entries)
        },
      },
      { pull: input.live, record: input.record, conversation, answer: command.reply ?? "" },
    )
    await reply(outcome.text)
    if (outcome.completed) {
      const updated = await input.store.loadPull(input.record.repository, input.live.number) ?? input.record
      await this.startPullActions(sessionID, input.project, input.catalog, input.live, updated, "reply")
    }
  }

  /**
   * `/dev-rover pr <n> address`: the new human comments become a development turn. The proposal
   * writes nothing; the corrected list is confirmed once and the engine charges the run, develops
   * only the pull request's repository, runs the declared checks, publishes the branch and reviews
   * the new head again. No reply and no review is written on the pull request.
   */
  private async dispatchPullDevelop(
    sessionID: string,
    command: Extract<Command, { kind: "pr" }>,
    input: { project: Project; catalog: string; forge: ForgePort; store: StorePort; record: PullRecord; live: ForgePull; readReport: string },
    notifier: Notifier,
    ack: Acknowledgement,
    reply: CommandReply,
  ): Promise<void> {
    await reply(input.readReport)
    await ack.step("reading the conversation")
    let conversation
    try {
      conversation = await input.forge.conversation?.({ number: command.number })
    } catch (error) {
      return reply(describeError(error), true)
    }
    await ack.step(command.address === "" ? "proposing the development" : "developing the pull request")
    const worker = new SessionWorker(this.ctx, { mainSessionID: sessionID, hooks: this.hooks })
    const outcome = await developPull(
      {
        config: input.project.config,
        tracker: input.project.tracker,
        git: input.project.git,
        checks: input.project.checks,
        worker,
        store: input.store,
        gate: this.gate({ sessionID, announce: (text) => notifier.display(text) }),
        forge: input.forge,
        ...(input.project.ci ? { ci: input.project.ci } : {}),
        directory: input.project.dir,
        repoConfig: (repo) => input.project.repoConfig(repo),
      },
      { pull: input.live, record: input.record, conversation, answer: command.address ?? "" },
    )
    await reply(outcome.text)
    if (outcome.completed) {
      let fresh = input.live
      try {
        fresh = await input.forge.pull?.({ number: input.live.number }) ?? input.live
      } catch {
        // The step completed; a failed re-read keeps the live pull request the command read.
      }
      const updated = await input.store.loadPull(input.record.repository, input.live.number) ?? input.record
      await this.startPullActions(sessionID, input.project, input.catalog, fresh, updated, "address")
    }
  }

  /** The decision turn: the model asks the native questions and calls `dev_rover_pr`. */
  private async startVerdict(sessionID: string, decision: PrDecision): Promise<void> {
    await this.ctx.session.prompt({
      sessionID,
      text: `/dev-rover pr ${decision.number} · verdict`,
      metadata: {
        [PR_DECISION_KEY]: {
          number: decision.number,
          headSha: decision.headSha,
          actions: [...decision.actions],
          mergeMethod: decision.mergeMethod,
          warnNoReview: decision.warnNoReview,
          report: decision.report,
          ...(decision.chatLanguage !== undefined ? { chatLanguage: decision.chatLanguage } : {}),
        },
      },
    })
  }

  /** The capture command: an agent turn, or the answers a typed description already holds. */
  private async dispatchCapture(sessionID: string, command: Extract<Command, { kind: "capture" }>, notifier: Notifier, ack: Acknowledgement, reply: CommandReply, trackSubstitution: (value: string) => void, delivery?: "steer" | "queue"): Promise<void> {
    if (command.description === undefined) return this.startCapture(sessionID, ack, delivery)
    await ack.step("resolving the project")
    const project = await this.project(sessionID, { onSubstitution: trackSubstitution })
    const resolved = resolveAdapter("tracker", project.config.tracker, { projectDir: project.dir, packages: project.config.adapters })
    const { session } = this.ctx
    await ack.step("validating and writing")
    const result = await capture({
      config: project.config, tracker: project.tracker,
      gate: this.gate({ sessionID, announce: (text) => notifier.display(text) }),
      trackerOptions: resolved.options, adapter: resolved.name,
      ask: captureQuestions(this.ctx, sessionID),
      async prepare(input) {
        // Transient generation uses this session's model without adding a turn.
        // https://opencode.ai/docs/build/plugins/server#sessions
        const { text } = await session.generate({ sessionID, prompt: draftPrompt(input) })
        return extractReport(text)
      },
    }, command.description)
    if (result.status === "not-approved") return reply("Capture not approved; nothing was created. Revise the description and run `/dev-rover capture` again.")
    return reply(captureWritten(result))
  }

  /** The commands that start work: init, plan, explore, and the run requests. */
  private async dispatchStart(sessionID: string, command: Extract<Command, { kind: "init" | "plan" | "explore" | "run" | "resume" }>, ack: Acknowledgement, reply: CommandReply, substitutions: Set<string>, trackSubstitution: (value: string) => void, delivery?: "steer" | "queue"): Promise<void> {
    switch (command.kind) {
      case "init": {
        const dir = await this.sessionDir(sessionID)
        await ack.step("writing the starter configuration")
        const notes = command.repo
          ? await initRepo(path.resolve(dir, command.repo))
          : await this.initNotes(sessionID, dir, ack)
        return reply(initReport(notes), false, undefined, false, await this.chatLanguageIn(dir))
      }
      case "plan":
        if (command.auto) return this.startAutoPlan(sessionID, command.task, ack, delivery)
        return this.startPlan(sessionID, command.task, ack, delivery)
      case "explore":
        return this.startExplore(sessionID, command.source, ack, delivery)
      case "run":
      case "resume": {
        // The binding is checked before the request reaches the model: a session that hosts a
        // conversation (or another phase) must refuse at once, without a launch approval.
        await checkSession(this.sessionStore(), sessionID, "run")
        // The run lives in a tool call, so the session stays busy while it works: the model only starts it.
        this.requests.set(sessionID, { command, substitutions, onSubstitution: trackSubstitution })
        const invocation = `/dev-rover ${command.kind} ${command.task}`
        await ack.step("requesting the run")
        await this.ctx.session.prompt({
          sessionID, text: invocation,
          metadata: { [RUN_REQUEST_KEY]: { task: command.task } },
          ...(delivery ? { delivery } : {}),
        })
        return
      }
    }
  }

  /** The project part of init: the starter configuration, then the drive modes proposed for this session. */
  private async initNotes(sessionID: string, dir: string, ack: Acknowledgement): Promise<string[]> {
    const notes = await initProject(dir)
    await ack.step("proposing the drive modes")
    return [...notes, ...await this.initDriveModes(sessionID, dir)]
  }

  /**
   * The dev_rover_run tool: the run requested in this session, start to stop or done. The session stays
   * busy the whole time; progress goes to the tool's card, and the result is the card for the human.
   */
  async runTool(input: unknown, call: RunCall): Promise<{ content: string; metadata: Record<string, unknown> }> {
    const task = typeof (input as { task?: unknown })?.task === "string" ? (input as { task: string }).task : ""
    const request = this.requests.get(call.sessionID)
    if (request?.command.task !== task) {
      return { content: "No dev-rover run was requested in this session for that work item. The human starts one with `/dev-rover run <ID>` or `/dev-rover resume <ID>`.", metadata: {} }
    }
    this.requests.delete(call.sessionID)
    const { command, substitutions, onSubstitution } = request
    // The card is an ephemeral event: a resumed run opens it with the tail of the turn it goes on
    // with, and every line is also appended to a file the human can read at any time.
    const log = new RunLog(task)
    const status = this.statuses.begin(call.sessionID, task)
    const observe = runProgress(status)
    const card = new ToolNotifier(this.ctx, call.sessionID, call.progress, {
      log, observe: (id, event) => { if (id === task) observe(event) },
      // The session gets the same stage lines, with the values the run resolved taken out.
      redact: (text) => redactSubstitutions(text, substitutions),
    })
    if (command.kind === "resume") card.seed(log.tail(RESUME_TAIL_LINES))
    const invocation = `/dev-rover ${command.kind} ${task}`
    const options = { overrides: command.overrides, onSubstitution }
    const preview = (lines: string[]) => redactSubstitutions(lines.join("\n"), substitutions)
    const source = { messageID: call.messageID, id: call.id }
    let report: string
    try {
      report = await this.isContainerTask(call.sessionID, task)
        ? await this.launchContainer({ sessionID: call.sessionID, id: task, notifier: card, invocation, options, preview, yes: command.kind === "run" && command.yes, source, turn: call.signal })
        : await this.launch({ sessionID: call.sessionID, taskId: task, notifier: card, invocation, kind: command.kind, start: async (deps, project) => {
          if (command.kind === "resume") return resumeRun(deps, task, command.overrides)
          const launch = await this.confirm(deps, project, task, preview, command.yes)
          return startRun(deps, task, launch)
        }, options, source, turn: call.signal })
    } catch (error) {
      await card.beacon(task, "waiting", "did not start")
      report = didNotStart(task, describeError(error), invocation)
    } finally {
      card.dispose()
      status.clear()
    }
    // The stage lines are in the session before the closing card starts its turn.
    await card.flush()
    return { content: redactSubstitutions(report, substitutions), metadata: { devRover: { log: card.lines } } }
  }

  /**
   * `setup` and `setup chat`: the wizard asks its questions in chat, one at a time. A native form
   * created by a plugin tool reaches Desktop without the `location` its client stores forms under,
   * so Desktop never draws it; a chat question is a normal command reply and always appears.
   */
  private async launchSetup(
    sessionID: string, mode: "chat" | "cancel", notifier: Notifier, reply: CommandReply,
    trackSubstitution: (value: string) => void, delivery?: "steer" | "queue",
  ) {
    const current = this.setups.get(sessionID)
    if (mode === "cancel") {
      if (!current) return reply("No setup is open in this session.")
      current.controller.abort()
      this.setups.delete(sessionID)
      return reply("**dev-rover setup cancelled.** Unsaved changes were discarded.")
    }
    if (current) {
      if (!await current.chat?.repeat()) await reply("Setup is preparing the next question. Wait for it to appear in chat.")
      return
    }
    const controller = new AbortController()
    const values = new Set<string>()
    const post = (label: string, report: string) => notifier.reply(label, redactSubstitutions(report, values), {
      title: "dev-rover setup", summarize: false, ensureVisible: true, signal: controller.signal, ...(delivery ? { delivery } : {}),
    })
    // A question is recorded as the command that shows it, `/dev-rover setup chat`: it repeats the current
    // question. The human's answer stays out of the transcript, so a free-text value (a token, a path) is
    // not written there. Recording the question as `/dev-rover setup answer` instead left a command with
    // no value in the transcript, and a model rendering the reply could read that as the human's own
    // incomplete command and answer it, hiding the question.
    const chat = new SetupChat((report) => post("/dev-rover setup chat", report), controller.signal)
    const active: ActiveSetup = { controller, chat }
    this.setups.set(sessionID, active)
    const run = (async () => {
      try {
        const report = await this.setupWizard(
          sessionID, (questions) => chat.ask(questions), controller.signal,
          (value) => { trackSubstitution(value); if (value) values.add(value) },
          (text) => redactSubstitutions(text, values),
        )
        if (!controller.signal.aborted) await post("dev-rover setup · result", report)
      } catch (error) {
        if (!controller.signal.aborted) await post("dev-rover setup · result", `**dev-rover setup could not complete**\n\n${describeError(error)}`)
      } finally {
        if (this.setups.get(sessionID) === active) this.setups.delete(sessionID)
      }
    })()
    this.running.add(run)
    void run.finally(() => this.running.delete(run))
  }

  /** The wizard itself: read the project, ask, write, then diagnose and report. */
  private async setupWizard(
    sessionID: string,
    ask: (questions: SetupQuestion[]) => Promise<string[][] | undefined>,
    signal: AbortSignal,
    onSubstitution: (value: string) => void,
    redact: (text: string) => string,
  ): Promise<string> {
    const main = await this.ctx.session.get({ sessionID })
    const dir = path.resolve(findProjectDir(main.location?.directory ?? this.ctx.location.directory, this.ctx.location.project.directory))
    const models = await this.offeredModels(dir)
    const userFile = defaultUserConfigPath()
    const tools = new OpenCodeTools(this.ctx, sessionID)
    const options = { userConfigPath: userFile, onSubstitution, tools, signal }
    const session = main.model ? { providerID: String(main.model.providerID), id: String(main.model.id) } : undefined
    return setup({
      dir, userFile, models, proposal: proposeDriveModes(models, session) ?? {}, onSubstitution,
      signal,
      ask,
      render: redactCredentialFields,
      redact,
      validate: (draft) => {
        const project = openProject(dir, { ...options, ...draft.options })
        // Only the repositories that took part in the setup: the root and the ones with a repo.jsonc.
        const repos = [DEFAULT_REPO, ...project.discovered.filter((hit) => existsSync(path.join(hit.path, ".dev-rover", "repo.jsonc"))).map((hit) => hit.name)]
        for (const repo of repos) {
          const config = project.repoConfig(repo)
          for (const port of ["ci", "release"] as const) resolveAdapter(port, config[port], { projectDir: dir, packages: project.config.adapters })
        }
      },
      diagnose: (draft) => this.diagnose(openProject(dir, { ...options, ...draft?.options }), sessionID),
      testTracker: async (draft, id) => {
        const project = openProject(dir, { ...options, ...draft.options })
        const resolved = resolveAdapter("tracker", project.config.tracker, { projectDir: dir, packages: project.config.adapters })
        const safe = safeTrackerTest("tracker", resolved, project.config.tracker.options)
        if (!safe.allowed) throw new Error(safe.reason)
        const task = await project.tracker.fetch(id)
        return `Read ${task.id} · ${task.title}\nStatus: ${task.status}\nAcceptance criteria found: ${task.acceptanceCriteria.length}. No work item was changed.`
      },
    })
  }

  private async diagnose(project: Project, sessionID: string): Promise<DoctorReport> {
    const location = { directory: project.dir }
    const models = (await this.ctx.model.list({ location })).data.map((m) => `${m.providerID}/${m.id}`)
    const skills = (await this.ctx.skill.list({ location })).data.map((s) => String(s.id))
    const tools = new OpenCodeTools(this.ctx, sessionID)
    return doctor({ project, models, skills, tools: (server) => tools.tools(server) })
  }

  // ── bot: a conversation about the installed package ────────────────────

  /**
   * `/dev-rover bot`: one agent turn in this session, opened by the greeting the plugin computes
   * from the installed package. No project is opened: it works before a project is configured, and
   * a session that already hosts a phase is refused before anything is posted.
   */
  private async startBot(sessionID: string, ack: Acknowledgement, delivery?: "steer" | "queue") {
    const sessions = this.sessionStore()
    await checkSession(sessions, sessionID, "bot")
    const root = packageRoot()
    const installed = readPackageVersion(root)
    const lastSeen = lastSeenOf(await this.ctx.storage.get(LAST_SEEN_KEY))
    const greeting = renderGreeting(whatsNew(readChangelog(root), installed, lastSeen))
    const chatLanguage = await this.chatLanguageForSession(sessionID)
    await bindSession(sessions, sessionID, "bot")
    await this.ctx.session.instructions.entry.put({ sessionID, key: "dev-rover", value: botContext(greeting, chatLanguage) })
    await ack.step("starting the greeting turn")
    await this.ctx.session.prompt({
      sessionID,
      text: "/dev-rover bot: greet the human with the installed version and the changelog entries in the dev-rover context, then answer their questions about dev-rover and its releases. Follow the dev-rover bot playbook; start no work.",
      ...(delivery ? { delivery } : {}),
    })
    // The greeting turn is admitted: the next bot in this installation has seen this version.
    await this.ctx.storage.set(LAST_SEEN_KEY, installed as never)
  }

  /** The dev_rover_docs tool: one document shipped with the installed package, or why it is absent. */
  async docsTool(input: unknown): Promise<string> {
    const name = typeof (input as { name?: unknown } | null)?.name === "string" ? (input as { name: string }).name : ""
    const result = readDocument(name)
    return result.ok ? result.text : result.message
  }

  // ── explore and plan: the main session's model interviews the human ─────

  /**
   * A bare capture: one agent turn in this session. The playbook travels in the prompt text, never
   * in `session.instructions.entry`, so a plan or an explore in progress keeps its own.
   */
  private async startCapture(sessionID: string, ack: Acknowledgement, delivery?: "steer" | "queue") {
    // Fail with the usual command reply when the project cannot be used, before an agent turn starts.
    await ack.step("resolving the project")
    const project = await this.project(sessionID)
    await ack.step("starting the capture turn")
    await this.ctx.session.prompt({
      sessionID,
      text: capturePrompt(project.config.tracker.language, project.config.chat.language),
      ...(delivery ? { delivery } : {}),
    })
  }

  /**
   * `/dev-rover directions`: no tracker interaction. The plugin explains directions, lists every
   * existing file grouped by level, offers the four choices, then starts the guided conversation in
   * this session. The `dev_rover_directions` tool is the only writer and always asks its gate.
   */
  private async startDirections(
    sessionID: string,
    ack: Acknowledgement,
    reply: CommandReply,
    trackSubstitution: (value: string) => void,
    delivery?: "steer" | "queue",
  ) {
    await ack.step("resolving the project")
    const project = await this.project(sessionID, { onSubstitution: trackSubstitution })
    await ack.step("listing directions")
    const repositories = directionsRepositories(project)
    const existing = listDirections(project.dir, repositories)
    await reply(directionsOpening(existing, project.dir), false, undefined, true)
    const brief = directionsBrief(project, repositories, existing)
    await this.ctx.session.instructions.entry.put({
      sessionID, key: DIRECTIONS_KEY,
      value: phaseContext("directions", brief, await this.phaseSkills("directions", project.dir), project.config.chat.language),
    })
    await ack.step("starting the directions conversation")
    // The entry is the turn: while it exists the plugin withdraws every tool but the read-only reads,
    // the native question and the one directions writer, and the entry leaves the session when the turn ends.
    await this.ctx.session.prompt({ sessionID, text: DIRECTIONS_KICKOFF, metadata: { [DIRECTIONS_KEY]: true }, ...(delivery ? { delivery } : {}) })
  }

  /** The dev_rover_directions tool: validation, the directions guard, the human gate, the write or delete. */
  async directionsTool(input: unknown, call: { sessionID: string } & Partial<ToolSource>): Promise<string> {
    try {
      if (await isWorkerSession(this.ctx, call.sessionID)) {
        return "dev_rover_directions cannot run in a dev-rover worker session: nobody is there to approve a directions change."
      }
      const parsed = directionsToolInput(input)
      if ("error" in parsed) return parsed.error
      const project = await this.project(call.sessionID)
      const source = call.messageID !== undefined && call.id !== undefined ? { messageID: call.messageID, id: call.id } : undefined
      const outcome = await applyDirectionsChange(
        {
          projectDir: project.dir,
          repositories: directionsRepositories(project),
          gate: this.gate({ sessionID: call.sessionID, ...(source ? { source } : {}) }),
        },
        parsed.input,
      )
      return describeDirectionsChange(outcome)
    } catch (error) {
      return describeError(error)
    }
  }

  /**
   * `/dev-rover plan <ID> --auto`: validate and load directions before any preflight or child session,
   * then either open the one questioner and one answerer as read-only native children of this plan
   * session or propagate the automatic plan to a container's eligible direct sub-issues one after
   * another in the same session. The work item is written only by the unchanged `dev_rover_plan` path
   * after the human approves.
   */
  private async startAutoPlan(sessionID: string, id: string, ack: Acknowledgement, delivery?: "steer" | "queue") {
    await ack.step("resolving the project")
    const project = await this.project(sessionID)
    await ack.step("validating directions")
    let directions
    try {
      directions = loadDirections({
        projectDir: project.dir,
        repositories: directionsRepositories(project),
        targets: [".", ...project.repos.map((repo) => repo.name)],
      })
    } catch (error) {
      throw new Refusal(`automatic plan cannot start: ${describeError(error)}`)
    }
    await ack.step("reading the work item")
    const target = await planContainerAuto(this.planDeps(project, sessionID), id)
    if (target.kind === "single") {
      return this.startSingleAutoPlan({ project, sessionID, id, directions: directions.entries, ack, delivery })
    }
    const store = this.store(project)
    const batch = newAutoPlanBatch({
      containerId: target.container.id,
      planSessionId: sessionID,
      eligible: target.eligible.map((task) => ({ id: task.id, title: task.title })),
      skipped: target.skipped,
      directions: directions.entries,
    })
    await this.postBatchNotice(sessionID, renderAutoPlanBatchOpening(batch))
    if (target.eligible.length === 0) return
    await bindSession(this.store(project), sessionID, "plan")
    await store.saveAutoPlanBatch(batch)
    await ack.step("opening the automatic planner")
    const planSkills = await this.phaseSkills("plan", project.dir)
    const first = target.eligible[0]!
    try {
      await this.activateBatchChild({ project, sessionID, batch, childId: first.id, planSkills })
    } catch (error) {
      const reason = describeError(error)
      const stopped = batchStopped(batch, first.id, reason)
      await this.closeBatch(project, sessionID, stopped, { summaryChild: first.id, stopRecord: { childId: first.id, reason } })
      return
    }
    await ack.step("starting the plan turn")
    await this.ctx.session.prompt({
      sessionID,
      text: `/dev-rover plan ${id} --auto: start the automatic plan of its sub-issue ${first.id}. Follow the dev-rover auto-plan playbook in the dev-rover context; advance with the dev_rover_auto_plan tool and deliver the validated draft with the unchanged dev_rover_plan tool.`,
      ...(delivery ? { delivery } : {}),
    })
  }

  /** The ordinary single-item automatic plan: the work item, its parent context and its own helper pair. */
  private async startSingleAutoPlan(input: {
    project: Project
    sessionID: string
    id: string
    directions: DirectionsEntry[]
    ack: Acknowledgement
    delivery?: "steer" | "queue"
  }) {
    const { project, sessionID, id, directions, ack, delivery } = input
    const brief = await startPlan(this.planDeps(project, sessionID), id)
    const parentTask = brief.parent?.task
    const parent: AutoPlanParent | undefined = parentTask
      ? { id: parentTask.id, title: parentTask.title, description: parentTask.description, acceptanceCriteria: parentTask.acceptanceCriteria }
      : undefined
    await ack.step("opening the automatic planner")
    const planSkills = await this.phaseSkills("plan", project.dir)
    const children = await openAutoPlanChildren(this.ctx, { mainSessionID: sessionID, directory: project.dir, taskId: id, skills: planSkills })
    const store = this.store(project)
    await store.saveAutoPlan(newAutoPlanRecord({
      taskId: id,
      planSessionId: sessionID,
      questionerSessionId: children.questionerSessionId,
      answererSessionId: children.answererSessionId,
      brief,
      directions,
      ...(parent ? { parent } : {}),
    }))
    await this.ctx.session.instructions.entry.put({
      sessionID,
      key: AUTO_PLAN_KEY,
      value: autoPlanContext({ brief, directions: directions.map((entry) => ({ scope: entry.scope, target: entry.target, path: entry.path })) }, planSkills, project.config.chat.language),
    })
    await ack.step("starting the plan turn")
    await this.ctx.session.prompt({
      sessionID,
      text: `/dev-rover plan ${id} --auto: start the automatic plan of this work item. Follow the dev-rover auto-plan playbook in the dev-rover context; advance with the dev_rover_auto_plan tool and deliver the validated draft with the unchanged dev_rover_plan tool.`,
      ...(delivery ? { delivery } : {}),
    })
  }

  /** Binds one eligible child of a container batch in the same plan session with a fresh read-only helper pair. */
  private async activateBatchChild(input: {
    project: Project
    sessionID: string
    batch: AutoPlanBatchRecord
    childId: string
    planSkills: string
  }): Promise<AutoPlanBatchRecord> {
    const { project, sessionID, batch, childId } = input
    const brief = await startPlan(this.planDeps(project, sessionID), childId)
    const parentTask = brief.parent?.task
    const parent: AutoPlanParent | undefined = parentTask
      ? { id: parentTask.id, title: parentTask.title, description: parentTask.description, acceptanceCriteria: parentTask.acceptanceCriteria }
      : undefined
    const children = await openAutoPlanChildren(this.ctx, { mainSessionID: sessionID, directory: project.dir, taskId: childId, skills: input.planSkills })
    const store = this.store(project)
    await store.saveAutoPlan(newAutoPlanRecord({
      taskId: childId,
      planSessionId: sessionID,
      questionerSessionId: children.questionerSessionId,
      answererSessionId: children.answererSessionId,
      brief,
      directions: batch.directions,
      ...(parent ? { parent } : {}),
    }))
    const active = batchActivate(batch, childId)
    await store.saveAutoPlanBatch(active)
    await this.ctx.session.instructions.entry.put({
      sessionID,
      key: AUTO_PLAN_KEY,
      value: autoPlanContext({
        brief,
        directions: batch.directions.map((entry) => ({ scope: entry.scope, target: entry.target, path: entry.path })),
        batch: { containerId: batch.containerId, position: active.planned.length + 1, total: active.eligible.length, child: childId },
      }, input.planSkills, project.config.chat.language),
    })
    return active
  }

  /** Posts one engine-rendered batch notice: read-only, visible to the human, never in a model request or turn. */
  private async postBatchNotice(sessionID: string, text: string): Promise<void> {
    await this.ctx.session.synthetic({
      sessionID, text, description: text, resume: false,
      metadata: { [BACKGROUND_NOTICE_KEY]: true, [AUTO_PLAN_TRANSCRIPT_KEY]: true },
    })
  }

  /** Clears the active plan of a batch session without changing its plan binding. */
  private async clearActivePlan(sessionID: string): Promise<void> {
    const sessions = this.sessionStore()
    const record = await sessions.loadSession(sessionID)
    if (!record?.activePlan) return
    delete record.activePlan
    await sessions.saveSession(record)
  }

  /** Ends a container batch: persists its state, clears the active plan and auto-plan context, shows the per-child summary and the final report. */
  private async closeBatch(
    project: Project,
    sessionID: string,
    batch: AutoPlanBatchRecord,
    options: { summaryChild?: string; stopRecord?: { childId: string; reason: string } } = {},
  ): Promise<void> {
    const store = this.store(project)
    await store.saveAutoPlanBatch(batch)
    if (options.stopRecord) await stopAutoPlanRecord(store, options.stopRecord.childId, sessionID, options.stopRecord.reason)
    await this.clearActivePlan(sessionID)
    await this.ctx.session.instructions.entry.remove({ sessionID, key: AUTO_PLAN_KEY }).catch(() => {})
    if (options.summaryChild) await this.showAutoPlanSummary(project, sessionID, options.summaryChild)
    await this.postBatchNotice(sessionID, renderAutoPlanBatchReport(batch))
  }

  private async startPlan(sessionID: string, id: string, ack: Acknowledgement, delivery?: "steer" | "queue") {
    await ack.step("resolving the project")
    const project = await this.project(sessionID)
    await ack.step("reading the work item")
    const brief = await startPlan(this.planDeps(project, sessionID), id)
    await this.ctx.session.instructions.entry.put({ sessionID, key: "dev-rover", value: phaseContext("plan", brief, await this.phaseSkills("plan", project.dir), project.config.chat.language) })
    await ack.step("starting the plan turn")
    await this.ctx.session.prompt({
      sessionID,
      text: `/dev-rover plan ${id}: start the plan of this work item. Follow the dev-rover plan playbook in the dev-rover context, from the echo; deliver with the dev_rover_plan tool.`,
      ...(delivery ? { delivery } : {}),
    })
  }

  private async startExplore(sessionID: string, source: Extract<Command, { kind: "explore" }>["source"], ack: Acknowledgement, delivery?: "steer" | "queue") {
    await ack.step("resolving the project")
    const project = await this.project(sessionID)
    await ack.step(source.kind === "work-item" ? "reading the work item" : "shaping the idea")
    const brief = await startExplore(this.exploreDeps(project, sessionID), source)
    await this.ctx.session.instructions.entry.put({ sessionID, key: "dev-rover", value: phaseContext("explore", brief, await this.phaseSkills("explore", project.dir), project.config.chat.language) })
    const what = exploreWhat(source)
    await ack.step("starting the explore turn")
    await this.ctx.session.prompt({
      sessionID,
      text: `/dev-rover explore: explore ${what}. Follow the dev-rover explore playbook in the dev-rover context, from the echo; deliver with the dev_rover_explore tool.`,
      ...(delivery ? { delivery } : {}),
    })
  }

  /** The skills of a phase, put in the main session's context with its playbook. */
  private async phaseSkills(phase: "explore" | "plan" | "directions", directory: string): Promise<string> {
    const available = (await this.ctx.skill.list({ location: { directory } })).data.map((s) => ({ id: String(s.id), path: String(s.path), content: s.content }))
    return skillsSection(PHASE_SKILLS[phase], available)
  }

  /** The dev_rover_capture tool of a bare capture: validation, the native form, the human gate, the write. */
  async captureTool(input: unknown, call: { sessionID: string; signal?: AbortSignal } & ToolSource): Promise<string> {
    try {
      const { title, description } = captureInput(input)
      // A worker session runs unattended: its gate could never be answered, and repository content can ask for one.
      if (await isWorkerSession(this.ctx, call.sessionID)) {
        return "dev_rover_capture cannot run in a dev-rover worker session: nobody is there to approve a work item. Report BLOCKED with what should be recorded; the human runs `/dev-rover capture` in their own session."
      }
      const project = await this.project(call.sessionID)
      const resolved = resolveAdapter("tracker", project.config.tracker, { projectDir: project.dir, packages: project.config.adapters })
      const result = await capture(
        {
          config: project.config, tracker: project.tracker, gate: this.gate({ sessionID: call.sessionID, source: call }),
          trackerOptions: resolved.options, adapter: resolved.name,
          ask: captureQuestions(this.ctx, call.sessionID, call.signal ? { signal: call.signal } : {}),
        },
        description,
        { title },
      )
      if (result.status === "not-approved") return "The human did not approve what would be written. Ask what to change, revise the summary, and submit it again."
      return captureToolResult(result)
    } catch (error) {
      if (call.signal?.aborted) throw error
      return describeError(error)
    }
  }

  /** The dev_rover_plan tool: validation, the human gate, the write, and a container batch's next sub-issue or final report. */
  async planTool(input: unknown, call: { sessionID: string } & ToolSource): Promise<string> {
    let project: Project | undefined
    let batch: AutoPlanBatchRecord | undefined
    let currentChildId: string | undefined
    try {
      if (await isWorkerSession(this.ctx, call.sessionID)) {
        return "dev_rover_plan cannot run in a dev-rover worker or child session: only the main plan session writes a plan."
      }
      const bound = await this.sessionStore().loadSession(call.sessionID)
      project = await this.project(call.sessionID)
      const store = this.store(project)
      const loadedBatch = await store.loadAutoPlanBatch(call.sessionID)
      if (loadedBatch?.status === "active" && bound?.activePlan && loadedBatch.current === bound.activePlan.id) {
        batch = loadedBatch
        currentChildId = bound.activePlan.id
      }
      const outcome = await submitPlan(this.planDeps(project, call.sessionID, call), input)
      if (!batch || !currentChildId) return await this.finishSinglePlanTool(project, call.sessionID, outcome, bound?.activePlan?.id)
      const activeBatch = batch
      const childId = currentChildId
      batch = undefined
      currentChildId = undefined
      return await this.finishBatchPlanTool({ project, sessionID: call.sessionID, batch: activeBatch, childId, outcome })
    } catch (error) {
      return await this.planToolError(error, call.sessionID, project, batch, currentChildId)
    }
  }

  private async finishSinglePlanTool(project: Project, sessionID: string, outcome: PlanOutcome, activePlanId?: string): Promise<string> {
    if (outcome.status === "written") {
      await this.ctx.session.instructions.entry.remove({ sessionID, key: AUTO_PLAN_KEY }).catch(() => {})
    }
    if ((outcome.status === "written" || outcome.status === "not-approved") && activePlanId) {
      await this.showAutoPlanSummary(project, sessionID, activePlanId)
    }
    return describePlan(outcome)
  }

  private async finishBatchPlanTool(input: {
    project: Project
    sessionID: string
    batch: AutoPlanBatchRecord
    childId: string
    outcome: PlanOutcome
  }): Promise<string> {
    const { project, sessionID, batch, childId, outcome } = input
    if (outcome.status === "rejected") return describePlan(outcome)
    if (outcome.status === "not-approved") {
      await this.stopBatchChild(project, sessionID, batch, childId, "the approval gate was declined", true)
      return `${describePlan(outcome)} Automatic plan stopped: no later sub-issue starts.`
    }
    const planned = batchPlanned(batch, childId)
    await this.showAutoPlanSummary(project, sessionID, childId)
    const next = batchNextChild(planned)
    if (!next) {
      await this.closeBatch(project, sessionID, batchComplete(planned))
      return `${describePlan(outcome)} Automatic plan batch complete.`
    }
    try {
      const planSkills = await this.phaseSkills("plan", project.dir)
      await this.activateBatchChild({ project, sessionID, batch: planned, childId: next.id, planSkills })
      return `${describePlan(outcome)} Next sub-issue: ${next.id}. Continue with dev_rover_auto_plan for it now; no new human command is needed.`
    } catch (error) {
      const reason = describeError(error)
      await this.stopBatchChild(project, sessionID, planned, next.id, reason, true)
      return `${reason} Automatic plan stopped: no later sub-issue starts.`
    }
  }

  private async stopBatchChild(
    project: Project,
    sessionID: string,
    batch: AutoPlanBatchRecord,
    childId: string,
    reason: string,
    stopRecord: boolean,
  ): Promise<void> {
    const stopped = batchStopped(batch, childId, reason)
    await this.closeBatch(project, sessionID, stopped, {
      summaryChild: childId,
      ...(stopRecord ? { stopRecord: { childId, reason } } : {}),
    })
  }

  private async planToolError(
    error: unknown,
    sessionID: string,
    project: Project | undefined,
    batch: AutoPlanBatchRecord | undefined,
    currentChildId: string | undefined,
  ): Promise<string> {
    const reason = describeError(error)
    if (project && batch?.status === "active" && currentChildId) {
      try {
        await this.stopBatchChild(project, sessionID, batch, currentChildId, reason, true)
      } catch (closeError) {
        console.error(`[dev-rover] could not close the automatic plan batch of session ${sessionID}: ${String(closeError)}`)
      }
    }
    return reason
  }

  /** The dev_rover_auto_plan tool: advances the opted-in dialogue by one call, and closes a container batch at its first stop. */
  async autoPlanTool(input: unknown, call: { sessionID: string; signal?: AbortSignal } & Partial<ToolSource>): Promise<string> {
    let project: Project | undefined
    let taskId: string | undefined
    let batch: AutoPlanBatchRecord | undefined
    try {
      if (await isWorkerSession(this.ctx, call.sessionID)) {
        return "dev_rover_auto_plan cannot run in a dev-rover worker or child session: only the main plan session drives the automatic plan."
      }
      const sessions = this.sessionStore()
      const session = await sessions.loadSession(call.sessionID)
      if (!session || session.kind !== "plan" || !session.activePlan) {
        return "dev_rover_auto_plan runs only in a /dev-rover plan session. Start automatic planning with `/dev-rover plan <ID> --auto`."
      }
      taskId = session.activePlan.id
      const parsed = autoPlanToolInput(input)
      if ("error" in parsed) return parsed.error
      const loadedProject = await this.project(call.sessionID)
      project = loadedProject
      const store = this.store(loadedProject)
      batch = await store.loadAutoPlanBatch(call.sessionID)
      const record = await store.loadAutoPlan(session.activePlan.id, call.sessionID)
      if (!record) return `No automatic plan is in progress in this session for ${session.activePlan.id}: start one with \`/dev-rover plan ${session.activePlan.id} --auto\` in a new session.`
      const children = createAutoPlanChildPort(this.ctx, {
        questionerSessionId: record.questionerSessionId,
        answererSessionId: record.answererSessionId,
      }, call.signal ? { signal: call.signal } : {})
      const result = await advanceAutoPlan({
        store,
        taskId: record.taskId,
        planSessionId: call.sessionID,
        children,
        verification: {
          projectDir: loadedProject.dir,
          repos: [
            { name: DEFAULT_REPO, path: loadedProject.dir },
            ...loadedProject.discovered.map((hit) => ({ name: hit.name, path: hit.path })),
          ],
        },
        brief: record.brief,
        validateDraft: (raw) => validatePlanDraft(
          this.planDeps(loadedProject, call.sessionID),
          session.activePlan!.task,
          session.activePlan!.amending,
          raw,
        ),
        input: parsed.input,
      })
      if (result.status === "error" || result.status === "stopped") {
        const reason = result.status === "stopped" ? result.message : result.error
        batch = await this.stopAutoPlanTool(loadedProject, call.sessionID, batch, record.taskId, reason)
      }
      return JSON.stringify(result)
    } catch (error) {
      const reason = describeError(error)
      if (project && taskId) {
        try {
          batch = await this.stopAutoPlanTool(project, call.sessionID, batch, taskId, reason)
        } catch (closeError) {
          console.error(`[dev-rover] could not close the automatic plan batch of session ${call.sessionID}: ${String(closeError)}`)
        }
      }
      return reason
    }
  }

  private async stopAutoPlanTool(
    project: Project,
    sessionID: string,
    batch: AutoPlanBatchRecord | undefined,
    taskId: string,
    reason: string,
  ): Promise<AutoPlanBatchRecord | undefined> {
    if (batch?.status === "active" && batch.current === taskId) {
      const stopped = batchStopped(batch, taskId, reason)
      await this.closeBatch(project, sessionID, stopped, { summaryChild: taskId })
      return stopped
    }
    await this.showAutoPlanSummary(project, sessionID, taskId)
    return batch
  }

  /**
   * Shows one short synthetic summary line of an automatic plan in its plan session, once, at the
   * terminal end of the dialogue: the work item id and its accepted exchange count. It only reads
   * the recording and posts a notice with no model turn: no tracker, repository, plan-record or
   * recording write happens here, and a failure is reported in one short line without touching the
   * plan outcome.
   */
  private async showAutoPlanSummary(project: Project, sessionID: string, taskId: string): Promise<void> {
    const key = `${project.key}/${sessionID}/${taskId}`
    if (this.autoPlanSummaries.has(key)) return
    this.autoPlanSummaries.add(key)
    const post = (text: string) => this.ctx.session.synthetic({
      sessionID, text, description: text, resume: false,
      metadata: { [BACKGROUND_NOTICE_KEY]: true, [AUTO_PLAN_TRANSCRIPT_KEY]: true },
    })
    try {
      const store = this.store(project)
      const record = await store.loadAutoPlan(taskId, sessionID)
      if (!record) {
        this.autoPlanSummaries.delete(key)
        return
      }
      if (typeof record !== "object" || Array.isArray(record) || record.planSessionId !== sessionID || record.taskId !== taskId) {
        throw new Error("the automatic plan record is unreadable")
      }
      const entries = await store.loadAutoPlanLog(taskId, sessionID)
      await post(renderAutoPlanSummary(entries, taskId))
    } catch (error) {
      const reason = describeError(error).replace(/\s+/g, " ").trim() || "unknown error"
      try {
        await post(formatBlock(STATE.blocked, "transcript", `${taskId} automatic plan`, `the transcript could not be shown: ${reason}`))
      } catch (postError) {
        console.error(`[dev-rover] could not report the automatic plan transcript failure in session ${sessionID}: ${String(postError)}`)
      }
    }
  }

  /** The dev_rover_explore tool. */
  async exploreTool(input: unknown, call: { sessionID: string } & ToolSource): Promise<string> {
    try {
      if (await isWorkerSession(this.ctx, call.sessionID)) {
        return "dev_rover_explore cannot run in a dev-rover worker or child session: only a main session writes an exploration."
      }
      const project = await this.project(call.sessionID)
      return describeExplore(await submitExplore(this.exploreDeps(project, call.sessionID, call), input))
    } catch (error) {
      return describeError(error)
    }
  }

  /**
   * The dev_rover_pr tool. With `head`, or with one of the four actions alone, it records the
   * explanation of one pull request and the action the human chose after it: dev-rover's own memory,
   * nothing reaches the forge. A choice that arrives after the turn carries no head, so the record's
   * last explained head answers for it. Without either it is the one confirmation and the one forge
   * call of a verdict; the refinement is its own call and sends nothing. A failure is reported, the
   * record stays untouched and nothing is retried.
   */
  async prTool(input: unknown, call: { sessionID: string } & Partial<ToolSource>): Promise<string> {
    try {
      const parsed = prToolInput(input)
      if ("error" in parsed) return parsed.error
      if (await isWorkerSession(this.ctx, call.sessionID)) {
        return "dev_rover_pr cannot run in a dev-rover worker session: nobody is there to confirm a verdict."
      }
      const project = await this.project(call.sessionID)
      const store = this.store(project)
      // The tool receives a number, never a url: the stored records of the project's own repository
      // and of every discovered checkout say which one it is. None and two are refusals, never a guess.
      const found = await this.storedPull(project, store, parsed.number)
      if (found.kind === "none") {
        return parsed.kind === "explain"
          ? `Pull request #${parsed.number} has no record in this project: read and explain it first with \`/dev-rover pr ${parsed.number}\`. Nothing was recorded.`
          : `Pull request #${parsed.number} has not been read in this project: run \`/dev-rover pr ${parsed.number}\` first, then decide.`
      }
      if (found.kind === "ambiguous") {
        return `Pull request #${parsed.number} is stored for ${found.repositories.length} repositories (${found.repositories.join(", ")}): a bare number cannot say which one. Read the pull request's url again with \`/dev-rover pr <the pull request url>\` to refresh the one you mean. Nothing was recorded.`
      }
      const forge = project.forgeFor(found.catalog)
      if (!forge) return noForgeLine(found.catalog, found.repository)
      return parsed.kind === "explain"
        ? this.recordExplanation(project, forge, store, call.sessionID, found.catalog, found.repository, found.record, parsed)
        : this.sendVerdict(project, found.catalog, project.repoConfig(found.catalog), forge, store, found.record, parsed, call)
    } catch (error) {
      return describeError(error)
    }
  }

  /**
   * The record one number names, across the project's own repository and the discovered checkouts:
   * exactly one, or none, or the two repositories of an ambiguity.
   */
  private async storedPull(project: Project, store: PluginStore, number: number): Promise<
    | { kind: "record"; repository: string; catalog: string; record: PullRecord }
    | { kind: "none" }
    | { kind: "ambiguous"; repositories: string[] }
  > {
    const found: Array<{ repository: string; catalog: string; record: PullRecord }> = []
    for (const candidate of pullRepositories(project)) {
      const record = await store.loadPull(candidate.repository, number)
      if (record) found.push({ ...candidate, record })
    }
    if (found.length === 1) return { kind: "record", ...found[0]! }
    if (found.length === 0) return { kind: "none" }
    return { kind: "ambiguous", repositories: found.map((entry) => entry.repository) }
  }

  /**
   * Records the explained head, and the intent the human chose, in dev-rover's own memory. Choosing
   * `review` saves that choice first and then runs the same review as `/dev-rover pr` in this call:
   * a failed or blocked review keeps the recorded choice and returns its explicit reason. Step actions
   * run their step in the same turn; redo actions run it again without adding a stored action value.
   */
  private async recordExplanation(
    project: Project,
    forge: ForgePort,
    store: PluginStore,
    sessionID: string,
    catalog: string,
    repository: string,
    record: PullRecord,
    parsed: ExplanationRecord,
  ): Promise<string> {
    const action = parsed.action
    const explanationLike = action === undefined || isIntentAction(action)
    // The human's choice arrives after the explanation turn, when the brief and its full head have left
    // the session: the head the last explanation covered is the one the choice speaks about.
    const fixedHead = parsed.head ?? (explanationLike ? record.lastExplainedHead : undefined)
    const needsExplanation = explanationLike || (action === "redo-explain" && parsed.head === undefined)
    if (needsExplanation && (fixedHead ?? record.lastExplainedHead) === undefined) return notExplainedLine(parsed.number)
    let live: ForgePull | undefined
    try {
      live = await forge.pull?.({ number: parsed.number })
    } catch (error) {
      return describeError(error)
    }
    if (live === undefined) return "The configured forge cannot read pull requests: its module implements open and read only. Point `forge.adapter` at a forge that reads them, such as \"github\". Nothing was recorded."
    const current = live.headSha
    const problem = headProblem(parsed.number, fixedHead, current)
    if (problem !== undefined) return problem
    // Step actions speak about the head the record last read; a pull request that moved refuses them.
    if (fixedHead === undefined && record.headSha !== current) return movedHeadLine(parsed.number, record.headSha, current)
    if (action === undefined) {
      const saved: PullRecord = { ...record, lastExplainedHead: current }
      await store.savePull(saved)
      await this.startPullActions(sessionID, project, catalog, live, saved, "explain")
      return `Recorded the explanation of pull request #${parsed.number} at \`${shortSha(current)}\`. Nothing has been written to the forge.`
    }
    if (isIntentAction(action)) {
      return this.recordIntentChoice({ sessionID, project, store, catalog, repository, live, record, number: parsed.number, action, current })
    }
    return this.runStepAction({ sessionID, project, forge, store, catalog, repository, live, record, action })
  }

  /** Records one explanation intent and runs the review when the human chose it. */
  private async recordIntentChoice(input: {
    sessionID: string
    project: Project
    store: PluginStore
    catalog: string
    repository: string
    live: ForgePull
    record: PullRecord
    number: number
    action: PullAction
    current: string
  }): Promise<string> {
    const { sessionID, project, store, catalog, repository, live, record, number, action, current } = input
    const saved: PullRecord = {
      ...record,
      lastExplainedHead: current,
      nextAction: action,
      chosenAt: new Date().toISOString(),
    }
    await store.savePull(saved)
    const recorded = actionRecorded(number, action, current)
    if (action !== "review") return recorded
    try {
      const review = await this.reviewHead(sessionID, project, store, repository, catalog, live, saved)
      if (review.completed) await this.startPullActions(sessionID, project, catalog, live, review.record, "review")
      return `${recorded}\n\n${review.text}`
    } catch (error) {
      return `${recorded}\n\n${describeError(error)}`
    }
  }

  /** Runs one step action chosen from an offered action list: renders, opens questions or redoes, never writes without the step's own gate. */
  private async runStepAction(input: StepActionContext & { action: Exclude<PullStepAction, PullAction> }): Promise<string> {
    const { sessionID, project, catalog, forge, store, repository, live, record, action } = input
    switch (action) {
      case "publish":
      case "redo-publish":
        return this.publishAction(input)
      case "reply":
      case "redo-reply":
        return this.replyAction(input)
      case "address":
      case "redo-address":
        return this.addressAction(input)
      case "decide":
      case "redo-decide":
        return this.openVerdictQuestions(sessionID, project, catalog, forge, live, record)
      case "redo-explain":
        await this.startPullExplain(sessionID, project, catalog, live, record, { redo: true })
        return `Redoing the explanation of pull request #${live.number} at \`${shortSha(live.headSha)}\`: the explanation turn starts now.`
      case "redo-review":
        try {
          const review = await this.reviewHead(sessionID, project, store, repository, catalog, live, record, { redo: true })
          if (review.completed) await this.startPullActions(sessionID, project, catalog, live, review.record, "review")
          return review.text
        } catch (error) {
          return describeError(error)
        }
    }
  }

  /** Re-renders the numbered publish offer (or the already-published line) and starts the publish action turn. */
  private async publishAction(input: StepActionContext): Promise<string> {
    const { sessionID, project, forge, store, live, record } = input
    const outcome = await publishFindings(
      { config: project.config, forge, store, gate: this.gate({ sessionID }) },
      { pull: live, record, answer: "" },
    )
    if (outcome.completed) await this.completeStep(input, "publish")
    return outcome.text
  }

  /** Re-renders the reply drafts with no post and no charged turn, then starts the reply action turn. */
  private async replyAction(input: StepActionContext): Promise<string> {
    const { sessionID, project, forge, store, live, record } = input
    let conversation
    try {
      conversation = await forge.conversation?.({ number: live.number })
    } catch (error) {
      return describeError(error)
    }
    const outcome = await converseReplies(
      {
        config: project.config, forge, store,
        gate: this.gate({ sessionID }),
        draft: async (entries, language) => {
          const { text } = await this.ctx.session.generate({
            sessionID,
            prompt: conversationPrompt({ number: live.number, entries, language }),
          })
          return parseDrafts(text, entries)
        },
      },
      { pull: live, record, conversation, answer: "" },
    )
    if (outcome.completed) await this.completeStep(input, "reply")
    return outcome.text
  }

  /** Re-renders the address split proposal with no charged turn, then starts the address action turn. */
  private async addressAction(input: StepActionContext): Promise<string> {
    const { sessionID, project, forge, store, live, record } = input
    let conversation
    try {
      conversation = await forge.conversation?.({ number: live.number })
    } catch (error) {
      return describeError(error)
    }
    const worker = new SessionWorker(this.ctx, { mainSessionID: sessionID, hooks: this.hooks })
    const outcome = await developPull(
      {
        config: project.config,
        tracker: project.tracker,
        git: project.git,
        checks: project.checks,
        worker,
        store,
        gate: this.gate({ sessionID }),
        forge,
        ...(project.ci ? { ci: project.ci } : {}),
        directory: project.dir,
        repoConfig: (repo) => project.repoConfig(repo),
      },
      { pull: live, record, conversation, answer: "" },
    )
    if (outcome.completed) await this.completeStep(input, "address")
    return outcome.text
  }

  /** Starts the restricted action turn of a completed step from the record as the step left it. */
  private async completeStep(input: StepActionContext, step: PullStep, live: ForgePull = input.live): Promise<void> {
    const updated = await input.store.loadPull(input.repository, live.number) ?? input.record
    await this.startPullActions(input.sessionID, input.project, input.catalog, live, updated, step)
  }

  /** Opens the native verdict questions on the live head even when a verdict is already recorded. */
  private async openVerdictQuestions(
    sessionID: string,
    project: Project,
    catalog: string,
    forge: ForgePort,
    live: ForgePull,
    record: PullRecord,
  ): Promise<string> {
    let actions: readonly VerdictAction[] = []
    let unavailable: string | undefined
    try {
      actions = await forge.actions()
    } catch (error) {
      unavailable = describeError(error)
    }
    const step = verdictStep({
      state: live.state, merged: live.merged, headSha: live.headSha,
      ...(record.verdict ? { verdict: record.verdict } : {}), actions, decide: true,
    })
    const lines = verdictLines(step, { number: live.number, headSha: live.headSha })
    if (unavailable !== undefined) lines.push("", `**Verdict** unavailable: ${unavailable}`)
    if (step.kind === "offer") {
      await this.startVerdict(sessionID, {
        number: live.number,
        headSha: live.headSha,
        actions: step.actions,
        mergeMethod: forge.mergeMethod?.() ?? mergeMethodOf(project.repoConfig(catalog).forge.options),
        warnNoReview: !hasReviewOn(record, live.headSha),
        report: pullReport({ pull: live, record }),
        chatLanguage: project.config.chat.language,
      })
    }
    return lines.join("\n").trim()
  }

  /** The verdict the human chose: one refinement, or one confirmation and one forge call. */
  private async sendVerdict(
    project: Project,
    catalog: string,
    config: DevRoverConfig,
    forge: ForgePort,
    store: PluginStore,
    record: PullRecord,
    parsed: VerdictToolInput,
    call: { sessionID: string } & Partial<ToolSource>,
  ): Promise<string> {
    const actions = await forge.actions()
    if (!actions.includes(parsed.action)) {
      return `The configured forge performs ${actions.join(", ") || "no verdict action"}, not "${parsed.action}".`
    }
    const problem = textProblem(parsed.action, parsed.text)
    if (problem !== undefined) return problem
    if (parsed.refine) {
      return parsed.text === undefined ? "Refining needs the human's text." : this.refineText(call.sessionID, parsed.text)
    }
    const source = call.messageID !== undefined && call.id !== undefined ? { messageID: call.messageID, id: call.id } : undefined
    const result = await executeVerdict({
      forge, gate: this.gate({ sessionID: call.sessionID, ...(source ? { source } : {}) }), store, record,
      action: parsed.action, mergeMethod: forge.mergeMethod?.() ?? mergeMethodOf(config.forge.options),
      ...(parsed.text !== undefined ? { text: parsed.text } : {}),
      warnNoReview: !hasReviewOn(record, record.headSha),
      at: new Date().toISOString(),
    })
    const text = describeVerdict(result, parsed.number)
    if (result.kind === "sent") {
      try {
        const live = await forge.pull?.({ number: parsed.number })
        if (live !== undefined) await this.startPullActions(call.sessionID, project, catalog, live, result.record, "decide")
      } catch {
        // The verdict was sent; a failed re-read starts no action turn.
      }
    }
    return text
  }

  /** One refinement pass: it returns the text for the human to accept, and sends nothing. */
  private async refineText(sessionID: string, text: string): Promise<string> {
    try {
      const { text: rewritten } = await this.ctx.session.generate({ sessionID, prompt: refinePrompt(text) })
      const refined = rewritten.trim()
      if (!refined) return "The refinement returned no text. Nothing was sent: report the failure and offer the original text verbatim."
      return [
        "**Refined text**",
        "",
        fencedText(refined),
        "",
        "Show this exactly and ask the human to choose: \"publish refined\", \"keep my text\" or cancel.",
        "Nothing has been sent. To publish it, call dev_rover_pr again with this refined text and delivery \"verbatim\"; to keep the original, call it with the original text; to cancel, send nothing.",
      ].join("\n")
    } catch (error) {
      return `The refinement failed: ${describeError(error)}. Nothing was sent: report the failure and offer the original text verbatim.`
    }
  }

  private planDeps(project: Project, sessionID: string, source?: ToolSource): PlanDeps {
    return {
      config: project.config, templates: project.templates, tracker: project.tracker, store: this.store(project), sessionId: sessionID,
      repos: project.repos,
      readiness: (repo) => this.readiness(project, repo),
      gate: this.gate({ sessionID, ...(source ? { source } : {}) }),
    }
  }

  private exploreDeps(project: Project, sessionID: string, source?: ToolSource): ExploreDeps {
    return {
      config: project.config, templates: project.exploreTemplates, tracker: project.tracker, store: this.store(project), sessionId: sessionID,
      gate: this.gate({ sessionID, ...(source ? { source } : {}) }),
    }
  }

  // ── run: inside the dev_rover_run tool call, reporting to its card ──────

  /**
   * The stop of a run's turn: abort it, then release its lock even if it cannot unwind. A run whose
   * turn is gone can wait forever on a session update that never returns, and a lock that outlives
   * the turn refuses every following `/dev-rover run` of the work item while `/dev-rover status`
   * knows nothing about it: nothing was ever written, so there is nothing to resume either.
   */
  private stopWith(key: string, controller: AbortController, reason: string = TURN_INTERRUPTED, also: () => void = () => {}): () => void {
    return () => {
      controller.abort(reason)
      const timer = setTimeout(() => {
        also()
        if (this.active.get(key) === controller) this.active.delete(key)
      }, STOP_GRACE_MS)
      timer.unref()
    }
  }

  /** Runs one work item to its stop or its end, and answers with the card for the human. */
  private async launch({ sessionID, taskId, notifier, invocation, kind, start, options, source, turn }: {
    sessionID: string; taskId: string; notifier: Notifier; invocation: string; kind: "run" | "resume"
    start: (deps: EngineDeps, project: Project) => Promise<RunState>
    options: OpenOptions; source: ToolSource; turn: AbortSignal
  }): Promise<string> {
    const startedAt = Date.now()
    const controller = new AbortController()
    const worker = new SessionWorker(this.ctx, {
      mainSessionID: sessionID,
      signal: controller.signal,
      notice: workerNotices(notifier, taskId),
      replay: this.replay,
      hooks: this.hooks,
    })
    const project = await this.project(sessionID, { ...options, signal: controller.signal, skillRunner: worker })
    const key = `${project.key}/${taskId}`
    if (this.active.has(key)) throw new Refusal(`a run of ${taskId} is already going in this OpenCode: \`/dev-rover status ${taskId}\``)
    // Registered before anything else is awaited, so that a second command cannot start it twice.
    this.active.set(key, controller)
    // Stopping the turn (Esc) stops the run at its next step, like /dev-rover stop.
    const stopTurn = this.stopWith(key, controller)
    turn.addEventListener("abort", stopTurn, { once: true })
    // The turn may already be aborted: a stop that arrived while the project was opening.
    if (turn.aborted) stopTurn()
    const store = this.store(project)
    // The flags of this resume: their paths keep their own value instead of the one frozen at the launch.
    const changed = new Map((options.overrides ?? []).map((override) => [override.path, override.source]))
    let stopped = false
    let deps: EngineDeps | undefined
    const run = (async (): Promise<string> => {
      try {
        await checkSession(store, sessionID, "run")
        let task: Task | undefined
        const observe = notifier.observer(taskId, { adapters: { tracker: project.config.tracker.adapter, ci: project.config.ci.adapter } })
        deps = await this.engineDeps({ project, sessionID, store, signal: controller.signal, worker, notifier, observe: (event) => {
          // A resumed run goes on with the settings it was launched with, unless this resume sets them again.
          if (event.type === "resumed" && event.config && task) {
            const sourceOf = (at: string) => changed.get(at) ?? "frozen at the launch"
            notifier.header(runHeader(task, headerParameters(event.config, sourceOf), driveLine(event.config.drive_mode, sourceOf("drive_mode.default")), project.tracker.descriptionFormat))
            void notifier.say(parametersNote(taskId, event.config, sourceOf))
          }
          observe(event)
        }, onStopped: () => (stopped = true), source, overrides: options.overrides })
        await project.tracker.fetch(taskId).then((fetched) => {
          task = fetched
          notifier.label(taskId, fetched.title)
          if (kind === "run") {
            const sourceOf = (at: string) => project.sources[at] ?? "default"
            notifier.header(runHeader(fetched, headerParameters(project.config, sourceOf), driveModeLine(project), project.tracker.descriptionFormat))
            void notifier.say(parametersNote(taskId, project.config, sourceOf))
          } else {
            notifier.header(runHeader(fetched, "Parameters: the ones frozen at the launch, once the checkpoint is read.", undefined, project.tracker.descriptionFormat))
          }
        }, () => {})
        await notifier.beacon(taskId, "running", "starting")
        const state = await start(deps, project)
        if (state.status === "stopped" && !stopped) {
          await notifier.beacon(taskId, "waiting", "did not start")
          return didNotStart(taskId, state.stopReason ?? "", invocation)
        }
        return runCard(state, project.config.run.legs, { elapsed: Date.now() - startedAt })
      } catch (error) {
        const crashed = deps ? (await deps.store.load(taskId))?.status === "active" : false
        if (crashed) {
          await notifier.beacon(taskId, "waiting", "broken off")
          const resume = actionsBlock([{ kind: "resume", label: "Resume the run", detail: `\`/dev-rover resume ${taskId}\` goes on from the last checkpoint.` }])
          return formatBlock(STATE.blocked, "BROKEN OFF", taskId, `**What happened** — ${describeError(error)}\n\n${resume}`)
        }
        if (error instanceof Stopped || error instanceof NotConfirmed) {
          const stopped = error instanceof Stopped
          await notifier.beacon(taskId, "paused")
          const runWhenReady = actionsBlock([{ kind: "run", label: "Run it when you are ready", detail: `\`${invocation}\`` }])
          const runAgain = actionsBlock([{ kind: "run", label: "Run it again", detail: `\`${invocation}\` again, after you confirm the launch` }])
          return stopped
            ? formatBlock(STATE.paused, "PAUSED", taskId, `${stoppedWhy(controller.signal)}: nothing changed.\n\n${runWhenReady}`)
            : formatBlock(STATE.paused, "NOT STARTED", taskId, `The launch was not confirmed: nothing changed.\n\n${runAgain}`)
        }
        if (controller.signal.aborted) {
          await notifier.beacon(taskId, "paused")
          const runWhenReady = actionsBlock([{ kind: "run", label: "Run it when you are ready", detail: `\`${invocation}\`` }])
          return formatBlock(STATE.paused, "PAUSED", taskId, `${stoppedWhy(controller.signal)}: nothing changed.\n\n${runWhenReady}`)
        }
        await notifier.beacon(taskId, "waiting", "did not start")
        return didNotStart(taskId, describeError(error), invocation)
      } finally {
        turn.removeEventListener("abort", stopTurn)
        this.active.delete(key)
      }
    })()
    this.running.add(run)
    void run.finally(() => this.running.delete(run))
    return run
  }

  private async engineDeps({ project, sessionID, store, signal, worker, notifier, observe, onStopped, source, overrides }: {
    project: Project; sessionID: string; store: PluginStore; signal: AbortSignal; worker: SessionWorker; notifier: Notifier
    observe: (event: RunEvent) => void; onStopped: () => void; source: ToolSource; overrides?: readonly ConfigOverride[]
  }): Promise<EngineDeps> {
    const checkTimeoutFlag = checkTimeoutFlagOf(overrides)
    return {
      config: project.config,
      tracker: project.tracker,
      git: project.git,
      checks: project.checks,
      ...(checkTimeoutFlag !== undefined ? { checkTimeoutFlag } : {}),
      ...(project.ci ? { ci: project.ci } : {}),
      forgeFor: (repo) => project.forgeFor(repo, signal),
      ...(project.release ? { release: project.release } : {}),
      templates: project.templates,
      repoConfig: project.repoConfig,
      worktreeChecks: (repo, worktree) => project.worktreeChecks(repo, worktree),
      readiness: (repo) => this.readiness(project, repo),
      repos: project.repos,
      store,
      sessionId: sessionID,
      directory: project.dir,
      mainWorktree: (repo) => project.repoDir(repo),
      worktreeHooks: this.hooks,
      hub: project.discovered.some((hit) => path.resolve(hit.path) !== path.resolve(project.dir)),
      signal,
      gate: this.gate({ sessionID, source, signal, announce: (text) => notifier.say(text), asking: waitingOn(notifier) }),
      worker,
      router: new ModelRouter(this.ctx, await this.resolveInherit(routerModel(project.config), sessionID), { parentID: sessionID, directory: project.dir, signal }),
      observe: (event) => {
        if (event.type === "stopped") onStopped()
        observe(event)
      },
    }
  }

  /**
   * A run of a container: its planned work items, up to `run.parallel.work_items` at a time, each
   * a run of its own. One confirmation for all of them; the merge gates stay per work item.
   */
  private async launchContainer({ sessionID, id, notifier, invocation, options, preview, yes, source, turn }: {
    sessionID: string; id: string; notifier: Notifier; invocation: string; options: OpenOptions; preview: RunPreview
    yes: boolean; source: ToolSource; turn: AbortSignal
  }): Promise<string> {
    const controller = new AbortController()
    const project = await this.project(sessionID, {
      ...options, signal: controller.signal,
      skillRunner: new SessionWorker(this.ctx, { mainSessionID: sessionID, signal: controller.signal, hooks: this.hooks }),
    })
    const key = `${project.key}/${id}`
    if (this.active.has(key)) throw new Refusal(`a run of ${id} is already going in this OpenCode: \`/dev-rover status ${id}\``)
    this.active.set(key, controller)
    // The work items of the container are aborted with it (see below): their locks go with the turn.
    const stopTurn = this.stopWith(key, controller, TURN_INTERRUPTED, () => {
      for (const taskId of children.keys()) this.active.delete(`${project.key}/${taskId}`)
    })
    turn.addEventListener("abort", stopTurn, { once: true })
    // The turn may already be aborted: a stop that arrived while the project was opening.
    if (turn.aborted) stopTurn()
    const store = this.store(project)
    let plan: ContainerPlan
    let router: ModelRouter
    try {
      await checkSession(store, sessionID, "run")
      plan = await planContainer({ config: project.config, tracker: project.tracker, store }, id)
      router = new ModelRouter(this.ctx, await this.resolveInherit(routerModel(project.config), sessionID), { parentID: sessionID, directory: project.dir, signal: controller.signal })
    } catch (error) {
      turn.removeEventListener("abort", stopTurn)
      this.active.delete(key)
      throw error
    }

    const total = plan.runnable.length + plan.done.length
    let finished = plan.done.length
    const children = new Map<string, AbortController>()
    controller.signal.addEventListener("abort", () => children.forEach((child) => child.abort()), { once: true })
    const depsFor = (taskId: string): EngineDeps => {
      const child = new AbortController()
      if (controller.signal.aborted) child.abort()
      children.set(taskId, child)
      this.active.set(`${project.key}/${taskId}`, child)
      const worker = new SessionWorker(this.ctx, {
        mainSessionID: sessionID, signal: child.signal,
        notice: workerNotices(notifier, taskId, `${taskId} `),
        replay: this.replay,
        hooks: this.hooks,
      })
      const observe = notifier.observer(taskId, { title: false, adapters: { tracker: project.config.tracker.adapter, ci: project.config.ci.adapter } })
      const checkTimeoutFlag = checkTimeoutFlagOf(options.overrides)
      return {
        config: project.config, tracker: project.tracker, git: project.git, checks: project.checks,
        ...(checkTimeoutFlag !== undefined ? { checkTimeoutFlag } : {}),
        ...(project.ci ? { ci: project.ci } : {}), ...(project.release ? { release: project.release } : {}),
        forgeFor: (repo) => project.forgeFor(repo, child.signal),
        templates: project.templates, repoConfig: project.repoConfig, worktreeChecks: (repo, worktree) => project.worktreeChecks(repo, worktree), readiness: (repo) => this.readiness(project, repo), repos: project.repos, store, sessionId: sessionID, directory: project.dir, mainWorktree: (repo) => project.repoDir(repo), worktreeHooks: this.hooks, hub: project.discovered.some((hit) => path.resolve(hit.path) !== path.resolve(project.dir)), signal: child.signal, worker, router,
        gate: this.gate({
          sessionID, source, signal: child.signal, announce: (text) => notifier.say(text),
          asking: (action) => notifier.beacon(id, "waiting", `${taskId} ${gateDetail(action)}`),
        }),
        observe: (event) => {
          observe(event)
          if (event.type === "gate" && event.approved) void title()
        },
      }
    }
    notifier.label(id, plan.container.title)
    notifier.header(runHeader(plan.container, headerParameters(project.config, (at) => project.sources[at] ?? "default"), driveModeLine(project), project.tracker.descriptionFormat))
    void notifier.say(parametersNote(id, project.config, (at) => project.sources[at] ?? "default"))
    const startedAt = Date.now()
    const title = () => notifier.beacon(id, "running", runningLine(finished, total, [...children.keys()]))

    const run = (async (): Promise<string> => {
      try {
        await this.confirmContainer({ project, plan, sessionID, signal: controller.signal, notifier, preview, yes, source })
        await title()
        const observe = (event: ContainerEvent) => {
          if (event.type === "started") void notifier.say(containerStarted(id, event.id, event.resumed))
          if (event.type === "finished") {
            children.delete(event.id)
            this.active.delete(`${project.key}/${event.id}`)
            if (event.status === "done") finished++
            void notifier.say(containerFinished(id, event.id, event.status, event.reason))
          }
          void title()
        }
        const outcome = await runContainer({
          config: project.config, tracker: project.tracker, store, depsFor, signal: controller.signal, observe,
          overrides: options.overrides,
        }, plan)
        return await containerReport(id, plan, outcome, startedAt, controller.signal.aborted, notifier)
      } catch (error) {
        return await containerFailure(error, id, invocation, notifier, controller.signal.aborted)
      } finally {
        turn.removeEventListener("abort", stopTurn)
        this.active.delete(key)
        for (const taskId of children.keys()) this.active.delete(`${project.key}/${taskId}`)
      }
    })()
    this.running.add(run)
    void run.finally(() => this.running.delete(run))
    return run
  }

  private async confirmContainer({ project, plan, sessionID, signal, notifier, preview, yes, source }: {
    project: Project; plan: ContainerPlan; sessionID: string; signal: AbortSignal; notifier: Notifier
    preview: RunPreview; yes: boolean; source: ToolSource
  }) {
    const { container } = plan
    const problem = driveModeProblem(project.config.drive_mode)
    if (problem) throw new Refusal(`${container.id} not started: ${problem}`)
    if (plan.runnable.length === 0) {
      const alreadyDone = plan.done.length > 0 ? ` (${plan.done.length} already done)` : ""
      throw new Refusal(`${container.id} has no work item to develop${alreadyDone}.${skippedWhy(plan)}`)
    }
    if (yes) return
    const lines = [
      `**${container.id}** · ${container.title} — ${plan.runnable.length} work items, up to ${project.config.run.parallel.work_items} at a time`,
      "", runParameters(project), "", driveModeLine(project), "",
    ]
    lines.push(...plan.runnable.map(runnableLine))
    if (plan.done.length > 0) lines.push("", `Already done: ${plan.done.join(", ")}`)
    if (plan.skipped.length > 0) lines.push("", "Left out:", ...plan.skipped.map((s) => `- ${s.id}: ${s.reason}`))
    lines.push("", "Every work item stops at its own merge gate, as the policy says.")
    const gate = this.gate({ sessionID, source, signal, announce: (text) => notifier.say(text), asking: waitingOn(notifier) })
    if (!(await gate.approve({ action: "run", taskId: container.id, summary: preview(lines) }))) throw this.unstarted(signal, `${container.id} not started: the launch was not confirmed`)
  }

  /** Whether a run command names a container, whose work items are then run together. */
  private async isContainerTask(sessionID: string, id: string): Promise<boolean> {
    try {
      const project = await this.project(sessionID)
      const task = await project.tracker.fetch(id)
      return await isContainer(project.config, project.tracker, task)
    } catch {
      return false
    }
  }

  /** "inherit" is the model of the main session. */
  private async resolveInherit(model: ModelRef | "inherit", sessionID: string): Promise<ModelRef | undefined> {
    if (model !== "inherit") return model
    const main = await this.ctx.session.get({ sessionID })
    return main.model ? { providerID: main.model.providerID, id: main.model.id, ...(main.model.variant ? { variant: main.model.variant } : {}) } : undefined
  }

  /** The models of the drive modes, proposed from what OpenCode offers, starting from the session's provider. */
  private async initDriveModes(sessionID: string, directory: string): Promise<string[]> {
    const offered = await this.offeredModels(directory)
    const main = await this.ctx.session.get({ sessionID })
    const session = main.model ? { providerID: String(main.model.providerID), id: String(main.model.id) } : undefined
    return initDriveModes(defaultUserConfigPath(), proposeDriveModes(offered, session))
  }

  private async offeredModels(directory: string) {
    return (await this.ctx.model.list({ location: { directory } })).data.map((m) => {
      const cost = m.cost?.[0]
      return {
        providerID: String(m.providerID), id: String(m.id),
        variants: (m.variants ?? []).map((v) => String(v.id)),
        ...(cost ? { cost: Number(cost.input) + Number(cost.output) } : {}),
      }
    })
  }

  /**
   * The launch confirmation: the work item as read, the route if any, and the effective run
   * parameters. It asks nothing about checks or repositories: the run's repository-entry gate reads
   * them from the committed files, and a hub without a route discovers its repositories first.
   */
  private async confirm(
    deps: EngineDeps, project: Project, taskId: string, preview: RunPreview, yes: boolean,
  ): Promise<LaunchInput> {
    const problem = driveModeProblem(project.config.drive_mode)
    if (problem) throw new Refusal(`${taskId} not started: ${problem}`)
    const task = await project.tracker.fetch(taskId)
    const route = routeOf(templateFor(project.templates, task.type), task.description, project.tracker.descriptionFormat)
    // A hub without a route has no repositories yet: the run's recon discovers them before any
    // worktree. The preview has no hook lines for repositories it does not know.
    const repos = launchRepos(route, deps.hub)
    const launch: LaunchInput = {}
    if (yes) return launch
    const status = task.url ? `${task.status} · ${task.url}` : task.status
    const lines = [
      `**${task.id}** · ${task.title}`, status,
      "", runParameters(project), "", driveModeLine(project),
    ]
    const hooks = await hookLines(project, repos)
    if (hooks.length) lines.push("", ...hooks)
    if (task.acceptanceCriteria.length > 0) lines.push("", "Acceptance criteria:", ...task.acceptanceCriteria.map((c) => `- ${c}`))
    if (route && route.legs.length > 0) {
      lines.push("", "Route:", ...route.legs.map((leg, i) => `${i + 1}. ${leg.repos.join(", ")}${leg.release ? " [release]" : ""}: ${leg.summary}`))
      if (route.legs.length > 1 && (project.sources["run.legs"] ?? "default") === "default") {
        lines.push("", `legs: ${project.config.run.legs} (default): a human gate at every leg. To merge the legs without stopping, answer no and relaunch with --legs=nonstop.`)
      }
    }
    if (!(await deps.gate.approve({ action: "run", taskId, summary: preview(lines) }))) throw this.unstarted(deps.signal, `${taskId} not started: the launch was not confirmed`)
    return launch
  }

  /**
   * Why a launch did not begin, as the card must say it: a stopped turn is the human's choice, not a
   * refusal, and calling it "not confirmed" sends them to retry the very path they just stopped.
   */
  private unstarted(signal: AbortSignal | undefined, why: string): Refusal {
    return signal?.aborted ? new Stopped(why) : new NotConfirmed(why)
  }

  private async status(project: Project, taskId?: string): Promise<string> {
    const store = this.store(project)
    if (!taskId) {
      const runs = (await store.runs()).filter((run) => run.status !== "done")
      if (runs.length === 0) return "No open run in this project."
      const live = (id: string) => this.active.has(`${project.key}/${id}`)
      return runs.map((run) => `- ${describeState(run, live(run.taskId))}`).join("\n")
    }
    const state = await store.load(taskId)
    if (!state) return `This machine knows no run of ${taskId}. A run started elsewhere resumes here with \`/dev-rover resume ${taskId}\`.`
    const board = state.route.length > 1 ? `\n\n${routeBlock(taskId, routeBoard(state, project.config.run.legs))}` : ""
    const prs = state.legs.flatMap((leg) => Object.values(leg.repos).flatMap(({ pullRequest }) => pullRequest ? [pullRequest.url] : []))
    const stopped = state.stopReason ? `\n\nStopped: ${state.stopReason}` : ""
    const pullRequests = prs.length > 0 ? `\n\nPull requests: ${prs.join(", ")}` : ""
    const live = this.active.has(`${project.key}/${taskId}`)
    return `${describeState(state, live)}${stopped}${pullRequests}${board}`
  }

  // ── helpers ──────────────────────────────────────────────────────────────

  private async sessionDir(sessionID: string): Promise<string> {
    const session = await this.ctx.session.get({ sessionID })
    return session.location?.directory ?? this.ctx.location.directory
  }

  /** The effective `chat.language` of a directory across the user, project and local layers, or "auto". */
  private async chatLanguageIn(directory: string): Promise<string> {
    return loadChatLanguage({ projectDir: directory })
  }

  /** The merged `chat.language` of the project the session lives in; bot works even without a project. */
  private async chatLanguageForSession(sessionID: string): Promise<string> {
    const dir = findProjectDir(await this.sessionDir(sessionID), this.ctx.location.project.directory)
    return this.chatLanguageIn(dir)
  }

  private async project(sessionID: string, options: Omit<OpenOptions, "tools"> = {}): Promise<Project> {
    const dir = findProjectDir(await this.sessionDir(sessionID), this.ctx.location.project.directory)
    return openProject(dir, { ...options, tools: new OpenCodeTools(this.ctx, sessionID, options.signal ? { signal: options.signal } : {}) })
  }

  private store(project: Project): PluginStore {
    return new PluginStore(this.ctx.storage as never, project.key)
  }

  /** Session bindings are global, as session ids are: bot reads them without a project. */
  private sessionStore(): PluginStore {
    return new PluginStore(this.ctx.storage as never, "bot")
  }

  /** The check readiness of a repository, read from its main checkout before any worktree exists. */
  private readiness(project: Project, repo: string): CheckReadiness {
    const readiness = checkReadiness({
      repo,
      label: repo === DEFAULT_REPO ? "the project" : repo,
      dir: project.repoDir(repo),
      checks: project.repoConfig(repo).checks,
      source: project.repoSources(repo).checks,
    })
    if (readiness.status !== "ready" && readiness.status !== "disabled") return readiness
    // The worktree starts from the base commit: a file present only in the main working tree is
    // not enough. The full base-commit read is next; this at least rejects uncommitted changes.
    const file = path.isAbsolute(readiness.source) ? readiness.source : path.resolve(project.dir, readiness.source)
    if (this.committed(file)) return readiness
    return {
      ...readiness,
      status: "uncommitted",
      blocking: true,
      message: `The check file ${readiness.source} exists but is not committed (or has uncommitted changes). Commit it on the base branch, then run the command again. The run never creates or edits it.`,
    }
  }

  private committed(file: string): boolean {
    try {
      const git = resolveExecutable("git")
      const cwd = path.dirname(file)
      const root = execFileSync(git, ["-C", cwd, "rev-parse", "--show-toplevel"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim()
      return execFileSync(git, ["-C", root, "status", "--porcelain", "--", file], { encoding: "utf8" }).trim() === ""
    } catch {
      return false
    }
  }
}

type CommandReply = (report: string, failed?: boolean, signal?: AbortSignal, ensureVisible?: boolean, chatLanguage?: string) => Promise<void>
type RunPreview = (lines: string[]) => string

/** What a `/dev-rover pr` step starts from: the read and the record it wrote, or the one line that stops it. */
type PullRead =
  | { kind: "error"; message: string }
  | {
    kind: "read"; sessionID: string; number: number; project: Project; forge: ForgePort; store: StorePort
    repository: string; catalog: string; live: ForgePull; record: PullRecord; previous?: PullRecord; readReport: string
  }

interface RunRequest {
  command: Extract<Command, { kind: "run" | "resume" }>
  substitutions: Set<string>
  onSubstitution: (value: string) => void
}

/** The dev_rover_run call: where its gates attach, how it is stopped, where its progress goes. */
export interface RunCall extends ToolSource {
  sessionID: string
  signal: AbortSignal
  progress: (update: Record<string, unknown>) => Promise<void>
}

function didNotStart(id: string, reason: string, invocation: string): string {
  const again = { kind: "run" as const, label: "Run it again", detail: `\`${invocation}\` once the reason above is sorted out` }
  const body = `${MONO.square} ${id} did not start: ${reason}\n\nNothing changed: sort out the reason above, then run the command again.\n\n${actionsBlock([again])}`
  return formatBlock(STATE.blocked, "DID NOT START", id, body)
}

/** The card's running line: how much is done, and which work items are in flight. */
function runningLine(finished: number, total: number, running: string[]): string {
  const active = running.length > 0 ? ` · ${running.join(", ")} running` : ""
  return `${finished} of ${total} done${active}`
}

/** The summary lines of a container run: what is done, what stopped, what is left, and how long it took. */
function containerLines(id: string, plan: ContainerPlan, outcome: ContainerOutcome, startedAt: number): string[] {
  const total = plan.runnable.length + plan.done.length
  const lines = [`**${id}**: ${outcome.done.length + plan.done.length} of ${total} work items done.`]
  if (outcome.stopped.length > 0) lines.push("", "Stopped:", ...outcome.stopped.map((s) => `- ${s.id}: ${s.reason}`))
  if (outcome.left.length > 0) lines.push("", "Not started:", ...outcome.left.map((l) => `- ${l.id}: ${l.reason}`))
  lines.push("", `**Time** — ${elapsed(Date.now() - startedAt)} in this session.`)
  return lines
}

/** The card text a container run ends with: done, paused on request, stopped, or partly done. */
async function containerReport(id: string, plan: ContainerPlan, outcome: ContainerOutcome, startedAt: number, aborted: boolean, notifier: Notifier): Promise<string> {
  const lines = containerLines(id, plan, outcome, startedAt)
  const label = plan.container.title
  const byHuman = aborted || (outcome.stopped.length > 0 && outcome.stopped.every((s) => s.reason === STOPPED_BY_HUMAN))
  if (byHuman) {
    await notifier.beacon(id, "paused")
    const resume = actionsBlock([{ kind: "resume", label: "Resume the container", detail: `\`/dev-rover resume ${id}\` goes on with what is left.` }])
    const body = [`${id} stopped on your request: nothing waits.`, "", ...lines, "", resume].join("\n")
    return formatBlock(STATE.paused, "PAUSED", `${id} · ${label}`, body)
  }
  if (outcome.stopped.length > 0 || outcome.left.length > 0) {
    const waiting = outcome.stopped.length > 0 ? `${outcome.stopped.length} stopped` : "partly done"
    const headline = outcome.stopped.length > 0 ? "STOPPED" : "PARTLY DONE"
    await notifier.beacon(id, "waiting", waiting)
    const resume = actionsBlock([{ kind: "resume", label: "Resume the container", detail: `once the stops are sorted out, \`/dev-rover resume ${id}\` goes on with what is left.` }])
    return formatBlock(STATE.blocked, headline, `${id} · ${label}`, [...lines, "", resume].join("\n"))
  }
  await notifier.beacon(id, "done")
  return formatBlock(STATE.done, "DONE", `${id} · ${label}`, lines.join("\n"))
}

/** Why a container launch did not run: a stop, a missing confirmation, or an error. */
async function containerFailure(error: unknown, id: string, invocation: string, notifier: Notifier, aborted: boolean): Promise<string> {
  if (error instanceof Stopped || error instanceof NotConfirmed) {
    await notifier.beacon(id, "paused")
    return error instanceof Stopped ? stoppedLaunch(id, invocation) : unconfirmedLaunch(id, invocation)
  }
  if (aborted) {
    await notifier.beacon(id, "paused")
    return stoppedLaunch(id, invocation)
  }
  await notifier.beacon(id, "waiting", "did not start")
  return didNotStart(id, describeError(error), invocation)
}

function stoppedLaunch(id: string, invocation: string): string {
  const block = actionsBlock([{ kind: "run", label: "Run it when you are ready", detail: `\`${invocation}\`` }])
  return formatBlock(STATE.paused, "PAUSED", id, `You stopped the launch: nothing changed.\n\n${block}`)
}

function unconfirmedLaunch(id: string, invocation: string): string {
  const block = actionsBlock([{ kind: "run", label: "Run it again", detail: `\`${invocation}\` again, after you confirm the launch` }])
  return formatBlock(STATE.paused, "NOT STARTED", id, `The launch was not confirmed: nothing changed.\n\n${block}`)
}

/** The skipped work items as a block added to a refusal; empty when none were left out. */
function skippedWhy(plan: ContainerPlan): string {
  if (plan.skipped.length === 0) return ""
  const lines = plan.skipped.map((s) => `- ${s.id}: ${s.reason}`).join("\n")
  return `\n\n${lines}`
}

/** One work item of the launch confirmation: its id, title, resume mark, and blocked-by list. */
function runnableLine({ task, resume }: ContainerPlan["runnable"][number]): string {
  const resumed = resume ? " (resumed)" : ""
  const blockedBy = task.blockedBy?.length ? ` — after ${task.blockedBy.join(", ")}` : ""
  return `- ${task.id} · ${task.title}${resumed}${blockedBy}`
}

/** The repositories a launch previews: the route's, or the project alone when the route has none. */
function launchRepos(route: ReturnType<typeof routeOf>, hub: boolean | undefined): string[] {
  if (route && route.legs.length > 0) return route.legs.flatMap((leg) => leg.repos)
  return hub ? [] : [DEFAULT_REPO]
}

/** What an explore is about, as the kickoff names it. */
function exploreWhat(source: Extract<Command, { kind: "explore" }>["source"]): string {
  if (source.kind === "work-item") return source.id
  return source.idea ? `the idea "${source.idea}"` : "a new idea (ask the human for it)"
}

/** The answer to a rejected submission: the problems, one per line. */
function rejected(problems: string[]): string {
  const lines = problems.map((p) => `- ${p}`).join("\n")
  return `Rejected: fix exactly these problems (ask the human when a fix needs a decision), then submit again.\n${lines}`
}

/** Why a launch was stopped, in the card's words: the human's own stop, or whatever aborted the turn. */
function stoppedWhy(signal: AbortSignal): string {
  const reason = typeof signal.reason === "string" && signal.reason ? signal.reason : STOPPED_BY_HUMAN
  return reason === STOPPED_BY_HUMAN ? "You stopped the launch" : `${reason[0]!.toUpperCase()}${reason.slice(1)}`
}

/** Before a gate asks, the beacon says the run now waits for the human. */
function waitingOn(notifier: Notifier) {
  return async (action: GateAction, taskId?: string) => {
    if (taskId) await notifier.beacon(taskId, "waiting", gateDetail(action))
  }
}

function initReport(notes: string[]): string {
  const lines = notes.map((note) => `- ${note}`).join("\n")
  const actions = actionsBlock([{ kind: "doctor", label: "Run doctor", detail: "`/dev-rover doctor` next, to check the configuration." }])
  return `**dev-rover init**\n\n${lines}\n\n${actions}`
}

/** The input of `dev_rover_auto_plan`: a human answer to the pending question, or leaveOpen. */
export function autoPlanToolInput(raw: unknown): { input: AutoPlanToolInput } | { error: string } {
  const value = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>
  if (value.answer !== undefined && typeof value.answer !== "string") {
    return { error: "dev_rover_auto_plan answer must be a string: the human's answer to the pending question." }
  }
  if (value.leaveOpen !== undefined && typeof value.leaveOpen !== "boolean") {
    return { error: "dev_rover_auto_plan leaveOpen must be a boolean." }
  }
  if (typeof value.answer === "string" && value.leaveOpen === true) {
    return { error: "dev_rover_auto_plan takes either an answer or leaveOpen, not both." }
  }
  return {
    input: {
      ...(typeof value.answer === "string" ? { answer: value.answer } : {}),
      ...(value.leaveOpen === true ? { leaveOpen: true } : {}),
    },
  }
}

/** The title and description the agent submits for a bare capture. */
export function captureInput(input: unknown): { title: string; description: string } {
  const value = input as { title?: unknown; description?: unknown } | null
  const title = typeof value?.title === "string" ? value.title.trim() : ""
  const description = typeof value?.description === "string" ? value.description.trim() : ""
  if (!title || !description) throw new Error("dev_rover_capture needs a title and a description: summarise the conversation and submit both.")
  return { title, description }
}

/**
 * The input of `dev_rover_pr`, read once. With a `head`, or with one of the four actions and nothing
 * that only a verdict carries, it is the explanation's record: the pull request, the head the
 * explanation covered when it is given, and the action the human chose after it when there is one.
 * Otherwise it is a verdict: the action, the human's text and how it goes out.
 */
type PrToolInput =
  | { kind: "explain"; number: number; head?: string; action?: PullStepAction }
  | { kind: "verdict"; number: number; action: VerdictAction; text?: string; refine: boolean }
  | { error: string }

type ExplanationRecord = Extract<PrToolInput, { kind: "explain" }>
type VerdictToolInput = Extract<PrToolInput, { kind: "verdict" }>

/** The four explanation actions that record an intent and start nothing on their own. */
function isIntentAction(action: PullStepAction): action is PullAction {
  return action === "comment" || action === "review" || action === "accept" || action === "reject"
}

/** The one-line refusal of an action outside the step action table. */
function pullActionRefusal(value: unknown): string {
  const shown = String(value).replace(/[\r\n]+/g, " ")
  return `dev_rover_pr records one of ${PULL_STEP_ACTIONS.join(", ")}; "${shown}" is not one of them. Nothing was recorded.`
}

/** The action a value names by key or fixed English label, or `undefined` when it names none. */
function resolvedAction(value: unknown): PullStepAction | undefined {
  return typeof value === "string" ? resolvePullStepAction(value) : undefined
}

/** A choice made after the explanation turn, when the call carries no head and no verdict text. */
function choiceAfterExplanation(number: number, value: Record<string, unknown>): PrToolInput | undefined {
  if (value.text !== undefined || value.delivery !== undefined || value.action === undefined) return undefined
  const action = resolvedAction(value.action)
  if (action !== undefined) return { kind: "explain", number, action }
  if (VERDICT_ACTIONS.includes(value.action as VerdictAction)) return undefined
  return { error: pullActionRefusal(value.action) }
}

/**
 * The explanation's record when the call is one, and `undefined` when it is a verdict. A choice made
 * after the turn carries no head: the record's last explained head answers for it. A verdict always
 * carries its text or its delivery, so `comment` without either is that choice. The action may be
 * the key or the exact English label from the action table.
 */
function explanationInput(number: number, value: Record<string, unknown>): PrToolInput | undefined {
  const head = value.head
  if (head === undefined) return choiceAfterExplanation(number, value)
  if (typeof head !== "string" || head.trim() === "") {
    return { error: "dev_rover_pr needs the head the explanation covered: pass the brief's pull.headSha, or any prefix of at least 7 characters." }
  }
  if (value.action === undefined) return { kind: "explain", number, head }
  const action = resolvedAction(value.action)
  if (action === undefined) return { error: pullActionRefusal(value.action) }
  return { kind: "explain", number, head, action }
}

export function prToolInput(input: unknown): PrToolInput {
  const value = (input && typeof input === "object" ? input : {}) as Record<string, unknown>
  const number = value.number
  if (typeof number !== "number" || !Number.isSafeInteger(number) || number < 1) {
    return { error: "dev_rover_pr needs the pull request number." }
  }
  const explanation = explanationInput(number, value)
  if (explanation) return explanation
  if (!VERDICT_ACTIONS.includes(value.action as VerdictAction)) {
    return { error: `dev_rover_pr needs one of these actions: ${VERDICT_ACTIONS.join(", ")}.` }
  }
  const text = typeof value.text === "string" && value.text.trim().length > 0 ? value.text : undefined
  return { kind: "verdict", number, action: value.action as VerdictAction, ...(text !== undefined ? { text } : {}), refine: value.delivery === "refine" }
}

/** The one line refusing a head-less choice on a pull request that was never explained. */
function notExplainedLine(number: number): string {
  return `Pull request #${number} has not been explained in this project: run \`/dev-rover pr ${number}\` to read and explain it first. Nothing was recorded.`
}

/** The one line refusing a pull request whose head is no longer the one the record spoke about. */
function movedHeadLine(number: number, given: string, current: string): string {
  return `Pull request #${number} moved to \`${shortSha(current)}\` from \`${shortSha(given)}\`: run \`/dev-rover pr ${number}\` to read and explain the new head. Nothing was recorded.`
}

/** Why an explicit head is not acceptable for the live head, or nothing when it is a prefix of it. */
function headProblem(number: number, head: string | undefined, current: string): string | undefined {
  if (head === undefined) return undefined
  // The reports print seven characters, so that is what a human or a model copies: any hex prefix of
  // at least seven is accepted and the full live sha is stored, never the abbreviation.
  const given = head.trim()
  if (given.length < 7) {
    return `Pull request #${number} is at \`${shortSha(current)}\`: a head is any prefix of at least 7 characters, and \`${given}\` is too short. Nothing was recorded.`
  }
  const isCommit = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i.test(given)
  const prefixOfLive = /^[0-9a-f]+$/i.test(given) && current.toLowerCase().startsWith(given.toLowerCase())
  // The head the brief carried must still be the live one: a pull request that moved is explained again, not claimed.
  if (prefixOfLive) return undefined
  return isCommit
    ? movedHeadLine(number, given, current)
    : `Pull request #${number} is at \`${shortSha(current)}\`, and \`${given}\` is not a prefix of it: give the head the explanation covered, any prefix of at least 7 characters, or omit it. Nothing was recorded.`
}

/** What a recorded choice makes happen, in the tool's own words the explanation turn repeats. */
function actionRecorded(number: number, action: PullAction, headSha: string): string {
  const next: Record<PullAction, string> = {
    comment: "posting a comment is not wired to an invocation yet",
    review: "the reviewers read this head now, in the same turn",
    accept: `\`/dev-rover pr ${number} decide\` asks the verdict`,
    reject: `\`/dev-rover pr ${number} decide\` asks the verdict`,
  }
  return `Recorded \`${action}\` ("${pullActionLabel(action)}") for pull request #${number} at \`${shortSha(headSha)}\`: ${next[action]}. Nothing has been written to the forge.`
}

/** What the human reads after a typed capture: the item, what it is not, and the plan/explore block. */
function captureWritten(result: { id: string; url?: string; warnings?: string[] }): string {
  const { created, listed } = captureSummary(result)
  const next = actionsBlock([
    { kind: "plan", label: "Plan the work item", detail: `\`/dev-rover plan ${result.id}\` refines it before a run.` },
    { kind: "explore", label: "Explore the idea", detail: `\`/dev-rover explore ${result.id}\` if it needs shaping.` },
  ])
  return [created, ...(listed ? [listed] : []), "It is not planned.", next].join("\n\n")
}

/**
 * What the model reads after a bare capture. Not a message dev-rover renders itself: the model
 * writes its own closing prose, so this string keeps the shape it always had.
 */
function captureToolResult(result: { id: string; url?: string; warnings?: string[] }): string {
  const { created, listed } = captureSummary(result)
  const next = `It is not planned. Next: \`/dev-rover plan ${result.id}\` or \`/dev-rover explore ${result.id}\` if it needs shaping.`
  const warnings = listed ? `\n\n${listed}\n\n` : " "
  return `${created}${warnings}${next}`
}

/** The created line and its warnings, shared by the typed reply and the bare capture's result. */
function captureSummary(result: { id: string; url?: string; warnings?: string[] }): { created: string; listed: string } {
  const url = result.url ? ` (${result.url})` : ""
  return {
    created: `Created **${result.id}**${url}.`,
    listed: result.warnings?.map((warning) => `⚠ ${warning}`).join("\n") ?? "",
  }
}

function describeState(state: RunState, live: boolean): string {
  const leg = state.route.length > 1 ? ` · leg ${state.leg + 1} of ${state.route.length}` : ""
  const where = state.status === "done" ? "done" : runningWhere(state, leg)
  return `**${state.taskId}** ${state.task.title} — ${where}${state.status === "active" && !live ? " (not running here: resume it)" : ""}`
}

/** The position of an unfinished run: its step, leg, development turn and fix turns. */
function runningWhere(state: RunState, leg: string): string {
  const fixes = state.fixTurns ? ` · fix ${state.fixTurns}` : ""
  return `${state.status} at ${state.step}${leg} · turn ${state.turnNo}${fixes}`
}

/** The pre-push hooks of the run's repositories that repeat one of their checks: reported, never bypassed. */
async function hookLines(project: Project, repos: string[]): Promise<string[]> {
  const lines = await Promise.all(repos.map(async (repo): Promise<string | undefined> => {
    try {
      const hook = await prePushHook(project.repoDir(repo))
      const line = hook && describeOverlap(repo === DEFAULT_REPO ? "the project" : repo, hook, compareHook(hook, project.repoConfig(repo).checks))
      return line || undefined
    } catch {
      // An unknown repository: the run refuses the route with its own reason.
      return undefined
    }
  }))
  return lines.filter((line): line is string => line !== undefined)
}

/** The drive mode of the run and the models it may use, for the launch confirmation. */
function driveModeLine(project: Project): string {
  return driveLine(project.config.drive_mode, project.sources["drive_mode.default"] ?? "default")
}

function driveLine(modes: DevRoverConfig["drive_mode"], source: string): string {
  if (modes.default === "manual") return `Drive mode: **manual** (${source}) — every role uses the model of this session, no router.`
  const layers = allowedLayers(modes).map((layer) => `${layer} ${modes[layer]}`)
  return layers.length > 1
    ? `Drive mode: **${modes.default}** (${source}) — for each assignment the router picks among ${layers.join(", ")}.`
    : `Drive mode: **${modes.default}** (${source}) — every role uses ${layers[0]}.`
}

const FLAG_BY_PATH = new Map(Object.entries(RUN_FLAGS).map(([flag, { path, kind }]) => [path, { flag, kind }]))

/** `--check-timeout` as this launch set it: only a flag, never the value a file happens to hold. */
function checkTimeoutFlagOf(overrides: readonly ConfigOverride[] | undefined): string | undefined {
  const override = overrides?.find((item) => item.path === "run.check_timeout" && item.source.startsWith("flag "))
  return override === undefined ? undefined : String(override.value)
}

function runParameters(project: Project): string {
  const { flags, other } = parameterRows(project.config, (at) => project.sources[at] ?? "default")
  const width = Math.min(48, Math.max(...flags.map(([value]) => value.length)))
  const table = (entries: Array<[string, string]>) => entries.map(([value, source]) => `${value.padEnd(width)}  ${source}`).join("\n")
  return `**Effective run parameters** (value · source)\n\n\`\`\`text\n${table(flags)}\n\`\`\``
    + (other.length ? `\n\nOther run settings:\n\n\`\`\`text\n${table(other)}\n\`\`\`` : "")
}

/** The run's parameters as `--flag=value`, with where each value comes from; the settings no flag sets apart. */
function parameterRows(config: Pick<DevRoverConfig, "run" | "drive_mode"> & { release?: DevRoverConfig["release"] }, sourceOf: (at: string) => string) {
  const flags: Array<[string, string]> = []
  const other: Array<[string, string]> = []
  const rows: Array<[string, unknown]> = [
    ["drive_mode.default", config.drive_mode.default],
    ...configEntries(config.run, "run"),
    ...Object.entries(config.release?.params ?? {}).flatMap(([name, value]) => configEntries(value, `release.params.${name}`)),
  ]
  for (const [at, value] of rows) {
    const definition = FLAG_BY_PATH.get(at)
    const release = /^release\.params\.([^.]+)$/.exec(at)
    const flag = definition?.flag ?? (release ? `--release.${release[1]}` : undefined)
    const source = sourceOf(at)
    let rendered = redactCredentialFields(at, value)
    if (!flag) {
      other.push([`${at} = ${rendered}`, source])
      continue
    }
    if (definition?.kind === "list" && Array.isArray(value)) rendered = value.join(",") || "none"
    else if (typeof value === "string" && /^[\w.,/-]+$/.test(value) && rendered !== "[redacted]") rendered = value
    flags.push([`${flag}=${rendered}`, source])
  }
  return { flags, other }
}

/** The parameters for the card's header: one `--flag=value (source)` each, a few to a line. */
function headerParameters(config: Pick<DevRoverConfig, "run" | "drive_mode"> & { release?: DevRoverConfig["release"] }, sourceOf: (at: string) => string): string {
  const { flags } = parameterRows(config, sourceOf)
  return packLines(flags.map(([value, source]) => `${value} (${source})`))
}

/** The run's parameters as one compact inbox message: the flag, its value and where it comes from. */
export function parametersNote(taskId: string, config: Pick<DevRoverConfig, "run" | "drive_mode">, sourceOf: (at: string) => string): string {
  const { flags } = parameterRows(config, sourceOf)
  const lines = packLines(flags.map(([value, source]) => `\`${value}\` ${source}`))
  return formatBlock(MONO.parameters, `parameters ${taskId}`, `${flags.length} flags`, lines)
}

/** A few items to a line, about 100 columns wide. */
function packLines(items: string[]): string {
  const lines: string[] = []
  for (const item of items) {
    const last = lines.at(-1)
    if (last !== undefined && last.length + item.length + 3 <= 100) lines[lines.length - 1] = `${last} · ${item}`
    else lines.push(item)
  }
  return lines.join("\n")
}

function configEntries(value: unknown, at = ""): Array<[string, unknown]> {
  if (typeof value === "object" && value !== null && !Array.isArray(value) && Object.keys(value).length > 0) {
    return Object.entries(value).flatMap(([name, child]) => configEntries(child, at ? `${at}.${name}` : name))
  }
  return [[at, value]]
}

/** The effective configuration with the source of every value, optionally under a key; a check's ceiling is derived. */
export function configTable(project: Project, key: string | undefined, renderValue: (at: string, value: unknown) => string): string {
  const rows: Array<[string, unknown, string?]> = [
    ...configEntries(project.config),
    ...derivedCheckCeilings(project),
  ]
  const tableRows = rows
    .filter(([at]) => !key || at === key || at.startsWith(`${key}.`))
    .map(([at, value, derived]) => [at, renderValue(at, value), derived ?? project.sources[at] ?? "default"] as const)
  if (tableRows.length === 0) return `No configuration key ${key}.`
  const width = Math.max(...tableRows.map(([at]) => at.length))
  const valueWidth = Math.min(40, Math.max(...tableRows.map(([, value]) => value.length)))
  const table = tableRows.map(([at, value, source]) => `${at.padEnd(width)}  ${value.padEnd(valueWidth)}  ${source}`).join("\n")
  const title = key ? ` ${key}` : ""
  return `**dev-rover config${title}** — ${project.dir}\n\n\`\`\`text\n${table}\n\`\`\``
}

/** One derived row per check of the project's repository: the ceiling that applies and where it comes from. */
function derivedCheckCeilings(project: Project): Array<[string, unknown, string]> {
  return project.config.checks.map((check) => [
    `checks.${check.id}.timeout`,
    check.timeout ?? project.config.run.check_timeout,
    check.timeout ? project.sources["checks"] ?? "default" : project.sources["run.check_timeout"] ?? "default",
  ])
}

function describePlan(outcome: PlanOutcome): string {
  switch (outcome.status) {
    case "rejected":
      return rejected(outcome.problems)
    case "not-approved":
      return "The human did not approve what would be written. Ask what to change, revise, and submit again."
    case "written": {
      if (outcome.amendment) return `Written: ${outcome.id} amended. Next: \`/dev-rover resume ${outcome.id}\`.`
      const url = outcome.url ? ` (${outcome.url})` : ""
      return `Written: ${outcome.id} is planned and in "${outcome.state}"${url}. Next: \`/dev-rover run ${outcome.id}\` in a new session.`
    }
  }
}

function describeExplore(outcome: ExploreOutcome): string {
  switch (outcome.status) {
    case "rejected":
      return rejected(outcome.problems)
    case "not-approved":
      return "The human did not approve what would be written. Ask what to change, revise, and submit again."
    case "written": {
      if (outcome.discarded) return "Written: the exploration is recorded as dropped."
      const root = outcome.root ? `: container ${outcome.root}` : ""
      const items = outcome.items.map((i) => `${i.key} → ${i.id}`).join(", ") || "none"
      return `Written${root}; work items: ${items}. Next: plan each work item with \`/dev-rover plan <ID>\`, each in a new session.`
    }
  }
}

/** The text an action needs, refuses, or simply does not take. */
function textProblem(action: VerdictAction, text: string | undefined): string | undefined {
  if (requiresText(action) && text === undefined) return `${action} needs the human's text: ask for it, then call dev_rover_pr again.`
  if (!takesText(action) && text !== undefined) return `${action} takes no text: ask for the action again without one.`
  return undefined
}

/** The one line naming the repository whose forge is missing, and the file that declares it. */
function noForgeLine(catalog: string, repository: string): string {
  return catalog === DEFAULT_REPO
    ? 'No forge is configured for this project: add `"forge": { "adapter": "github" }` to `.dev-rover/config.jsonc`, then run the command again.'
    : `No forge is configured for the checkout ${catalog} (${repository}): add \`"forge": { "adapter": "github" }\` to its .dev-rover/repo.jsonc, then run the command again.`
}

/** What the model reads after a verdict: refused, failed, or sent and remembered. */
function describeVerdict(result: ExecuteVerdictResult, number: number): string {
  switch (result.kind) {
    case "refused":
      return "The human did not confirm the verdict: nothing was sent and the pull request's record is unchanged."
    case "failed":
      return result.applied === undefined
        ? [
          "**The verdict was not sent.**",
          "",
          result.message,
          "",
          "Nothing was recorded and the call was not retried: a new attempt needs a new confirmation.",
        ].join("\n")
        : [
          "**The verdict was not sent.**",
          "",
          result.message,
          "",
          `The record keeps the ${result.applied.action} on \`${result.applied.headSha.slice(0, 7)}\`: \`/dev-rover pr ${number}\` reports it and does not retry. Decide again only with \`/dev-rover pr ${number} decide\`.`,
        ].join("\n")
    case "sent": {
      const verdict = result.record.verdict
      if (!verdict) return "The verdict was sent."
      const url = verdict.url ? ` — ${verdict.url}` : ""
      return [
        `**Verdict sent** — ${verdict.action} on \`${verdict.headSha.slice(0, 7)}\`${url}.`,
        "",
        `The record remembers it for this head: \`/dev-rover pr ${number}\` reports it and does not ask again.`,
      ].join("\n")
    }
  }
}

/**
 * The report of a read or a review, plus what the record's findings leave open on the live head:
 * the line naming the review that already holds them, or the numbered texts to approve next.
 */
function reviewFollowUp(text: string, record: PullRecord | undefined, pull: Pick<ForgePull, "number" | "headSha" | "files">, language: string, signature?: string): string {
  if (record === undefined) return text
  const posted = publishedOnLine({ record, headSha: pull.headSha, language })
  const offer = publishOfferFor({
    record, number: pull.number, headSha: pull.headSha, files: pull.files,
    findings: publishableMustFix(record, pull.headSha), language, ...(signature !== undefined ? { signature } : {}),
  })
  return [text, posted, offer].filter((part): part is string => part !== undefined).join("\n\n")
}

/** The MUST-FIX findings a review of exactly this head kept: nothing older is publishable here. */
function publishableMustFix(record: PullRecord, headSha: string): Finding[] {
  if (record.lastReviewedHead !== headSha || record.review?.headSha !== headSha) return []
  return record.review.findings.filter((finding) => finding.severity === "MUST-FIX")
}

function describeError(error: unknown): string {
  if (error instanceof ConfigError) return `dev-rover configuration problems:\n${error.message}`
  return error instanceof Error ? error.message : String(error)
}

/** The work item or pull request a command names, so the session title says which one it is about. */
function taskOf(command: Command): string | undefined {
  if (command.kind === "pr") return `#${command.number}`
  if (!("task" in command)) return undefined
  const task = command.task
  return typeof task === "string" ? task : undefined
}

/** The session title: the command, the work item it names, and how it ended. */
function sessionTitle(kind: Command["kind"] | undefined, subject: string | undefined, failed: boolean): string {
  const name = kind ? ` ${kind}` : ""
  const task = subject ? ` ${subject}` : ""
  const outcome = failed ? " · failed" : ""
  const complete = !failed && kind === "init" ? " · complete" : ""
  return `dev-rover${name}${task}${outcome}${complete}`
}
