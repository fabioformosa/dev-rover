import type { RunEvent } from "../engine/types.ts"
import type { RunLaunch } from "./run-status.ts"

/** Derive the compact row from the same events that drive the run's card. */
export function runProgress(launch: RunLaunch): (event: RunEvent) => void {
  return (event) => {
    if (event.type === "step") {
      if (event.step === "review") launch.update({ phase: "reviewing", reviewTurn: event.turn })
      else launch.update({ phase: event.step === "checks" ? "checks" : "running" })
    } else if (event.type === "check-fix") launch.update({ phase: "fixing-checks" })
  }
}
