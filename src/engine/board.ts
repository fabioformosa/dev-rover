import type { LegsPolicy } from "../config/index.ts"
import { dependsOn } from "../template/index.ts"
import type { RunState, Step } from "./types.ts"

const DOING: Record<Step, string> = {
  setup: "starting",
  dev: "development",
  checks: "checks",
  review: "review",
  merge: "merge",
  pullRequest: "manual pull request merge",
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
  if (progress.status === "pending") {
    const waits = dependsOn(state.route, index).filter((d) => state.legs[d]!.status !== "done")
    return waits.length > 0 && state.route[index]!.after ? `waiting for leg ${waits.map((d) => d + 1).join(", ")}` : "waiting"
  }
  if (progress.status === "done") {
    const repos = Object.entries(progress.repos).map(([repo, p]) => {
      let published = ""
      if (p.publication?.status === "published" && p.publication.artifacts.length > 0) {
        const artifacts = p.publication.artifacts.map((a) => `${a.name} ${a.version}`).join(", ")
        published = `, published ${artifacts}`
      }
      return `${repo} ${p.pushedSha?.slice(0, 7) ?? "?"}${published}`
    })
    return `done: ${repos.join("; ")}`
  }
  // With legs in parallel each leg keeps its own step; one at a time, the run's is the current leg's.
  const run = progress.run ?? state
  const where = DOING[run.step]
  if (state.status === "stopped") return `**stopped** at ${where}${state.mainRed ? " (main is red)" : ""}`
  if (run.step === "dev" || run.step === "checks" || run.step === "review") {
    const turn = run.phase === "post-merge" ? `fix turn ${run.fixTurns}` : `turn ${run.devTurn}`
    return `${where}, ${turn}`
  }
  return where
}

function cell(text: string): string {
  return text.replaceAll("|", String.raw`\|`).replaceAll("\n", " ")
}
