import assert from "node:assert/strict"
import { describe, it } from "node:test"
import devRover from "../../src/index.ts"
import { UI_REPLY_KEY } from "../../src/plugin/prompts.ts"
import { UI_COMMAND, UI_USAGE } from "../../src/plugin/ui.ts"
import { tempDir } from "../support/temp.ts"

interface HookEvent {
  sessionID: string
  messages: Array<{ role: string; metadata?: Record<string, unknown>; content?: unknown }>
  system: Array<{ type: string; text: string }>
  tools: Record<string, unknown>
}

interface FakePluginContext {
  hooks: Map<string, Array<(event: HookEvent) => Promise<void>>>
  commands: Array<{ name: string; execute: (input: { sessionID: string; prompt: { text: string } }) => Promise<void> }>
  synthetics: Array<Record<string, unknown>>
  prompts: unknown[]
  ctx: unknown
}

/** An event subscription that ends only when its signal aborts, like the host's stream. */
function idleEvents(signal: AbortSignal): AsyncIterable<never> {
  return {
    [Symbol.asyncIterator]: () => ({
      next: () => new Promise<IteratorResult<never>>((resolve) => {
        const finish = () => resolve({ done: true, value: undefined })
        if (signal.aborted) finish()
        else signal.addEventListener("abort", finish, { once: true })
      }),
    }),
  }
}

function fakePluginContext(): FakePluginContext {
  const directory = tempDir("dev-rover-ui-hooks-")
  const hooks = new Map<string, Array<(event: HookEvent) => Promise<void>>>()
  const commands: Array<{ name: string; execute: (input: { sessionID: string; prompt: { text: string } }) => Promise<void> }> = []
  const synthetics: Array<Record<string, unknown>> = []
  const prompts: unknown[] = []
  const handle = () => ({ dispose: async () => {} })
  const session = {
    hook: async (name: string, handler: (event: HookEvent) => Promise<void>) => {
      const list = hooks.get(name) ?? []
      list.push(handler)
      hooks.set(name, list)
      return handle()
    },
    get: async () => ({ id: "ses_ui", title: "", location: { directory } }),
    synthetic: async (input: Record<string, unknown>) => {
      synthetics.push(input)
    },
    prompt: async (input: unknown) => {
      prompts.push(input)
      throw new Error("no model turn expected")
    },
    update: async () => ({}),
    context: async () => [],
    generate: async () => ({ text: "" }),
    wait: async () => {},
    instructions: { entry: { list: async () => [], put: async () => {}, remove: async () => {} } },
  }
  const ctx = {
    session,
    location: { directory, project: { directory } },
    command: {
      transform: async (callback: (editor: { add: (definition: { name: string; execute: FakePluginContext["commands"][number]["execute"] }) => void }) => void) => {
        callback({ add: (definition) => commands.push(definition) })
        return handle()
      },
    },
    tool: {
      transform: async () => handle(),
      hook: async () => handle(),
    },
    event: {
      subscribe: ({ signal }: { signal: AbortSignal }) => idleEvents(signal),
    },
    permission: { hook: async () => handle() },
    rpc: { register: async () => ({ events: { emit: async () => {} } }) },
    storage: {},
    model: { list: async () => ({ data: [] }) },
    skill: { list: async () => ({ data: [] }) },
  }
  return { hooks, commands, synthetics, prompts, ctx }
}

describe("/dev-rover-ui plugin wiring", () => {
  it("registers the command, rejects arguments without a model turn and strips UI replies from every model context", async () => {
    const fake = fakePluginContext()
    const cleanup = await devRover.setup(fake.ctx as never)
    try {
      const names = fake.commands.map((command) => command.name)
      assert.ok(names.includes("dev-rover"), "existing command remains")
      assert.ok(names.includes(UI_COMMAND), "dev-rover-ui command is registered")
      const command = fake.commands.find((entry) => entry.name === UI_COMMAND)!

      await command.execute({ sessionID: "ses_ui", prompt: { text: " --port 9999" } })
      assert.equal(fake.prompts.length, 0, "invalid input starts no model turn")
      assert.equal(fake.synthetics.length, 1)
      assert.equal(fake.synthetics[0]!.text, UI_USAGE)
      assert.equal(fake.synthetics[0]!.resume, false)
      assert.equal((fake.synthetics[0]!.metadata as Record<string, unknown>)[UI_REPLY_KEY], true)

      const reply = {
        role: "user",
        metadata: { [UI_REPLY_KEY]: true },
        content: [{ type: "text", text: "dev-rover UI: http://127.0.0.1:43123/#token=SECRET-UI-TOKEN" }],
      }
      const ordinary = { role: "user", content: [{ type: "text", text: "ordinary follow-up" }] }
      for (const kind of ["generate", "context", "compaction", "title"]) {
        const handlers = fake.hooks.get(kind) ?? []
        assert.ok(handlers.length > 0, `${kind} hook is registered`)
        const event: HookEvent = { sessionID: "ses_ui", messages: [reply, ordinary], system: [], tools: {} }
        for (const handler of handlers) await handler(event)
        const visible = JSON.stringify(event.messages)
        assert.ok(!visible.includes("SECRET-UI-TOKEN"), `${kind} request must not carry the bootstrap token`)
        assert.ok(!visible.includes("http://127.0.0.1:43123/#token="), `${kind} request must not carry the UI URL`)
        assert.ok(visible.includes("ordinary follow-up"), `${kind} request keeps ordinary messages`)
      }
    } finally {
      await cleanup?.()
    }
  })
})
