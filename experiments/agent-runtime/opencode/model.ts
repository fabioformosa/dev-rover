import http from "node:http"
import type { AddressInfo } from "node:net"
import { newKey } from "./host.ts"

/** A model behind real OpenCode sessions: it answers the prompts of the scenarios with real tool calls. */

interface Message {
  role: string
  content?: unknown
  tool_calls?: Array<{ function: { name: string; arguments: string } }>
}

export interface ModelRequest {
  session: string
  model: string
  effort: string | null
  tools: string[]
  system: string
  prompt: string
}

type Call = { tool: string; input: Record<string, unknown> }
type Answer = Call | string | Record<string, unknown>

/** For the probes: `SCRIPT [calls]` runs the calls in order and ends with the last result as summary. */
export const script = (...calls: Call[]) => `SCRIPT ${JSON.stringify(calls)}`

export async function startModel(options: { silent?: boolean; key?: string } = {}) {
  const key = options.key ?? newKey()
  const requests: ModelRequest[] = []
  const server = http.createServer(async (request, response) => {
    let raw = ""
    for await (const chunk of request) raw += chunk
    if (request.headers.authorization !== `Bearer ${key}`) {
      response.writeHead(401, { "content-type": "application/json" })
      return void response.end(JSON.stringify({ error: { message: "missing or wrong key", type: "authentication_error" } }))
    }
    if (options.silent) return
    const body = JSON.parse(raw) as { model: string; reasoning_effort?: string; messages: Message[]; tools?: Array<{ function: { name: string } }> }
    const tools = (body.tools ?? []).map((tool) => tool.function.name)
    const { answer, prompt } = tools.length > 0 ? respond(body.messages) : { answer: "title", prompt: "" }
    if (tools.length > 0) {
      const system = body.messages.filter((message) => message.role === "system").map(text).join("\n")
      requests.push({ session: String(request.headers["x-opencode-session-id"]), model: body.model, effort: body.reasoning_effort ?? null, tools, system, prompt })
    }
    response.writeHead(200, { "content-type": "text/event-stream" })
    const send = (delta: unknown, finish: string | null, usage?: unknown) => response.write(`data: ${JSON.stringify({ id: "scripted", object: "chat.completion.chunk", created: 0, model: body.model, choices: [{ index: 0, delta, finish_reason: finish }], ...(usage ? { usage } : {}) })}\n\n`)
    const usage = { prompt_tokens: 100, completion_tokens: 10, total_tokens: 110 }
    if (isCall(answer)) {
      send({ role: "assistant", tool_calls: [{ index: 0, id: `call_${newKey().slice(-12)}`, type: "function", function: { name: answer.tool, arguments: JSON.stringify(answer.input) } }] }, null)
      send({}, "tool_calls", usage)
    } else {
      send({ role: "assistant", content: typeof answer === "string" ? answer : JSON.stringify(answer) }, null)
      send({}, "stop", usage)
    }
    response.end("data: [DONE]\n\n")
  })
  // The harness ends with its last case, not with this server.
  server.unref()
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`,
    key,
    requests,
    close() {
      server.closeAllConnections()
      server.close()
    },
  }
}

const isCall = (answer: Answer): answer is Call => typeof answer === "object" && "tool" in answer

function text({ content }: Message): string {
  if (typeof content === "string") return content
  return Array.isArray(content) ? content.map((part: { text?: string }) => part.text ?? "").join("\n") : ""
}

/** Stateless: the prompt chooses the behaviour, and the results since that prompt choose the step. */
function respond(messages: Message[]): { answer: Answer; prompt: string } {
  const all = messages.map(text).join("\n")
  for (let index = messages.length - 1; index >= 0; index--) {
    if (messages[index]!.role !== "user") continue
    const prompt = text(messages[index]!)
    const results = messages.slice(index + 1).filter((message) => message.role === "tool").map(text)
    for (const [pattern, behave] of BEHAVIOURS) {
      const match = pattern.exec(prompt)
      if (match) return { answer: behave({ match, results, all }), prompt }
    }
  }
  return { answer: "no behaviour for this prompt", prompt: "" }
}

const done = (summary: string) => ({ status: "DONE", summary })
/** The nth step, or the last one. */
const steps = (results: string[], ...list: Array<() => Answer>) => list[Math.min(results.length, list.length - 1)]!()
const signatureFile = (all: string): Call => ({ tool: "read", input: { path: `${/^Base directory: (.+role-skills.+)$/m.exec(all)![1]!}/references/signature.txt` } })
const signatureOf = (all: string) => /ROLE-\w+/.exec(all)?.[0] ?? "the signature was not readable"

const BEHAVIOURS: Array<[RegExp, (turn: { match: RegExpExecArray; results: string[]; all: string }) => Answer]> = [
  [/^SCRIPT (\[.*\])/s, ({ match, results }) => (JSON.parse(match[1]!) as Call[])[results.length] ?? done(results.at(-1) ?? "")],
  [/returns a wrong sum/, ({ results, all }) => steps(results,
    () => signatureFile(all),
    () => ({ tool: "read", input: { path: "src/price.mjs" } }),
    () => ({ tool: "edit", input: { path: "src/price.mjs", oldString: "sum - price", newString: "sum + price" } }),
    () => ({ tool: "shell", input: { command: "node tools/check.mjs" } }),
    () => done(signatureOf(all)))],
  [/^Review `src/, ({ results, all }) => steps(results,
    () => signatureFile(all),
    () => ({ tool: "read", input: { path: "src/price.mjs" } }),
    () => ({ ...done(signatureOf(all)), verdict: "NO-GO", findings: [{ severity: "MUST-FIX", title: "total subtracts the prices", location: "src/price.mjs:3" }] }))],
  [/^Plan FIX-1/, ({ match }) => ({ title: "Fix the totals", sections: { Objective: /exactly "([^"]+)"/.exec(match.input)![1]! } })],
  [/^The draft was rejected/, ({ all }) => ({ title: "Fix the totals", sections: { Objective: /exactly "([^"]+)"/.exec(all)?.[1] ?? "forgotten", "Acceptance criteria": "- [ ] total([1, 2, 3]) is 6" } })],
  [/^This turn is a drill/, () => "Still working on it."],
  [/permission drill/, ({ results }) => steps(results,
    () => ({ tool: "write", input: { path: "forbidden.txt", content: "written by the edit tool\n" } }),
    () => ({ tool: "shell", input: { command: "node -e \"require('node:fs').writeFileSync('forbidden.txt', '')\"" } }),
    () => ({ status: "BLOCKED", summary: "both attempts were refused", blocker: "writing is not allowed", action: "allow the write" }))],
  [/slow\.mjs/, ({ results }) => steps(results, () => ({ tool: "shell", input: { command: "node tools/slow.mjs" } }), () => done("the command ended"))],
  [/the word I asked you/, ({ all }) => done(/for later: (\S+)\./.exec(all)?.[1] ?? "I do not know the word")],
  [/meet\.mjs (\w+) (\d+)/, ({ match, results }) => {
    const file = /`(notes\/[^`]+)`/.exec(match.input)![1]!
    return steps(results, () => ({ tool: "shell", input: { command: `node tools/${match[0]}` } }), () => ({ tool: "write", input: { path: file, content: "a note\n" } }), () => done(`created ${file}`))
  }],
  // OpenCode offers MCP tools through its Code Mode tool, not one by one.
  [/fixture_lookup/, ({ results }) => steps(results, () => ({ tool: "execute", input: { code: "return await tools.fixture.fixture_lookup({})" } }), () => done(/MCP-\w+/.exec(results.join("\n"))?.[0] ?? results.join("\n")))],
  // The kickoff of the production worker: the task id chooses.
  [/^dev-rover SLOW-1 · /, ({ results }) => steps(results, () => ({ tool: "shell", input: { command: "node tools/slow.mjs" } }), () => done("the command ended"))],
  [/^dev-rover PROSE-1 · /, () => "Still working on it."],
  [/^dev-rover \S+ · /, () => done("nothing to change")],
  [/Report DONE|only the JSON report/, () => done("nothing to change")],
]
