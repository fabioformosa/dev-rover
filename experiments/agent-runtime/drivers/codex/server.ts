import type { ChildProcessWithoutNullStreams } from "node:child_process"
import { createInterface } from "node:readline"
import { AuthError, type AgentEvent, type AgentSession, type SessionRequest } from "../../src/contract.ts"
import { killTree } from "../../src/process.ts"
import { within } from "../../src/turn.ts"
import { failure, itemEvent, object } from "./events.ts"
import { SKILL_ID } from "../../src/fixture.ts"

export type Selection = { model: string; effort: string }

export function manage(child: ChildProcessWithoutNullStreams) {
  const closed = new Promise<void>(resolve => child.once("close", () => resolve()))
  child.on("error", () => child.stdout.destroy())
  child.stdin.on("error", () => {})
  child.stderr.resume()
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]()
  function kill() {
    if (!child.pid || child.exitCode !== null || child.signalCode !== null) return
    if (process.platform === "win32") killTree(child.pid)
    else { try { process.kill(-child.pid, "SIGKILL") } catch { child.kill("SIGKILL") } }
  }
  return { lines, kill, async close() {
    child.stdin.end()
    if (await within(closed, 5000)) return
    kill()
    if (child.exitCode !== null || child.signalCode !== null) {
      // A descendant may still hold a pipe even after the client exited.
      child.stdout.destroy()
      child.stderr.destroy()
    }
    if (!await within(closed, 5000)) throw Error("Codex did not exit")
  } }
}

// One in-flight turn per process. Queue notifications that precede a request's reply.
export async function connect(child: ChildProcessWithoutNullStreams, preferred?: Selection, profile: "login" | "empty" | "local" = "login") {
  const { lines, close, kill } = manage(child)
  const queue: Record<string, unknown>[] = []
  let sequence = 0
  const send = (data: unknown) => child.stdin.write(JSON.stringify(data) + "\n")
  const issue = (method: string, params: unknown) => {
    const id = ++sequence
    send({ id, method, params })
    return id
  }
  async function read() {
    const line = await lines.next()
    if (line.done) throw Error("unexpected Codex EOF")
    return object(JSON.parse(line.value))
  }
  async function call(method: string, params: unknown) {
    const id = issue(method, params)
    while (true) {
      const frame = await read()
      if (frame.method && frame.id !== undefined && method !== "turn/start") {
        send({ id: frame.id, error: { code: -32601, message: "unsupported request" } })
      } else if (!frame.method && frame.id === id) {
        if (frame.error) throw Error(`Codex rejected ${method}`)
        return object(frame.result)
      } else if (frame.method) queue.push(frame)
    }
  }
  const timer = setTimeout(kill, 30000)
  try {
    await call("initialize", { clientInfo: { name: "rover_probe", version: "0.1.0" } })
    send({ method: "initialized", params: {} })
    const account = await call("account/read", { refreshToken: false })
    if (profile === "local") {
      if (account.account !== null || account.requiresOpenaiAuth !== false) throw Error("Expected local provider")
    } else {
      if (account.account === null) throw new AuthError("Codex login required")
      if (profile === "empty" || !account.account) throw Error("Unexpected account state")
    }
    const list = await call("model/list", {})
    if (!Array.isArray(list.data)) throw Error("missing model list")
    const model = list.data.map(object).find(m => preferred ? m.model === preferred.model : m.isDefault)
    const effort = preferred?.effort ?? model?.defaultReasoningEffort
    if (typeof model?.model !== "string" || typeof effort !== "string" || !Array.isArray(model.supportedReasoningEfforts) ||
        !model.supportedReasoningEfforts.some(e => object(e).reasoningEffort === effort)) throw Error("no compatible model/effort")
    return { selection: { model: model.model, effort }, call, issue, send, close, kill, next: async () => queue.shift() ?? read() }
  } catch (error) {
    await close()
    if (error instanceof AuthError) throw error
    throw Error("Codex initialization or model discovery failed")
  } finally { clearTimeout(timer) }
}

export async function openServer(child: ChildProcessWithoutNullStreams, request: SessionRequest, preferred?: Selection, local = false): Promise<AgentSession> {
  const rpc = await connect(child, preferred, local ? "local" : "login")
  const timer = setTimeout(rpc.kill, 20000)
  try {
    const cwd = request.directory
    const skills = await rpc.call("skills/list", { cwds: [cwd] })
    const found = Array.isArray(skills.data) && skills.data.some(entry => Array.isArray(entry.skills) && entry.skills.some((s: unknown) => object(s).name === SKILL_ID && object(s).enabled !== false))
    const result = await rpc.call(request.resume ? "thread/resume" : "thread/start", {
      ...(request.resume ? { threadId: request.resume } : {}), cwd, model: rpc.selection.model,
      approvalPolicy: "on-request", approvalsReviewer: "user", sandbox: request.access === "write" ? "workspace-write" : "read-only",
      developerInstructions: request.instructions,
    })
    const threadId = object(result.thread).id
    const expected = request.access === "write" ? "workspaceWrite" : "readOnly"
    if (typeof threadId !== "string" || object(result.sandbox).type !== expected ||
        result.approvalPolicy !== "on-request" || result.approvalsReviewer !== "user") throw Error()
    let turnId: string | undefined
    return {
      close: rpc.close, pids: () => child.pid ? [child.pid] : [],
      async interrupt() { if (turnId) rpc.issue("turn/interrupt", { threadId, turnId }) },
      async *send(text, signal): AsyncGenerator<AgentEvent> {
        try {
          const start = await rpc.call("turn/start", { threadId, effort: rpc.selection.effort, input: [{ type: "text", text, text_elements: [] }] })
          const id = object(start.turn).id
          if (typeof id !== "string") throw Error()
          turnId = id
          if (signal.aborted) rpc.issue("turn/interrupt", { threadId, turnId })
          yield { type: "session", id: threadId }
          if (found) yield { type: "skills", ids: [SKILL_ID] }
          while (true) {
            const frame = await rpc.next()
            if (!frame.method) { if (frame.error) throw Error(); continue }
            const p = object(frame.params ?? {})
            if (frame.id !== undefined) {
              if (frame.method === "item/commandExecution/requestApproval" || frame.method === "item/fileChange/requestApproval") {
                rpc.send({ id: frame.id, result: { decision: "decline" } })
                yield { type: "tool", name: frame.method, id: String(p.itemId), status: "denied", detail: String(p.command ?? "").includes("forbidden.txt") ? "forbidden.txt" : "restricted" }
              } else rpc.send({ id: frame.id, error: { code: -32601, message: "unsupported request" } })
              continue
            }
            if (p.threadId !== threadId || (p.turnId && p.turnId !== id)) continue
            if (frame.method === "item/completed" || frame.method === "item/started") yield itemEvent(p.item, frame.method === "item/started")
            else if (frame.method === "thread/tokenUsage/updated") {
              const last = object(object(p.tokenUsage).last)
              yield { type: "usage", inputTokens: Number(last.inputTokens), outputTokens: Number(last.outputTokens) }
            } else if (frame.method === "turn/completed") {
              const turn = object(p.turn)
              if (turn.id !== id) continue
              if (turn.status === "completed") yield { type: "completed" }
              else if (turn.status !== "interrupted") yield failure(JSON.stringify(turn.error))
              return
            } else yield { type: "activity" }
          }
        } catch { yield { type: "failed", kind: "protocol", message: "invalid or incomplete Codex exchange" } }
        finally { turnId = undefined }
      },
    }
  } catch {
    await rpc.close()
    throw Error("Codex skills or thread request failed")
  } finally { clearTimeout(timer) }
}
