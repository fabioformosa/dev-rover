import type { RunEvent, WorkerInput } from "../engine/types.ts"
import type { RunLaunch, RunPhase } from "./run-status.ts"

type EngineStep = Extract<RunEvent, { type: "step" }>

/** Pair this observer and kickoff callback with the same launch's worker and engine. */
export function runProgress(launch: RunLaunch) {
  const legs = new Map<number, { status: RunPhase; review?: EngineStep }>()
  const active = new Set<number>()
  const show = (leg?: number) => launch.update(active.size > 1 ? { phase: "running" } : legs.get(leg ?? -1)?.status ?? { phase: "running" })
  return {
    observe(event: RunEvent) {
      switch (event.type) {
        case "parallel-leg":
          if (event.active) active.add(event.leg)
          else {
            active.delete(event.leg)
            legs.delete(event.leg)
          }
          show(active.values().next().value)
          break
        case "step":
          if (event.step === "review") legs.set(event.leg, { status: { phase: "review-preparing", reviewTurn: event.turn }, review: event })
          else legs.set(event.leg, { status: { phase: event.step === "checks" ? "checks" : "running" } })
          show(event.leg)
          break
        case "activity":
          legs.set(event.leg, { status: { phase: event.activity } })
          show(event.leg)
          break
        case "stopped":
        case "done":
          launch.clear()
          break
      }
    },
    kickoff({ role, brief }: WorkerInput) {
      const leg = brief.leg?.number ?? 1
      const progress = legs.get(leg)
      if (progress?.status.phase !== "review-preparing" || !progress.review ||
        progress.review.phase !== brief.phase || progress.review.turn !== brief.turn) return
      // A coordinator with reviewer reports is not the first reviewer to execute.
      if (role === "coordinator" && brief.reviews?.length === 0) progress.status = { phase: "coordinating", reviewTurn: brief.turn }
      else if (role.startsWith("reviewer.")) progress.status = { phase: "reviewing", reviewTurn: brief.turn }
      else return
      show(leg)
    },
  }
}
