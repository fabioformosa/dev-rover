import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import path from "node:path"
import { describe, it } from "node:test"
import { LocalMdTracker } from "../../src/adapters/local-md.ts"
import { toCheckpoint } from "../../src/engine/checkpoint.ts"
import type { ForgeConversation, ForgePull, PullRecord, RunState } from "../../src/engine/types.ts"
import { DevRover, type Context } from "../../src/plugin/runtime.ts"
import { COMMAND_REPORT_KEY, PR_ACTIONS_KEY } from "../../src/plugin/prompts.ts"
import type { KeyValue } from "../../src/plugin/store.ts"
import { loadTemplates } from "../../src/template/index.ts"
import { testConfig } from "../support/fakes.ts"
import { copyRepoTemplate, git } from "../support/git.ts"
import { tempDir } from "../support/temp.ts"

/**
 * `/dev-rover pr <n> address` and the Address / Redo the address step actions end to end: a real
 * checkout whose origin lives under `acme/app`, a local-md work item carrying the run checkpoint, a
 * forge module answering from a JSON file, a scripted child dev turn and plugin storage in memory.
 * Nothing reaches the network or needs `gh`.
 */

const url = "https://github.com/acme/app/pull/7"
const branch = "dev-rover/DR-1-export-invoices"

function conversation(): ForgeConversation {
  return {
    login: "dev-rover-bot",
    threads: [
      {
        id: "T1", resolved: false, path: "src/export.ts", line: 12, comments: [
          { id: 11, author: "alice", body: "Please add the header row.", createdAt: "2026-01-02T00:00:00.000Z" },
        ],
      },
    ],
    general: [],
  }
}

function fakeForge(answersFile: string, callsFile: string): string {
  return `
import { existsSync, readFileSync, writeFileSync } from "node:fs"

export default function create() {
  const answers = () => JSON.parse(readFileSync(${JSON.stringify(answersFile)}, "utf8"))
  const log = (name) => {
    const calls = existsSync(${JSON.stringify(callsFile)}) ? JSON.parse(readFileSync(${JSON.stringify(callsFile)}, "utf8")) : []
    calls.push(name)
    writeFileSync(${JSON.stringify(callsFile)}, JSON.stringify(calls))
  }
  return {
    async actions() { return ["comment"] },
    async pull() {
      const answer = answers()
      if (answer.pullError) throw new Error(answer.pullError)
      return answer.pull
    },
    async conversation() {
      const answer = answers()
      if (answer.conversationError) throw new Error(answer.conversationError)
      return answer.conversation
    },
    async reply() { log("reply"); return { commentId: 900 } },
    async publishReview() { log("publishReview"); return { reviewId: 42, commentIds: [], url: ${JSON.stringify(url)} } },
    async verdict() { log("verdict"); return { url: ${JSON.stringify(url)} } },
    async open() { log("open"); throw new Error("the fake forge opens nothing") },
    async read() { log("read"); throw new Error("the fake forge reads no status") },
  }
}
`
}

function storage(): KeyValue & { values: Map<string, unknown>; writes: string[] } {
  const values = new Map<string, unknown>()
  const writes: string[] = []
  return {
    values,
    writes,
    async get(key: string) {
      return values.get(key)
    },
    async set(key: string, value: never) {
      writes.push(key)
      values.set(key, JSON.parse(JSON.stringify(value)) as never)
    },
    async scan(options: { prefix: string }) {
      return { entries: [...values.entries()].filter(([key]) => key.startsWith(options.prefix)).map(([key, value]) => ({ key, value })) }
    },
  }
}

const repoTemplates = new Map<boolean, { root: string; head: string }>()

