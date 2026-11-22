import assert from "node:assert/strict"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs"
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

async function mainSession(directory = fx.project, title: string | null = "main") {
  const session = await host.session.create({ ...(title !== null ? { title } : {}), location: { directory }, model: { providerID: "fake", id: "fast" } })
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

function pendingNotices(sessionID: string): Promise<Array<{ type: string; payload: { description?: string; text?: string } }>> {
  return host.session.inbox.list({ sessionID })
}

function history(sessionID: string): Promise<Array<{ type: string; text?: string; content?: Array<{ type: string; text?: string }> }>> {
  return host.session.context({ sessionID })
}

/** Stand in for the model's verbatim rendering of the plugin's report. */
function commandReport(request: LlmRequest): LlmAnswer | undefined {
  for (const message of request.body.messages ?? []) {
    if (message.role !== "system" || typeof message.content !== "string") continue
    if (!message.content.includes("This is a dev-rover command reply.")) continue
    const { report } = JSON.parse(message.content.split("\n").at(-1)!) as { report: string }
    return { text: report }
  }
}

async function chatReply(sessionID: string, invocation: string) {
  await host.session.wait({ sessionID })
  const transcript = await history(sessionID)
  assert.equal(transcript.filter((message) => message.type === "user" && message.text === invocation).length, 1)
  const answer = transcript.findLast((message) => message.type === "assistant")?.content?.map((part) => part.text ?? "").join("")
  assert.ok(answer, `no assistant reply to ${invocation}`)
  return answer
}

async function assistantSays(sessionID: string, text: RegExp) {
  return until(String(text), async () => (await history(sessionID))
    .filter((message) => message.type === "assistant")
    .map((message) => message.content?.map((part) => part.text ?? "").join("") ?? "")
    .find((message) => text.test(message)), 15_000)
}

/** Include only pending notices with a description: Desktop uses that field to display them. */
async function messages(sessionID: string): Promise<string[]> {
  const context = await history(sessionID)
  const inbox = await pendingNotices(sessionID)
  return [...context.map((m) => m.text ?? m.content?.map((c) => c.text ?? "").join("") ?? ""), ...inbox.flatMap((item) => item.type === "synthetic" && item.payload.description?.trim() ? [item.payload.description] : [])]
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
  it("initializes through native setup forms, then runs doctor", async () => {
    const directory = mkdtempSync(path.join(root, "setup-"))
    writeFileSync(path.join(directory, "package.json"), JSON.stringify({ scripts: { test: "node --test" } }))
    const sessionID = await mainSession(directory)
    const file = path.join(directory, ".dev-rover", "config.jsonc")
    script = commandReport

    await host.session.command({ sessionID, name: "dev-rover", text: "setup" })
    await assistantSays(sessionID, /setup started.*Full setup: all options \(Recommended\).*setup chat/)
    const seen = new Set<string>()
    const answer = async (title: string, ...values: string[]) => {
      const form = await until(title, async () => (await host.session.form.list({ sessionID })).find((f: { id: string }) => !seen.has(f.id)))
      seen.add(form.id)
      assert.equal(form.fields[0]?.title, title)
      assert.equal(existsSync(file), false)
      await host.session.form.reply({ sessionID, formID: form.id, answer: Object.fromEntries(values.map((value, i) => [`q${i}`, value])) })
    }
    await answer("dev-rover setup", "Tracker")
    await answer("tracker adapter", 'Keep current: "local-md"')
    await answer("Markdown directory", "work-items")
    await answer("Test tracker (optional)", "Skip test")
    await answer("Review setup", "Save and run doctor")

    await assistantSays(sessionID, /Saved:[\s\S]+Doctor/)
    assert.match(readFileSync(file, "utf8"), /"dir": "work-items"/)
    assert.match(readFileSync(file, "utf8"), /"run": "npm test"/)
    assert.match(readFileSync(path.join(directory, ".gitignore"), "utf8"), /\.dev-rover\/config\.local\.jsonc/)
    const requests = llm.requests.filter((request) => request.headers["x-session-id"] === sessionID)
    assert.equal(requests.length, 2)
    assert.ok(requests.every((request) => (request.body.tools?.length ?? 0) === 0))
  })

  it("cancels a native setup form without initializing the project", async () => {
    const directory = mkdtempSync(path.join(root, "setup-cancel-"))
    const sessionID = await mainSession(directory)
    script = commandReport
    await host.session.command({ sessionID, name: "dev-rover", text: "setup" })
    const form = await until("setup form", async () => (await host.session.form.list({ sessionID }))[0])
    await host.session.form.cancel({ sessionID, formID: form.id })
    await assistantSays(sessionID, /cancelled.*No files were changed/)
    assert.equal(existsSync(path.join(directory, ".dev-rover")), false)
  })

  it("can replace an invisible native form with a wizard that can be completed in chat", async () => {
    const directory = mkdtempSync(path.join(root, "setup-chat-"))
    const sessionID = await mainSession(directory, null)
    const file = path.join(directory, ".dev-rover", "config.jsonc")
    const command = (text: string) => host.session.command({ sessionID, name: "dev-rover", text })
    script = commandReport

    await command("setup")
    await assistantSays(sessionID, /setup started/)
    await until("setup form", async () => (await host.session.form.list({ sessionID }))[0], 15_000)
    await command("setup chat")
    await assistantSays(sessionID, /Choose a section[\s\S]+#1 · Full setup: all options \(Recommended\)[\s\S]+#2 · Review and save/)
    assert.deepEqual(await host.session.form.list({ sessionID }), [])

    await command("setup answer #2")
    await assistantSays(sessionID, /Review setup[\s\S]+#1 · Save and run doctor/)
    assert.equal(existsSync(file), false)
    await command("setup answer #1")
    await assistantSays(sessionID, /Saved:[\s\S]+Doctor/)
    assert.equal(existsSync(file), true)
  })

  it("reports the init result even if the model returns no text", async () => {
    const directory = mkdtempSync(path.join(root, "init-no-text-"))
    const sessionID = await mainSession(directory)
    script = () => ({ text: "" })
    await host.session.command({ sessionID, name: "dev-rover", text: "init" })
    const notices = await pendingNotices(sessionID)
    assert.ok(notices.some((notice) => notice.type === "synthetic" && /\/dev-rover init[\s\S]+wrote .*config\.jsonc/.test(notice.payload.description ?? "")))
  })

  it("shows init and its summary as chat messages, with one tool-free model call", async () => {
    const directory = mkdtempSync(path.join(root, "init-"))
    writeFileSync(path.join(directory, "package.json"), JSON.stringify({ scripts: { test: "node --test" } }))
    const sessionID = await mainSession(directory, null)
    const before = llm.requests.length
    const summary = "Configurazione creata. Ho rilevato il comando `npm test`, ma non l’ho eseguito."
    script = () => ({ text: summary })

    await host.session.command({ sessionID, name: "dev-rover", text: "init" })
    assert.equal(await chatReply(sessionID, "/dev-rover init"), summary)
    assert.deepEqual(await pendingNotices(sessionID), [])
    assert.equal((await host.session.get({ sessionID })).title, "dev-rover init · complete")
    const requests = llm.requests.slice(before)
    assert.equal(requests.length, 1)
    assert.equal(requests[0]!.body.tools?.length ?? 0, 0)
    const input = JSON.stringify(requests[0]!.body.messages)
    assert.match(input, /wrote [^"]*config\.jsonc/)
    assert.match(input, /checks found: test \(npm test\)/)
  })

  it("keeps a custom session title and leaves follow-up requests unchanged", async () => {
    const sessionID = await mainSession(fx.project, "My setup")
    await host.session.command({ sessionID, name: "dev-rover", text: "init" })
    await host.session.wait({ sessionID })
    assert.equal((await host.session.get({ sessionID })).title, "My setup")

    await host.session.prompt({ sessionID, text: "Can you help me with something else?" })
    await host.session.wait({ sessionID })
    const followUp = llm.requests.filter((request) => request.headers["x-session-id"] === sessionID).at(-1)!
    assert.ok(followUp.body.tools?.length)
    assert.doesNotMatch(JSON.stringify(followUp.body.messages), /This is a dev-rover command reply/)
  })

  for (const [text, expected] of [
    ["help", /Usage:/],
    ["config policy.legs", /policy\.legs\s+"halt"\s+default/],
    ["status DR-404", /knows no run of DR-404/],
    ["stop DR-404", /No run of DR-404 is active/],
    ["plan", /plan needs a task id/],
  ] as const) {
    it(`answers /dev-rover ${text} in chat with one tool-free model call`, async () => {
      const sessionID = await mainSession()
      script = commandReport

      await host.session.command({ sessionID, name: "dev-rover", text })

      assert.match(await chatReply(sessionID, `/dev-rover ${text}`), expected)
      assert.deepEqual(await pendingNotices(sessionID), [])
      const requests = llm.requests.filter((request) => request.headers["x-session-id"] === sessionID)
      assert.equal(requests.length, 1)
      assert.equal(requests[0]!.body.tools?.length ?? 0, 0)
    })
  }

  it("does not send resolved credentials in the config report to the chat model", async () => {
    const directory = mkdtempSync(path.join(root, "private-config-"))
    mkdirSync(path.join(directory, ".dev-rover"))
    writeFileSync(path.join(directory, ".dev-rover", "secret.txt"), "fake-file-secret")
    writeFileSync(path.join(directory, ".dev-rover", "config.jsonc"), JSON.stringify({
      tracker: { adapter: "local-md", options: { token: "fake-inline-secret", custom: ["{file:secret.txt}", "{env:DEV_ROVER_TEST_CREDENTIAL}"] } },
    }))
    const sessionID = await mainSession(directory)
    script = commandReport
    process.env.DEV_ROVER_TEST_CREDENTIAL = "fake-environment-secret"
    try {
      await host.session.command({ sessionID, name: "dev-rover", text: "config tracker.options" })
      assert.match(await chatReply(sessionID, "/dev-rover config tracker.options"), /tracker\.options\.token\s+\[redacted\]/)
      const requests = llm.requests.filter((request) => request.headers["x-session-id"] === sessionID)
      assert.doesNotMatch(JSON.stringify(requests), /fake-(?:file|environment|inline)-secret/)
    } finally {
      delete process.env.DEV_ROVER_TEST_CREDENTIAL
    }
  })

  it("shows errors from /dev-rover doctor in chat", async () => {
    const directory = mkdtempSync(path.join(root, "broken-config-"))
    mkdirSync(path.join(directory, ".dev-rover"))
    writeFileSync(path.join(directory, ".dev-rover", "config.jsonc"), "{ invalid")
    const sessionID = await mainSession(directory)
    script = commandReport

    await host.session.command({ sessionID, name: "dev-rover", text: "doctor" })

    assert.match(await chatReply(sessionID, "/dev-rover doctor"), /configuration problems:/)
  })

  it("shows the doctor report on OpenCode skills in chat", async () => {
    const sessionID = await mainSession()
    script = commandReport

    await host.session.command({ sessionID, name: "dev-rover", text: "doctor" })

    const report = await chatReply(sessionID, "/dev-rover doctor")
    assert.match(report, /^\*\*dev-rover doctor\*\*/)
    assert.match(report, /[✓⚠] skills +/)
    assert.doesNotMatch(report, /missing: [^\n]*test-driven-development/, "a skill of the project")
  })

  it("runs a planned work item: confirmation, worker sessions, merge gate, push, done", async () => {
    const { id } = await tracker.create({ title: "Say hello", description: WORK_ITEM })
    await tracker.transition(id, "ready")
    await tracker.comment(id, "Planned", "**[dev-rover] Planned**")
    script = (request) => commandReport(request) ?? { text: REPORT }
    const sessionID = await mainSession()

    await host.session.command({ sessionID, name: "dev-rover", text: `run ${id}` })

    assert.match(await chatReply(sessionID, `/dev-rover run ${id}`), /run request .* is being handled in the background/)
    await until("the run to finish", async () => ((await tracker.fetch(id)).status === "done" ? true : undefined))
    assert.deepEqual((await tracker.markers(id)).map((m) => m.marker), ["Planned", "Started", "Review report", "Merge ready", "Merged", "Closed"])
    assert.ok(answered.includes("dev-rover.run") && answered.includes("dev-rover.merge"))
    const workers = new Set(llm.requests.map((r) => r.headers["x-session-id"]).filter((s) => s !== sessionID))
    assert.ok(workers.size >= 2, "a dev session and a coordinator session")
    assert.ok(llm.requests.some((r) => r.headers["x-session-id"] !== sessionID && JSON.stringify(r.body.messages).includes("RED-GREEN-MARKER")), "the dev worker has its skill in context")
    const texts = await until("the done message", async () => {
      const all = await messages(sessionID)
      return all.some((t) => t.includes(`${id} is done`)) ? all : undefined
    })
    assert.ok(texts.some((t) => t.includes("approval needed: run")))
    const mainRequests = llm.requests.filter((r) => r.headers["x-session-id"] === sessionID)
    assert.equal(mainRequests.length, 1, "progress does not wake the main model after the chat acknowledgment")
    assert.equal(mainRequests[0]!.body.tools?.length ?? 0, 0)
    assert.equal(git(fx.origin, "branch", "--list", "dev-rover/*"), "")
    assert.equal((await host.session.get({ sessionID })).title, `dev-rover · ${id} · done`)
  })

  it("shows the task title and effective flag values in chat before launch approval", async () => {
    const directory = mkdtempSync(path.join(root, "run-preview-"))
    mkdirSync(path.join(directory, ".dev-rover"))
    writeFileSync(path.join(directory, ".dev-rover", "release.txt"), "fake-release-credential")
    writeFileSync(path.join(directory, ".dev-rover", "config.jsonc"), JSON.stringify({
      tracker: { adapter: "local-md", options: { dir: "tasks" } },
      policy: { max_dev_turns: 4, reviewers: [] },
      release: { params: { kind: "snapshot", token: "fake-inline-token", custom: "{file:release.txt}" } },
    }))
    const localTracker = new LocalMdTracker({ dir: path.join(directory, "tasks"), prefix: "DR", templates })
    const { id } = await localTracker.create({ title: "Preview a greeting", description: WORK_ITEM })
    await localTracker.transition(id, "ready")
    const { id: sessionID } = await host.session.create({ title: "Run preview", location: { directory }, model: { providerID: "fake", id: "fast" } })
    script = commandReport

    await host.session.command({ sessionID, name: "dev-rover", text: `run ${id} --max-dev-turns=2 --release.bump=minor` })
    const permission = await until("the run approval", async () => (await host.permission.list({ sessionID }))[0], 15_000)
    try {
      assert.equal(permission.action, "dev-rover.run")
      assert.deepEqual(permission.resources, [id])
      const preview = (await pendingNotices(sessionID)).find((notice) => notice.payload.description?.includes("approval needed: run"))?.payload.description
      assert.ok(preview, "launch preview is already in chat when approval is requested")
      assert.ok(preview.includes(`**${id}** · Preview a greeting`), preview)
      assert.match(preview, /Effective run parameters/)
      assert.match(preview, /--max-dev-turns=2\s+flag --max-dev-turns/)
      assert.match(preview, /--review-gate=must-fix\s+default/)
      assert.match(preview, /--reviewers=none\s+\.dev-rover[/\\]config\.jsonc/)
      assert.match(preview, /--release\.kind=snapshot\s+\.dev-rover[/\\]config\.jsonc/)
      assert.match(preview, /--release\.bump=minor\s+flag --release\.bump/)
      assert.match(preview, /--release\.token=\[redacted\]/)
      assert.match(preview, /--release\.custom=\[redacted\]\s+\.dev-rover[/\\]config\.jsonc/)
      assert.doesNotMatch(`${preview}\n${JSON.stringify(permission.metadata)}`, /fake-(?:release-credential|inline-token)/)
      assert.equal((await localTracker.fetch(id)).status, "ready")
    } finally {
      await host.permission.reply({ sessionID, requestID: permission.id, decision: "reject" })
    }
  })

  it("acknowledges /dev-rover resume in chat before reporting progress in the background", async () => {
    const sessionID = await mainSession()
    script = commandReport

    await host.session.command({ sessionID, name: "dev-rover", text: "resume DR-404" })

    assert.match(await chatReply(sessionID, "/dev-rover resume DR-404"), /resume request .* is being handled in the background/)
  })

  it("captures a work item through the command and approval gate", async () => {
    const sessionID = await mainSession()
    script = commandReport
    await host.session.command({ sessionID, name: "dev-rover", text: "capture Export invoices as CSV" })
    const reply = await chatReply(sessionID, "/dev-rover capture Export invoices as CSV")
    const id = /DR-\d+/.exec(reply)?.[0]
    assert.ok(id, reply)
    const item = await tracker.fetch(id)
    assert.equal(item.title, "Export invoices as CSV")
    assert.equal(item.description.trim(), "Export invoices as CSV")
    assert.equal((await tracker.markers(id)).some((marker) => marker.marker === "Planned"), false)
    assert.ok(answered.includes("dev-rover.capture"))
  })

  it("starts /dev-rover explore as a conversation in chat", async () => {
    const sessionID = await mainSession()
    const question = "Who should receive the greeting?"
    script = () => ({ text: question })

    await host.session.command({ sessionID, name: "dev-rover", text: "explore new A greeting" })
    await host.session.wait({ sessionID })

    const user = (await history(sessionID)).find((message) => message.type === "user")
    assert.match(user?.text ?? "", /^\/dev-rover explore:/)
    assert.equal(await chatReply(sessionID, user!.text!), question)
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
    await host.session.wait({ sessionID })
    const user = (await history(sessionID)).find((message) => message.type === "user")
    assert.match(user?.text ?? "", /^\/dev-rover plan /)
    assert.equal(await chatReply(sessionID, user!.text!), "Planned.")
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
    script = (request) => commandReport(request) ?? { text: REPORT }
    const sessionID = await mainSession()

    await host.session.command({ sessionID, name: "dev-rover", text: `run ${epic.id} --parallel-work-items=2` })

    assert.match(await chatReply(sessionID, `/dev-rover run ${epic.id} --parallel-work-items=2`), /run request .* is being handled in the background/)
    await until("the container to finish", async () => ((await host.session.get({ sessionID })).title === `dev-rover · ${epic.id} · done` ? true : undefined))
    for (const id of ids) assert.equal((await tracker.fetch(id)).status, "done")
    const texts = await messages(sessionID)
    assert.ok(texts.some((t) => t.includes(`2 of 2 work items done`)), texts.join("\n"))
    const preview = texts.find((t) => t.includes("up to 2 at a time"))
    assert.ok(preview, texts.join("\n"))
    assert.ok(preview.includes(`**${epic.id}** · Greetings`), preview)
    assert.match(preview, /--parallel-work-items=2\s+flag --parallel-work-items/)
    assert.match(preview, /--max-dev-turns=3\s+default/)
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

    script = commandReport
    await host.session.command({ sessionID, name: "dev-rover", text: "doctor" })
    const report = await chatReply(sessionID, "/dev-rover doctor")
    assert.match(report, /✓ tracker +fake-issues → mcp \(preset .*\) · MCP server fake-tracker: 4 tools found/)
  })
})
