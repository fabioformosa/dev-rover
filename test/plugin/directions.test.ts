import assert from "node:assert/strict"
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs"
import path from "node:path"
import { describe, it } from "node:test"
import { DIRECTIONS_KEY } from "../../src/plugin/prompts.ts"
import type { LlmRequest } from "../support/fake-llm.ts"
import {
  type PermissionRequest,
  WAIT_TIMEOUT,
  assistantSays,
  commandReport,
  history,
  host,
  mainSession,
  requestsOf,
  state,
  until,
} from "../support/plugin-host.ts"
import { tempDir } from "../support/temp.ts"

/** The tools every request of the directions turn may offer: read-only reads, question and the one writer. */
const DIRECTIONS_TURN_TOOLS = ["question", "read", "glob", "grep", "list", "dev_rover_directions"]

function toolNames(request: LlmRequest): string[] {
  return (request.body.tools ?? []).map((tool) => tool.function?.name ?? "")
}

function requestText(request: LlmRequest): string {
  const body = request.body as LlmRequest["body"] & { system?: unknown }
  return [body.messages ?? [], body.system ?? []].flatMap(textOf).join("\n")
}

function textOf(value: unknown): string[] {
  if (typeof value === "string") return [value]
  if (Array.isArray(value)) return value.flatMap(textOf)
  if (value && typeof value === "object") return Object.values(value).flatMap(textOf)
  return []
}

/** Whether a request belongs to the directions turn: its kickoff is in the transcript. */
function inDirectionsTurn(request: LlmRequest): boolean {
  return JSON.stringify(request.body.messages ?? []).includes("continue the guided directions conversation")
}

function assertDirectionsNarrowed(request: LlmRequest) {
  const names = toolNames(request)
  assert.ok(names.includes("dev_rover_directions"), "the one writer stays available")
  assert.ok(names.includes("question"), "the native question tool stays available")
  for (const forbidden of ["fixture_edit", "shell", "edit", "write"]) {
    assert.ok(!names.includes(forbidden), `the directions turn must not offer ${forbidden}`)
  }
  assert.deepEqual(names.filter((name) => !DIRECTIONS_TURN_TOOLS.includes(name)), [], "nothing beyond read-only reads, question and the writer")
}

interface FixtureOptions {
  project?: string
  backend?: string
  svcA?: string
  svcB?: string
  group?: boolean
  groupedRepos?: string[]
}

function fixture(options: FixtureOptions = {}) {
  const dir = tempDir("dev-rover-directions-host-")
  mkdirSync(path.join(dir, ".dev-rover"), { recursive: true })
  mkdirSync(path.join(dir, "tasks"), { recursive: true })
  writeFileSync(path.join(dir, ".dev-rover", "config.jsonc"), JSON.stringify({ tracker: { adapter: "local-md", language: "en" } }))
  const write = (relative: string, content: string) => {
    const file = path.join(dir, relative)
    mkdirSync(path.dirname(file), { recursive: true })
    writeFileSync(file, content, "utf8")
    return file
  }
  const repo = (name: string, repoConfig?: Record<string, unknown>) => {
    mkdirSync(path.join(dir, name, ".git"), { recursive: true })
    if (repoConfig) write(`${name}/.dev-rover/repo.jsonc`, JSON.stringify(repoConfig))
    return path.join(dir, name)
  }
  if (options.project !== undefined) write(".dev-rover/directions.md", options.project)
  if (options.backend !== undefined) write(".dev-rover/directions/groups/backend.md", options.backend)
  const grouped = new Set(options.groupedRepos ?? (options.group === false ? [] : ["svc-a"]))
  repo("svc-a", grouped.has("svc-a") ? { directions_group: "backend" } : undefined)
  if (options.svcA !== undefined) write("svc-a/.dev-rover/directions.md", options.svcA)
  repo("svc-b", grouped.has("svc-b") ? { directions_group: "backend" } : undefined)
  if (options.svcB !== undefined) write("svc-b/.dev-rover/directions.md", options.svcB)
  return { dir, write }
}

function filesUnder(dir: string): string[] {
  const found: string[] = []
  const walk = (current: string) => {
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const full = path.join(current, entry.name)
      if (entry.isDirectory()) walk(full)
      else found.push(path.relative(dir, full).split(path.sep).join("/"))
    }
  }
  walk(dir)
  return found.sort((a, b) => a.localeCompare(b))
}

