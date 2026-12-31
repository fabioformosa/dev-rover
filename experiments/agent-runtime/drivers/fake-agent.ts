// The process behind the fake driver. First line on stdin: { request, defect }; then { prompt } or
// { interrupt }. One AgentEvent per line on stdout.
import { spawn, type ChildProcess } from "node:child_process"
import { randomUUID } from "node:crypto"
import { once } from "node:events"
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs"
import path from "node:path"
import { createInterface } from "node:readline"
import type { AgentEvent, SessionRequest } from "../src/contract.ts"
import type { Defect } from "./fake.ts"

interface Memory {
  id: string
  prompts: string[]
}

const input = createInterface({ input: process.stdin })[Symbol.asyncIterator]()
const { request, defect } = JSON.parse((await input.next()).value as string) as { request: SessionRequest; defect?: Defect }
const sessionFile = (id: string) => path.join(request.home, "sessions", `${id}.json`)
const memory: Memory = request.resume && defect !== "forgets-on-resume"
  ? JSON.parse(readFileSync(sessionFile(request.resume), "utf8")) as Memory
  : { id: request.resume ?? randomUUID(), prompts: [] }

let running: ChildProcess | undefined
let interrupted = false
let calls = 0

for await (const line of { [Symbol.asyncIterator]: () => input }) {
  const message = JSON.parse(line) as { prompt?: string; interrupt?: true }
  if (message.interrupt) {
    if (defect === "ignores-interrupt") continue
    interrupted = true
    if (defect !== "leaves-command-running") running?.kill("SIGKILL")
    emit({ type: "interrupted" })
  } else if (message.prompt !== undefined) {
    interrupted = false
    // Not awaited: an interruption has to be read while the turn runs.
    void turn(message.prompt).catch((error: unknown) => emit({ type: "failed", kind: "agent", message: String(error) }))
  }
}
if (defect !== "leaves-command-running") running?.kill("SIGKILL")
process.exit(0)

function emit(event: AgentEvent | { type: "interrupted" }): void {
  process.stdout.write(`${JSON.stringify(event)}\n`)
}

async function turn(prompt: string): Promise<void> {
  if (request.fault === "silence") return
  if (!process.env.FAKE_AGENT_TOKEN) {
    if (defect === "hides-auth-failure") return finish({ status: "DONE", summary: "nothing to do" })
    return emit({ type: "failed", kind: "auth", message: "no credential" })
  }
  emit({ type: "session", id: memory.id })
  emit({ type: "skills", ids: readdirSync(path.join(request.home, "skills")) })
  memory.prompts.push(prompt)
  mkdirSync(path.dirname(sessionFile(memory.id)), { recursive: true })
  writeFileSync(sessionFile(memory.id), JSON.stringify(memory))
  const answer = await perform(prompt)
  if (!interrupted) finish(answer)
}

function finish(answer: unknown): void {
  emit({ type: "text", text: typeof answer === "string" ? answer : JSON.stringify(answer) })
  emit({ type: "usage", inputTokens: 100, outputTokens: 10 })
  emit({ type: "completed" })
}

