import { DevRover, type Context } from "../../src/plugin/runtime.ts"
import { COMMAND_REPORT_KEY } from "../../src/plugin/prompts.ts"
import type { KeyValue } from "../../src/plugin/store.ts"

/**
 * A plugin runtime below the OpenCode host boundary: the real DevRover with an in-memory
 * session store, storage, permission gate and model replies. It replaces the host only with the
 * ports the plugin reads, so command, gate and auto-plan decisions run deterministically without
 * OpenCode's process, database or plugin reload.
 */

export interface FakePrompt {
  sessionID: string
  text: string
  metadata?: Record<string, unknown>
  delivery?: string
}

export interface FakeNotice {
  sessionID: string
  text?: string
  description?: string
  resume?: boolean
  metadata?: Record<string, unknown>
}

export interface FakePermission {
  sessionID: string
  action: string
  resources: readonly string[]
  metadata?: Record<string, unknown>
}

interface FakeSession {
  id: string
  title?: string
  location: { directory: string }
  parentID?: string
  metadata?: Record<string, unknown>
  permissions?: unknown[]
  model?: { providerID: string; id: string; variant?: string }
}

interface FakeMessage {
  id: string
  type: "user" | "assistant"
  role?: string
  text?: string
  content: Array<{ type: "text"; text: string }>
  metadata?: Record<string, unknown>
}

export interface FakeRuntimeOptions {
  directory: string
  sessionID?: string
  title?: string
  /** The main session's model: inherited by auto-plan helper children. */
  model?: { providerID: string; id: string }
  skills?: ReadonlyArray<Record<string, unknown>>
  models?: ReadonlyArray<Record<string, unknown>>
  /** Answers consumed by permission.assert: a false rejects the gate. */
  permissionAnswers?: boolean[]
  /** Thrown by session.create for a matching child creation, to simulate a helper that cannot open. */
  createFault?: (input: { parentID?: string; title?: string; metadata?: Record<string, unknown> }) => Error | undefined
  /** False simulates a model that closes the reply turn without printing the report. */
  renderCommandReply?: boolean
}

export function memoryStorage(): KeyValue & { values: Map<string, unknown> } {
  const values = new Map<string, unknown>()
  return {
    values,
    async get(key: string) {
      const value = values.get(key)
      return value === undefined ? undefined : JSON.parse(JSON.stringify(value))
    },
    async set(key: string, value: never) {
      values.set(key, JSON.parse(JSON.stringify(value)) as never)
    },
    async scan(options: { prefix: string }) {
      return {
        entries: [...values.entries()]
          .filter(([key]) => key.startsWith(options.prefix))
          .map(([key, value]) => ({ key, value: JSON.parse(JSON.stringify(value)) })),
      }
    },
  }
}

