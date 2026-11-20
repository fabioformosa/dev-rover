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
import { commitFile, git, gitFixture } from "../support/git.ts"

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

/** An issue tracker behind tools of a "fake-tracker" namespace, as an MCP server's tools appear in OpenCode. */
const issues = new Map<string, { title: string; status: string; description: string; comments: string[] }>()
const ANY = { type: "object", additionalProperties: true } as const
const fakeTrackerServer = Plugin.define({
  id: "fake-tracker-server",
  async setup(ctx) {
    await ctx.tool.transform((editor) => {
      editor.namespace({ name: "fake-tracker", description: "A fake issue tracker" })
      const tool = (name: string, run: (input: Record<string, string>) => unknown) => editor.add({
        name, description: name, input: ANY, options: { namespace: "fake-tracker" },
        execute: async (input) => ({ content: JSON.stringify(run(input as Record<string, string>) ?? {}) }),
      })
      tool("get_issue", ({ key }) => ({ key, ...issues.get(key!) }))
      tool("set_status", ({ key, status }) => void (issues.get(key!)!.status = status!))
      tool("add_comment", ({ key, body }) => void issues.get(key!)!.comments.push(body!))
      tool("list_comments", ({ key }) => ({ comments: issues.get(key!)!.comments }))
    })
  },
})

const fx = gitFixture("app")
const root = mkdtempSync(path.join(tmpdir(), "dev-rover-host-"))
process.env.XDG_CONFIG_HOME = path.join(root, "xdg")
// The user's drive modes: eco by default, with one layer, so no router; cruise adds one, and a router.
mkdirSync(path.join(root, "xdg", "dev-rover"), { recursive: true })
writeFileSync(path.join(root, "xdg", "dev-rover", "config.jsonc"), JSON.stringify({ drive_mode: { eco: "fake/fast", cruise: "fake/fast" } }))
// A skill of the project, committed: dev-rover puts it in the context of the dev worker, in its worktree.
mkdirSync(path.join(fx.project, ".opencode", "skills", "test-driven-development"), { recursive: true })
commitFile(fx.project, ".opencode/skills/test-driven-development/SKILL.md", "---\nname: test-driven-development\ndescription: Red, green, refactor.\n---\n\nRED-GREEN-MARKER: write the failing test first.\n")
git(fx.project, "push", "--quiet", "origin", "HEAD:main")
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
    plugins: [fakeProvider, fakeTrackerServer, devRover],
  })
})

after(async () => {
  answering = false
  await host?.close().catch(() => {})
  await llm.close()
})

