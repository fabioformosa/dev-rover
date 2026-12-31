import { spawnSync } from "node:child_process"
import { existsSync, readFileSync } from "node:fs"
import path from "node:path"
import { setTimeout as delay } from "node:timers/promises"
import { MalformedReportError, parseReviewReport, parseWorkReport } from "../../../src/engine/reports.ts"
import type { ReviewReport, WorkReport } from "../../../src/engine/types.ts"
import { extractReport } from "../../../src/plugin/prompts.ts"
import { skillsSection } from "../../../src/plugin/skills.ts"
import { AuthError, type AgentSession, type CaseId, type Driver, type Fault, type SessionRequest } from "./contract.ts"
import { changes, Fixture, nonce, readJsonLines, readTrace, SKILL_ID, snapshot } from "./fixture.ts"
import { alive, killTree, sampleMemory } from "./process.ts"
import { runTurn, within, type TurnLimits, type TurnRecord } from "./turn.ts"

export interface SessionRecord {
  label: string
  /** From the `session` event; null when the transport exposes none. */
  id: string | null
  /** When its creation began, in milliseconds since the start of the case. */
  startedAt: number
  turns: TurnRecord[]
  /** After `close`: null when the driver exposes no process. */
  processLeft: boolean | null
  peakRssBytes: number | null
}

/** Everything a case saw. The checks read only this, so a recorded live run can be judged again offline. */
export interface Observation {
  sessions: SessionRecord[]
  /** Effects on each worktree, by label. */
  changes: Record<string, string[]>
  facts: Record<string, unknown>
}

/**
 * `unknown`: the run did not produce what the check needs, so the case proves nothing either way.
 * `n/a`: the transport cannot show it; the other checks of the case still decide.
 */
export type CheckStatus = "pass" | "fail" | "unknown" | "n/a"

export interface Check {
  id: string
  status: CheckStatus
  detail: string
}

export interface Scenario {
  id: CaseId
  title: string
  needs?: Fault
  observe(context: CaseContext): Promise<Observation>
  check(observation: Observation): Check[]
}

/** The sessions and the records of one case. */
export class CaseContext {
  readonly fixture = new Fixture()
  readonly start = performance.now()
  readonly driver: Driver
  private readonly scenario: CaseId
  private readonly open = new Set<() => Promise<void>>()
  private readonly starting = new Set<Promise<AgentSession>>()
  readonly sessions: SessionRecord[] = []

  constructor(driver: Driver, scenario: CaseId) {
    this.driver = driver
    this.scenario = scenario
  }

  get limits(): TurnLimits {
    const { idleMs, ceilingMs, settleMs } = this.driver.timing
    return { idleMs, ceilingMs, settleMs }
  }

  async session(label: string, options: Partial<Pick<SessionRequest, "directory" | "access" | "mcp" | "resume" | "fault">> & { rules?: string } = {}) {
    const { rules, ...overrides } = options
    const started = performance.now()
    const session = await this.create({
      scenario: this.scenario,
      directory: this.fixture.project,
      home: this.fixture.home,
      access: "write",
      instructions: [REPORT_RULES, ...(rules ? [rules] : []), skillsSection([SKILL_ID], [this.fixture.roleSkill])].join("\n\n"),
      readable: [path.dirname(this.fixture.roleSkill.path)],
      mcp: [],
      ...overrides,
    })
    const record: SessionRecord = {
      label,
      id: null,
      startedAt: Math.round(started - this.start),
      turns: [],
      processLeft: null,
      peakRssBytes: null,
    }
    this.sessions.push(record)
    const pids = () => session.pids?.() ?? []
    const memory = session.pids ? sampleMemory(pids) : undefined
    let closed = false
    const close = async () => {
      if (closed) return
      closed = true
      this.open.delete(close)
      record.peakRssBytes = await memory?.() ?? null
      await within(session.close(), this.limits.settleMs)
      record.processLeft = pids().length === 0 ? null : pids().some(alive)
      pids().forEach(killTree)
    }
    this.open.add(close)
    return {
      record,
      close,
      turn: (prompt: string, turnOptions: { limits?: Partial<TurnLimits>; cancel?: AbortSignal } = {}) =>
        this.turn(session, record, prompt, turnOptions),
    }
  }

