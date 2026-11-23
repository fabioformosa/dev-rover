import { Rpc } from "@opencode/plugin/rpc"
import { z } from "zod"

const session = z.object({ sessionID: z.string() })
const status = z.intersection(z.object({ taskId: z.string() }), z.discriminatedUnion("phase", [
  z.object({ phase: z.enum(["preparing", "running", "checks", "fixing-checks"]) }),
  z.object({ phase: z.enum(["review-preparing", "reviewing", "coordinating"]), reviewTurn: z.int().positive() }),
]))
export const runStatusSnapshot = session.extend({ revision: z.int().nonnegative(), status: status.optional() })

export type RunStatus = z.infer<typeof status>
export type RunStatusSnapshot = z.infer<typeof runStatusSnapshot>

// https://opencode.ai/docs/build/plugins/rpc
export const RunStatusRpc = Rpc.define({
  id: "dev-rover.status",
  methods: { snapshot: { input: session, output: runStatusSnapshot } },
  events: { changed: { schema: runStatusSnapshot } },
})

export function runStatusLabel(status: RunStatus | undefined): string | undefined {
  switch (status?.phase) {
    case "preparing": return `Preparing ${status.taskId}…`
    case "running": return `Running ${status.taskId}…`
    case "checks": return "Checks in progress"
    case "fixing-checks": return "Fixing checks…"
    case "review-preparing": return `Preparing review ${status.reviewTurn}…`
    case "reviewing": return `Review ${status.reviewTurn} in progress`
    case "coordinating": return `Coordinating review ${status.reviewTurn}…`
  }
}