async function mainSession(directory = fx.project) {
  const session = await host.session.create({ title: "main", location: { directory }, model: { providerID: "fake", id: "fast" } })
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

  it("runs /dev-rover doctor against the skills and tools OpenCode offers", async () => {
    const sessionID = await mainSession()

    await host.session.command({ sessionID, name: "dev-rover", text: "doctor" })

    const report = await until("the doctor report", async () => (await messages(sessionID)).find((t) => t.includes("dev-rover doctor")))
    assert.match(report, /[✓⚠] skills +/)
    assert.doesNotMatch(report, /missing: [^\n]*test-driven-development/, "a skill of the project")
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
    assert.ok(llm.requests.some((r) => r.headers["x-session-id"] !== sessionID && JSON.stringify(r.body.messages).includes("RED-GREEN-MARKER")), "the dev worker has its skill in context")
    assert.equal(llm.requests.filter((r) => r.headers["x-session-id"] === sessionID).length, 0, "the main session's model is never woken")
    const texts = await until("the done message", async () => {
      const all = await messages(sessionID)
      return all.some((t) => t.includes(`${id} is done`)) ? all : undefined
    })
    assert.ok(texts.some((t) => t.includes("approval needed: run")))
    assert.equal(git(fx.origin, "branch", "--list", "dev-rover/*"), "")
    assert.equal((await host.session.get({ sessionID })).title, `dev-rover · ${id} · done`)
  })

  it("routes each assignment in a session of the router, and tells the main session the model chosen", async () => {
    const { id } = await tracker.create({ title: "Say hi", description: WORK_ITEM })
    await tracker.transition(id, "ready")
    await tracker.comment(id, "Planned", "**[dev-rover] Planned**")
    const ROUTED = JSON.stringify({ layer: "eco", reason: "a one-line greeting" })
    script = (request) => ({ text: JSON.stringify(request.body.messages).includes("dev-rover — Model router") ? ROUTED : REPORT })
    const sessionID = await mainSession()

    await host.session.command({ sessionID, name: "dev-rover", text: `run ${id} --drive-mode=cruise` })

    await until("the run to finish", async () => ((await tracker.fetch(id)).status === "done" ? true : undefined))
    const texts = await until("the done message", async () => {
      const all = await messages(sessionID)
      return all.some((t) => t.includes(`${id} is done`)) ? all : undefined
    })
    const line = texts.find((t) => t.includes("model for dev: fake/fast (eco) — a one-line greeting"))
    assert.ok(line, texts.join("\n"))
    const router = /router session (\S+)/.exec(line)![1]!
    const context = JSON.stringify(await host.session.context({ sessionID: router }))
    assert.ok(context.includes("a one-line greeting"), "the reason stays in the router's session")
    assert.ok(texts.some((t) => /Drive mode: \*\*cruise\*\* \(flag --drive-mode\)/.test(t)), "the confirmation names the drive mode")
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

  it("runs the work items of a container together, each with its own gate", async () => {
    const epic = await tracker.create({ type: "epic", title: "Greetings", description: "## Summary\n\nGreetings." })
    const ids: string[] = []
    for (const title of ["Say hi", "Say bye"]) {
      const { id } = await tracker.create({ title, description: WORK_ITEM.replace("Say hello.", `${title}.`), parent: epic.id })
      await tracker.transition(id, "ready")
      await tracker.comment(id, "Planned", "**[dev-rover] Planned**")
      ids.push(id)
    }
    script = () => ({ text: REPORT })
    const sessionID = await mainSession()

    await host.session.command({ sessionID, name: "dev-rover", text: `run ${epic.id} --parallel-work-items=2` })

    await until("the container to finish", async () => ((await host.session.get({ sessionID })).title === `dev-rover · ${epic.id} · done` ? true : undefined))
    for (const id of ids) assert.equal((await tracker.fetch(id)).status, "done")
    const texts = await messages(sessionID)
    assert.ok(texts.some((t) => t.includes(`2 of 2 work items done`)), texts.join("\n"))
    assert.ok(texts.some((t) => t.includes("up to 2 at a time")))
  })

  it("runs a work item of a tracker reached through MCP tools, with an adapter that is only configuration", async () => {
    const other = gitFixture("mcp-app")
    mkdirSync(path.join(other.project, ".dev-rover", "adapters", "fake-issues"), { recursive: true })
    writeFileSync(path.join(other.project, ".dev-rover", "adapters", "fake-issues", "preset.jsonc"), JSON.stringify({
      port: "tracker",
      extends: "mcp",
      options: {
        server: "fake-tracker",
        operations: {
          fetch: { tool: "get_issue", args: { key: "{id}" }, map: { id: "key", title: "title", status: "status", description: "description" } },
          transition: { tool: "set_status", args: { key: "{id}", status: "{state}" } },
          comment: { tool: "add_comment", args: { key: "{id}", body: "{body}" } },
          comments: { tool: "list_comments", args: { key: "{id}" }, select: "comments" },
        },
      },
    }))
    writeFileSync(path.join(other.project, ".dev-rover", "config.jsonc"), JSON.stringify({
      tracker: { adapter: "fake-issues", states: { ready: "Ready", in_progress: "In Progress", in_review: "In Review", done: "Done", blocked: "Blocked" } },
      checks: [{ id: "node", run: "node --version" }],
      vcs: { main_branch: "main" },
      policy: { reviewers: [] },
    }))
    issues.set("FT-1", { title: "Say hello", status: "Ready", description: WORK_ITEM, comments: ["**[dev-rover] Planned**"] })
    script = () => ({ text: REPORT })
    const sessionID = await mainSession(other.project)

    await host.session.command({ sessionID, name: "dev-rover", text: "run FT-1" })

    await until("the run to finish", async () => ((await host.session.get({ sessionID })).title === "dev-rover · FT-1 · done" ? true : undefined))
    assert.equal(issues.get("FT-1")!.status, "Done")
    const markers = issues.get("FT-1")!.comments.map((c) => /\*\*\[dev-rover\] ([^*]+)\*\*/.exec(c)?.[1])
    assert.deepEqual(markers, ["Planned", "Started", "Review report", "Merge ready", "Merged", "Closed"])
    assert.match(issues.get("FT-1")!.comments[1]!, /```dev-rover-data\n\{/)

    await host.session.command({ sessionID, name: "dev-rover", text: "doctor" })
    const report = await until("the doctor report", async () => (await messages(sessionID)).find((t) => t.includes("dev-rover doctor")))
    assert.match(report, /✓ tracker +fake-issues → mcp \(preset .*\) · MCP server fake-tracker: 4 tools found/)
  })
})