/** Runs `/dev-rover directions` and answers the conversation with one scripted tool call. */
async function directionsToolCall(directory: string, input: Record<string, unknown>, autoApprove = true) {
  const sessionID = await mainSession(directory, "directions", autoApprove)
  state.script = (request) => {
    const report = commandReport(request)
    if (report) return report
    const last = request.body.messages?.at(-1)
    if (last?.role === "tool") return { text: "The directions tool finished." }
    return { tool: { name: "dev_rover_directions", input } }
  }
  await host.session.command({ sessionID, name: "dev-rover", text: "directions" })
  return sessionID
}

function toolResultOf(sessionID: string): string {
  for (const request of [...requestsOf(sessionID)].reverse()) {
    const tool = (request.body.messages ?? []).filter((message) => message.role === "tool").at(-1)
    if (tool) return typeof tool.content === "string" ? tool.content : JSON.stringify(tool.content)
  }
  return ""
}

describe("plugin in OpenCode — directions", { timeout: 1_500_000 }, () => {
  it("explains directions, lists existing files grouped by level and answers questions without writing", async () => {
    const ws = fixture({
      project: "- Project keeps decisions explicit\n",
      backend: "- Backend keeps APIs stable\n",
      svcA: "- Service A uses TypeScript\n",
    })
    const before = filesUnder(ws.dir)
    const sessionID = await mainSession(ws.dir, "directions")
    let release!: () => void
    const modelMayAnswer = new Promise<void>((resolve) => { release = resolve })
    state.script = (request) => {
      const report = commandReport(request)
      if (report) return report
      return modelMayAnswer.then(() => ({ text: "The stored project direction says to keep decisions explicit." }))
    }

    await host.session.command({ sessionID, name: "dev-rover", text: "directions" })
    await until("the directions turn's request", () => requestsOf(sessionID).some(inDirectionsTurn))
    try {
      // The brief lives in its own entry for the whole turn: inspect it while the turn is running.
      const entries = await host.session.instructions.entry.list({ sessionID }) as ReadonlyArray<{ key: string; value?: string }>
      const context = entries.find((entry) => entry.key === DIRECTIONS_KEY)?.value ?? ""
      assert.match(context, /# dev-rover — Directions/)
      assert.match(context, /"precedence"/)
      assert.match(context, /Project keeps decisions explicit/, "the brief carries the stored project directions")
      assert.match(context, /svc-b/, "the brief carries discovered repositories even without a directions file")
      assert.match(context, /"directions_group": "backend"/, "the brief carries the declared repository group")
    } finally {
      release()
    }
    const answer = await assistantSays(sessionID, /The stored project direction says/)
    await host.session.wait({ sessionID })

    const transcript = (await history(sessionID)).filter((message) => message.type === "assistant")
      .map((message) => message.content?.map((part) => part.text ?? "").join("") ?? "").join("\n")
    assert.match(transcript, /Directions are persistent Markdown guidance/)
    assert.match(transcript, /### Project/)
    assert.match(transcript, /### Group/)
    assert.match(transcript, /### Repository/)
    assert.match(transcript, /- \*\*project\*\* · `\.dev-rover\/directions\.md`/)
    assert.match(transcript, /Project keeps decisions explicit/)
    assert.match(transcript, /- \*\*backend\*\* · `\.dev-rover\/directions\/groups\/backend\.md`/)
    assert.match(transcript, /Backend keeps APIs stable/)
    assert.match(transcript, /- \*\*svc-a\*\* · `svc-a\/\.dev-rover\/directions\.md`/)
    assert.match(transcript, /Service A uses TypeScript/)
    assert.match(transcript, /create new directions/)
    assert.match(transcript, /ask questions about existing directions/)
    assert.match(transcript, /rewrite an existing directions file/)
    assert.match(transcript, /delete an existing directions file/)
    assert.match(answer, /keep decisions explicit/)
    assert.deepEqual(filesUnder(ws.dir), before, "asking questions writes nothing")
    assert.equal(existsSync(path.join(ws.dir, ".dev-rover", "directions.md")), true)
    const turns = requestsOf(sessionID).filter(inDirectionsTurn)
    assert.ok(turns.length > 0, "the directions turn reached the model")
    for (const turn of turns) assertDirectionsNarrowed(turn)
  })

  it("keeps the directions turn to read-only reads, question and the writer, and drops the brief after idle", async () => {
    const ws = fixture({
      project: "- Project keeps decisions explicit\n",
      backend: "- Backend keeps APIs stable\n",
      svcA: "- Service A uses TypeScript\n",
      svcB: "- Service B is read-only\n",
    })
    const sessionID = await mainSession(ws.dir, "directions")
    state.script = (request) => {
      const report = commandReport(request)
      if (report) return report
      return { text: "The stored directions say decisions stay explicit." }
    }

    await host.session.command({ sessionID, name: "dev-rover", text: "directions" })
    await assistantSays(sessionID, /The stored directions say decisions stay explicit/)
    await until("the directions turn's request", () => requestsOf(sessionID).some(inDirectionsTurn))
    const [turn] = requestsOf(sessionID).filter(inDirectionsTurn)
    assert.ok(turn, "the directions turn's request reached the model")
    assertDirectionsNarrowed(turn)
    const turnText = requestText(turn)
    assert.match(turnText, /(?:<context key="dev-rover\.directions">|&lt;context key="dev-rover\.directions"&gt;)/, "the brief reaches the turn as its instruction entry")
    assert.match(turnText, /Project keeps decisions explicit/, "the turn carries the stored directions")
    assert.match(turnText, /svc-b/, "the turn carries a discovered repository with no directions file")
    assert.match(turnText, /"directions_group": "backend"/, "the turn carries the declared group")
    await host.session.wait({ sessionID })

    state.script = () => ({ text: "Va bene." })
    await host.session.prompt({ sessionID, text: "Grazie, ci penso io." })
    await assistantSays(sessionID, /Va bene\./)
    const after = requestsOf(sessionID).find((request) => JSON.stringify(request.body.messages ?? []).includes("Grazie, ci penso io."))
    assert.ok(after, "the human's request reached the model")
    const afterNames = toolNames(after)
    assert.ok(afterNames.includes("fixture_edit") || afterNames.includes("shell") || afterNames.includes("edit"), "the full tool set is back")
    const afterText = requestText(after)
    assert.doesNotMatch(afterText, /<context key="dev-rover\.directions">|&lt;context key="dev-rover\.directions"&gt;/, "the directions brief block left the session")
    assert.doesNotMatch(afterText, /"precedence":/, "the directions brief is gone from the request")
    assert.doesNotMatch(afterText, /"directions_group": "backend"/, "the brief's repository declarations are gone from the request")
  })

  it("creates, rewrites and deletes directions only at the chosen approved paths", async () => {
    const ws = fixture({ project: "- Old project\n", backend: "- Old backend\n", svcB: "- Old repository\n" })

    const projectSession = await directionsToolCall(ws.dir, {
      action: "write", scope: "project", content: "- New project direction\n",
    })
    await assistantSays(projectSession, /The directions tool finished/)
    assert.equal(readFileSync(path.join(ws.dir, ".dev-rover", "directions.md"), "utf8"), "- New project direction\n")
    assert.match(toolResultOf(projectSession), /Wrote directions for project/)

    const groupSession = await directionsToolCall(ws.dir, {
      action: "write", scope: "group", target: "backend", content: "- Revised backend direction\n",
    })
    await assistantSays(groupSession, /The directions tool finished/)
    assert.equal(readFileSync(path.join(ws.dir, ".dev-rover", "directions", "groups", "backend.md"), "utf8"), "- Revised backend direction\n")
    assert.equal(readFileSync(path.join(ws.dir, ".dev-rover", "directions.md"), "utf8"), "- New project direction\n", "rewrite changes only the targeted file")

    // A newly named safe group file becomes available for later repository declarations.
    const newGroupSession = await directionsToolCall(ws.dir, {
      action: "write", scope: "group", target: "platform", content: "- Platform direction\n",
    })
    await assistantSays(newGroupSession, /The directions tool finished/)
    assert.equal(readFileSync(path.join(ws.dir, ".dev-rover", "directions", "groups", "platform.md"), "utf8"), "- Platform direction\n")
    assert.equal(JSON.parse(readFileSync(path.join(ws.dir, "svc-a", ".dev-rover", "repo.jsonc"), "utf8")).directions_group, "backend", "the command never edits repo.jsonc")

    const repoSession = await directionsToolCall(ws.dir, {
      action: "write", scope: "repository", target: "svc-a", content: "- Repository A direction\n",
    })
    await assistantSays(repoSession, /The directions tool finished/)
    assert.equal(readFileSync(path.join(ws.dir, "svc-a", ".dev-rover", "directions.md"), "utf8"), "- Repository A direction\n")
    assert.equal(readFileSync(path.join(ws.dir, "svc-b", ".dev-rover", "directions.md"), "utf8"), "- Old repository\n", "unrelated repository directions stay untouched")

    const deleteSession = await directionsToolCall(ws.dir, { action: "delete", scope: "repository", target: "svc-b" })
    await assistantSays(deleteSession, /The directions tool finished/)
    assert.equal(existsSync(path.join(ws.dir, "svc-b", ".dev-rover", "directions.md")), false)
    assert.equal(existsSync(path.join(ws.dir, "svc-b", ".dev-rover")), true, "only the file is removed")
    assert.equal(readFileSync(path.join(ws.dir, ".dev-rover", "directions.md"), "utf8"), "- New project direction\n")
  })

  it("shows path and exact content at the dev-rover.directions gate and leaves files unchanged when declined", async () => {
    const ws = fixture({ project: "- Original project\n" })
    const projectFile = path.join(ws.dir, ".dev-rover", "directions.md")
    const sessionID = await mainSession(ws.dir, "directions", false)
    const content = "- Declined direction\n"
    state.script = (request) => {
      const report = commandReport(request)
      if (report) return report
      const last = request.body.messages?.at(-1)
      if (last?.role === "tool") return { text: "The directions tool was declined." }
      return { tool: { name: "dev_rover_directions", input: { action: "write", scope: "project", content } } }
    }

    await host.session.command({ sessionID, name: "dev-rover", text: "directions" })
    const gate = await until("the directions approval gate", async () => (await host.permission.list({ sessionID }))
      .find((request: PermissionRequest) => request.action === "dev-rover.directions"), WAIT_TIMEOUT)
    const summary = String(gate.metadata?.summary)
    assert.ok(summary.includes(projectFile), summary)
    assert.ok(summary.includes(content), summary)
    await host.permission.reply({ sessionID, requestID: gate.id, decision: "reject" })
    await assistantSays(sessionID, /The directions tool was declined/)
    assert.equal(readFileSync(projectFile, "utf8"), "- Original project\n", "a declined write changes nothing")
    assert.match(toolResultOf(sessionID), /did not approve/)
  })

  it("refuses to delete a group file while discovered repositories still declare that group", async () => {
    const ws = fixture({ backend: "- Backend rule\n", groupedRepos: ["svc-a", "svc-b"] })
    const groupFile = path.join(ws.dir, ".dev-rover", "directions", "groups", "backend.md")
    const sessionID = await directionsToolCall(ws.dir, { action: "delete", scope: "group", target: "backend" })
    await assistantSays(sessionID, /The directions tool finished/)
    const result = toolResultOf(sessionID)
    assert.match(result, /cannot delete directions for group "backend"/)
    assert.match(result, /svc-a/)
    assert.match(result, /svc-b/)
    assert.match(result, /directions_group/)
    assert.equal(existsSync(groupFile), true, "the group file stays while repositories declare it")
  })

  it("leaves files unchanged when the conversation is cancelled before calling the tool", async () => {
    const ws = fixture({ project: "- Keep me\n" })
    const before = filesUnder(ws.dir)
    const sessionID = await mainSession(ws.dir, "directions")
    state.script = (request) => commandReport(request) ?? { text: "Cancelled: nothing was written." }
    await host.session.command({ sessionID, name: "dev-rover", text: "directions" })
    await assistantSays(sessionID, /Cancelled: nothing was written/)
    await host.session.wait({ sessionID })
    assert.deepEqual(filesUnder(ws.dir), before)
    assert.deepEqual(await host.permission.list({ sessionID }), [], "no approval gate is opened")
  })

  it("lists the directions command in help", async () => {
    const sessionID = await mainSession(undefined, "help")
    state.script = commandReport
    await host.session.command({ sessionID, name: "dev-rover", text: "help directions" })
    const reply = await assistantSays(sessionID, /\/dev-rover directions/)
    assert.match(reply, /\/dev-rover directions\s+explain, list, create, ask about, rewrite or delete directions/)
  })
})
