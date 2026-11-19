import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { setTimeout as sleep } from "node:timers/promises"
import { after, before, describe, it } from "node:test"
import { Model, Plugin, Provider } from "@opencode/plugin"
import { OpenCode } from "@opencode/sdk"
import devRover from "../../src/index.ts"
import { LocalMdTracker } from "../../src/adapters/local-md.ts"
import { loadTemplates } from "../../src/template/index.ts"
import { startFakeLlm, type LlmAnswer, type LlmRequest } from "../support/fake-llm.ts"
import { git, gitFixture } from "../support/git.ts"

/**
 * The plugin loaded in a real OpenCode, hosted in this process with its own database and
 * configuration. Only a fake provider is allowed; its model answers from the script of each test.
 */

const REPORT = JSON.stringify({ status: "DONE", summary: "nothing left to change", verdict: "GO", findings: [] })
const WORK_ITEM = "## Summary\n\nSay hello.\n\n## Context\n\nA greeting.\n\n## Acceptance criteria\n\n- hello\n\n## Tasks\n\n- [ ] hello\n\n## Testability\n\n**Steps**\n1. hello"

let script: (request: LlmRequest) => LlmAnswer | undefined = () => undefined
const llm = await startFakeLlm((request) => script(request))
const templates = loadTemplates({ "*": "builtin:work-item", bug: "builtin:bug" }, { projectDir: ".", requireAcceptanceCriteria: true })

const fakeProvider = Plugin.define({
  id: "fake-provider",
  async setup(ctx) {
    const providerID = Provider.ID.make("fake")
    await ctx.provider.transform((editor) => editor.add({
      info: { ...Provider.Info.empty(providerID), name: "Fake", activation: "enabled", package: "@opencode/ai/providers/openai-compatible", settings: { baseURL: llm.url, apiKey: "fake" } } as never,
      models: [{ ...Model.Info.default(providerID, Model.ID.make("fast")), name: "Fake fast", capabilities: { tools: true, input: ["text"], output: ["text"] } } as never],
    }))
    await ctx.session.hook("http.request", (event) => event.request.headers.set("x-session-id", event.sessionID))
  },
})

const fx = gitFixture("app")
const root = mkdtempSync(path.join(tmpdir(), "dev-rover-host-"))
process.env.XDG_CONFIG_HOME = path.join(root, "xdg")
mkdirSync(path.join(fx.project, ".dev-rover"))
writeFileSync(path.join(fx.project, ".dev-rover", "config.jsonc"), JSON.stringify({
  tracker: { adapter: "local-md" },
  checks: [{ id: "node", run: "node --version" }],
  vcs: { main_branch: "main" },
  policy: { reviewers: [] },
}))
const tracker = new LocalMdTracker({ dir: path.join(fx.project, "tasks"), prefix: "DR", templates })

let host: Awaited<ReturnType<typeof OpenCode.create>>
/** dev-rover permission requests answered, in order. */
const answered: string[] = []
let answering = true

before(async () => {
  mkdirSync(path.join(root, "config"), { recursive: true })
  host = await OpenCode.create({
    database: { path: path.join(root, "db.sqlite") },
    models: { fetch: false },
    config: {
      directory: path.join(root, "config"),
      content: JSON.stringify({
        snapshots: false,
        model: "fake/fast",
        worktree: { directory: "../worktrees" },
        policies: [{ action: "provider.use", resource: "*", effect: "deny" }, { action: "provider.use", resource: "fake", effect: "allow" }],
      }),
    },
    plugins: [fakeProvider, devRover],
  })
})

after(async () => {
  answering = false
  await host?.close().catch(() => {})
  await llm.close()
})

async function mainSession() {
  const session = await host.session.create({ title: "main", location: { directory: fx.project }, model: { providerID: "fake", id: "fast" } })
  // The human: says yes to every dev-rover gate of this session.
  void (async () => {
    while (answering) {
      const pending = await host.permission.list({ sessionID: session.id }).catch(() => [])
      for (const request of (Array.isArray(pending) ? pending : []) as Array<{ id: string; action: string }>) {
        if (!request.action.startsWith("dev-rover.")) continue
        answered.push(request.action)
        await host.permission.reply({ sessionID: session.id, requestID: request.id, decision: "once" }).catch(() => {})
      }
      await sleep(100)
    }
  })()
  return session.id
}

