import type { LegsPolicy } from "../config/index.ts"
import { routeBoard } from "../engine/board.ts"
import { STOPPED_BY_HUMAN } from "../engine/engine.ts"
import type { RunState } from "../engine/types.ts"
import { beaconLabel } from "./notify.ts"

/**
 * The card a run ends its turn with: whoever opens the session reads, in the first line, whether the
 * run is done, paused or waits for them, and under it why and the one thing to do next.
 *
 * Every label is its own markdown block: a single newline is a soft break, so a chat would join
 * "Where", "What happened" and "What to do" into one paragraph.
 */
export function runCard(state: RunState, legs: LegsPolicy): string {
  const { taskId: id } = state
  const label = beaconLabel(state.task.title)
  const prs = state.legs.flatMap((leg) => Object.values(leg.repos).flatMap(({ pullRequest }) => pullRequest ? [pullRequest.url] : []))
  const board = state.route.length > 1 ? routeBoard(state, legs) : ""
  const details = `Details: \`/dev-rover status ${id}\`.`

  if (state.status === "done") {
    return blocks(
      `✅ **DONE** · ${id} · ${label}`,
      `${id} is done: ${state.task.title}.`,
      prs.length ? `**Pull requests** — ${prs.join(", ")}` : "",
      board,
      "**Next** — nothing: the work item is closed.",
    )
  }

  const reason = state.stopReason ?? "the run stopped"
  if (reason === STOPPED_BY_HUMAN) {
    return blocks(
      `⏸️ **PAUSED** · ${id} · ${label}`,
      `${id} stopped on your request: nothing waits, the work stays where it is.`,
      `**Where** — ${period(where(state))}`,
      board,
      `**To go on** — \`/dev-rover resume ${id}\`.`,
      details,
    )
  }

  const next = nextStep(state, reason)
  return blocks(
    `🟥 **${next.kind}** · ${id} · ${label}`,
    `**Where** — ${period(where(state))}`,
    `**What happened** — ${id} stopped: ${period(reason)}`,
    prs.length ? `**Pull requests** — ${prs.join(", ")}` : "",
    board,
    `**What to do** — ${period(next.action)}`,
    details,
  )
}

/** Blocks of markdown, separated by a blank line; empty ones dropped. */
function blocks(...pieces: Array<string | false>): string {
  return pieces.filter((piece): piece is string => Boolean(piece)).join("\n\n")
}

/** A sentence ends with one full stop, whether or not the text it quotes already has one. */
function period(text: string): string {
  return /[.!?`]$/.test(text) ? text : `${text}.`
}

function where(state: RunState): string {
  const leg = state.route.length > 1 ? `leg ${state.leg + 1} of ${state.route.length}, ` : ""
  const turn = state.fixTurns ? `fix ${state.fixTurns}` : `dev turn ${state.devTurn}`
  return `${leg}${state.step}, ${turn}${state.phase === "post-merge" ? ", after the merge" : ""}`
}

/** What kind of wait this is, and the one action that unblocks it. */
function nextStep(state: RunState, reason: string): { kind: string; action: string } {
  const resume = `\`/dev-rover resume ${state.taskId}\``
  // The worker that stopped knows what it needs: its words beat any guess of ours.
  const own = state.stopAction?.trim()
  if (own) return { kind: "ACTION", action: `${withoutTrailingDot(own)}. Then ${resume}.` }
  if (state.mainRed) return { kind: "RED MAIN", action: `main is red after the merge: fix it first (this run's change or a fix on top), then ${resume}.` }
  if (/manual pull request merge/.test(reason)) return { kind: "ACTION", action: `merge the pull request on the forge, then ${resume}.` }
  if (/not approved by the human/.test(reason)) return { kind: "DECISION", action: `${resume} to be asked again; to change the work item first, \`/dev-rover plan ${state.taskId}\` in a new session.` }
  if (/\/dev-rover plan /.test(reason) || /plan changed/.test(reason)) return { kind: "ANALYSIS GAP", action: `refine the work item with \`/dev-rover plan ${state.taskId}\` in a new session, then ${resume} here.` }
  if (/ is blocked: /.test(reason)) return { kind: "ACTION", action: `provide what the worker named above (or change the work item with \`/dev-rover plan ${state.taskId}\` in a new session), then ${resume}.` }
  return { kind: "ACTION", action: `clear the cause named above, then ${resume}.` }
}

function withoutTrailingDot(text: string): string {
  return text.replace(/\.+$/, "")
}
