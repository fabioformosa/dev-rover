import type { AutoPlanLogEntry, AutoPlanRecord, AutoPlanStorePort } from "../engine/auto-plan.ts"
import type { AutoPlanBatchRecord } from "../engine/plan-container.ts"
import type { PullRecord, RunState, SessionRecord, StorePort } from "../engine/types.ts"

/** The part of the plugin storage dev-rover uses. */
export interface KeyValue {
  get(key: string): Promise<unknown>
  set(key: string, value: never): Promise<void>
  scan(options: { prefix: string; after?: string; limit?: number }): Promise<{ entries: readonly { key: string; value: unknown }[]; next?: string }>
}

/**
 * The local cache of the runs (ctx.storage), scoped to the project: the checkpoint that counts is on
 * the tracker. Session bindings are global, as session ids are.
 */
export class PluginStore implements StorePort, AutoPlanStorePort {
  private readonly storage: KeyValue
  private readonly prefix: string
  private readonly pulls: string
  private readonly autoPlans: string
  private readonly autoPlanLogs: string
  private readonly autoPlanBatches: string

  constructor(storage: KeyValue, projectKey: string) {
    this.storage = storage
    this.prefix = `projects/${projectKey}/runs/`
    this.pulls = `projects/${projectKey}/prs/`
    this.autoPlans = `projects/${projectKey}/auto-plan/`
    this.autoPlanLogs = `projects/${projectKey}/auto-plan-log/`
    this.autoPlanBatches = `projects/${projectKey}/auto-plan-batch/`
  }

  async load(taskId: string): Promise<RunState | undefined> {
    return ((await this.storage.get(this.prefix + taskId)) ?? undefined) as RunState | undefined
  }

  async save(state: RunState): Promise<void> {
    await this.storage.set(this.prefix + state.taskId, JSON.parse(JSON.stringify(state)) as never)
  }

  async loadSession(sessionId: string): Promise<SessionRecord | undefined> {
    return ((await this.storage.get(`sessions/${sessionId}`)) ?? undefined) as SessionRecord | undefined
  }

  async saveSession(record: SessionRecord): Promise<void> {
    await this.storage.set(`sessions/${record.sessionId}`, JSON.parse(JSON.stringify(record)) as never)
  }

  async loadPull(repository: string, number: number): Promise<PullRecord | undefined> {
    return ((await this.storage.get(this.pullKey(repository, number))) ?? undefined) as PullRecord | undefined
  }

  async savePull(record: PullRecord): Promise<void> {
    await this.storage.set(this.pullKey(record.repository, record.number), JSON.parse(JSON.stringify(record)) as never)
  }

  /** `projects/<projectKey>/prs/<owner>/<repo>/<n>`: one home for dev-rover's memory, nothing to gitignore. */
  private pullKey(repository: string, number: number): string {
    return `${this.pulls}${repository.toLowerCase()}/${number}`
  }

  /** The persisted state of one automatic plan, keyed to its work item and plan session. */
  async loadAutoPlan(taskId: string, planSessionId: string): Promise<AutoPlanRecord | undefined> {
    return ((await this.storage.get(this.autoPlanKey(taskId, planSessionId))) ?? undefined) as AutoPlanRecord | undefined
  }

  async saveAutoPlan(record: AutoPlanRecord): Promise<void> {
    await this.storage.set(this.autoPlanKey(record.taskId, record.planSessionId), JSON.parse(JSON.stringify(record)) as never)
  }

  /** The complete ordered exchange log of one automatic plan, for the terminal exchange count to read. */
  async loadAutoPlanLog(taskId: string, planSessionId: string): Promise<AutoPlanLogEntry[]> {
    const entries = await this.storage.get(this.autoPlanLogKey(taskId, planSessionId))
    if (entries === undefined || entries === null) return []
    if (!Array.isArray(entries)) throw new Error("the automatic plan recording is not a list of entries")
    return entries as AutoPlanLogEntry[]
  }

  async appendAutoPlanLog(taskId: string, planSessionId: string, entry: AutoPlanLogEntry): Promise<void> {
    const entries = await this.loadAutoPlanLog(taskId, planSessionId)
    await this.storage.set(this.autoPlanLogKey(taskId, planSessionId), JSON.parse(JSON.stringify([...entries, entry])) as never)
  }

  private autoPlanKey(taskId: string, planSessionId: string): string {
    return `${this.autoPlans}${encodeURIComponent(taskId)}/${encodeURIComponent(planSessionId)}`
  }

  /** `projects/<projectKey>/auto-plan-log/<taskId>/<planSessionId>`: the exchange log, never in the tracker or repository. */
  private autoPlanLogKey(taskId: string, planSessionId: string): string {
    return `${this.autoPlanLogs}${encodeURIComponent(taskId)}/${encodeURIComponent(planSessionId)}`
  }

  /** The persisted state of one container automatic-plan batch, keyed to its plan session. */
  async loadAutoPlanBatch(planSessionId: string): Promise<AutoPlanBatchRecord | undefined> {
    return ((await this.storage.get(this.autoPlanBatchKey(planSessionId))) ?? undefined) as AutoPlanBatchRecord | undefined
  }

  async saveAutoPlanBatch(record: AutoPlanBatchRecord): Promise<void> {
    await this.storage.set(this.autoPlanBatchKey(record.planSessionId), JSON.parse(JSON.stringify(record)) as never)
  }

  private autoPlanBatchKey(planSessionId: string): string {
    return `${this.autoPlanBatches}${encodeURIComponent(planSessionId)}`
  }

  /** Every run of the project this machine knows. */
  async runs(): Promise<RunState[]> {
    const runs: RunState[] = []
    let after: string | undefined
    do {
      const page = await this.storage.scan({ prefix: this.prefix, limit: 100, ...(after ? { after } : {}) })
      runs.push(...page.entries.map((entry) => entry.value as RunState))
      after = page.next
    } while (after)
    return runs
  }
}