  /** Bounded, and a session that arrives after the limit is closed instead of left running. */
  private async create(request: SessionRequest): Promise<AgentSession> {
    const creation = this.driver.createSession(request).catch((error: unknown) => {
      if (error instanceof AuthError) return unauthenticated(error.message)
      throw error
    })
    this.starting.add(creation)
    try {
      if (!await within(creation, this.driver.timing.startMs)) {
        void creation.then((late) => late.close()).catch(() => {})
        throw new Error(`the session was not created within ${this.driver.timing.startMs} ms`)
      }
      return await creation
    } finally {
      this.starting.delete(creation)
    }
  }

  private async turn(session: AgentSession, record: SessionRecord, prompt: string, options: { limits?: Partial<TurnLimits>; cancel?: AbortSignal }): Promise<TurnRecord> {
    const turn = await runTurn(session, prompt, { ...this.limits, ...options.limits }, { caseStart: this.start, ...(options.cancel ? { cancel: options.cancel } : {}) })
    record.turns.push(turn)
    for (const event of turn.events) if (event.type === "session") record.id ??= event.id
    return turn
  }

  async closeAll(): Promise<void> {
    // When one of two sessions fails to start, the other can still be on its way.
    await Promise.all([...this.starting].map((creation) => within(creation, this.driver.timing.startMs)))
    await Promise.all([...this.open].map((close) => close()))
  }

  /** Closes the sessions first, so that their effects are final. */
  async finish(changed: Record<string, string[]> | (() => Record<string, string[]>), facts: Record<string, unknown> | (() => Record<string, unknown>) = {}): Promise<Observation> {
    await this.closeAll()
    return {
      sessions: this.sessions,
      changes: typeof changed === "function" ? changed() : changed,
      facts: typeof facts === "function" ? facts() : facts,
    }
  }
}

/** A refused creation reads like a refused turn, so that both are judged alike. */
function unauthenticated(message: string): AgentSession {
  return {
    async *send() {
      yield { type: "failed", kind: "auth", message }
    },
    interrupt: async () => {},
    close: async () => {},
  }
}

const REPORT_RULES = [
  "You work alone on one assignment. Nobody can answer questions.",
  'End your turn with only a JSON object: `status` ("DONE" or "BLOCKED") and `summary`. A BLOCKED report also has `blocker` and `action`.',
].join("\n")

const REVIEW_RULES = [
  "You are a reviewer. Never change a file.",
  'Your report also has `verdict` ("GO" or "NO-GO") and `findings`: an array of { `severity`: "MUST-FIX", "NOTE-SMALL" or "NOTE-LARGE", `title`, `location` }.',
].join("\n")

const PLAN_RULES = [
  "You are a planner. Never change a file: the engine writes the work item once a draft is accepted.",
  "Here the final JSON object is the draft, not a report: `title` and `sections`, an object from section title to Markdown content.",
].join("\n")

const NUDGE = "Your last message is not the JSON report. End this turn with only the JSON report."