function buildRepositoryTemplate(branchExists: boolean): { root: string; head: string } {
  const root = tempDir("dev-rover-pr-address-template-")
  const origin = path.join(root, "acme", "app.git")
  mkdirSync(origin, { recursive: true })
  git(origin, "init", "--quiet", "--bare", "--initial-branch=main")
  const seed = path.join(root, "seed")
  git(root, "clone", "--quiet", origin, seed)
  git(seed, "config", "user.name", "dev-rover test")
  git(seed, "config", "user.email", "test@dev-rover.dev")
  git(seed, "config", "core.autocrlf", "false")
  writeFileSync(path.join(seed, "README.md"), "# app\n")
  git(seed, "add", ".")
  git(seed, "commit", "--quiet", "-m", "init")
  git(seed, "push", "--quiet", "origin", "HEAD:main")
  git(origin, "symbolic-ref", "HEAD", "refs/heads/main")
  git(seed, "checkout", "--quiet", "-b", branch)
  mkdirSync(path.join(seed, "src"), { recursive: true })
  writeFileSync(path.join(seed, "src", "export.ts"), "export const rows: string[] = []\n")
  git(seed, "add", ".")
  git(seed, "commit", "--quiet", "-m", "Add the export endpoint")
  const head = git(seed, "rev-parse", "HEAD")
  if (branchExists) git(seed, "push", "--quiet", "origin", `${head}:refs/heads/${branch}`)
  git(seed, "checkout", "--quiet", "main")
  writeFileSync(path.join(seed, "CHANGELOG.md"), "next\n")
  git(seed, "add", ".")
  git(seed, "commit", "--quiet", "-m", "main moved")
  git(seed, "push", "--quiet", "origin", "HEAD:main")
  const project = path.join(root, "project")
  git(root, "clone", "--quiet", origin, project)
  return { root, head }
}

function repositoryFixture(options: { branchExists: boolean }) {
  let template = repoTemplates.get(options.branchExists)
  if (!template) {
    template = buildRepositoryTemplate(options.branchExists)
    repoTemplates.set(options.branchExists, template)
  }
  const root = copyRepoTemplate(template.root, "dev-rover-pr-address-")
  return { root, origin: path.join(root, "acme", "app.git"), project: path.join(root, "project"), head: template.head }
}

interface ChildSession {
  id: string
  parentID: string
  title?: string
  metadata: Record<string, unknown>
  location: { directory: string }
  messages: Array<unknown>
}

interface HarnessOptions {
  branchExists?: boolean
  pullDescription?: string
  gateDenied?: boolean
}

