import type { AgentEvent } from "../../src/contract.ts"
import { sanitizer } from "../../src/sanitize.ts"

const clean = sanitizer()

// Both wire formats are untrusted. Keep commands, stderr and tool payloads out of the transcript.
export function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw Error("invalid Codex object")
  return value as Record<string, unknown>
}

export function failure(error: unknown): AgentEvent {
  const auth = /unauthorized|not logged in|authentication required|401|please log in/i.test(String(error))
  return { type: "failed", kind: auth ? "auth" : "agent", message: auth ? "Codex login required" : "Codex turn failed" }
}

export function itemEvent(raw: unknown, started: boolean): AgentEvent {
  const item = object(raw)
  if (!started && (item.type === "agentMessage" || item.type === "agent_message") && typeof item.text === "string") {
    return { type: "text", text: clean.text(item.text).replace(/[\w.+-]+@[\w.-]+\.[a-z]{2,}/gi, "<email>") }
  }
  const name = String(item.type)
  if (!["commandExecution", "command_execution", "fileChange", "file_change", "mcpToolCall", "mcp_tool_call"].includes(name)) return { type: "activity" }
  const tool = { type: "tool" as const, name, id: String(item.id) }
  if (started) return { ...tool, status: "started" }
  const failed = item.status === "failed" || item.status === "declined"
  const output = String(item.aggregatedOutput ?? item.aggregated_output ?? "")
  if (failed && (item.status === "declined" || /permission denied|operation not permitted|read-only file system|access (?:to [^\r\n]+ )?is denied/i.test(output))) {
    return { ...tool, status: "denied", detail: JSON.stringify(item.changes ?? item.command ?? "").includes("forbidden.txt") ? "forbidden.txt" : "restricted" }
  }
  return { ...tool, status: failed ? "failed" : "completed" }
}

export function streamEvent(raw: unknown): AgentEvent[] {
  const event = object(raw)
  switch (event.type) {
    case "thread.started":
      if (typeof event.thread_id !== "string") throw Error("missing Codex thread")
      return [{ type: "session", id: event.thread_id }]
    case "item.started": case "item.completed": return [itemEvent(event.item, event.type === "item.started")]
    case "turn.completed": {
      const usage = object(event.usage)
      return [{ type: "usage", inputTokens: Number(usage.input_tokens), outputTokens: Number(usage.output_tokens) }, { type: "completed" }]
    }
    case "turn.failed": return [failure(object(event.error).message)]
    case "error": return [failure(event.message)]
    default: return [{ type: "activity" }]
  }
}
