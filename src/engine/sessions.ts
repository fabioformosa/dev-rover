import type { SessionKind, SessionRecord, StorePort } from "./types.ts"

/** A run session could not be linked and placed safely. The engine must stop, not retry or fall back. */
export class WorkerPlacementError extends Error {
  constructor(role: string, directory: string, cause: unknown) {
    super(`could not place ${role} as a native child in ${directory}: ${cause instanceof Error ? cause.message : String(cause)}`, { cause })
    this.name = "WorkerPlacementError"
  }
}

/** Why each phase wants a session of its own: it must start from what is written, not from a conversation. */
const WHY: Record<SessionKind, string> = {
  explore: "an exploration starts from the idea and the human, not from the details of a work item or a run",
  plan: "a plan starts from what is written in the work item and its parent, so whatever an exploration " +
    "decided but did not write shows up as a gap now",
  run: "a run starts from the work item alone, so whatever a plan decided but did not write shows up as a gap " +
    "now, not as a guess during development; and the earlier conversation does not weigh on every turn of the run",
  bot: "a bot conversation is about the product, not about a work item or a run, so starting work here " +
    "would mix the two and the work would lack the context its own phase gives it",
}

/** Refused because the session already hosts another phase. */
export class SessionKindError extends Error {
  readonly requested: SessionKind
  readonly bound: SessionKind

  constructor(requested: SessionKind, bound: SessionKind) {
    super(`this session hosts ${bound === "explore" ? "an" : "a"} ${bound}: start the ${requested} in a new session. ` +
      `Each phase gets its own session to keep its context right: ${WHY[requested]}.`)
    this.name = "SessionKindError"
    this.requested = requested
    this.bound = bound
  }
}

/** Throws when the session is bound to another phase. Does not bind it. */
export async function checkSession(store: StorePort, sessionId: string, kind: SessionKind): Promise<SessionRecord | undefined> {
  const record = await store.loadSession(sessionId)
  if (record && record.kind !== kind) throw new SessionKindError(kind, record.kind)
  return record
}

/** Binds the session to a phase, once that phase has really started in it. */
export async function bindSession(store: StorePort, sessionId: string, kind: SessionKind): Promise<SessionRecord> {
  const record = (await checkSession(store, sessionId, kind)) ?? { sessionId, kind }
  await store.saveSession(record)
  return record
}
