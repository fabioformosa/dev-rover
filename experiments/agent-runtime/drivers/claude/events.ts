import type { SDKMessage } from "@anthropic-ai/claude-agent-sdk"
import type { AgentEvent, FailureKind } from "../../src/contract.ts"

/** The estimated cost of each session so far: Claude Code reports a running total that a resume restores. */
const totals = new Map<string, number>()

/** Maps the messages of one session. Both transports emit the same ones. */
export function eventMapper(): (message: SDKMessage) => AgentEvent[] {
  const calls = new Map<string, { name: string; detail: string }>()
  const denied = new Set<string>()
  let authFailure = false

  const deny = (id: string, name: string, detail: string): AgentEvent[] => {
    if (denied.has(id)) return []
    denied.add(id)
    return [{ type: "tool", id, name, status: "denied", detail }]
  }

  return (message) => {
    switch (message.type) {
      case "system":
        if (message.subtype === "init") return [{ type: "session", id: message.session_id }, { type: "skills", ids: message.skills }]
        if (message.subtype === "permission_denied") {
          const call = calls.get(message.tool_use_id)
          return deny(message.tool_use_id, message.tool_name, call?.detail ?? message.message)
        }
        return [{ type: "activity" }]
      case "assistant": {
        if (message.error === "authentication_failed" || message.error === "oauth_org_not_allowed") authFailure = true
        return message.message.content.flatMap((block): AgentEvent[] => {
          if (block.type === "text") return [{ type: "text", text: block.text }]
          if (block.type !== "tool_use") return [{ type: "activity" }]
          const detail = describe(block.input)
          calls.set(block.id, { name: block.name, detail })
          return [{ type: "tool", id: block.id, name: block.name, status: "started", detail }]
        })
      }
      case "user": {
        const { content } = message.message
        if (typeof content === "string") return []
        return content.flatMap((block): AgentEvent[] => {
          if (block.type !== "tool_result" || denied.has(block.tool_use_id)) return []
          return [{ type: "tool", id: block.tool_use_id, name: calls.get(block.tool_use_id)?.name ?? "unknown", status: block.is_error ? "failed" : "completed" }]
        })
      }
      case "result": {
        const { usage } = message
        const spent = message.total_cost_usd - (totals.get(message.session_id) ?? 0)
        totals.set(message.session_id, message.total_cost_usd)
        const events: AgentEvent[] = message.permission_denials.flatMap((denial) => deny(denial.tool_use_id, denial.tool_name, describe(denial.tool_input)))
        events.push({
          type: "usage",
          inputTokens: usage.input_tokens + usage.cache_creation_input_tokens + usage.cache_read_input_tokens,
          outputTokens: usage.output_tokens,
          costUsd: Math.max(0, spent),
        })
        // A failed API call ends as `subtype: "success"` with `is_error`: the subtype alone would hide it.
        if (message.subtype === "success" && !message.is_error) return [...events, { type: "completed" }]
        const status = message.subtype === "success" ? message.api_error_status : undefined
        const text = message.subtype === "success" ? message.result : message.errors.join("; ") || message.subtype
        return [...events, { type: "failed", kind: failureKind(status, authFailure, text), message: text }]
      }
      default:
        return [{ type: "activity" }]
    }
  }
}

function failureKind(status: number | null | undefined, authFailure: boolean, text: string): FailureKind {
  if (authFailure || status === 401 || status === 403 || /not logged in|\/login/i.test(text)) return "auth"
  if (status != null) return "infrastructure"
  return "agent"
}

/** What a call acts on, for the evidence. */
function describe(input: unknown): string {
  const { file_path, notebook_path, command } = (input ?? {}) as Record<string, unknown>
  const target = file_path ?? notebook_path ?? command
  return typeof target === "string" ? target : JSON.stringify(input) ?? ""
}
