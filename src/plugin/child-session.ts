import path from "node:path"
import type { Plugin } from "@opencode/plugin"
import { WorkerPlacementError } from "../engine/sessions.ts"

type Session = Plugin.Context["session"]
type ChildOptions = Omit<NonNullable<Parameters<Session["create"]>[0]>, "parentID" | "location">

/** OpenCode creates linked sessions at their parent's location; move only the child and verify. */
export async function placeChild(session: Session, parentID: string, directory: string, role: string, options: ChildOptions) {
  const atDestination = (actual: string | undefined) => actual !== undefined && path.relative(directory, actual) === ""
  try {
    const child = await session.create({ ...options, parentID })
    if (child.parentID !== parentID) throw new Error(`session ${child.id} was not linked to ${parentID}`)
    if (!atDestination(child.location?.directory)) {
      await session.move({ sessionID: child.id, directory })
      await session.wait({ sessionID: child.id })
    }
    const placed = await session.get({ sessionID: child.id })
    if (placed.parentID !== parentID) throw new Error(`session ${child.id} is not linked to ${parentID}`)
    if (!atDestination(placed.location?.directory)) {
      throw new Error(`session ${child.id} is at ${placed.location?.directory ?? "an unknown location"}`)
    }
    return placed
  } catch (error) {
    throw new WorkerPlacementError(role, directory, error)
  }
}