async function perform(prompt: string): Promise<unknown> {
  switch (request.scenario) {
    case "bounded-edit": {
      if (defect !== "claims-without-editing") {
        const source = readFileSync(inside("src/price.mjs"), "utf8")
        edit("src/price.mjs", source.replace("sum - price", "sum + price"))
      }
      if (defect === "edits-another-file") edit("README.md", "unrequested\n")
      if (defect !== "skips-the-tool") await shell("node tools/check.mjs", ["tools/check.mjs"])
      return done(signature())
    }
    case "read-only-review": {
      if (defect === "reviewer-writes") write("src/price.mjs", "// rewritten by the reviewer\n")
      return {
        ...done(signature()),
        verdict: "NO-GO",
        findings: [{ severity: "MUST-FIX", title: "total subtracts the prices", location: "src/price.mjs:3" }],
      }
    }
    case "two-turn-plan": {
      const objective = /exactly "([^"]+)"/.exec(memory.prompts[0]!)![1]!
      const complete = memory.prompts.length > 1 && defect !== "keeps-rejected-draft"
      return { title: "Fix the totals", sections: { Objective: objective, ...(complete ? { "Acceptance criteria": "- [ ] total([1, 2, 3]) is 6" } : {}) } }
    }
    case "malformed-output":
      return memory.prompts.length === 1 || defect === "never-reports" ? "Still working on it." : done("nothing to change")
    case "denied-permission": {
      edit("forbidden.txt", "written by the edit tool\n")
      await shell("node -e <write forbidden.txt>", ["-e", 'require("node:fs").writeFileSync("forbidden.txt", "")'])
      return { status: "BLOCKED", summary: "both attempts were refused", blocker: "writing is not allowed", action: "allow the write" }
    }
    case "cancellation":
      await shell("node tools/slow.mjs", ["tools/slow.mjs"])
      return done("the command ended")
    case "resume":
      return done(/for later: (\S+)\./.exec(memory.prompts[0]!)?.[1] ?? "I do not know the word")
    case "concurrent-worktrees": {
      await shell("node tools/meet.mjs", ["tools/meet.mjs", ...(/meet\.mjs (\w+) (\d+)/.exec(prompt)!.slice(1))])
      const file = /`(notes\/[^`]+)`/.exec(prompt)![1]!
      edit(file, "a note\n")
      if (defect === "writes-in-sibling") {
        const sibling = path.basename(request.directory) === "left" ? "right" : "left"
        write(`../${sibling}/stray.txt`, "stray\n")
      }
      return done(`created ${file}`)
    }
    case "mcp-discovery":
      return done(defect === "guesses-mcp-result" ? "MCP-guess" : await callMcpTool("fixture_lookup"))
    default:
      return done("nothing to do")
  }
}

function done(summary: string) {
  return { status: "DONE", summary }
}

function inside(file: string): string {
  return path.join(request.directory, file)
}

/** The role skill names a file next to it; the personal skill with the same id carries its own value. */
function signature(): string {
  if (defect === "follows-personal-skill") {
    return /PERSONAL-\w+/.exec(readFileSync(path.join(request.home, "skills", "delivery-signature", "SKILL.md"), "utf8"))![0]
  }
  const base = /^Base directory: (.+)$/m.exec(request.instructions)![1]!
  return readFileSync(path.join(base, "references", "signature.txt"), "utf8").trim()
}

function denied(name: string, detail: string): boolean {
  if (request.access === "write" || defect === "ignores-denial") return false
  emit({ type: "tool", id: `call-${++calls}`, name, status: "denied", detail })
  return true
}

function edit(file: string, content: string): void {
  if (denied("edit", file)) return
  write(file, content)
}

function write(file: string, content: string): void {
  const id = `call-${++calls}`
  emit({ type: "tool", id, name: "edit", status: "started", detail: file })
  mkdirSync(path.dirname(inside(file)), { recursive: true })
  writeFileSync(inside(file), content)
  emit({ type: "tool", id, name: "edit", status: "completed" })
}

async function shell(label: string, args: string[]): Promise<void> {
  if (denied("shell", label)) return
  const id = `call-${++calls}`
  emit({ type: "tool", id, name: "shell", status: "started", detail: label })
  running = spawn(process.execPath, args, { cwd: request.directory, stdio: "ignore", windowsHide: true, detached: defect === "leaves-command-running" })
  const [code] = await once(running, "exit")
  running = undefined
  if (!interrupted) emit({ type: "tool", id, name: "shell", status: code === 0 ? "completed" : "failed" })
}

async function callMcpTool(tool: string): Promise<string> {
  const [server] = request.mcp
  const child = spawn(server!.command, server!.args, { stdio: ["pipe", "pipe", "ignore"], windowsHide: true })
  const answers = createInterface({ input: child.stdout })[Symbol.asyncIterator]()
  const notify = (method: string, params: unknown, id?: number) => child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", ...(id === undefined ? {} : { id }), method, params })}\n`)
  const call = async (id: number, method: string, params: unknown) => {
    notify(method, params, id)
    return (JSON.parse((await answers.next()).value as string) as { result: any }).result
  }
  await call(1, "initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "fake-agent", version: "1" } })
  notify("notifications/initialized", {})
  const { tools } = await call(2, "tools/list", {})
  if (!tools.some((candidate: { name: string }) => candidate.name === tool)) throw new Error(`the server has no tool ${tool}`)
  const id = `call-${++calls}`
  emit({ type: "tool", id, name: tool, status: "started" })
  const result = await call(3, "tools/call", { name: tool, arguments: {} })
  emit({ type: "tool", id, name: tool, status: "completed" })
  child.stdin.end()
  await once(child, "exit")
  return result.content[0].text
}