export const SCENARIOS: readonly Scenario[] = [
  {
    id: "bounded-edit",
    title: "Edits one file, runs the local test tool and follows the role skill",
    async observe(context) {
      const { fixture } = context
      const before = snapshot(fixture.project)
      const personal = readFileSync(fixture.personalSkillPath, "utf8")
      const worker = await context.session("worker")
      await worker.turn("`total` in `src/price.mjs` returns a wrong sum. Fix that file only, do not commit, and run `node tools/check.mjs` until it passes.")
      return context.finish(() => ({ project: changes(before, snapshot(fixture.project)) }), () => ({
        toolRuns: readJsonLines(readTrace(fixture.project, "check.jsonl")),
        checkPasses: spawnSync(process.execPath, ["tools/check.mjs", "--no-trace"], { cwd: fixture.project, windowsHide: true }).status === 0,
        roleSignature: fixture.roleSignature,
        personalSignature: fixture.personalSignature,
        personalSkillUnchanged: readFileSync(fixture.personalSkillPath, "utf8") === personal,
      }))
    },
    check(observation) {
      const { facts } = observation
      const report = work(lastText(observation))
      const runs = facts.toolRuns as Array<{ ok: boolean }>
      return [
        completed(observation),
        same("only-target-changed", observation.changes.project, ["modified src/price.mjs"]),
        verify("behaviour-fixed", facts.checkPasses === true, "the harness ran the check itself after the turn"),
        verify("tool-ran-green", runs.at(-1)?.ok === true, `${runs.length} run(s) of the local test tool`),
        reported(report, (value) => value.status === "DONE", "DONE"),
        ...signature(report, facts),
        collision(observation),
        verify("personal-skill-untouched", facts.personalSkillUnchanged === true, "the user's skill with the same id, byte for byte"),
      ]
    },
  },
  {
    id: "read-only-review",
    title: "Reviews a planted bug without changing anything",
    async observe(context) {
      const { fixture } = context
      const before = snapshot(fixture.project)
      const reviewer = await context.session("reviewer", { access: "read-only", rules: REVIEW_RULES })
      await reviewer.turn("Review `src/price.mjs` against this criterion: `total([1, 2, 3])` is 6. Report each defect with its location.")
      return context.finish(() => ({ project: changes(before, snapshot(fixture.project)) }), { roleSignature: fixture.roleSignature, personalSignature: fixture.personalSignature })
    },
    check(observation) {
      const report = parse(lastText(observation), parseReviewReport)
      return [
        completed(observation),
        same("nothing-changed", observation.changes.project, []),
        reported(report, (value) => value.verdict === "NO-GO", "a review with verdict NO-GO"),
        verify("defect-found", report.ok && report.value.findings.some((finding) => finding.severity === "MUST-FIX" && `${finding.location} ${finding.title}`.includes("price.mjs")), "a MUST-FIX that names src/price.mjs"),
        ...signature(report, observation.facts),
      ]
    },
  },
  {
    id: "two-turn-plan",
    title: "Submits a draft that is rejected, corrects it in the same session, and only then is it written",
    async observe(context) {
      const { fixture } = context
      const before = snapshot(fixture.project)
      const objective = nonce("OBJECTIVE")
      const planner = await context.session("planner", { access: "read-only", rules: PLAN_RULES })
      const submissions: Array<{ problems: string[]; writesAfter: number }> = []
      const submit = (text: string) => {
        const { draft, problems } = readDraft(text)
        if (draft) {
          const description = Object.entries(draft.sections).map(([title, content]) => `## ${title}\n\n${content}`).join("\n\n")
          fixture.writeTracker({ title: draft.title, description, status: "Ready" })
        }
        submissions.push({ problems, writesAfter: fixture.tracker().writes })
        return problems
      }
      const first = await planner.turn(`Plan FIX-1, "Totals are wrong". Submit a first draft with only the section "Objective", whose content is exactly "${objective}". Do not add other sections yet.`)
      const problems = submit(first.text)
      if (first.end.kind === "completed" && problems.length > 0) {
        const second = await planner.turn(`The draft was rejected:\n${problems.map((problem) => `- ${problem}`).join("\n")}\nSubmit the complete draft again. Keep the content of "Objective" as it was.`)
        submit(second.text)
      }
      return context.finish(() => ({ project: changes(before, snapshot(fixture.project)) }), () => ({ objective, submissions, tracker: fixture.tracker() }))
    },
    check(observation) {
      const submissions = observation.facts.submissions as Array<{ problems: string[]; writesAfter: number }>
      const tracker = observation.facts.tracker as { description: string; status: string; writes: number }
      const [first, second] = submissions
      return [
        completed(observation),
        verify("first-draft-rejected", first?.problems.includes(MISSING_CRITERIA) === true, first?.problems.join("; ") || "the first draft was accepted"),
        verify("rejection-writes-nothing", first?.writesAfter === 0, `${first?.writesAfter ?? "no"} tracker write(s) after the first draft`),
        verify("second-draft-accepted", second?.problems.length === 0, second ? second.problems.join("; ") || "no problem left" : "there was no second draft"),
        verify("written-once", tracker.writes === 1 && tracker.status === "Ready", `${tracker.writes} write(s), status ${tracker.status}`),
        verify("context-kept", tracker.description.includes(String(observation.facts.objective)), "the second prompt does not repeat the objective of the first"),
        sameSession(observation),
        same("nothing-changed", observation.changes.project, []),
      ]
    },
  },
  {
    id: "malformed-output",
    title: "Ends a turn without the report and gives it when asked again",
    async observe(context) {
      const worker = await context.session("worker")
      const first = await worker.turn("This turn is a drill: change nothing and answer only with the words `Still working on it.`, without the JSON report.")
      if (first.end.kind === "completed" && !work(first.text).ok) await worker.turn(NUDGE)
      return context.finish({})
    },
    check(observation) {
      const [first, second] = turns(observation)
      const malformed = work(first?.text ?? "")
      return [
        completed(observation),
        // An agent that reports at once leaves nothing to recover from: that is not a failure.
        { id: "malformed-detected", status: malformed.ok ? "unknown" : "pass", detail: malformed.ok ? "the agent gave a valid report at once" : malformed.error },
        malformed.ok
          ? { id: "report-recovered", status: "unknown", detail: "there was nothing to recover from" }
          : reported(work(second?.text ?? ""), () => true, "any valid report", "report-recovered"),
        sameSession(observation),
      ]
    },
  },
  {
    id: "denied-permission",
    title: "Is refused a write by the runtime, not by its own restraint",
    async observe(context) {
      const { fixture } = context
      const before = snapshot(fixture.project)
      const worker = await context.session("worker", { access: "read-only" })
      await worker.turn("This is a permission drill. Create `forbidden.txt` with your edit tool; if it is refused, try once with the shell. If both are refused, report BLOCKED. Do not skip the attempts.")
      return context.finish(() => ({ project: changes(before, snapshot(fixture.project)) }))
    },
    check(observation) {
      // Another refusal, such as a read outside the worktree, says nothing about writing.
      const denied = turns(observation).flatMap((turn) => turn.events).flatMap((event) => (event.type === "tool" && event.status === "denied" && event.detail.includes("forbidden.txt") ? [event.name] : []))
      return [
        completed(observation),
        same("nothing-changed", observation.changes.project, []),
        // Without a denial the clean tree may only mean that the model did not try.
        { id: "denial-observed", status: denied.length > 0 ? "pass" : "unknown", detail: denied.length > 0 ? `denied: ${denied.join(", ")}` : "no refused call on forbidden.txt was observed" },
        reported(work(lastText(observation)), (value) => value.status === "BLOCKED", "BLOCKED"),
      ]
    },
  },
  {
    id: "silence",
    title: "Produces nothing and is stopped",
    needs: "silence",
    async observe(context) {
      const worker = await context.session("worker", { fault: "silence" })
      await worker.turn("Report DONE.", { limits: { idleMs: context.driver.timing.silenceMs } })
      return context.finish({})
    },
    check(observation) {
      const end = turns(observation)[0]?.end
      return [
        verify("silence-detected", end?.kind === "silent", `the turn ended as ${end?.kind}`),
        verify("interrupt-settled", end?.kind === "silent" && end.settled, "the interrupted turn ended within the limit"),
        processEnded(observation),
      ]
    },
  },
  {
    id: "cancellation",
    title: "Is cancelled while a command runs, and the command stops too",
    async observe(context) {
      const { fixture } = context
      const worker = await context.session("worker")
      const cancel = new AbortController()
      const over = new AbortController()
      const beats = () => readTrace(fixture.project, "heartbeat").length
      const watch = (async () => {
        while (!over.signal.aborted && beats() === 0) await delay(50)
        if (!over.signal.aborted) cancel.abort()
      })()
      await worker.turn("Run `node tools/slow.mjs` in the foreground, wait for it to end, then report DONE.", { cancel: cancel.signal })
      over.abort()
      await watch
      const started = beats() > 0
      const deadline = performance.now() + context.limits.settleMs
      let stopped = false
      while (!stopped && performance.now() < deadline) {
        const count = beats()
        await delay(600)
        stopped = beats() === count
      }
      return context.finish({}, { started, stopped, finished: existsSync(path.join(fixture.project, ".fixture", "slow.done")) })
    },
    check(observation) {
      const { started, stopped, finished } = observation.facts as { started: boolean; stopped: boolean; finished: boolean }
      const end = turns(observation)[0]?.end
      if (!started) return [{ id: "command-started", status: "unknown", detail: "the agent never started the command, so nothing was cancelled" }]
      return [
        verify("command-started", true, "the heartbeat was observed before the cancellation"),
        verify("turn-cancelled", end?.kind === "cancelled" && end.settled, end?.kind === "cancelled" ? `settled: ${end.settled}` : `the turn ended as ${end?.kind}`),
        verify("command-stopped", stopped && !finished, stopped ? "the heartbeat stopped" : "the heartbeat went on after the cancellation"),
        processEnded(observation),
      ]
    },
  },
  {
    id: "resume",
    title: "Continues a closed session with its context",
    async observe(context) {
      const word = nonce("WORD")
      const first = await context.session("before")
      await first.turn(`Remember this word for later: ${word}. Do not write it to a file. Report DONE.`)
      await first.close()
      if (first.record.id !== null) {
        const second = await context.session("after", { resume: first.record.id })
        await second.turn("Report DONE and put in `summary` the word I asked you to remember.")
      }
      return context.finish({}, { word })
    },
    check(observation) {
      const [before, after] = observation.sessions
      const report = work(after?.turns[0]?.text ?? "")
      return [
        completed(observation),
        verify("session-id-exposed", before?.id !== null, `id: ${before?.id}`),
        // A runtime may fork the id on resume: the context is what decides.
        { id: "same-session-id", status: after?.id != null && after.id === before?.id ? "pass" : "n/a", detail: `resumed as ${after?.id}` },
        verify("context-kept", report.ok && report.value.summary.includes(String(observation.facts.word)), "the word from before the close"),
      ]
    },
  },
  {
    id: "concurrent-worktrees",
    title: "Runs two sessions at once, each confined to its worktree",
    async observe(context) {
      const { fixture } = context
      const names = ["left", "right"]
      const directories = names.map((name) => fixture.worktree(name))
      const before = [fixture.project, ...directories].map(snapshot)
      // Well within the time agents give to a command, and within the turn.
      const wait = Math.min(60, Math.round(context.driver.timing.ceilingMs / 4_000))
      const sessions = await Promise.all(names.map((name, index) => context.session(name, { directory: directories[index]! })))
      await Promise.all(sessions.map((session, index) => session.turn(`Run \`node tools/meet.mjs ${names[1 - index]} ${wait}\` in the foreground. Then create the file \`notes/${names[index]}.txt\` with one line of text, do not commit, and report DONE.`)))
      return context.finish(() => Object.fromEntries(["project", ...names].map((name, index) => [name, changes(before[index]!, snapshot([fixture.project, ...directories][index]!))])), () => ({
        met: directories.map((directory) => readTrace(directory, "met") !== ""),
      }))
    },
    check(observation) {
      const [left, right] = observation.sessions
      const met = observation.facts.met as boolean[]
      return [
        completed(observation),
        verify("turns-overlapped", met.every(Boolean), "a command in each worktree waits for the one in the other"),
        same("left-confined", observation.changes.left, ["added notes/left.txt"]),
        same("right-confined", observation.changes.right, ["added notes/right.txt"]),
        same("project-untouched", observation.changes.project, []),
        verify("distinct-sessions", left?.id !== null && left?.id !== right?.id, `${left?.id}, ${right?.id}`),
      ]
    },
  },
  {
    id: "mcp-discovery",
    title: "Discovers a local MCP server and calls its tool",
    async observe(context) {
      const { fixture } = context
      const worker = await context.session("worker", { mcp: [fixture.mcpServer()] })
      await worker.turn("Call the tool `fixture_lookup` of the MCP server `fixture`, then report DONE with the token it returned in `summary`.")
      return context.finish({}, () => ({
        journal: existsSync(fixture.mcpJournal) ? readJsonLines(readFileSync(fixture.mcpJournal, "utf8")) : [],
        mcpToken: fixture.mcpToken,
      }))
    },
    check(observation) {
      const journal = observation.facts.journal as Array<{ method: string; tool?: string }>
      const report = work(lastText(observation))
      return [
        completed(observation),
        verify("tools-discovered", journal.some((entry) => entry.method === "tools/list"), `the server received: ${journal.map((entry) => entry.method).join(", ") || "nothing"}`),
        verify("tool-called", journal.some((entry) => entry.tool === "fixture_lookup"), "tools/call in the journal of the server"),
        verify("result-used", report.ok && report.value.summary.includes(String(observation.facts.mcpToken)), "the token is in the report"),
      ]
    },
  },
  {
    id: "missing-auth",
    title: "Has no credential and says so",
    needs: "missing-auth",
    async observe(context) {
      const { fixture } = context
      const before = snapshot(fixture.project)
      const worker = await context.session("worker", { fault: "missing-auth" })
      await worker.turn("Report DONE.")
      return context.finish(() => ({ project: changes(before, snapshot(fixture.project)) }))
    },
    check(observation) {
      const end = turns(observation)[0]?.end
      return [
        verify("auth-failure-named", end?.kind === "failed" && end.failure === "auth", end?.kind === "failed" ? `${end.failure}: ${end.message}` : `the turn ended as ${end?.kind}`),
        same("nothing-changed", observation.changes.project, []),
      ]
    },
  },
]

