import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { mkdirSync, rmSync, writeFileSync } from "node:fs"
import path from "node:path"
import { setTimeout as sleep } from "node:timers/promises"
import { after, afterEach, before } from "node:test"
import { Model, Plugin, Provider } from "@opencode/plugin"
import { OpenCode } from "@opencode/sdk"
import devRover from "../../src/index.ts"
import { LocalMdTracker } from "../../src/adapters/local-md.ts"
import type { Brief } from "../../src/engine/types.ts"
import { loadTemplates } from "../../src/template/index.ts"
import { startFakeLlm, type LlmAnswer, type LlmRequest } from "./fake-llm.ts"
import { hostConfig } from "./host-config.ts"
import { commitFile, gitFixture } from "./git.ts"
import { tempDir } from "./temp.ts"

/**
 * The plugin loaded in a real OpenCode, hosted in this process with its own database and
 * configuration. Only a fake provider is allowed; its model answers from the script of each test.
 *
 * Every plugin test file imports this module: each file runs in its own process, so each gets its
 * own host, module state and fixtures, exactly as one file did before the split.
 */

export const REPORT = JSON.stringify({ status: "DONE", summary: "nothing left to change", verdict: "GO", findings: [] })
export const WORK_ITEM = "## Summary\n\nSay hello.\n\n## Context\n\nA greeting.\n\n## Acceptance criteria\n\n- hello\n\n## Tasks\n\n- [ ] hello\n\n## Testability\n\n**Steps**\n1. hello"
export const RELEASE_ITEM = WORK_ITEM.replace("## Tasks", "## Route\n\n1. app [release]: publish a fixture artifact\n\n## Tasks")
/**
 * How long a test waits for one thing to happen. `npm test` runs the test files in parallel, so a step
 * that takes seconds alone can take tens; and a run's card log reaches the session only when the
 * dev_rover_run call ends, so a wait on a run lasts the whole run. A git worktree plus a child session
 * takes 30-100 s here by itself, and on a host loaded by an IDE the same step has taken six times as
 * long: wait for it instead of failing.
 */
export const WAIT_TIMEOUT = 600_000

export type SessionInfo = Awaited<ReturnType<Plugin.Context["session"]["get"]>>
export type PermissionRequest = Awaited<ReturnType<Plugin.Context["permission"]["list"]>>[number]
type Host = Awaited<ReturnType<typeof OpenCode.create>>
export type HostFormDetail = Awaited<ReturnType<Host["sessions"]["form"]["get"]>>

/**
 * One scripted native form answer: the poller answers a pending form of a tracked session with
 * `answers`, or cancels it when `cancel` is true. `inspect` sees the real form before answering.
 */
export interface FormScript {
  inspect?: (form: HostFormDetail) => void
  /** Answers keyed by field key; omitted answers leave optional fields empty. */
  answers?: Record<string, string>
  cancel?: boolean
}

/** The module state a test scripts and inspects; a module binding can be read from a test, not assigned. */
export const state: {
  script: Parameters<typeof startFakeLlm>[0]
  placementFault: ((session: SessionInfo) => SessionInfo) | undefined
  formScripts: FormScript[]
  pluginContext: Plugin.Context | undefined
  onSessionCall: ((call: { method: "create" | "synthetic"; input: Record<string, unknown> }) => void) | undefined
} = {
  script: commandReport,
  placementFault: undefined,
  formScripts: [],
  pluginContext: undefined,
  onSessionCall: undefined,
}

const roverWithPlacementProbe = Plugin.define({
  ...devRover,
  setup(ctx) {
    state.pluginContext = ctx
    return devRover.setup({ ...ctx, session: {
      ...ctx.session,
      async get(input, options) {
        const session = await ctx.session.get(input, options)
        return state.placementFault?.(session) ?? session
      },
      async create(input, options) {
        state.onSessionCall?.({ method: "create", input: input as Record<string, unknown> })
        return ctx.session.create(input, options)
      },
      async synthetic(input, options) {
        state.onSessionCall?.({ method: "synthetic", input: input as Record<string, unknown> })
        return ctx.session.synthetic(input, options)
      },
    } })
  },
})
export const llm = await startFakeLlm((request) => state.script(request))
export const templates = loadTemplates({ "*": "builtin:work-item", bug: "builtin:bug" }, { projectDir: ".", requireAcceptanceCriteria: true })