/** What the human can read in the session: its history and what waits in its inbox. */
async function messages(sessionID: string): Promise<string[]> {
  const context = (await host.session.context({ sessionID })) as unknown as Array<{ text?: string; content?: Array<{ text?: string }> }>
  const inbox = (await (host.session as unknown as { inbox: { list(input: { sessionID: string }): Promise<Array<{ payload: { text?: string } }>> } }).inbox.list({ sessionID }))
  return [...context.map((m) => m.text ?? m.content?.map((c) => c.text ?? "").join("") ?? ""), ...inbox.map((item) => item.payload.text ?? "")]
}

async function until<T>(what: string, probe: () => Promise<T | undefined> | T | undefined, timeout = 120_000): Promise<T> {
  const deadline = Date.now() + timeout
  for (;;) {
    const value = await probe()
    if (value) return value
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`)
    await sleep(200)
  }
}

describe("plugin in OpenCode", { timeout: 300_000 }, () => {
  it("answers /dev-rover help and config in the session, without calling the model", async () => {
    const sessionID = await mainSession()
    const before = llm.requests.length

    await host.session.command({ sessionID, name: "dev-rover", text: "help" })
    await host.session.command({ sessionID, name: "dev-rover", text: "config policy.legs" })

    const texts = await until("the answers", async () => {
      const all = await messages(sessionID)
      return all.some((t) => t.includes("Usage:")) && all.some((t) => t.includes("policy.legs")) ? all : undefined
    })
    assert.ok(texts.some((t) => /policy\.legs\s+"halt"\s+default/.test(t)))
    assert.equal(llm.requests.filter((r) => r.headers["x-session-id"] === sessionID).length, 0)
    assert.equal(llm.requests.length - before, 0)
  })

  it("runs a planned work item: confirmation, worker sessions, merge gate, push, done", async () => {
    const { id } = await tracker.create({ title: "Say hello", description: WORK_ITEM })
    await tracker.transition(id, "ready")
    await tracker.comment(id, "Planned", "**[dev-rover] Planned**")
    script = () => ({ text: REPORT })
    const sessionID = await mainSession()

    await host.session.command({ sessionID, name: "dev-rover", text: `run ${id}` })

    await until("the run to finish", async () => ((await tracker.fetch(id)).status === "done" ? true : undefined))
    assert.deepEqual((await tracker.markers(id)).map((m) => m.marker), ["Planned", "Started", "Review report", "Merge ready", "Merged", "Closed"])
    assert.ok(answered.includes("dev-rover.run") && answered.includes("dev-rover.merge"))
    const workers = new Set(llm.requests.map((r) => r.headers["x-session-id"]).filter((s) => s !== sessionID))
    assert.ok(workers.size >= 2, "a dev session and a coordinator session")
    assert.equal(llm.requests.filter((r) => r.headers["x-session-id"] === sessionID).length, 0, "the main session's model is never woken")
    const texts = await until("the done message", async () => {
      const all = await messages(sessionID)
      return all.some((t) => t.includes(`${id} is done`)) ? all : undefined
    })
    assert.ok(texts.some((t) => t.includes("approval needed: run")))
    assert.equal(git(fx.origin, "branch", "--list", "dev-rover/*"), "")
    assert.equal((await host.session.get({ sessionID })).title, `dev-rover · ${id} · done`)
  })

  it("plans a work item: the model delivers with the plan tool, the engine writes after the gate", async () => {
    const { id } = await tracker.create({ title: "Say goodbye", description: "## Summary\n\nTo do." })
    await tracker.transition(id, "draft")
    const sections = {
      Summary: "Say goodbye when the program ends.",
      Context: "The program greets at start.",
      "Acceptance criteria": "- the program says goodbye",
      Tasks: "- [ ] add the goodbye",
      Testability: "**Preconditions**: none.\n\n**Steps**\n1. run it\n\n**Cleanup**: nothing.",
    }
    script = (request) => {
      const last = request.body.messages?.at(-1)
      if (last?.role === "tool") return { text: "Planned." }
      if (request.body.tools?.some((t) => t.function?.name === "dev_rover_plan")) return { tool: { name: "dev_rover_plan", input: { title: "Say goodbye", sections } } }
      return { text: "OK" }
    }
    const sessionID = await mainSession()

    await host.session.command({ sessionID, name: "dev-rover", text: `plan ${id}` })

    await until("the plan to be written", async () => ((await tracker.markers(id)).some((m) => m.marker === "Planned") ? true : undefined))
    const task = await tracker.fetch(id)
    assert.equal(task.status, "ready")
    assert.deepEqual(task.acceptanceCriteria, ["the program says goodbye"])
    assert.ok(answered.includes("dev-rover.plan"))
  })
})