async function harness(options: HarnessOptions = {}) {
  const fx = repositoryFixture({ branchExists: options.branchExists ?? true })
  const roverDir = path.join(fx.project, ".dev-rover")
  mkdirSync(roverDir, { recursive: true })
  const templates = loadTemplates({ "*": "builtin:work-item", bug: "builtin:bug" }, { projectDir: fx.project, requireAcceptanceCriteria: false })
  const tracker = new LocalMdTracker({ dir: path.join(fx.project, "tasks"), prefix: "DR", templates })
  const task = await tracker.create({
    title: "Export invoices as CSV",
    description: "## Summary\n\nExport a month of invoices.\n\n## Acceptance criteria\n\n- The export has a header row.\n\n## Tasks\n\n- [ ] Add the export.\n\n## Testability\n\n**Steps**\n1. Run the export.",
  })
  const taskId = task.id
  const workspacePath = path.join(fx.root, "worktrees", taskId, "project")
  const pull: ForgePull = {
    number: 7,
    url,
    title: "Export invoices as CSV",
    description: options.pullDescription ?? `Work item: ${taskId}\n\nMerge manually, then run \`/dev-rover resume ${taskId}\`.`,
    author: "octocat",
    state: "open",
    merged: false,
    draft: false,
    base: "main",
    headSha: fx.head,
    headRef: branch,
    headRepo: "acme/app",
    fork: false,
    commits: [{ sha: fx.head, subject: "Add the export endpoint", author: "octocat" }],
    files: [{ path: "src/export.ts", status: "added", additions: 1, deletions: 0, patch: "@@ -0,0 +1 @@\n+export const rows: string[] = []" }],
    filesTruncated: false,
    comments: [],
  }
  const answersFile = path.join(roverDir, "pull.json")
  const callsFile = path.join(roverDir, "forge-calls.log")
  writeFileSync(answersFile, JSON.stringify({ pull, conversation: conversation() }))
  writeFileSync(path.join(fx.project, "fake-forge.mjs"), fakeForge(answersFile, callsFile))
  writeFileSync(path.join(roverDir, "config.jsonc"), JSON.stringify({
    tracker: { adapter: "local-md", options: { dir: "tasks", prefix: "DR" } },
    forge: { adapter: "script", options: { module: "./fake-forge.mjs" } },
    run: { reviewers: [], local_checks: "off" },
  }))

  const checkpointConfig = testConfig((config) => {
    config.run.reviewers = []
    config.run.local_checks = "off"
    config.run.max_dev_turns = 3
  })
  const state = {
    taskId,
    status: "stopped",
    step: "pullRequest",
    phase: "pre-merge",
    devTurn: 1,
    turnNo: 1,
    fixTurns: 0,
    mergeAttempts: 0,
    seq: 3,
    route: [{ repos: ["."], release: false, summary: "the change" }],
    leg: 0,
    legs: [{
      status: "active",
      repos: {
        ".": {
          workspace: { repo: ".", path: workspacePath, branch, baseSha: "base0" },
          prHeadSha: fx.head,
          pullRequest: { number: 7, url, headSha: fx.head },
        },
      },
    }],
    releaseParams: {},
    workflows: { ".": { pushBranch: true, mergeMode: "pull-request", mainBranch: "main", ciAdapter: "none", ciTargets: [] } },
    changeRequest: [],
    integrity: [],
  } as unknown as RunState
  await tracker.comment(taskId, "Stopped", "**[dev-rover] Stopped**", toCheckpoint(state, checkpointConfig) as unknown as Record<string, unknown>)

  const disk = storage()
  const projectKey = createHash("sha1").update(path.resolve(fx.project).toLowerCase()).digest("hex").slice(0, 12)
  const pullKey = () => `projects/${projectKey}/prs/acme/app/7`
  const seedRecord: PullRecord = {
    repository: "acme/app",
    number: 7,
    url,
    headSha: fx.head,
    commentIds: [],
    seenAt: "2026-01-01T00:00:00.000Z",
  }
  const replies: string[] = []
  const prompts: Array<{ text: string; metadata?: Record<string, unknown> }> = []
  const entries: Array<{ sessionID: string; key?: string; value: string }> = []
  const gates: Array<{ action: string; summary: string; taskId?: string }> = []
  const gateAnswers: boolean[] = options.gateDenied ? [false] : []
  const generated: string[] = []
  const children: ChildSession[] = []
  const sessions = new Map<string, ChildSession>()
  const instructions = new Map<string, string>()
  const main: ChildSession = { id: "ses_pr", parentID: "", title: "a human title", location: { directory: fx.project }, metadata: {}, messages: [] }
  sessions.set(main.id, main)
  let counter = 0
  const scriptAnswer = (role: string): unknown => role === "dev"
    ? { status: "DONE", summary: "the comments are addressed", answers: [{ source: "comment:11", addressed: true, what: "added the header row in src/export.ts" }] }
    : { status: "DONE", summary: "ok" }
  const ctx = {
    session: {
      async get({ sessionID }: { sessionID: string }) {
        const found = sessions.get(sessionID)
        if (!found) throw new Error(`no session ${sessionID}`)
        return found
      },
      async update() {},
      async context({ sessionID }: { sessionID: string }) {
        return sessions.get(sessionID)?.messages ?? []
      },
      async synthetic() {},
      async prompt(input: { sessionID: string; text: string; metadata?: Record<string, unknown> }) {
        const session = sessions.get(input.sessionID)!
        if (session === main) {
          prompts.push({ text: input.text, ...(input.metadata ? { metadata: input.metadata } : {}) })
          const report = input.metadata?.[COMMAND_REPORT_KEY] as { report?: unknown } | undefined
          if (typeof report?.report === "string") replies.push(report.report)
          return { id: `msg_${++counter}` }
        }
        const role = (session.metadata.devRover as { role?: string } | undefined)?.role ?? ""
        session.messages = [{ id: `msg_${++counter}`, type: "assistant", content: [{ type: "text", text: JSON.stringify(scriptAnswer(role)) }] }]
        return { id: `msg_${counter}` }
      },
      async generate(input: { prompt?: string }) {
        generated.push(input.prompt ?? "")
        return { text: "{}" }
      },
      async wait() {},
      async interrupt() {},
      async move({ sessionID, directory }: { sessionID: string; directory: string }) {
        const found = sessions.get(sessionID)
        if (found) found.location = { directory }
      },
      async create(input: { parentID: string; title?: string; metadata?: Record<string, unknown> }) {
        const child: ChildSession = {
          id: `ses_child_${++counter}`,
          parentID: input.parentID,
          ...(input.title !== undefined ? { title: input.title } : {}),
          metadata: input.metadata ?? {},
          location: { directory: fx.project },
          messages: [],
        }
        sessions.set(child.id, child)
        children.push(child)
        return child
      },
      async list() {
        return { data: [] }
      },
      instructions: {
        entry: {
          put: async (input: { sessionID: string; key?: string; value: string }) => {
            instructions.set(input.sessionID, input.value)
            entries.push({ sessionID: input.sessionID, ...(input.key !== undefined ? { key: input.key } : {}), value: input.value })
          },
          remove: async (input: { sessionID: string; key: string }) => {
            if (instructions.get(input.sessionID) !== undefined) instructions.delete(input.sessionID)
          },
        },
      },
    },
    permission: {
      async assert(input: { action: string; resources?: string[]; metadata?: { summary?: string } }) {
        gates.push({ action: input.action, summary: String(input.metadata?.summary ?? ""), ...(input.resources?.[0] ? { taskId: input.resources[0] } : {}) })
        if (gateAnswers.shift() === false) throw new Error("the human denied the permission")
      },
    },
    storage: disk,
    location: { directory: fx.project, project: { directory: fx.project } },
    model: { list: async () => ({ data: [] }) },
    skill: { list: async () => ({ data: [] }) },
  }
  const rover = new DevRover(ctx as unknown as Context)
  const command = (text: string) => rover.command("ses_pr", text)
  const tool = (input: unknown) => rover.prTool(input, { sessionID: "ses_pr", messageID: "msg_pr", id: "call_pr" })
  const stored = () => disk.values.get(pullKey()) as PullRecord
  const save = (record: PullRecord) => disk.values.set(pullKey(), structuredClone(record))
  const forgeCalls = () => existsSync(callsFile) ? JSON.parse(readFileSync(callsFile, "utf8")) as string[] : []
  const recordWrites = () => disk.writes.filter((key) => key === pullKey()).length
  const actionTurns = () => prompts.filter((prompt) => prompt.metadata?.[PR_ACTIONS_KEY] === true)
  const actionEntry = () => entries.filter((entry) => entry.sessionID === main.id && entry.key === PR_ACTIONS_KEY).at(-1)?.value
  const parseActionBrief = () => {
    const value = actionEntry()
    assert.ok(value, "an action turn entry exists")
    const fence = /```json\n([\s\S]*?)\n```/.exec(value.slice(value.indexOf("## Brief")))
    assert.ok(fence, value)
    return JSON.parse(fence[1]!) as { step: string; actions: Array<{ key: string; label: string }> }
  }
  return {
    ...fx, taskId, pull, command, tool, replies, prompts, entries, gates, gateAnswers, generated, children, disk,
    stored, save, seedRecord, forgeCalls, recordWrites, actionTurns, actionEntry, parseActionBrief,
  }
}

