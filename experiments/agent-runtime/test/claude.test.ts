import assert from "node:assert/strict"
import { test } from "node:test"
import type { SDKMessage } from "@anthropic-ai/claude-agent-sdk"
import { eventMapper } from "../drivers/claude/events.ts"
import { profile } from "../drivers/claude/driver.ts"
import { cleanEnvironment } from "../drivers/claude/launch.ts"

const message = (value: object) => value as unknown as SDKMessage
const usage = { input_tokens: 1, cache_creation_input_tokens: 20, cache_read_input_tokens: 300, output_tokens: 7 }
const result = (session: string, extra: object = {}) => message({ type: "result", subtype: "success", is_error: false, session_id: session, total_cost_usd: 0, usage, permission_denials: [], result: "", ...extra })
const use = (id: string, name: string, input: object) => message({ type: "assistant", message: { content: [{ type: "tool_use", id, name, input }] } })

test("a refusal is reported once, with what it acted on, by event or only in the result", () => {
  for (const announced of [true, false]) {
    const map = eventMapper()
    const events = [
      use("t1", "Write", { file_path: "forbidden.txt" }),
      ...(announced ? [message({ type: "system", subtype: "permission_denied", tool_use_id: "t1", tool_name: "Write", message: "no" })] : []),
      message({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "t1", is_error: true }] } }),
      result("denials", { permission_denials: [{ tool_use_id: "t1", tool_name: "Write", tool_input: { file_path: "forbidden.txt" } }] }),
    ].flatMap(map)
    assert.deepEqual(events.filter((event) => event.type === "tool" && event.status === "denied"), [{ type: "tool", id: "t1", name: "Write", status: "denied", detail: "forbidden.txt" }])
  }
})

test("the cost of a turn is the increase of the total, also when another process resumed the session", () => {
  const costs = [0.25, 0.75].flatMap((total) => eventMapper()(result("resumed", { total_cost_usd: total }))).flatMap((event) => (event.type === "usage" ? [event] : []))
  assert.deepEqual(costs.map(({ inputTokens, outputTokens, costUsd }) => [inputTokens, outputTokens, costUsd]), [[321, 7, 0.25], [321, 7, 0.5]])
})

test("a failed API call is a failure although its subtype is success", () => {
  const end = (...messages: SDKMessage[]) => messages.flatMap(eventMapper()).at(-1)
  assert.deepEqual(end(result("a", { is_error: true, result: "Not logged in · Please run /login" })), { type: "failed", kind: "auth", message: "Not logged in · Please run /login" })
  assert.equal((end(result("b", { is_error: true, api_error_status: 529, result: "Overloaded" })) as { kind: string }).kind, "infrastructure")
  assert.equal((end(result("c", { subtype: "error_max_budget_usd", errors: [] })) as { kind: string }).kind, "agent")
  assert.equal(end(result("d"))!.type, "completed")
})

test("a session inherits no Claude or Anthropic variable, and its reviewers are allowed no writing tool", () => {
  process.env.ANTHROPIC_BASE_URL = "http://elsewhere.invalid"
  try {
    const environment = cleanEnvironment("home", { ANTHROPIC_API_KEY: "given" })
    assert.deepEqual(Object.keys(environment).filter((name) => /^ANTHROPIC/i.test(name)), ["ANTHROPIC_API_KEY"])
    assert.equal(environment.CLAUDE_CONFIG_DIR, "home")
  } finally {
    delete process.env.ANTHROPIC_BASE_URL
  }
  assert.deepEqual(profile("read-only"), { permissionMode: "dontAsk", allowedTools: ["Read", "Glob", "Grep"] })
})
