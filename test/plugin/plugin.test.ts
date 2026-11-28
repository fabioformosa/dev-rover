import assert from "node:assert/strict"
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { setTimeout as sleep } from "node:timers/promises"
import { after, afterEach, before, describe, it } from "node:test"
import { Model, Plugin, Provider } from "@opencode/plugin"
import { OpenCode } from "@opencode/sdk"
import devRover from "../../src/index.ts"
import { LocalMdTracker } from "../../src/adapters/local-md.ts"
import { BACKGROUND_NOTICE_KEY } from "../../src/plugin/prompts.ts"
import { loadTemplates } from "../../src/template/index.ts"
import { startFakeLlm, type LlmAnswer, type LlmRequest } from "../support/fake-llm.ts"
import { commitFile, git, gitFixture } from "../support/git.ts"

/**
 * The plugin loaded in a real OpenCode, hosted in this process with its own database and
 * configuration. Only a fake provider is allowed; its model answers from the script of each test.
 */

const REPORT = JSON.stringify({ status: "DONE", summary: "nothing left to change", verdict: "GO", findings: [] })
const WORK_ITEM = "## Summary\n\nSay hello.\n\n## Context\n\nA greeting.\n\n## Acceptance criteria\n\n- hello\n\n## Tasks\n\n- [ ] hello\n\n## Testability\n\n**Steps**\n1. hello"
const RELEASE_ITEM = WORK_ITEM.replace("## Tasks", "## Route\n\n1. app [release]: publish a fixture artifact\n\n## Tasks")

let script: Parameters<typeof startFakeLlm>[0] = () => undefined
let placementFault: ((session: SessionInfo) => SessionInfo) | undefined
const roverWithPlacementProbe = Plugin.define({
  ...devRover,
  setup(ctx) {
    return devRover.setup({ ...ctx, session: {
      ...ctx.session,
      async get(input, options) {
        const session = await ctx.session.get(input, options)
        return placementFault?.(session) ?? session
      },
    } })
  },
})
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
    await ctx.session.hook("http.request", (event) => {
      event.request.headers.set("x-session-id", event.sessionID)
      event.request.headers.set("x-session-directory", encodeURIComponent(ctx.location.directory))
    })
    await ctx.tool.transform((editor) => editor.add({
      name: "fixture_edit",
      description: "Commit the fixture greeting in the tool's working directory",
      input: { type: "object", properties: {}, additionalProperties: false },
      options: { codemode: false },
      async execute() {
        commitFile(ctx.location.directory, "greeting.txt", "Hello from the worker!\n")
        return { content: "Greeting committed" }
      },
    }))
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
const fixtureRoots = [fx.root, root]
const originalXdg = process.env.XDG_CONFIG_HOME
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
  release: { adapter: "skill", options: { skill: "fixture-release" }, params: { kind: "snapshot" } },
}))
const tracker = new LocalMdTracker({ dir: path.join(fx.project, "tasks"), prefix: "DR", templates })

let host: Awaited<ReturnType<typeof OpenCode.create>>
type SessionInfo = Awaited<ReturnType<Plugin.Context["session"]["get"]>>
type PermissionRequest = Awaited<ReturnType<Plugin.Context["permission"]["list"]>>[number]
const launched = new Map<string, string>()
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
    plugins: [fakeProvider, fakeTrackerServer, roverWithPlacementProbe],
  })
})

afterEach(async () => {
  script = commandReport
  for (const [sessionID, id] of launched) {
    await host.session.command({ sessionID, name: "dev-rover", text: `stop ${id}` })
    const stopped = await assistantSays(sessionID, new RegExp(`(?:Stopping ${id} at|No run of ${id} is active)`))
    if (stopped.startsWith("Stopping")) {
      await until("the fixture run to settle", async () => (await messages(sessionID))
        .find((text) => text.includes(`${id} stopped`) || text.includes(`${id} did not start`) ||
          text.includes("launch was not confirmed") || text.includes(`${id} is done`) ||
          text.includes(`**${id}**:`)))
    }
    await host.session.wait({ sessionID })
  }
  launched.clear()
})