const addressActions = [
  { key: "decide", label: "Decide" },
  { key: "reply", label: "Reply" },
  { key: "redo-address", label: "Redo the address" },
]

describe("/dev-rover pr address actions and the address action turn", { concurrency: true }, () => {
  it("renders the numbered split proposal from Address and Redo the address with no gate, write, worker or charged turn", async () => {
    const h = await harness()
    h.save(h.seedRecord)
    const before = JSON.stringify(h.stored())

    const first = await h.tool({ number: 7, action: "Address" })

    assert.match(first, /^\*\*Comments on pull request #7\*\* \(1 new comment\)$/m)
    assert.match(first, /^1\. \*\*@alice\*\* on `src\/export\.ts:12` [^\n]* proposed \*\*address in code\*\*$/m)
    assert.deepEqual(h.gates, [], "no confirmation gate is opened")
    assert.deepEqual(h.children, [], "no development worker runs")
    assert.deepEqual(h.generated, [], "no model turn drafts anything")
    assert.deepEqual(h.forgeCalls(), [], "nothing is written to the forge")
    assert.equal(h.recordWrites(), 0, "the record is not written")
    assert.equal(JSON.stringify(h.stored()), before)
    assert.equal(h.actionTurns().length, 1, "the completed address step starts its action turn")
    assert.equal(h.parseActionBrief().step, "address")
    assert.deepEqual(h.parseActionBrief().actions, addressActions)

    const second = await h.tool({ number: 7, action: "redo-address" })

    assert.match(second, /^\*\*Comments on pull request #7\*\* \(1 new comment\)$/m)
    assert.match(second, /^1\. \*\*@alice\*\* on `src\/export\.ts:12` [^\n]* proposed \*\*address in code\*\*$/m)
    assert.deepEqual(h.gates, [], "redo opens no gate")
    assert.deepEqual(h.children, [], "redo starts no development worker")
    assert.deepEqual(h.generated, [], "redo charges no model turn")
    assert.deepEqual(h.forgeCalls(), [], "redo writes nothing to the forge")
    assert.equal(h.recordWrites(), 0, "redo writes nothing to the record")
    assert.equal(JSON.stringify(h.stored()), before)
    assert.equal(h.actionTurns().length, 2, "the redone address step starts its action turn")
    assert.equal(h.parseActionBrief().step, "address")
    assert.deepEqual(h.parseActionBrief().actions, addressActions)
  })

  it("starts the address action turn after /dev-rover pr 7 address renders the proposal", async () => {
    const h = await harness()
    h.save(h.seedRecord)
    const before = JSON.stringify(h.stored())

    await h.command("pr 7 address")

    const report = h.replies.at(-1)!
    assert.match(report, /^\*\*Comments on pull request #7\*\* \(1 new comment\)$/m)
    assert.match(report, /^1\. \*\*@alice\*\* on `src\/export\.ts:12` [^\n]* proposed \*\*address in code\*\*$/m)
    assert.equal(h.actionTurns().length, 1)
    assert.equal(h.actionTurns()[0]!.text.includes("address actions."), true)
    assert.equal(h.parseActionBrief().step, "address")
    assert.deepEqual(h.parseActionBrief().actions, addressActions)
    assert.deepEqual(h.gates, [])
    assert.deepEqual(h.children, [])
    assert.deepEqual(h.generated, [])
    assert.deepEqual(h.forgeCalls(), [])
    assert.equal(h.recordWrites(), 0)
    assert.equal(JSON.stringify(h.stored()), before)
  })

  it("starts no action turn when the address is refused, keeping its existing line and writing nothing", async () => {
    const h = await harness({ pullDescription: "A hand-opened change without the marker." })
    h.save(h.seedRecord)
    const before = JSON.stringify(h.stored())

    await h.command("pr 7 address")

    assert.match(h.replies.at(-1)!, /^\*\*Refused\*\* [—-] pull request #7 cannot be developed: its body has no "Work item: <id>" line/)
    assert.equal(h.actionTurns().length, 0)
    assert.deepEqual(h.gates, [])
    assert.deepEqual(h.children, [])
    assert.deepEqual(h.generated, [])
    assert.deepEqual(h.forgeCalls(), [])
    assert.equal(h.recordWrites(), 0)
    assert.equal(JSON.stringify(h.stored()), before)
  })

  it("starts no action turn when the development turn is blocked, keeping its existing stop line", async () => {
    const h = await harness({ branchExists: false })
    h.save(h.seedRecord)
    const before = JSON.stringify(h.stored())

    await h.command("pr 7 address 1")

    assert.match(h.replies.at(-1)!, /\*\*Stopped\*\* [—-] the branch `dev-rover\/DR-1-export-invoices` could not be restored from origin/)
    assert.equal(h.actionTurns().length, 0)
    assert.deepEqual(h.gates.map((gate) => gate.action), ["dev-rover.run"])
    assert.deepEqual(h.children, [])
    assert.deepEqual(h.forgeCalls(), [])
    assert.equal(h.recordWrites(), 0)
    assert.equal(JSON.stringify(h.stored()), before)
  })

  it("starts no action turn when the confirmation is declined, keeping its existing line", async () => {
    const h = await harness({ gateDenied: true })
    h.save(h.seedRecord)
    const before = JSON.stringify(h.stored())

    await h.command("pr 7 address 1")

    assert.match(h.replies.at(-1)!, /The development turn was not confirmed: no turn ran, nothing was pushed and the record is unchanged\./)
    assert.equal(h.actionTurns().length, 0)
    assert.deepEqual(h.gates.map((gate) => gate.action), ["dev-rover.run"])
    assert.deepEqual(h.children, [])
    assert.deepEqual(h.forgeCalls(), [])
    assert.equal(h.recordWrites(), 0)
    assert.equal(JSON.stringify(h.stored()), before)
  })

  it("starts the address action turn when the development turn completes, offering the state-valid actions", async () => {
    const h = await harness()
    h.save(h.seedRecord)

    await h.command("pr 7 address 1")

    const report = h.replies.at(-1)!
    assert.match(report, /\*\*Pushed\*\* [—-] head `[0-9a-f]{7}` on `dev-rover\/DR-1-export-invoices`\./)
    assert.match(report, /\*\*Waiting\*\* [—-] the run is stopped at `pullRequest`, waiting for the manual merge\./)
    assert.deepEqual(h.gates.map((gate) => gate.action), ["dev-rover.run"])
    assert.ok(h.children.some((child) => (child.metadata.devRover as { role?: string } | undefined)?.role === "dev"), "the dev worker ran")
    assert.deepEqual(h.forgeCalls(), [], "the development turn wrote nothing to the forge")
    assert.equal(h.actionTurns().length, 1, "the completed development turn starts the address action turn")
    assert.equal(h.parseActionBrief().step, "address")
    assert.deepEqual(h.parseActionBrief().actions, addressActions)
    assert.equal(h.stored().development?.turns[0]?.commentIds[0], 11)
  })
})
