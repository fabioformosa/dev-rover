import type { LegsPolicy } from "../config/index.ts"
import type { RunState, Step } from "./types.ts"

const DOING: Record<Step, string> = {
  setup: "starting",
  dev: "development",
  checks: "checks",
  review: "review",
  merge: "merge",
  push: "push",
  ci: "CI on main",
  release: "release",
  arrive: "wrapping up the leg",
  close: "closing",
}

/**
 * Where every leg of the route stands, as a markdown table: shown in the main session at every
 * leg, gate and stop, and in the tracker comments that end a leg, stop or close the run.
 */
export function routeBoard(state: RunState, legs: LegsPolicy): string {
  const done = state.legs.filter((leg) => leg.status === "done").length
  const header = `**Route of ${state.taskId}**: ${done} of ${state.route.length} legs done · legs: ${legs}`
  const rows = state.route.map((leg, index) => {
    const repos = `${leg.repos.join(", ")}${leg.release ? " [release]" : ""}`
    return `| ${index + 1} | ${cell(repos)} | ${cell(leg.summary)} | ${cell(legStatus(state, index))} |`
  })
  return [header, "", "| Leg | Repositories | Delivers | Status |", "|---|---|---|---|", ...rows].join("\n")
}

function legStatus(state: RunState, index: number): string {
  const progress = state.legs[index]!
  if (progress.status === "pending") return "waiting"
  if (progress.status === "done") {
    const repos = Object.entries(progress.repos).map(([repo, p]) => {
      const published = p.publication?.status === "published" && p.publication.artifacts.length > 0
        ? `, published ${p.publication.artifacts.map((a) => `${a.name} ${a.version}`).join(", ")}`
        : ""
      return `${repo} ${p.pushedSha?.slice(0, 7) ?? "?"}${published}`
    })
    return `done: ${repos.join("; ")}`
  }
  const where = DOING[state.step]
  if (state.status === "stopped") return `**stopped** at ${where}${state.mainRed ? " (main is red)" : ""}`
  if (state.step === "dev" || state.step === "checks" || state.step === "review") {
    return `${where}, ${state.phase === "post-merge" ? `fix turn ${state.fixTurns}` : `turn ${state.devTurn}`}`
  }
  return where
}

function cell(text: string): string {
  return text.replace(/\|/g, "\\|").replace(/\n/g, " ")
}