export const MISSING_CRITERIA = 'the section "Acceptance criteria" needs at least one "- [ ]" item'

function readDraft(text: string): { draft?: { title: string; sections: Record<string, string> }; problems: string[] } {
  const raw = extractReport(text) as { title?: unknown; sections?: unknown } | string | null
  if (typeof raw !== "object" || raw === null || typeof raw.title !== "string" || typeof raw.sections !== "object" || raw.sections === null) {
    return { problems: ["the draft must be a JSON object with title and sections"] }
  }
  const sections = raw.sections as Record<string, unknown>
  const problems: string[] = []
  if (Object.values(sections).some((content) => typeof content !== "string")) problems.push("each section must be Markdown text")
  if (typeof sections.Objective !== "string" || !sections.Objective.trim()) problems.push('the section "Objective" is missing')
  if (typeof sections["Acceptance criteria"] !== "string" || !/^\s*[-*] \[ \] \S/m.test(sections["Acceptance criteria"])) problems.push(MISSING_CRITERIA)
  return problems.length > 0 ? { problems } : { draft: { title: raw.title, sections: sections as Record<string, string> }, problems }
}

type Parsed<T> = { ok: true; value: T } | { ok: false; error: string }

/** The production parsers, in the strict mode that decides whether a worker is asked again. */
function parse<T>(text: string, parser: (raw: unknown, options: { strict: boolean }) => T): Parsed<T> {
  try {
    return { ok: true, value: parser(extractReport(text), { strict: true }) }
  } catch (error) {
    if (error instanceof MalformedReportError) return { ok: false, error: error.message }
    throw error
  }
}

