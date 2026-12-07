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
export class PluginStore implements StorePort {
  private readonly storage: KeyValue
  private readonly prefix: string
  private readonly pulls: string

  constructor(storage: KeyValue, projectKey: string) {
    this.storage = storage
    this.prefix = `projects/${projectKey}/runs/`
    this.pulls = `projects/${projectKey}/prs/`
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
