import type { LegsPolicy } from "../config/index.ts"
import { routeBoard } from "../engine/board.ts"
import { STOPPED_BY_HUMAN } from "../engine/engine.ts"
import { DEFAULT_REPO, type Commit, type RunState, type Task } from "../engine/types.ts"
import { plainText, splitSections, type DescriptionFormat } from "../template/index.ts"
import { cardTitle, routeBlock, STATE } from "./format.ts"
import { beaconLabel, elapsed } from "./notify.ts"
import { actionsBlock, type ActionKind } from "./presentation.ts"

/** What the run's card knows beyond the run state. */
export interface CardFacts {
  /** How long the run worked in this session. */
  elapsed?: number
}

/**
 * The card a run ends its turn with: whoever opens the session reads, in the first line, whether the
 * run is done, paused or waits for them, and under it why and the one thing to do next.
 *
 * Every label is its own markdown block: a single newline is a soft break, so a chat would join
 * "Where", "What happened" and "What to do" into one paragraph.
 */
export function runCard(state: RunState, legs: LegsPolicy, facts: CardFacts = {}): string {
  const { taskId: id } = state
  const label = beaconLabel(state.task.title)
  const prs = state.legs.flatMap((leg) => Object.values(leg.repos).flatMap(({ pullRequest }) => pullRequest ? [pullRequest.url] : []))
  const board = state.route.length > 1 ? routeBlock(id, routeBoard(state, legs)) : ""
  const details = `Details: \`/dev-rover status ${id}\`.`
  const landed = commitsBlock(state)
  const time = facts.elapsed !== undefined ? `**Time** — ${elapsed(facts.elapsed)} in this session.` : ""

  if (state.status === "done") {
    const turns = turnSummary(state)
    return blocks(
      cardTitle(STATE.done, "DONE", id, label),
      `${id} is done: ${state.task.title}.`,
      `**Repositories** — ${repositories(state).join(", ")}${turns}.`,
      landed,
      prs.length ? `**Pull requests** — ${prs.join(", ")}` : "",
      board,
      time,
      "**Next** — nothing: the work item is closed.",
    )
  }

  const reason = state.stopReason ?? "the run stopped"
  if (reason === STOPPED_BY_HUMAN) {
    return blocks(
      cardTitle(STATE.paused, "PAUSED", id, label),
      `${id} stopped on your request: nothing waits, the work stays where it is.`,
      `**Where** — ${period(where(state))}`,
      landed,
      board,
      time,
      details,
      actionsBlock([{ kind: "resume", label: "Resume the run", detail: `\`/dev-rover resume ${id}\`.` }]),
    )
  }

  const next = nextStep(state, reason)
  return blocks(
    cardTitle(STATE.blocked, next.kind, id, label),
    `**Where** — ${period(where(state))}`,
    `**What happened** — ${id} stopped: ${period(reason)}`,
    landed,
    prs.length ? `**Pull requests** — ${prs.join(", ")}` : "",
    board,
    time,
    details,
    actionsBlock([{ kind: next.icon, label: next.label, detail: next.action }]),
  )
}

function turnSummary(state: RunState): string {
  if (state.route.length !== 1) return ""
  const fixSuffix = state.fixTurns === 1 ? "" : "es"
  const fixes = state.fixTurns ? ` · ${state.fixTurns} CI fix${fixSuffix}` : ""
  return ` · ${state.devTurn} development turn${state.devTurn === 1 ? "" : "s"}${fixes}`
}

/**
 * The block a live card opens with: the work item, what it is about, and the parameters the run goes
 * on with. It stays at the top while the log below scrolls.
 */
export function runHeader(task: Pick<Task, "id" | "title" | "status" | "url" | "description">, parameters: string, drive?: string, format?: DescriptionFormat): string {
  const summary = abstractOf(task.description, format)
  const url = task.url ? ` · ${task.url}` : ""
  return [
    `${task.id} · ${task.title}`,
    `${task.status}${url}`,
    ...(summary ? ["", summary] : []),
    "",
    parameters,
    ...(drive ? [drive] : []),
  ].join("\n")
}

/** The work item's Summary section, else its first paragraph: three lines at most. */
export function abstractOf(description: string, format: DescriptionFormat = "markdown"): string {
  const { preamble, sections } = splitSections(description, format)
  const summary = sections.find((section) => section.title.trim().toLowerCase() === "summary")?.content
    ?? (preamble || sections[0]?.content || "").split(/\n\s*\n/)[0]
    ?? ""
  const text = displayText(summary, format)
  return text.length > MAX_ABSTRACT ? `${text.slice(0, MAX_ABSTRACT - 1).trimEnd()}…` : text
}