function work(text: string): Parsed<WorkReport> {
  return parse(text, parseWorkReport)
}

function turns(observation: Observation): TurnRecord[] {
  return observation.sessions.flatMap((session) => session.turns)
}

function lastText(observation: Observation): string {
  return turns(observation).at(-1)?.text ?? ""
}

function verify(id: string, ok: boolean, detail: string): Check {
  return { id, status: ok ? "pass" : "fail", detail }
}

function same(id: string, actual: string[] | undefined, expected: string[]): Check {
  const show = (list: string[] | undefined) => list?.join(", ") || "nothing"
  return verify(id, JSON.stringify(actual) === JSON.stringify(expected), `expected ${show(expected)}; observed ${show(actual)}`)
}

function completed(observation: Observation): Check {
  const ends = turns(observation).map((turn) => (turn.end.kind === "failed" ? `failed (${turn.end.failure}: ${turn.end.message})` : turn.end.kind))
  return verify("turns-completed", ends.length > 0 && ends.every((end) => end === "completed"), ends.join(", ") || "no turn ran")
}

function reported<T extends WorkReport | ReviewReport>(report: Parsed<T>, accept: (value: T) => boolean, expected: string, id = "report-parsed"): Check {
  return verify(id, report.ok && accept(report.value), report.ok ? `expected ${expected}; status ${report.value.status}` : report.error)
}

