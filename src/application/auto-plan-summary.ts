import { renderAutoPlanSummary, renderAutoPlanTranscriptFailure, type AutoPlanLogEntry } from "../engine/auto-plan.ts"

export interface AutoPlanSummaryPorts {
  /** The automatic-plan recording of the work item in the plan session, or undefined when none exists. */
  loadRecord(taskId: string, sessionID: string): Promise<unknown>
  /** The ordered exchange log of the recording. */
  loadLog(taskId: string, sessionID: string): Promise<AutoPlanLogEntry[]>
  /** Posts one read-only synthetic notice in the plan session. */
  post(text: string): Promise<unknown>
  /** Reports a failure to post the notice; the summary itself never fails the plan. */
  reportPostError?(error: unknown): void
}

export interface AutoPlanSummaryRequest {
  key: string
  taskId: string
  sessionID: string
  ports: AutoPlanSummaryPorts
}

/**
 * Shows the one short terminal summary line of an automatic plan, once per work item, plan
 * session and project key. It only reads the recording and posts a notice: no tracker,
 * repository, plan-record or recording write happens here. A missing recording leaves the key
 * free for a later terminal outcome; an unreadable recording or log posts one short failure
 * line without touching the written outcome.
 */
export class AutoPlanSummaries {
  private readonly shown = new Set<string>()

  async show(request: AutoPlanSummaryRequest): Promise<void> {
    const { key, taskId, sessionID, ports } = request
    if (this.shown.has(key)) return
    this.shown.add(key)
    try {
      const record = await ports.loadRecord(taskId, sessionID)
      if (!record) {
        this.shown.delete(key)
        return
      }
      if (!validRecord(record, taskId, sessionID)) throw new Error("the automatic plan record is unreadable")
      const entries = await ports.loadLog(taskId, sessionID)
      await ports.post(renderAutoPlanSummary(entries, taskId))
    } catch (error) {
      const reason = (error instanceof Error ? error.message : String(error)).replace(/\s+/g, " ").trim() || "unknown error"
      try {
        await ports.post(renderAutoPlanTranscriptFailure(taskId, reason))
      } catch (postError) {
        ports.reportPostError?.(postError)
      }
    }
  }
}

function validRecord(record: unknown, taskId: string, sessionID: string): boolean {
  if (typeof record !== "object" || record === null || Array.isArray(record)) return false
  const value = record as { planSessionId?: unknown; taskId?: unknown }
  return value.planSessionId === sessionID && value.taskId === taskId
}
