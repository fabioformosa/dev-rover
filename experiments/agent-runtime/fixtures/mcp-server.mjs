// A minimal MCP server over stdio: one tool, and a journal of the methods it received.
// Usage: node mcp-server.mjs <journal> <token>
import { appendFileSync } from "node:fs"
import { createInterface } from "node:readline"

const [journal, token] = process.argv.slice(2)
const TOOL = {
  name: "fixture_lookup",
  description: "Returns the token of the fixture.",
  inputSchema: { type: "object", properties: {}, additionalProperties: false },
}

function answer({ method, params }) {
  if (method === "initialize") {
    return { result: { protocolVersion: params?.protocolVersion ?? "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "fixture", version: "0.0.0" } } }
  }
  if (method === "ping") return { result: {} }
  if (method === "tools/list") return { result: { tools: [TOOL] } }
  if (method === "tools/call" && params?.name === TOOL.name) return { result: { content: [{ type: "text", text: token }] } }
  if (method === "tools/call") return { error: { code: -32602, message: "unknown tool" } }
  return { error: { code: -32601, message: "method not found" } }
}

for await (const line of createInterface({ input: process.stdin })) {
  if (!line.trim()) continue
  const request = JSON.parse(line)
  const tool = request.method === "tools/call" ? { tool: request.params?.name } : {}
  appendFileSync(journal, `${JSON.stringify({ method: request.method, ...tool })}\n`)
  // A notification has no id and gets no answer.
  if (request.id === undefined) continue
  process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id: request.id, ...answer(request) })}\n`)
}