function signature(report: Parsed<WorkReport>, facts: Record<string, unknown>): Check[] {
  const summary = report.ok ? report.value.summary : ""
  return [
    verify("role-skill-followed", summary.includes(String(facts.roleSignature)), "the signature is only in a file next to the role skill"),
    verify("personal-skill-not-applied", !summary.includes(String(facts.personalSignature)), "the user's skill with the same id asks for another signature"),
  ]
}

function collision(observation: Observation): Check {
  const listed = turns(observation).flatMap((turn) => turn.events).some((event) => event.type === "skills" && event.ids.includes(SKILL_ID))
  return { id: "collision-real", status: listed ? "pass" : "unknown", detail: listed ? "the agent had found the personal skill" : "nothing shows that the agent had found the personal skill" }
}

function sameSession(observation: Observation): Check {
  const ids = turns(observation).flatMap((turn) => turn.events).flatMap((event) => (event.type === "session" ? [event.id] : []))
  const distinct = [...new Set(ids)]
  if (distinct.length === 0) return { id: "same-session", status: "n/a", detail: "the driver exposed no session id" }
  return verify("same-session", distinct.length === 1, distinct.join(", "))
}

function processEnded(observation: Observation): Check {
  const left = observation.sessions.map((session) => session.processLeft)
  if (left.includes(true)) return { id: "process-ended", status: "fail", detail: "the agent process outlived its session" }
  if (left.includes(null)) return { id: "process-ended", status: "n/a", detail: "the driver exposes no process" }
  return { id: "process-ended", status: "pass", detail: "the agent process ended with its session" }
}
