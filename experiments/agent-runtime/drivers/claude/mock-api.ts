import { createServer, type IncomingMessage } from "node:http"
import type { AddressInfo } from "node:net"

/** The fields of a Messages API request that the probes read. */
export interface ApiRequest {
  model: string
  stream?: boolean
  tools?: Array<{ name: string }>
  messages: Array<{ role: string; content: unknown }>
  system?: unknown
  thinking?: unknown
  output_config?: { effort?: string }
}

export type Block = { type: "text"; text: string } | { type: "tool_use"; name: string; input: Record<string, unknown> }
export type Answer = Block[] | { status: number; error: string }

export interface MockApi {
  url: string
  /** Requests of the agent loop. Those without tools, such as titles, are answered but not listed. */
  requests: ApiRequest[]
  /** Which credential header arrived, by its value. */
  credentials: string[]
  close(): void
}

/** The Messages API, played by a script: what the agent does with a given answer is then its own doing, not the model's. */
export async function mockApi(script: (request: ApiRequest, index: number) => Answer): Promise<MockApi> {
  const requests: ApiRequest[] = []
  const credentials: string[] = []
  let ids = 0
  const server = createServer(async (request, response) => {
    const sent = request.headers["x-api-key"] ?? request.headers.authorization
    if (sent) credentials.push(String(sent))
    if (request.method !== "POST" || !request.url?.startsWith("/v1/messages")) return void response.writeHead(404).end()
    const body = JSON.parse(await read(request)) as ApiRequest
    if (request.url.includes("count_tokens")) return void response.writeHead(200, { "content-type": "application/json" }).end('{"input_tokens":1}')

    let answer: Answer = [{ type: "text", text: "ok" }]
    if (body.tools?.length) {
      requests.push(body)
      answer = script(body, requests.length - 1)
    }
    if (!Array.isArray(answer)) {
      response.writeHead(answer.status, { "content-type": "application/json", "x-should-retry": "false" })
      return void response.end(JSON.stringify({ type: "error", error: { type: answer.error, message: `scripted ${answer.status}` } }))
    }
    const content = answer.map((block) => (block.type === "text" ? block : { ...block, id: `toolu_mock_${++ids}` }))
    const message = {
      id: `msg_mock_${++ids}`,
      type: "message",
      role: "assistant",
      model: body.model,
      stop_reason: content.some((block) => block.type === "tool_use") ? "tool_use" : "end_turn",
      stop_sequence: null,
      usage: { input_tokens: 10, output_tokens: 5, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 },
    }
    if (!body.stream) return void response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ ...message, content }))

    response.writeHead(200, { "content-type": "text/event-stream" })
    const emit = (type: string, data: object) => response.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`)
    emit("message_start", { message: { ...message, content: [], stop_reason: null } })
    content.forEach((block, index) => {
      const text = block.type === "text"
      emit("content_block_start", { index, content_block: text ? { type: "text", text: "" } : { ...block, input: {} } })
      emit("content_block_delta", { index, delta: text ? { type: "text_delta", text: block.text } : { type: "input_json_delta", partial_json: JSON.stringify(block.input) } })
      emit("content_block_stop", { index })
    })
    emit("message_delta", { delta: { stop_reason: message.stop_reason, stop_sequence: null }, usage: message.usage })
    emit("message_stop", {})
    response.end()
  })
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    requests,
    credentials,
    close() {
      server.closeAllConnections()
      server.close()
    },
  }
}

async function read(request: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = []
  for await (const chunk of request) chunks.push(chunk as Buffer)
  return Buffer.concat(chunks).toString("utf8")
}