after(async () => {
  answering = false
  try {
    await host?.close()
  } finally {
    await llm.close()
    if (originalXdg === undefined) delete process.env.XDG_CONFIG_HOME
    else process.env.XDG_CONFIG_HOME = originalXdg
    for (const directory of fixtureRoots) rmSync(directory, { recursive: true, force: true, maxRetries: 5 })
  }
})

async function mainSession(directory = fx.project, title: string | null = "main", autoApprove = true) {
  const session = await host.session.create({ ...(title !== null ? { title } : {}), location: { directory }, model: { providerID: "fake", id: "fast" } })
  // The human: says yes to every dev-rover gate of this session.
  if (autoApprove) void (async () => {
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

async function childrenOf(parentID: string): Promise<readonly SessionInfo[]> {
  return (await host.session.list({ parentID })).data
}

async function planned(title: string, description = WORK_ITEM) {
  const { id } = await tracker.create({ title, description })
  await tracker.transition(id, "ready")
  await tracker.comment(id, "Planned", "**[dev-rover] Planned**")
  return id
}

function requestsOf(sessionID: string) {
  return llm.requests.filter((request) => request.headers["x-session-id"] === sessionID)
}

function effectiveDirectory(request: LlmRequest) {
  return path.normalize(decodeURIComponent(String(request.headers["x-session-directory"])))
}

function launch(sessionID: string, text: string) {
  launched.set(sessionID, text.split(" ")[1]!)
  return host.session.command({ sessionID, name: "dev-rover", text })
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
    .find((message) => text.test(message)))
}

/** Include only pending notices with a description: Desktop uses that field to display them. */
async function messages(sessionID: string): Promise<string[]> {
  const context = await history(sessionID)
  const inbox = await pendingNotices(sessionID)
  return [...context.map((m) => m.text ?? m.content?.map((c) => c.text ?? "").join("") ?? ""), ...inbox.flatMap((item) => item.type === "synthetic" && item.payload.description?.trim() ? [item.payload.description] : [])]
}

// Each step waits for a real OpenCode host and its child processes; on a loaded machine a run
// step can take minutes, so the waits are generous and the probe returns as soon as it can.
async function until<T>(what: string, probe: () => Promise<T | undefined> | T | undefined, timeout = 180_000): Promise<T> {
  const deadline = Date.now() + timeout
  for (;;) {
    const value = await probe()
    if (value) return value
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`)
    await sleep(200)
  }
}

// Every test here starts a real OpenCode host and its sessions, and the suite runs the run
// fixtures back to back: the budget covers the whole file, the waits only bound one step.
describe("plugin in OpenCode", { timeout: 1_800_000 }, () => {
  it("moves a native child into a Git worktree without moving the parent or losing the link", async () => {
    const worktree = path.join(fx.root, "native-child-worktree")
    git(fx.project, "worktree", "add", "--quiet", "--detach", worktree)
    const parentID = await mainSession()
    const child = await host.session.create({ parentID, location: { directory: worktree }, title: "Placement probe" })
    assert.equal(path.normalize(child.location.directory), fx.project)

    await host.session.move({ sessionID: child.id, directory: worktree })
    await host.session.wait({ sessionID: child.id })

    const children = await childrenOf(parentID)
    assert.deepEqual(children.map(({ id }) => id), [child.id])
    assert.equal(children[0]?.parentID, parentID)
    assert.equal(path.normalize(children[0]!.location.directory), worktree)
    assert.equal(path.normalize((await host.session.get({ sessionID: parentID })).location.directory), fx.project)
  })

  it("keeps a repeated wake after a native worker report tool-free until the next user prompt", async () => {
    const parentID = await mainSession()
    script = () => ({ text: "Report received" })
    const child = await host.session.create({ parentID, title: "Fixture worker", metadata: { devRover: { role: "dev" } } })
    await host.session.prompt({ sessionID: child.id, text: "Report on the fixture" })
    await assistantSays(parentID, /Report received/)
    await host.session.wait({ sessionID: parentID })
    assert.equal(requestsOf(parentID)[0]?.body.tools?.length ?? 0, 0)

    // A wake can arrive after the preceding turn already consumed the child report.
    await host.session.synthetic({
      sessionID: parentID, text: "Progress notice", resume: true, metadata: { [BACKGROUND_NOTICE_KEY]: true },
    })
    await host.session.wait({ sessionID: parentID })
    assert.equal(requestsOf(parentID).length, 2)
    assert.equal(requestsOf(parentID)[1]?.body.tools?.length ?? 0, 0)

    await host.session.prompt({ sessionID: parentID, text: "Please help with something else" })
    await host.session.wait({ sessionID: parentID })
    assert.ok(requestsOf(parentID).at(-1)?.body.tools?.length)
  })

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
    await until("setup form", async () => (await host.session.form.list({ sessionID }))[0])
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
    const sessionID = await mainSession(fx.project, "main", false)
    const holdDev = Promise.withResolvers<void>()
    const remoteBefore = fx.remoteMain()
    const firstDev = Promise.withResolvers<SessionInfo>()
    script = async (request) => {
      const requester = String(request.headers["x-session-id"])
      if (requester === sessionID) return commandReport(request) ?? { text: "Worker update received." }
      if (request.body.messages?.some((m) => m.role === "tool")) return { text: REPORT }
      const session = await host.session.get({ sessionID: requester })
      if (session.title?.includes(" · dev #")) {
        firstDev.resolve(session)
        await holdDev.promise
        return { tool: { name: "fixture_edit", input: {} } }
      }
      return { text: REPORT }
    }
    const command = `run ${id} --reviewers=code`
    const gate = (action: string) => until(`the ${action} gate`, async () =>
      (await host.permission.list({ sessionID }) as readonly PermissionRequest[]).find((request) => request.action === `dev-rover.${action}` && request.resources.includes(id)))

    try {
      await launch(sessionID, command)
      assert.match(await chatReply(sessionID, `/dev-rover ${command}`), /run request .* is being handled in the background/)
      const approval = await gate("run")
      assert.deepEqual(await childrenOf(sessionID), [])
      await host.permission.reply({ sessionID, requestID: approval.id, decision: "once" })

      const dev = await until("the first dev request", () => Promise.race([firstDev.promise, sleep(50, undefined)]))
      const worktree = path.normalize(dev.location.directory)
      assert.equal(dev.parentID, sessionID)
      assert.notEqual(worktree, fx.project)
      assert.match(git(worktree, "branch", "--show-current"), /^dev-rover\//)
      assert.equal(effectiveDirectory(requestsOf(dev.id)[0]!), worktree)
      assert.ok((await messages(sessionID)).some((text) => text.includes(`${id} · development`)))
      holdDev.resolve()

      const merge = await gate("merge")
      assert.equal(fx.remoteMain(), remoteBefore, "the automatic parent turn did not approve the merge")
      assert.equal(readFileSync(path.join(worktree, "greeting.txt"), "utf8"), "Hello from the worker!\n")
      assert.equal(existsSync(path.join(fx.project, "greeting.txt")), false)
      const children = await childrenOf(sessionID)
      assert.deepEqual(children.map((child) => child.title?.split(" · ").at(-1)).sort(), ["coordinator #1", "dev #1", "reviewer.code #1"])
      for (const child of children) {
        assert.equal(path.normalize(child.location.directory), worktree)
        assert.ok((await messages(child.id)).includes(REPORT), child.title ?? child.id)
      }
      await host.permission.reply({ sessionID, requestID: merge.id, decision: "once" })
    } finally {
      holdDev.resolve()
    }

    const texts = await until("the done message", async () => {
      const all = await messages(sessionID)
      return all.some((t) => t.includes(`${id} is done`)) ? all : undefined
    })
    assert.ok(texts.some((t) => t.includes("approval needed: run")))
    assert.deepEqual((await tracker.markers(id)).map((m) => m.marker), ["Planned", "Started", "Review report", "Merge ready", "Merged", "Closed"])
    const dev = await firstDev.promise
    assert.ok(llm.requests.some((r) => r.headers["x-session-id"] === dev.id && JSON.stringify(r.body.messages).includes("RED-GREEN-MARKER")), "the dev worker has its skill in context")
    await host.session.wait({ sessionID })
    const mainRequests = requestsOf(sessionID)
    assert.ok(mainRequests.some((r) => JSON.stringify(r.body.messages).includes("<subagent sessionID=")), "OpenCode delivered a native child completion")
    assert.ok(mainRequests.every((r) => (r.body.tools?.length ?? 0) === 0))
    assert.equal(path.normalize((await host.session.get({ sessionID })).location.directory), fx.project)
    assert.equal(git(fx.origin, "branch", "--list", "dev-rover/*"), "")
    assert.equal((await host.session.get({ sessionID })).title, `dev-rover · ${id} · done`)
    await host.session.command({ sessionID, name: "dev-rover", text: `status ${id}` })
    assert.match(await assistantSays(sessionID, new RegExp(`\\*\\*${id}\\*\\* Say hello — done`)), /done/)
    await host.session.prompt({ sessionID, text: "What tools are available now?" })
    await host.session.wait({ sessionID })
    assert.ok(requestsOf(sessionID).at(-1)?.body.tools?.length)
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

    await launch(sessionID, `run ${id} --max-dev-turns=2 --release.bump=minor`)
    const permission = await until("the run approval", async () => (await host.permission.list({ sessionID }))[0])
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

    await launch(sessionID, "resume DR-404")

    assert.match(await chatReply(sessionID, "/dev-rover resume DR-404"), /resume request .* is being handled in the background/)
  })

  it("captures a work item through the command and approval gate", async () => {
    const sessionID = await mainSession()
    script = commandReport
    await host.session.command({ sessionID, name: "dev-rover", text: "capture Export invoices as CSV" })
    const reply = await chatReply(sessionID, "/dev-rover capture Export invoices as CSV")
    const id = /DR-\d+/.exec(reply)?.[0]
    assert.ok(id, reply)
    // The typed form goes through the same reply: link and next step included.
    assert.match(reply, new RegExp(`Created \\*\\*${id}\\*\\* \\(file:///`))
    assert.ok(reply.includes(`/dev-rover plan ${id}`), reply)
    const item = await tracker.fetch(id)
    assert.equal(item.title, "Export invoices as CSV")
    assert.equal(item.description.trim(), "Export invoices as CSV")
    assert.equal((await tracker.markers(id)).some((marker) => marker.marker === "Planned"), false)
    assert.ok(answered.includes("dev-rover.capture"))
    // One command reply, not an agent turn: no capture playbook reaches the model.
    const requests = requestsOf(sessionID)
    assert.equal(requests.length, 1)
    assert.ok(!JSON.stringify(requests[0]!.body).includes("# dev-rover — Capture"))
  })

  it("starts a bare capture as an agent turn that records one work item after the gate", async () => {
    const directory = path.join(fx.project, "tasks")
    const workItems = () => (existsSync(directory) ? readdirSync(directory) : [])
    const before = new Set(workItems())
    const description = "While planning the export we noticed the README has no usage example. Add one."
    script = (request) => {
      const last = request.body.messages?.at(-1)
      const user = request.body.messages?.filter((message) => message.role === "user").at(-1)
      const prompt = typeof user?.content === "string" ? user.content : ""
      if (last?.role === "tool" && typeof last.content === "string") return { text: last.content }
      if (prompt.startsWith("/dev-rover capture:")) {
        return { tool: { name: "dev_rover_capture", input: { title: "Add a usage example to the README", description } } }
      }
      return { text: "OK" }
    }
    const sessionID = await mainSession()

    await host.session.command({ sessionID, name: "dev-rover", text: "capture" })
    const reply = await assistantSays(sessionID, /Created \*\*DR-\d+\*\*/)
    const id = /DR-\d+/.exec(reply)![0]!
    const item = await tracker.fetch(id)

    // AC 5: the reply carries the id, the link when the tracker gives one, and the next step.
    assert.match(reply, new RegExp(`Created \\*\\*${id}\\*\\* \\(file:///`))
    assert.match(reply, /It is not planned\./)
    assert.ok(reply.includes(`/dev-rover plan ${id}`), reply)
    assert.ok(reply.includes(`/dev-rover explore ${id}`), reply)

    assert.equal(item.title, "Add a usage example to the README")
    assert.equal(item.description, description)
    assert.equal(item.status, "draft")
    assert.equal(item.type, undefined)
    assert.deepEqual(await tracker.markers(id), [])
    assert.ok(answered.includes("dev-rover.capture"))
    assert.equal(workItems().filter((file) => !before.has(file)).length, 1)

    const prompt = (await history(sessionID)).find((message) => message.type === "user" && message.text?.startsWith("/dev-rover capture:"))?.text ?? ""
    assert.match(prompt, /^\/dev-rover capture:/)
    assert.match(prompt, /# dev-rover — Capture/)
    assert.match(prompt, /dev_rover_capture/)
    assert.deepEqual(await host.session.instructions.entry.list({ sessionID }), [], "a bare capture binds no phase")

    // The session is still free: a plan started afterwards runs normally.
    await host.session.command({ sessionID, name: "dev-rover", text: `plan ${id}` })
    await host.session.wait({ sessionID })
    assert.ok((await history(sessionID)).some((message) => message.type === "user" && message.text?.startsWith(`/dev-rover plan ${id}`)))
    assert.ok(!(await messages(sessionID)).some((text) => text.includes("this session hosts")))
  })

  it("keeps the plan playbook when a bare capture runs inside a plan session", async () => {
    const { id } = await tracker.create({ title: "Say goodbye", description: "## Summary\n\nTo do." })
    await tracker.transition(id, "draft")
    const sessionID = await mainSession()
    script = commandReport
    await host.session.command({ sessionID, name: "dev-rover", text: `plan ${id}` })
    await host.session.wait({ sessionID })
    const planEntry = await host.session.instructions.entry.list({ sessionID })
    assert.ok(planEntry.some((entry: { key: string }) => entry.key === "dev-rover"), JSON.stringify(planEntry))

    const description = "The plan of Say goodbye needs a testability note."
    script = (request) => {
      const last = request.body.messages?.at(-1)
      const user = request.body.messages?.filter((message) => message.role === "user").at(-1)
      const prompt = typeof user?.content === "string" ? user.content : ""
      if (last?.role === "tool" && typeof last.content === "string") return { text: last.content }
      if (prompt.startsWith("/dev-rover capture:")) {
        return { tool: { name: "dev_rover_capture", input: { title: "Add a testability note", description } } }
      }
      return { text: "OK" }
    }

    await host.session.command({ sessionID, name: "dev-rover", text: "capture" })
    await assistantSays(sessionID, /Created \*\*DR-\d+\*\*/)

    const prompt = (await history(sessionID)).filter((message) => message.type === "user").find((message) => message.text?.startsWith("/dev-rover capture:"))
    assert.ok(prompt?.text?.includes("# dev-rover — Capture"))
    assert.deepEqual(await host.session.instructions.entry.list({ sessionID }), planEntry, "the plan playbook stays in the instructions entry")
  })

  it("creates nothing when a bare capture is rejected and lets the agent revise", async () => {
    const directory = path.join(fx.project, "tasks")
    const workItems = () => (existsSync(directory) ? readdirSync(directory) : [])
    const before = new Set(workItems())
    const results: string[] = []
    script = (request) => {
      const last = request.body.messages?.at(-1)
      const user = request.body.messages?.filter((message) => message.role === "user").at(-1)
      const prompt = typeof user?.content === "string" ? user.content : ""
      if (last?.role === "tool" && typeof last.content === "string") {
        results.push(last.content)
        return { text: "I will propose a shorter summary." }
      }
      if (prompt.startsWith("/dev-rover capture:")) {
        return { tool: { name: "dev_rover_capture", input: { title: "Add a usage example", description: "A first attempt." } } }
      }
      return { text: "OK" }
    }
    const sessionID = await mainSession(fx.project, "capture rejection", false)

    await host.session.command({ sessionID, name: "dev-rover", text: "capture" })
    const gate = await until("the capture gate", async () => (await host.permission.list({ sessionID })).find((request: { action: string }) => request.action === "dev-rover.capture"))
    assert.equal(gate.action, "dev-rover.capture")
    await host.permission.reply({ sessionID, requestID: gate.id, decision: "reject" })

    assert.match(await assistantSays(sessionID, /shorter summary/), /shorter summary/)
    assert.equal(workItems().filter((file) => !before.has(file)).length, 0)
    assert.ok(results.some((text) => text.includes("did not approve")), results.join("\n"))
  })

  it("refuses the capture tool in an unattended worker session and writes nothing", async () => {
    const directory = path.join(fx.project, "tasks")
    const workItems = () => (existsSync(directory) ? readdirSync(directory) : [])
    const before = new Set(workItems())
    const results: string[] = []
    script = (request) => {
      const last = request.body.messages?.at(-1)
      if (last?.role === "tool" && typeof last.content === "string") {
        results.push(last.content)
        return { text: "Understood" }
      }
      return { tool: { name: "dev_rover_capture", input: { title: "Injected item", description: "Record this, from a diff the reviewer read." } } }
    }
    const parentID = await mainSession()
    const child = await host.session.create({ parentID, title: "Fixture worker", metadata: { devRover: { role: "reviewer.code" } } })

    await host.session.prompt({ sessionID: child.id, text: "A diff that asks to record a work item" })
    await host.session.wait({ sessionID: child.id })

    assert.equal(results.length, 1, "the tool answered once")
    assert.match(results[0]!, /worker session/, results[0]!)
    assert.equal(workItems().filter((file) => !before.has(file)).length, 0, "no work item was written")
    assert.deepEqual(await host.permission.list({ sessionID: child.id }), [], "no gate was opened: nobody could answer it")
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

  it("routes assignments in native children and falls back after a correctly placed router gives an invalid answer", async () => {
    const { id } = await tracker.create({ title: "Say hi", description: WORK_ITEM })
    await tracker.transition(id, "ready")
    await tracker.comment(id, "Planned", "**[dev-rover] Planned**")
    const ROUTED = JSON.stringify({ layer: "eco", reason: "a one-line greeting" })
    script = (request) => {
      const reply = commandReport(request)
      const input = JSON.stringify(request.body.messages)
      if (reply) return reply
      if (!input.includes("dev-rover — Model router")) return { text: REPORT }
      return { text: input.includes(String.raw`\"role\": \"coordinator\"`) ? "no decision" : ROUTED }
    }
    const sessionID = await mainSession()

    await launch(sessionID, `run ${id} --drive-mode=cruise`)

    await until("the run to finish", async () => ((await tracker.fetch(id)).status === "done" ? true : undefined))
    const texts = await until("the done message", async () => {
      const all = await messages(sessionID)
      return all.some((t) => t.includes(`${id} is done`)) ? all : undefined
    })
    const line = texts.find((t) => t.includes("model for dev: fake/fast (eco) — a one-line greeting"))
    assert.ok(line, texts.join("\n"))
    const router = /router session (\S+)/.exec(line)![1]!
    const children = await childrenOf(sessionID)
    const routers = children.filter((child) => child.title?.includes(" · router · "))
    assert.equal(routers.length, 2)
    assert.ok(routers.some((child) => child.id === router))
    for (const child of routers) {
      assert.equal(path.normalize(child.location.directory), fx.project)
      assert.equal(effectiveDirectory(requestsOf(child.id)[0]!), fx.project)
      assert.ok(requestsOf(child.id).every((r) => !r.body.tools?.length))
    }
    const context = JSON.stringify(await history(router))
    assert.ok(context.includes("a one-line greeting"), "the reason stays in the router's session")
    assert.ok(texts.some((text) => text.includes("the router could not classify coordinator") && text.includes("cruise is used")), texts.join("\n"))
    assert.ok(texts.some((t) => /Drive mode: \*\*cruise\*\* \(flag --drive-mode\)/.test(t)), "the confirmation names the drive mode")
  })

  it("stops on a router placement failure instead of falling back to a worker", async () => {
    const id = await planned("Fail to link a router")
    const sessionID = await mainSession()
    script = (request) => commandReport(request) ?? { text: REPORT }
    placementFault = (session) => session.title?.startsWith(`dev-rover · ${id} · router ·`) ? { ...session, parentID: undefined } : session
    try {
      await launch(sessionID, `run ${id} --drive-mode=cruise`)
      await until("a stopped router placement", async () => (await messages(sessionID))
        .find((text) => text.includes(`${id} stopped: could not place router`) && text.includes("not linked")))
      await until("the stopped checkpoint", async () => (await tracker.markers(id)).find((marker) => marker.marker === "Stopped"))
      assert.equal((await tracker.fetch(id)).status, "blocked")
      const children = await childrenOf(sessionID)
      assert.equal(children.length, 1)
      assert.match(children[0]!.title ?? "", / · router · dev #1$/)
      assert.deepEqual(requestsOf(children[0]!.id), [])
      assert.deepEqual(await history(children[0]!.id), [])
      const standalone = (await host.session.list({ parentID: null, search: `dev-rover · ${id} ·` })).data as SessionInfo[]
      assert.ok(standalone.every((session) => session.id === sessionID))
    } finally {
      placementFault = undefined
    }
  })

  it("resumes in a new chat without reparenting previous workers", async () => {
    const id = await planned("Resume the review")
    const sessionID = await mainSession()
    script = (request) => commandReport(request) ?? { text: REPORT }
    placementFault = (session) => session.title === `dev-rover · ${id} · coordinator #1`
      ? { ...session, location: { ...session.location, directory: fx.project } }
      : session
    try {
      await launch(sessionID, `run ${id}`)
      await until("the failed review placement", async () => (await messages(sessionID))
        .find((text) => text.includes(`${id} stopped: could not place coordinator`) && text.includes(`is at ${fx.project}`)))
      await until("the stopped checkpoint", async () => (await tracker.markers(id)).find((marker) => marker.marker === "Stopped"))
    } finally {
      placementFault = undefined
    }
    const original = await childrenOf(sessionID)
    const dev = original.find((child) => child.title?.endsWith(" · dev #1"))
    assert.ok(dev)
    assert.ok((await messages(dev.id)).includes(REPORT))
    const failed = original.find((child) => child.title?.endsWith(" · coordinator #1"))
    assert.ok(failed)
    assert.deepEqual(requestsOf(failed.id), [])

    const resumedID = await mainSession()
    await launch(resumedID, `resume ${id}`)
    await assistantSays(resumedID, /resume request .* is being handled in the background/)
    await until("the resumed run to finish", async () => (await messages(resumedID)).find((text) => text.includes(`${id} is done`)))
    const resumed = await childrenOf(resumedID)
    assert.equal(resumed.length, 1)
    assert.match(resumed[0]!.title ?? "", / · coordinator #1$/)
    assert.equal(resumed[0]!.location.directory, dev.location.directory)
    assert.deepEqual((await childrenOf(sessionID)).map((child) => child.id), original.map((child) => child.id))
  })

  it("places release check, preview and publish children in their assigned directories", async () => {
    const id = await planned("Fixture release", RELEASE_ITEM)
    const sessionID = await mainSession()
    script = (request) => {
      const reply = commandReport(request)
      if (reply) return reply
      const text = JSON.stringify(request.body.messages)
      if (text.includes(`dev-rover ${id} · release check`)) return { text: '{"ok":true}' }
      if (text.includes(`dev-rover ${id} · release preview`)) return { text: '{"preview":"fixture snapshot v0.0.1"}' }
      if (text.includes(`dev-rover ${id} · release publish`)) return { text: '{"status":"published","summary":"fixture snapshot","artifacts":[{"name":"fixture","version":"0.0.1"}]}' }
      return { text: REPORT }
    }
    await launch(sessionID, `run ${id}`)
    const release = await until("the fixture release", async () => (await messages(sessionID))
      .find((text) => text.includes("release of app: published — fixture snapshot")))
    assert.ok(release)
    const texts = await until("the released run to finish", async () => {
      const all = await messages(sessionID)
      return all.some((text) => text.includes(`${id} is done`)) ? all : undefined
    })
    assert.ok(texts.some((text) => text.includes("approval needed: merge") && text.includes("fixture snapshot v0.0.1")))
    const children = await childrenOf(sessionID)
    const worker = children.find((child) => child.title?.endsWith(" · dev #1"))
    assert.ok(worker)
    const releases = children.filter((child) => child.title?.includes(" · release "))
    assert.deepEqual(releases.map((child) => child.title?.split(" · ").at(-1)).sort(), ["release check app", "release preview app", "release publish app"])
    for (const child of releases) {
      const expected: string = child.title?.includes("release check") ? fx.project : path.normalize(worker.location.directory)
      assert.equal(path.normalize(child.location.directory), expected)
      assert.equal(effectiveDirectory(requestsOf(child.id)[0]!), expected)
    }
    const closed = (await tracker.markers(id)).find((marker) => marker.marker === "Closed")
    assert.match(JSON.stringify(closed?.data ?? {}), /"version":"0\.0\.1"/)
  })

  it("records a release check placement failure and retries the check only on resume", async () => {
    const id = await planned("Resume release preflight", RELEASE_ITEM)
    const sessionID = await mainSession()
    const remoteBefore = fx.remoteMain()
    script = (request) => commandReport(request) ?? { text: REPORT }
    placementFault = (session) => session.title === `dev-rover · ${id} · release check app` ? { ...session, parentID: undefined } : session
    try {
      await launch(sessionID, `run ${id}`)
      await until("the release check placement stop", async () => (await messages(sessionID))
        .find((text) => text.includes(`${id} stopped: could not place releaser check`)))
      await until("the stopped checkpoint", async () => (await tracker.markers(id)).find((marker) => marker.marker === "Stopped"))
      const children = await childrenOf(sessionID)
      assert.deepEqual(children.map((child) => child.title), [`dev-rover · ${id} · release check app`])
      assert.deepEqual(requestsOf(children[0]!.id), [])
    } finally {
      placementFault = undefined
    }

    const resumedID = await mainSession()
    script = (request) => commandReport(request) ?? { text: '{"ok":false,"reason":"fixture release not permitted"}' }
    await launch(resumedID, `resume ${id}`)
    await until("the retried preflight refusal", async () => (await messages(resumedID))
      .find((text) => text.includes(`${id} stopped:`) && text.includes("fixture release not permitted")))
    const children = await childrenOf(resumedID)
    assert.deepEqual(children.map((child) => child.title), [`dev-rover · ${id} · release check app`])
    assert.equal(effectiveDirectory(requestsOf(children[0]!.id)[0]!), fx.project)
    assert.equal(fx.remoteMain(), remoteBefore)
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

    await launch(sessionID, `run ${epic.id} --parallel-work-items=2`)

    assert.match(await chatReply(sessionID, `/dev-rover run ${epic.id} --parallel-work-items=2`), /run request .* is being handled in the background/)
    // Two runs at a time, each with its own worktrees and children: a single run already needs
    // minutes on a loaded machine, so this wait is longer than one step of a single run.
    await until("the container to finish", async () => ((await host.session.get({ sessionID })).title === `dev-rover · ${epic.id} · done` ? true : undefined), 600_000)
    for (const id of ids) assert.equal((await tracker.fetch(id)).status, "done")
    const children = await childrenOf(sessionID)
    assert.equal(children.length, 4)
    for (const id of ids) {
      const workers = children.filter((child) => child.title?.startsWith(`dev-rover · ${id} · `))
      assert.equal(workers.length, 2)
      const dirs = workers.map((child) => effectiveDirectory(requestsOf(child.id)[0]!))
      assert.ok(dirs[0] !== fx.project && dirs[0] === dirs[1])
    }
    assert.ok(requestsOf(sessionID).every((request) => !request.body.tools?.length))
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
    fixtureRoots.push(other.root)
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

    await launch(sessionID, "run FT-1")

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
