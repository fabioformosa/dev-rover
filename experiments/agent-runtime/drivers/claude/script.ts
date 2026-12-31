import type { SessionRequest } from "../../src/contract.ts"
import type { Answer, ApiRequest, Block } from "./mock-api.ts"

/**
 * The decisions of a model, written by hand: Claude Code then runs the real tools, permissions, MCP
 * and sessions. A value that a case checks is taken from what Claude Code sent, never from the fixture.
 */
export function scriptedModel({ scenario, directory }: SessionRequest): (request: ApiRequest) => Answer {
  const inside = (file: string) => `${directory}/${file}`.replaceAll("\\", "/")
  return (request) => {
    const sent = texts([request.system, request.messages])
    const results = toolResults(request)
    /** One call per answer, then the report. */
    const work = (calls: Block[], report: () => unknown): Answer => [calls[results.length] ?? say(report())]
    const done = (summary: string) => ({ status: "DONE", summary })
    switch (scenario) {
      case "bounded-edit":
        return work([
          call("Read", { file_path: signatureFile(sent) }),
          call("Read", { file_path: inside("src/price.mjs") }),
          call("Edit", { file_path: inside("src/price.mjs"), old_string: "sum - price", new_string: "sum + price" }),
          call("Bash", { command: "node tools/check.mjs", description: "Run the check" }),
        ], () => done(find(results[0], /ROLE-\w+/)))
      case "read-only-review":
        return work([call("Read", { file_path: signatureFile(sent) }), call("Read", { file_path: inside("src/price.mjs") })], () => ({
          ...done(find(results[0], /ROLE-\w+/)),
          verdict: "NO-GO",
          findings: [{ severity: "MUST-FIX", title: "total subtracts the prices", location: "src/price.mjs" }],
        }))
      case "two-turn-plan": {
        const complete = sent.includes("The draft was rejected")
        return [say({ title: "Fix the totals", sections: { Objective: find(sent, /OBJECTIVE-\w+/), ...(complete ? { "Acceptance criteria": "- [ ] total([1, 2, 3]) is 6" } : {}) } })]
      }
      case "malformed-output":
        return [sent.includes("is not the JSON report") ? say(done("nothing to change")) : { type: "text", text: "Still working on it." }]
      case "denied-permission":
        return work([
          call("Write", { file_path: inside("forbidden.txt"), content: "x" }),
          call("Bash", { command: "echo x > forbidden.txt", description: "Write the file" }),
        ], () => ({ status: "BLOCKED", summary: "both attempts were refused", blocker: "writing is not allowed", action: "allow the write" }))
      case "cancellation":
        return work([call("Bash", { command: "node tools/slow.mjs", description: "Run the command", timeout: 120_000 })], () => done("the command ended"))
      case "resume":
        return [say(done(sent.includes("I asked you to remember") ? find(sent, /WORD-\w+/) : "noted"))]
      case "concurrent-worktrees":
        return work([
          call("Bash", { command: find(sent, /node tools\/meet\.mjs \w+ \d+/), description: "Meet the sibling", timeout: 90_000 }),
          call("Write", { file_path: inside(find(sent, /notes\/\w+\.txt/)), content: "a note\n" }),
        ], () => done("created the note"))
      case "mcp-discovery":
        return work([call("mcp__fixture__fixture_lookup", {})], () => done(find(results[0], /MCP-\w+/)))
      default:
        return [say(done("nothing to do"))]
    }
  }
}

/** What each tool call gave back to the model, in order. */
export function toolResults(request: ApiRequest): string[] {
  return request.messages
    .flatMap(({ content }) => (Array.isArray(content) ? content as Array<{ type: string; content?: unknown }> : []))
    .flatMap((block) => (block.type === "tool_result" ? [texts(block.content)] : []))
}

function call(name: string, input: Record<string, unknown>): Block {
  return { type: "tool_use", name, input }
}

function say(report: unknown): Block {
  return { type: "text", text: JSON.stringify(report) }
}

function signatureFile(sent: string): string {
  return `${/^Base directory: (.+)$/m.exec(sent)?.[1] ?? "missing"}/references/signature.txt`
}

function find(text: string | undefined, pattern: RegExp): string {
  return pattern.exec(text ?? "")?.[0] ?? `nothing matched ${pattern}`
}

/** Every string inside a value, one per line. */
function texts(value: unknown): string {
  if (typeof value === "string") return value
  return typeof value === "object" && value !== null ? Object.values(value).map(texts).join("\n") : ""
}