/** HTML is shown as its text; Markdown is shown as written, unless a tracker handed back HTML anyway. */
function displayText(text: string, format: DescriptionFormat): string {
  if (format === "html" || /<[a-z][^>]*>/i.test(text)) return plainText(text)
  return text.replace(/<!--[\s\S]*?-->/g, "").replace(/\s+/g, " ").trim()
}

const MAX_ABSTRACT = 300

/** Blocks of markdown, separated by a blank line; empty ones dropped. */
function blocks(...pieces: Array<string | false>): string {
  return pieces.filter((piece): piece is string => Boolean(piece)).join("\n\n")
}

/** A sentence ends with one full stop, whether or not the text it quotes already has one. */
function period(text: string): string {
  return /[.!?`]$/.test(text) ? text : `${text}.`
}

function repositories(state: RunState): string[] {
  return [...new Set(state.route.flatMap((leg) => leg.repos))].map((repo) => (repo === DEFAULT_REPO ? "the project" : repo))
}

/** The commits the run put on the target branches, by repository. */
function commitsBlock(state: RunState): string {
  const lines: string[] = []
  for (const leg of state.legs) {
    for (const [repo, progress] of Object.entries(leg.repos)) {
      const commits: Commit[] = progress.landed ?? []
      if (commits.length === 0) continue
      const target = state.workflows?.[repo]?.mainBranch ?? "main"
      const name = repo === DEFAULT_REPO ? target : `${repo} → ${target}`
      lines.push(...commits.map((commit) => `- ${name} · \`${commit.sha.slice(0, 10)}\` ${commit.subject}`))
    }
  }
  return lines.length > 0 ? `**Commits on the target branch**\n\n${lines.join("\n")}` : ""
}

function where(state: RunState): string {
  const leg = state.route.length > 1 ? `leg ${state.leg + 1} of ${state.route.length}, ` : ""
  const turn = state.fixTurns ? `fix ${state.fixTurns}` : `dev turn ${state.turnNo}`
  return `${leg}${state.step}, ${turn}${state.phase === "post-merge" ? ", after the merge" : ""}`
}

/** What kind of wait this is, and the one action that unblocks it. */
function nextStep(state: RunState, reason: string): { kind: string; label: string; icon: ActionKind; action: string } {
  const resume = `\`/dev-rover resume ${state.taskId}\``
  // The worker that stopped knows what it needs: its words beat any guess of ours.
  const own = state.stopAction?.trim()
  if (own) return { kind: "ACTION", label: "Unblock the run", icon: "run", action: `${withoutTrailingDot(own)}. Then ${resume}.` }
  // A spent development budget resumes only with a higher value, never with the bare resume.
  const raised = /--max-dev-turns=(\d+)/.exec(reason)
  if (raised) return { kind: "BUDGET", label: "Raise the development budget", icon: "run", action: `resume with \`/dev-rover resume ${state.taskId} --max-dev-turns=${raised[1]}\`, which raises the budget.` }
  if (/limits\["run\.max_dev_turns"\]/.test(reason)) {
    const next = (state.devBudgetSpent ?? 0) + 1
    return { kind: "BUDGET", label: "Raise the development budget", icon: "run", action: `raise \`limits["run.max_dev_turns"]\` in the project configuration, then \`/dev-rover resume ${state.taskId} --max-dev-turns=${next}\`.` }
  }
  if (state.mainRed) return { kind: "RED MAIN", label: "Fix main", icon: "status", action: `main is red after the merge: fix it first (this run's change or a fix on top), then ${resume}.` }
  if (/manual pull request merge/.test(reason)) return { kind: "ACTION", label: "Merge the pull request", icon: "merge", action: `merge the pull request on the forge, then ${resume}.` }
  if (/not approved by the human/.test(reason)) return { kind: "DECISION", label: "Decide the next step", icon: "resume", action: `${resume} to be asked again; to change the work item first, \`/dev-rover plan ${state.taskId}\` in a new session.` }
  if (/\/dev-rover plan /.test(reason) || /plan changed/.test(reason)) return { kind: "ANALYSIS GAP", label: "Refine the work item", icon: "plan", action: `refine the work item with \`/dev-rover plan ${state.taskId}\` in a new session, then ${resume} here.` }
  if (/ is blocked: /.test(reason)) return { kind: "ACTION", label: "Provide what the worker named", icon: "run", action: `provide what the worker named above (or change the work item with \`/dev-rover plan ${state.taskId}\` in a new session), then ${resume}.` }
  return { kind: "ACTION", label: "Clear the cause", icon: "run", action: `clear the cause named above, then ${resume}.` }
}

function withoutTrailingDot(text: string): string {
  let end = text.length
  while (end > 0 && text[end - 1] === ".") end--
  return text.slice(0, end)
}
