// @opencode/sdk hosted by plain Node, driven over stdio. One JSON request per line on stdin:
// { id, method, args } or { cancel }; replies on stdout: { id, value | error | next | done }.
// The end of stdin is the request to close.
import { createInterface } from "node:readline"
import { OpenCode } from "@opencode/sdk"

type Request = { id: number; method: string[]; args: unknown[]; cancel?: number }

let host: OpenCode.Interface | undefined
const streams = new Map<number, AbortController>()
const reply = (message: unknown) => process.stdout.write(`${JSON.stringify(message)}\n`)

for await (const line of createInterface({ input: process.stdin })) {
  const request = JSON.parse(line) as Request
  if (request.cancel !== undefined) streams.get(request.cancel)?.abort()
  // Not awaited: calls overlap, and a wait must not hold back an interruption.
  else void handle(request).catch((error: Error) => reply({ id: request.id, error: { name: (error as { _tag?: string })._tag ?? error.name, message: error.message } }))
}
await host?.close()
process.exit(0)

async function handle({ id, method, args }: Request): Promise<void> {
  if (method[0] === "start") {
    host = await OpenCode.create(args[0] as OpenCode.CreateOptions)
    return void reply({ id })
  }
  let target: unknown = host
  let owner: unknown
  for (const name of method) {
    owner = target
    target = (target as Record<string, unknown>)[name]
  }
  const call = target as (...args: unknown[]) => unknown
  if (method.at(-1) !== "subscribe" && method.at(-1) !== "log") return void reply({ id, value: await call.apply(owner, args) })
  const controller = new AbortController()
  streams.set(id, controller)
  try {
    const { signal } = controller
    for await (const next of call.call(owner, { ...args[0] as object, ...(method.at(-1) === "subscribe" ? { signal } : {}) }, { signal }) as AsyncIterable<unknown>) reply({ id, next })
    reply({ id, done: true })
  } catch (error) {
    if (!controller.signal.aborted) throw error
  } finally {
    streams.delete(id)
  }
}
