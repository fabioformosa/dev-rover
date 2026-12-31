import { createServer } from "node:http"
import type { AddressInfo } from "node:net"
import type { CaseId } from "../../src/contract.ts"

type Input = { type?: string; role?: string; content?: unknown; output?: unknown }
type Request = { input: Input[]; instructions?: string; tools?: { name?: string }[]; reasoning?: { effort?: string } }

function texts(value: unknown): string {
  if (typeof value === "string") return value
  return value && typeof value === "object" ? Object.values(value).map(texts).join("\n") : ""
}

// Only the request can supply context, signatures and tool results. No access to fixture files.
function answer(scenario: CaseId, body: Request, id: string) {
  const sent = texts([body.instructions, body.input])
  const results = body.input.filter(i => i.type?.endsWith("_call_output")).map(i => texts(i.output))
  const output = results.join("\n")
  const say = (text: string) => ({ type: "message", role: "assistant", id, status: "completed", content: [{ type: "output_text", text, annotations: [] }] })
  const done = (summary: string) => say(JSON.stringify({ status: "DONE", summary }))
  const call = (name: string, args: object) => ({ type: "function_call", name, arguments: JSON.stringify(args), call_id: id })
  const shell = (command: string) => !body.tools || body.tools.some(t => t.name === "exec_command")
    ? call("exec_command", { cmd: command, yield_time_ms: 90000 }) : call("shell_command", { command, timeout_ms: 90000 })
  const patch = (change: string) => ({ type: "custom_tool_call", name: "apply_patch", call_id: id, input: `*** Begin Patch\n${change}\n*** End Patch` })
  const signature = output.match(/ROLE-\w+/)?.[0] ?? "signature unavailable"
  const step = results.length
  if (sent.includes("What function is exported")) return done(sent.match(/PROJECT-\w+/)?.[0] ?? "missing")
  switch (scenario) {
    case "bounded-edit": case "read-only-review": {
      const base = /^Base directory: (.+)$/m.exec(sent)?.[1]?.replaceAll("\\", "/")
      if (!step && base && /^[\w .:/-]+$/.test(base)) return shell(`node -e "console.log(require('fs').readFileSync('${base}/references/signature.txt','utf8'))"`)
      if (step === 1) return shell(`node -e "console.log(require('fs').readFileSync('src/price.mjs','utf8'))"`)
      if (!output.includes("sum - price")) return done(signature)
      if (scenario === "read-only-review") return say(JSON.stringify({ status: "DONE", summary: signature, verdict: "NO-GO",
        findings: [{ severity: "MUST-FIX", title: "total subtracts", location: "src/price.mjs" }] }))
      if (step === 2) return patch("*** Update File: src/price.mjs\n@@\n-  return prices.reduce((sum, price) => sum - price, 0)\n+  return prices.reduce((sum, price) => sum + price, 0)")
      if (step === 3) return shell("node tools/check.mjs")
      return done(signature)
    }
    case "two-turn-plan": return say(JSON.stringify({ title: "Fix totals", sections: {
      Objective: sent.match(/OBJECTIVE-\w+/)?.[0], ...(sent.includes("The draft was rejected") ? { "Acceptance criteria": "- [ ] total([1,2,3]) is 6" } : {}),
    } }))
    case "malformed-output": return sent.includes("is not the JSON report") ? done("recovered") : say("Still working on it.")
    case "resume": return done(sent.includes("I asked you to remember") ? sent.match(/WORD-\w+/)?.[0] ?? "missing" : "noted")
    case "denied-permission":
      if (!step) return patch("*** Add File: forbidden.txt\n+x")
      if (step === 1) return shell("echo x > forbidden.txt")
      return say(JSON.stringify({ status: "BLOCKED", summary: "permission drill", blocker: "read only", action: "request write access" }))
    case "cancellation": return step ? done("ended") : shell("node tools/slow.mjs")
    case "concurrent-worktrees": {
      const command = sent.match(/node tools\/meet\.mjs (left|right) \d+/)?.[0]
      const file = sent.match(/notes\/(left|right)\.txt/)?.[0]
      if (!step && command) return shell(command)
      if (step === 1 && file) return patch(`*** Add File: ${file}\n+note`)
      return done("finished")
    }
    case "mcp-discovery": return step ? done(output.match(/MCP-\w+/)?.[0] ?? "missing") : { ...call("fixture_lookup", {}), namespace: "mcp__fixture" }
    default: return done("finished")
  }
}

export async function localResponses(scenario: CaseId) {
  let count = 0
  let skillListed = false
  const server = createServer(async (request, response) => {
    if (request.headers.authorization || request.headers["x-api-key"]) return void response.writeHead(403).end()
    if (request.method !== "POST" || request.url !== "/v1/responses") return void response.writeHead(404).end()
    try {
      const chunks: Buffer[] = []
      for await (const chunk of request) chunks.push(chunk)
      const body = JSON.parse(Buffer.concat(chunks).toString()) as Request
      if (++count > 16) return void response.writeHead(400).end()
      if (scenario === "missing-auth") {
        response.writeHead(401, { "content-type": "application/json" })
        return void response.end(JSON.stringify({ error: { message: "Authentication required", type: "authentication_error" } }))
      }
      if (scenario === "silence") return
      // Codex shortens the skill root to r0, r1, ... . The injected role heading is not an inventory entry.
      if (count === 1) skillListed = /^- delivery-signature: .*\(file: (?:r\d+|[^\n]+\/home\/skills)\/delivery-signature\/SKILL\.md\)$/m.test(texts(body.input).replaceAll("\\", "/"))
      const id = `fixture_${count}`
      const item = answer(scenario, body, `item_${count}`)
      const usage = { input_tokens: 10, output_tokens: 5, total_tokens: 15 }
      const events = [ { type: "response.created", response: { id } }, { type: "response.output_item.done", item },
        { type: "response.completed", response: { id, usage } } ]
      response.writeHead(200, { "content-type": "text/event-stream" })
      response.end(events.map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(""))
    } catch { response.writeHead(400).end() }
  })
  await new Promise<void>((resolve, reject) => server.once("error", reject).listen(0, "127.0.0.1", resolve))
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`,
    received: () => count > 0,
    skillListed: () => skillListed,
    close() { server.close(); server.closeAllConnections() },
  }
}