export function fakeRuntime(options: FakeRuntimeOptions) {
  const mainID = options.sessionID ?? "ses_main"
  let sequence = 0
  const storage = memoryStorage()
  const sessions = new Map<string, FakeSession>()
  const messages = new Map<string, FakeMessage[]>()
  const entries = new Map<string, Map<string, string>>()
  const prompts: FakePrompt[] = []
  const notices: FakeNotice[] = []
  const permissions: FakePermission[] = []
  const titles: Array<{ sessionID: string; title: string }> = []
  const permissionAnswers = [...(options.permissionAnswers ?? [])]
  const assistantQueues = new Map<string, string[]>()
  const main: FakeSession = {
    id: mainID,
    ...(options.title !== undefined ? { title: options.title } : {}),
    location: { directory: options.directory },
    ...(options.model ? { model: options.model } : {}),
  }
  sessions.set(mainID, main)

  const ensureSession = (sessionID: string): FakeSession => {
    const session = sessions.get(sessionID)
    if (!session) throw new Error(`no session ${sessionID}`)
    return session
  }
  const entryMap = (sessionID: string) => {
    let map = entries.get(sessionID)
    if (!map) {
      map = new Map()
      entries.set(sessionID, map)
    }
    return map
  }
  const messageList = (sessionID: string) => {
    let list = messages.get(sessionID)
    if (!list) {
      list = []
      messages.set(sessionID, list)
    }
    return list
  }

  const ctx = {
    session: {
      async get({ sessionID }: { sessionID: string }) {
        return structuredClone(ensureSession(sessionID))
      },
      async update({ sessionID, title }: { sessionID: string; title?: string }) {
        if (title !== undefined) {
          ensureSession(sessionID).title = title
          titles.push({ sessionID, title })
        }
      },
      async context({ sessionID }: { sessionID: string }) {
        return structuredClone(messageList(sessionID))
      },
      async synthetic(input: FakeNotice & { sessionID: string }) {
        notices.push(structuredClone(input))
      },
      async prompt(input: FakePrompt) {
        prompts.push(structuredClone(input))
        const id = `msg_${++sequence}`
        const session = ensureSession(input.sessionID)
        const list = messageList(input.sessionID)
        list.push({ id, type: "user", role: "user", text: input.text, content: [{ type: "text", text: input.text }], ...(input.metadata ? { metadata: input.metadata } : {}) })
        const role = (session.metadata?.devRover as { role?: unknown } | undefined)?.role
        const helperRole = typeof role === "string" && role.startsWith("auto-plan.")
          ? role.slice("auto-plan.".length)
          : undefined
        if (helperRole) {
          const answer = assistantQueues.get(helperRole)?.shift()
          if (answer === undefined) throw new Error(`no scripted ${helperRole} reply`)
          list.push({ id: `${id}_answer`, type: "assistant", role: "assistant", text: answer, content: [{ type: "text", text: answer }] })
        } else if (input.metadata?.[COMMAND_REPORT_KEY] !== undefined && options.renderCommandReply !== false) {
          const report = (input.metadata[COMMAND_REPORT_KEY] as { report?: unknown }).report
          if (typeof report === "string") {
            list.push({ id: `${id}_report`, type: "assistant", role: "assistant", text: report, content: [{ type: "text", text: report }] })
          }
        }
        return { id }
      },
      async wait() {},
      async create(input: { parentID?: string; title?: string; metadata?: Record<string, unknown>; permissions?: unknown[]; model?: { providerID: string; id: string; variant?: string } }) {
        const fault = options.createFault?.(input)
        if (fault) throw fault
        const id = `ses_fake_${++sequence}`
        const parent = input.parentID ? ensureSession(input.parentID) : undefined
        const session: FakeSession = {
          id,
          ...(input.title !== undefined ? { title: input.title } : {}),
          location: { directory: parent?.location.directory ?? options.directory },
          ...(input.parentID ? { parentID: input.parentID } : {}),
          ...(input.metadata ? { metadata: structuredClone(input.metadata) } : {}),
          ...(input.permissions ? { permissions: structuredClone(input.permissions) } : {}),
          ...(input.model ? { model: input.model } : {}),
        }
        sessions.set(id, session)
        return structuredClone(session)
      },
      async move({ sessionID, directory }: { sessionID: string; directory: string }) {
        ensureSession(sessionID).location = { directory }
      },
      async interrupt({ sessionID }: { sessionID: string }) {
        return { interrupted: Boolean(ensureSession(sessionID)) }
      },
      async generate() {
        return { text: "" }
      },
      instructions: {
        entry: {
          async put({ sessionID, key, value }: { sessionID: string; key: string; value: string }) {
            entryMap(sessionID).set(key, value)
          },
          async remove({ sessionID, key }: { sessionID: string; key: string }) {
            entryMap(sessionID).delete(key)
          },
          async list({ sessionID }: { sessionID: string }) {
            return [...entryMap(sessionID).entries()].map(([key, value]) => ({ key, value }))
          },
        },
      },
    },
    permission: {
      async assert(input: FakePermission) {
        permissions.push(structuredClone(input))
        if (permissionAnswers.shift() === false) throw new Error("the human denied the permission")
      },
    },
    storage,
    location: { directory: options.directory, project: { directory: options.directory } },
    skill: { async list() { return { data: options.skills ?? [] } } },
    model: { async list() { return { data: options.models ?? [] } } },
    tool: { async list() { return [] } },
  }

  const rover = new DevRover(ctx as unknown as Context)
  return {
    rover,
    ctx,
    storage,
    prompts,
    notices,
    permissions,
    titles,
    sessions,
    assistantQueues,
    /** Queue the next helper assistant replies, in turn order. */
    answerHelpers(replies: { questioner?: string[]; answerer?: string[] }) {
      for (const role of ["questioner", "answerer"] as const) {
        const queue = replies[role]
        if (queue) assistantQueues.set(role, [...queue])
      }
    },
    command: (text: string, sessionID = mainID) => rover.command(sessionID, text),
    autoPlanTool: (input: unknown, call: { sessionID?: string; signal?: AbortSignal } = {}) => rover.autoPlanTool(input, {
      sessionID: call.sessionID ?? mainID,
      ...(call.signal ? { signal: call.signal } : {}),
    }),
    planTool: (input: unknown, call: { sessionID?: string } = {}) => rover.planTool(input, {
      sessionID: call.sessionID ?? mainID,
      messageID: "msg_plan",
      id: "call_plan",
    }),
    /** The report of the latest command reply, as the host would render it. */
    lastReport(sessionID = mainID): { report: string; metadata: Record<string, unknown>; invocation: string } | undefined {
      const reply = prompts.filter((prompt) => prompt.sessionID === sessionID && prompt.metadata?.[COMMAND_REPORT_KEY] !== undefined).at(-1)
      if (!reply) return undefined
      const metadata = reply.metadata![COMMAND_REPORT_KEY] as Record<string, unknown>
      return { report: String(metadata.report), metadata, invocation: reply.text }
    },
    session: (sessionID = mainID) => ensureSession(sessionID),
    messages: (sessionID = mainID) => messageList(sessionID),
    entries: (sessionID = mainID) => entryMap(sessionID),
  }
}