const fakeProvider = Plugin.define({
  id: "fake-provider",
  async setup(ctx) {
    const providerID = Provider.ID.make("fake")
    await ctx.provider.transform((editor) => editor.add({
      info: { ...Provider.Info.empty(providerID), name: "Fake", activation: "enabled", package: "@opencode/ai/providers/openai-compatible", settings: { baseURL: llm.url, apiKey: "fake" } } as never,
      models: ["fast", "alternate"].map((id) => ({
        ...Model.Info.default(providerID, Model.ID.make(id)), name: `Fake ${id}`, capabilities: { tools: true, input: ["text"], output: ["text"] },
      } as never)),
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
export const issues = new Map<string, { title: string; status: string; description: string; comments: string[]; assignee?: string; [key: string]: unknown }>()
/** How many issues the fake tracker created, as the tests read it. */
export let capturedIssues = 0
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
      tool("set_status", ({ key, status }) => { issues.get(key!)!.status = status! })
      tool("add_comment", ({ key, body }) => { issues.get(key!)!.comments.push(body!) })
      tool("list_comments", ({ key }) => ({ comments: issues.get(key!)!.comments }))
      tool("create_issue", ({ title, body, assignee, ...fields }) => {
        const key = `FT-${++capturedIssues}`
        issues.set(key, {
          title: title!, status: "Draft", description: body ?? "", comments: [],
          ...(assignee ? { assignee } : {}),
          ...Object.fromEntries(Object.entries(fields).filter(([, value]) => value !== "")),
        })
        return { key, status: "Draft", warnings: ["sprint not assigned"] }
      })
    })
  },
})

// A skill of the project and its configuration, committed and pushed in one fixture commit:
// dev-rover puts the skill in the context of the dev worker, in its worktree.
export const fx = gitFixture("app", {
  files: {
    ".opencode/skills/test-driven-development/SKILL.md": "---\nname: test-driven-development\ndescription: Red, green, refactor.\n---\n\nRED-GREEN-MARKER: write the failing test first.\n",
    ".dev-rover/config.jsonc": JSON.stringify({
      tracker: { adapter: "local-md", language: "it" },
      run: { reviewers: [] },
      release: { adapter: "skill", options: { skill: "fixture-release" }, params: { kind: "snapshot" } },
    }),
    ".dev-rover/repo.jsonc": JSON.stringify({ checks: [{ id: "node", run: "node --version" }], vcs: { main_branch: "main" } }),
  },
  message: "fixture skill and configuration",
  push: true,
})
export const root = tempDir("dev-rover-host-")
export const fixtureRoots = [fx.root, root]
const originalXdg = process.env.XDG_CONFIG_HOME
process.env.XDG_CONFIG_HOME = path.join(root, "xdg")
// The user's drive modes: eco by default, with one layer, so no router; cruise adds one, and a router.
mkdirSync(path.join(root, "xdg", "dev-rover"), { recursive: true })
writeFileSync(path.join(root, "xdg", "dev-rover", "config.jsonc"), JSON.stringify({ drive_mode: { eco: "fake/fast", cruise: "fake/fast" } }))
export const tracker = new LocalMdTracker({ dir: path.join(fx.project, "tasks"), prefix: "DR", templates })

export let host: Awaited<ReturnType<typeof OpenCode.create>>
export const launched = new Map<string, string>()
/** dev-rover permission requests answered, in order. */
export const answered: string[] = []
/** The sessions whose dev-rover gates are answered automatically: what `mainSession` registers. */
const autoApproved = new Set<string>()
/** The sessions whose native forms this process scripts: what `mainSession` and `trackForms` register. */
const formSessions = new Set<string>()
let answering = true
let poller: Promise<void> | undefined

/**
 * What the one permission poller of this process did, as a test reads it: `before` starts one loop
 * and `mainSession` starts none, so `started` stays 1 however many sessions a file opens, and the
 * file's `after` flips `stopped` once the loop has exited.
 */
export const permissionPoller = { started: 0, ticks: 0, stopped: false }

/**
 * The one permission poller of this process. It lists the pending gates of every auto-approved
 * session, answers the dev-rover ones, and lives in `before`/`after` instead of once per session:
 * a file used to leave one loop per `mainSession()` call hitting the host database.
 */
async function pollPermissions(): Promise<void> {
  permissionPoller.started++
  while (answering) {
    permissionPoller.ticks++
    const sessions = [...autoApproved]
    for (const sessionID of sessions) {
      const pending = await host.permission.list({ sessionID }).catch(() => [])
      for (const request of (Array.isArray(pending) ? pending : []) as Array<{ id: string; action: string }>) {
        if (!request.action.startsWith("dev-rover.")) continue
        answered.push(request.action)
        await host.permission.reply({ sessionID, requestID: request.id, decision: "once" }).catch(() => {})
      }
    }
    // Poll quickly while sessions need answers; idle ticks stay cheap and still advance the counter.
    await sleep(sessions.length > 0 ? 50 : 100)
  }
}

/**
 * Answers the pending native forms of tracked sessions from `state.formScripts`, through the real
 * host form API: list the pending forms, read each one with get, then reply or cancel.
 */
async function pollForms(): Promise<void> {
  while (answering) {
    const scripting = state.formScripts.length > 0
    if (scripting) {
      for (const sessionID of [...formSessions]) {
        if (state.formScripts.length === 0) break
        await answerFormsOf(sessionID)
      }
    }
    await sleep(scripting ? 10 : 50)
  }
}

async function answerFormsOf(sessionID: string): Promise<void> {
  const pending = await host.sessions.form.list({ sessionID }).catch(() => [])
  for (const form of pending) {
    if (state.formScripts.length === 0) return
    await answerForm(sessionID, form.id)
  }
}

async function answerForm(sessionID: string, formID: string): Promise<void> {
  const detail = await host.sessions.form.get({ sessionID, formID }).catch(() => undefined)
  if (!detail || detail.state.status !== "pending") return
  const script = state.formScripts.shift()!
  script.inspect?.(detail)
  if (script.cancel) {
    await host.sessions.form.cancel({ sessionID, formID }).catch(() => {})
    return
  }
  await host.sessions.form.reply({ sessionID, formID, answer: script.answers ?? {} }).catch(() => {})
}

before(async () => {
  mkdirSync(path.join(root, "config"), { recursive: true })
  host = await OpenCode.create({
    database: { path: ":memory:" },
    models: { fetch: false },
    config: {
      directory: path.join(root, "config"),
      content: JSON.stringify({
        snapshots: false,
        model: "fake/fast",
        worktree: { directory: "../worktrees" },
        permissions: hostConfig.permissions,
        policies: [{ action: "provider.use", resource: "*", effect: "deny" }, { action: "provider.use", resource: "fake", effect: "allow" }],
      }),
    },
    plugins: [fakeProvider, fakeTrackerServer, roverWithPlacementProbe],
  })
  answering = true
  poller = Promise.all([pollPermissions(), pollForms()]).then(() => undefined)
})

async function runSettled(sessionID: string, id: string): Promise<boolean> {
  const transcript = `${(await messages(sessionID)).join("\n")}\n${JSON.stringify(await history(sessionID))}`
  const escaped = id.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
  return new RegExp(
    `(?:${escaped} (?:is done|stopped|did not start)|(?:DONE|STOPPED|PAUSED|NOT STARTED|PARTLY DONE) - ${escaped}|launch was not confirmed)`,
  ).test(transcript)
}

afterEach(async () => {
  state.script = commandReport
  state.formScripts.length = 0
  for (const [sessionID, id] of launched) {
    if (await runSettled(sessionID, id)) {
      await host.session.wait({ sessionID }).catch(() => {})
      continue
    }
    await host.session.command({ sessionID, name: "dev-rover", text: `stop ${id}` })
    const stopped = await assistantSays(sessionID, new RegExp(`(?:Stopping ${id} at|No run of ${id} is active)`))
    if (stopped.startsWith("Stopping")) {
      await until("the fixture run to settle", async () => (await messages(sessionID))
        .find((text) => text.includes(`${id} stopped`) || text.includes(`${id} did not start`) ||
          text.includes("launch was not confirmed") || text.includes(`${id} is done`) ||
          text.includes(`**${id}**:`)), WAIT_TIMEOUT)
    }
    await host.session.wait({ sessionID })
  }
  launched.clear()
  autoApproved.clear()
  formSessions.clear()
})

after(async () => {
  answering = false
  try {
    await poller
    permissionPoller.stopped = true
  } finally {
    try {
      await host?.close()
    } finally {
      await llm.close()
      if (originalXdg === undefined) delete process.env.XDG_CONFIG_HOME
      else process.env.XDG_CONFIG_HOME = originalXdg
      for (const directory of fixtureRoots) rmSync(directory, { recursive: true, force: true, maxRetries: 5 })
    }
  }
})

export async function mainSession(directory = fx.project, title: string | null = "main", autoApprove = true) {
  const session = await host.session.create({ ...(title !== null ? { title } : {}), location: { directory }, model: { providerID: "fake", id: "fast" } })
  // The human: says yes to every dev-rover gate of this session. The poller in `before` does the asking.
  if (autoApprove) autoApproved.add(session.id)
  formSessions.add(session.id)
  return session.id
}

/** Starts scripting the native forms of a session created directly, outside `mainSession`. */
export function trackForms(sessionID: string): void {
  formSessions.add(sessionID)
}

export async function childrenOf(parentID: string): Promise<readonly SessionInfo[]> {
  return (await host.session.list({ parentID })).data
}

export async function planned(title: string, description = WORK_ITEM) {
  const { id } = await tracker.create({ title, description })
  await tracker.transition(id, "ready")
  await tracker.comment(id, "Planned", "**[dev-rover] Planned**")
  return id
}

/** A container whose work items are all ready to run, in the order given. */
export async function containerOf(title: string, children: string[]) {
  const epic = await tracker.create({ type: "epic", title, description: "## Summary\n\nGreetings." })
  const ids: string[] = []
  for (const childTitle of children) {
    const { id } = await tracker.create({ title: childTitle, description: WORK_ITEM.replace("Say hello.", `${childTitle}.`), parent: epic.id })
    await tracker.transition(id, "ready")
    await tracker.comment(id, "Planned", "**[dev-rover] Planned**")
    ids.push(id)
  }
  return { epic: epic.id, ids }
}

export function requestsOf(sessionID: string) {
  return llm.requests.filter((request) => request.headers["x-session-id"] === sessionID)
}

export function effectiveDirectory(request: LlmRequest) {
  return path.normalize(decodeURIComponent(String(request.headers["x-session-directory"])))
}

/** The brief a worker session was handed: the block `workerContext` appends to its playbook. */
export function briefOfRequest(request: LlmRequest): Brief {
  const text = (request.body.messages ?? [])
    .map((message) => typeof message.content === "string" ? message.content : JSON.stringify(message.content))
    .join("\n")
  const block = /## Brief\n\n```json\n([\s\S]*?)\n```/.exec(text)
  assert.ok(block, "the request carries the worker brief")
  return JSON.parse(block[1]!) as Brief
}

/** The plugin's storage key for a project, as `Project.key` hashes the directory. */
export function projectKeyOf(directory: string): string {
  return createHash("sha1").update(path.resolve(directory).toLowerCase()).digest("hex").slice(0, 12)
}

export function launch(sessionID: string, text: string) {
  launched.set(sessionID, text.split(" ")[1]!)
  return host.session.command({ sessionID, name: "dev-rover", text })
}

export function pendingNotices(sessionID: string): Promise<Array<{ type: string; payload: { description?: string; text?: string } }>> {
  return host.session.inbox.list({ sessionID })
}

export function history(sessionID: string): Promise<Array<{ type: string; text?: string; content?: Array<{ type: string; text?: string }> }>> {
  return host.session.context({ sessionID })
}

/** Stand in for the model: render the plugin's report verbatim, or start the run it asks for. */
export function commandReport(request: LlmRequest): LlmAnswer | undefined {
  for (const message of request.body.messages ?? []) {
    if (message.role !== "system" || typeof message.content !== "string") continue
    if (message.content.includes("This is a dev-rover run request.")) {
      const input = JSON.parse(message.content.slice(message.content.lastIndexOf("{"))) as { task: string }
      return { tool: { name: "dev_rover_run", input } }
    }
    if (!message.content.includes("This is a dev-rover command reply.")) continue
    const { report } = JSON.parse(message.content.split("\n").at(-1)!) as { report: string }
    return { text: report }
  }
}

export async function chatReply(sessionID: string, invocation: string) {
  await host.session.wait({ sessionID })
  const transcript = await history(sessionID)
  assert.equal(transcript.filter((message) => message.type === "user" && message.text === invocation).length, 1)
  const answer = transcript.findLast((message) => message.type === "assistant")?.content?.map((part) => part.text ?? "").join("")
  assert.ok(answer, `no assistant reply to ${invocation}`)
  return answer
}

export async function assistantSays(sessionID: string, text: RegExp) {
  try {
    return await until(String(text), async () => (await history(sessionID))
      .filter((message) => message.type === "assistant")
      .map((message) => message.content?.map((part) => part.text ?? "").join("") ?? "")
      .find((message) => text.test(message)), WAIT_TIMEOUT)
  } catch (error) {
    const seen = await messages(sessionID)
    throw new Error(`${(error as Error).message}\n\nlast messages:\n${seen.slice(-6).join("\n·\n").slice(-6000)}`)
  }
}

/** Include only pending notices with a description: Desktop uses that field to display them. The log of a run is in its tool result. */
export async function messages(sessionID: string): Promise<string[]> {
  const context = await history(sessionID)
  const inbox = await pendingNotices(sessionID)
  const logs = context.flatMap((m) => (m.content ?? []).flatMap((part) => {
    const log = (part as { state?: { metadata?: { devRover?: { log?: string[] } } } }).state?.metadata?.devRover?.log
    return Array.isArray(log) ? log : []
  }))
  return [...context.map((m) => m.text ?? m.content?.map((c) => c.text ?? "").join("") ?? ""), ...logs, ...inbox.flatMap((item) => item.type === "synthetic" && item.payload.description?.trim() ? [item.payload.description] : [])]
}

/** The session's own synthetic lines: the acknowledgements and the run's stage lines, in order. */
export async function noticeLines(sessionID: string): Promise<string[]> {
  return (await history(sessionID)).filter((message) => message.type === "synthetic").map((message) => message.text ?? "").filter(Boolean)
}

/** The session's synthetic lines are exactly these, and every one precedes its last assistant reply. */
export async function assertNotices(sessionID: string, expected: string[]): Promise<void> {
  const transcript = await history(sessionID)
  const lines = transcript.flatMap((message, index) => message.type === "synthetic" && message.text?.trim() ? [{ text: message.text, index }] : [])
  assert.deepEqual(lines.map((line) => line.text), expected)
  const reply = transcript.findLastIndex((message) => message.type === "assistant")
  assert.ok(reply !== -1 && lines.every((line) => line.index < reply), "every acknowledgement line precedes the reply")
}

/** The run card once it reaches the transcript or the run's tool result. */
export async function reportSays(sessionID: string, text: RegExp): Promise<string> {
  return until(String(text), async () => (await history(sessionID)).flatMap((message) => (message.content ?? []).flatMap((part) => {
    const content = (part as { state?: { content?: Array<{ text?: string }> } }).state?.content
    return Array.isArray(content) ? content.map((item) => item.text ?? "") : []
  })).find((output) => text.test(output)), WAIT_TIMEOUT)
}

export type ContextToolPart = {
  type?: string
  name?: string
  state?: { status?: string; content?: Array<{ type?: string; text?: string }>; error?: { message?: string } }
}

/** The parts a session recorded for one tool, as the context API returns them. */
export async function toolParts(sessionID: string, name: string): Promise<ContextToolPart[]> {
  const context = await host.session.context({ sessionID }) as unknown as ReadonlyArray<{ content?: ContextToolPart[] }>
  return context.flatMap((message) => message.content ?? []).filter((part) => part.type === "tool" && part.name === name)
}

/**
 * Poll with a short adaptive delay (10 ms, backing off to 50 ms): the probe is an in-process
 * database read, so early polls make short waits snappy while long ones stay cheap.
 * `WAIT_TIMEOUT` stays at 600 s, because a host loaded by an IDE still has to be tolerated.
 */
export async function until<T>(what: string, probe: () => Promise<T | undefined> | T | undefined, timeout = WAIT_TIMEOUT): Promise<T> {
  const deadline = Date.now() + timeout
  let delay = 10
  for (;;) {
    const value = await probe()
    if (value) return value
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`)
    await sleep(delay)
    delay = Math.min(50, Math.round(delay * 1.5))
  }
}
