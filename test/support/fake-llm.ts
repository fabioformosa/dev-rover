import http from "node:http"
import type { AddressInfo } from "node:net"

export interface LlmRequest {
  path: string
  headers: http.IncomingHttpHeaders
  body: { model?: string; messages?: Array<{ role: string; content?: unknown; tool_calls?: unknown[] }>; tools?: Array<{ function?: { name?: string } }>; stream?: boolean }
}

export type LlmAnswer = { text: string; finishAfter?: () => Promise<unknown> } | { tool: { name: string; input: unknown } }

/** An OpenAI-compatible model that records every request and answers from a script. */
export async function startFakeLlm(script: (request: LlmRequest) => LlmAnswer | undefined | Promise<LlmAnswer | undefined>) {
  const requests: LlmRequest[] = []
  const server = http.createServer(async (req, res) => {
    let raw = ""
    for await (const chunk of req) raw += chunk
    const request: LlmRequest = { path: req.url ?? "", headers: req.headers, body: raw ? JSON.parse(raw) : {} }
    requests.push(request)
    const answer = await script(request) ?? { text: "OK" }
    const base = { id: "chatcmpl-fake", object: "chat.completion.chunk", created: 0, model: request.body.model ?? "fake" }
    const usage = { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 }
    if (!request.body.stream) {
      res.writeHead(200, { "content-type": "application/json" })
      res.end(JSON.stringify({ ...base, object: "chat.completion", usage, choices: [{ index: 0, message: { role: "assistant", content: "text" in answer ? answer.text : "" }, finish_reason: "stop" }] }))
      return
    }
    res.writeHead(200, { "content-type": "text/event-stream" })
    const send = (data: unknown) => res.write(`data: ${JSON.stringify(data)}\n\n`)
    if ("tool" in answer) {
      send({ ...base, choices: [{ index: 0, delta: { role: "assistant", tool_calls: [{ index: 0, id: `call_${requests.length}`, type: "function", function: { name: answer.tool.name, arguments: JSON.stringify(answer.tool.input) } }] }, finish_reason: null }] })
      send({ ...base, choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }], usage })
    } else {
      const text = (content: string) => send({ ...base, choices: [{ index: 0, delta: { role: "assistant", content }, finish_reason: null }] })
      if (answer.finishAfter) {
        text(answer.text.slice(0, 1))
        await answer.finishAfter()
        text(answer.text.slice(1))
      } else text(answer.text)
      send({ ...base, choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage })
    }
    res.end("data: [DONE]\n\n")
  })
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject)
    server.listen(0, "127.0.0.1", () => {
      server.off("error", reject)
      resolve()
    })
  })
  const { port } = server.address() as AddressInfo
  return { url: `http://127.0.0.1:${port}/v1`, requests, close: () => new Promise<void>((resolve) => {
    server.close(() => resolve())
    server.closeAllConnections()
  }) }
}
