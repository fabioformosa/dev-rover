import assert from "node:assert/strict"
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs"
import path from "node:path"
import { describe, it } from "node:test"
import { LocalMdTracker } from "../../src/adapters/local-md.ts"
import { AUTO_PLAN_PERMISSIONS } from "../../src/plugin/auto-plan.ts"
import { AUTO_PLAN_KEY, AUTO_PLAN_TOOL } from "../../src/plugin/prompts.ts"
import type { LlmRequest } from "../support/fake-llm.ts"
import { commitFile, gitFixture } from "../support/git.ts"
import {
  WAIT_TIMEOUT,
  assistantSays,
  childrenOf,
  commandReport,
  host,
  mainSession,
  projectKeyOf,
  requestsOf,
  state,
  templates,
  until,
} from "../support/plugin-host.ts"

function requestText(request: LlmRequest): string {
  return JSON.stringify(request.body)
}

function toolNames(request: LlmRequest): string[] {
  return (request.body.tools ?? []).map((tool) => tool.function?.name ?? "")
}

function messageText(request: LlmRequest, last = false): string {
  const messages = request.body.messages ?? []
  const message = last ? messages.at(-1) : undefined
  if (!message) return ""
  return typeof message.content === "string" ? message.content : JSON.stringify(message.content ?? "")
}

function fixture(options: { group?: boolean; directions?: string; source?: string } = {}) {
  const f = gitFixture("auto-plan")
  mkdirSync(path.join(f.project, ".dev-rover"), { recursive: true })
  commitFile(f.project, ".dev-rover/config.jsonc", JSON.stringify({
    tracker: { adapter: "local-md", language: "en" },
    run: { reviewers: [] },
  }))
  commitFile(f.project, ".dev-rover/repo.jsonc", JSON.stringify({
    checks: [],
    vcs: { main_branch: "main" },
    ...(options.group ? { directions_group: "backend" } : {}),
  }))
  if (options.directions !== undefined) commitFile(f.project, ".dev-rover/directions.md", options.directions)
  if (options.source !== undefined) {
    mkdirSync(path.join(f.project, "src"), { recursive: true })
    commitFile(f.project, "src/export.ts", options.source)
  }
  let discovered = f.project
  if (options.group) {
    // A discovered repository declaring a directions group whose file does not exist.
    discovered = path.join(f.project, "svc-a")
    mkdirSync(path.join(discovered, ".git"), { recursive: true })
    mkdirSync(path.join(discovered, ".dev-rover"), { recursive: true })
    writeFileSync(path.join(discovered, ".dev-rover", "repo.jsonc"), JSON.stringify({ directions_group: "backend" }))
  }
  const tracker = new LocalMdTracker({ dir: path.join(f.project, "tasks"), prefix: "DR", templates })
  return { ...f, tracker, discovered }
}

const sections = {
  Summary: "Accountants export the invoice list as CSV.",
  Context: "The invoice list page already loads every invoice of the period.",
  "Acceptance criteria": "- The invoice list has an Export CSV button",
  Tasks: "- [ ] Add the export endpoint",
  Testability: "**Preconditions**\n- none _(revert)_\n\n**Steps**\n1. export\n\n**Cleanup**\n- nothing",
}

function filesContaining(dir: string, needle: string): string[] {
  const found: string[] = []
  const walk = (current: string) => {
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      if (entry.name === ".git" || entry.name === "node_modules") continue
      const full = path.join(current, entry.name)
      if (entry.isDirectory()) walk(full)
      else if (entry.isFile() && readFileSync(full, "utf8").includes(needle)) found.push(path.relative(dir, full))
    }
  }
  walk(dir)
  return found
}

async function draftTask(tracker: LocalMdTracker, title = "Export invoices", parent?: string) {
  const { id } = await tracker.create({ title, description: "## Summary\n\nTo do.", ...(parent ? { parent } : {}) })
  await tracker.transition(id, "draft")
  return id
}

describe("plugin in OpenCode — automatic plan", { timeout: 600_000 }, () => {
  it("runs /dev-rover plan --auto with one stable questioner and answerer, a human interruption, the unchanged approval gate and write path, and a store-only log", async () => {
    const f = fixture({
      directions: "- Keep API responses stable.\n- Export files stay deterministic.\n",
      source: "export function exportCsv(rows: string[]) {\n  return rows.join(',')\n}\n",
    })
    const epic = await draftTask(f.tracker, "Invoices epic")
    await f.tracker.update(epic, { title: "Invoices epic", description: "## Summary\n\nExports stay in the billing boundary." })
    const id = await draftTask(f.tracker, "Export invoices", epic)
    const sessionID = await mainSession(f.project)

    let questionerAnswers = 0
    let answererAnswers = 0
    const childSessionIds: string[] = []
    const questionerSessions = new Set<string>()
    const answererSessions = new Set<string>()
    state.script = (request) => {
      const sid = String(request.headers["x-session-id"] ?? "")
      const text = requestText(request)
      if (text.includes("Auto-plan Questioner")) {
        childSessionIds.push(sid)
        questionerSessions.add(sid)
        questionerAnswers++
        if (questionerAnswers === 1) {
          return { text: JSON.stringify({ type: "question", question: "Which helper should export use?", category: "ordinary" }) }
        }
        if (questionerAnswers === 2) {
          return { text: JSON.stringify({ type: "question", question: "Which API contract should the export expose?", category: "contract" }) }
        }
        return { text: JSON.stringify({ type: "draft", draft: { title: "Export invoices as CSV", repos: ["."], sections } }) }
      }
      if (text.includes("Auto-plan Answerer")) {
        answererAnswers++
        answererSessions.add(sid)
        return {
          text: JSON.stringify({
            answer: "secret-auto-answer: reuse exportCsv",
            reversibility: "reversible",
            citations: [
              { kind: "direction", path: ".dev-rover/directions.md", quote: "Export files stay deterministic." },
              { kind: "code", path: "src/export.ts", startLine: 1, endLine: 3, excerpt: "return rows.join(',')" },
              { kind: "container", path: "parent.description", quote: "Exports stay in the billing boundary." },
            ],
          }),
        }
      }
      const last = request.body.messages?.at(-1)
      const lastText = messageText(request, true)
      if (lastText.includes("<subagent ")) return { text: "Noted." }
      if (last?.role === "tool") {
        if (lastText.startsWith("Rejected") || lastText.includes("did not approve")) return { text: "Plan failed." }
        if (lastText.includes('"status":"question"')) {
          return { tool: { name: AUTO_PLAN_TOOL, input: { answer: "Keep the public CSV endpoint contract." } } }
        }
        if (lastText.includes('"status":"draft"')) {
          const result = JSON.parse(lastText) as { draft: unknown }
          return { tool: { name: "dev_rover_plan", input: result.draft } }
        }
        return { text: "Plan complete." }
      }
      return { tool: { name: AUTO_PLAN_TOOL, input: {} } }
    }

    await host.session.command({ sessionID, name: "dev-rover", text: `plan ${id} --auto` })
    await until("the automatic plan to be written", async () => ((await f.tracker.markers(id)).some((marker) => marker.marker === "Planned") ? true : undefined))
    await host.session.wait({ sessionID })

    const task = await f.tracker.fetch(id)
    assert.equal(task.title, "Export invoices as CSV")
    assert.equal(task.status, "ready")
    assert.match(task.description, /Human decision — Which API contract should the export expose\?: Keep the public CSV endpoint contract\./)
    assert.doesNotMatch(task.description, /secret-auto-answer/, "the accepted automatic answer is not pasted into the work item")
    const markers = await f.tracker.markers(id)
    assert.ok(markers.some((marker) => marker.marker === "Planned"))
    assert.deepEqual(markers.map((marker) => marker.marker), ["Planned"])
    const markerText = markers.map((marker) => marker.body).join("\n")
    assert.doesNotMatch(markerText, /secret-auto-answer|human-question|answer-rejected/, "nothing from the exchange log reaches tracker comments")
    assert.doesNotMatch(readFileSync(path.join(f.project, "tasks", readdirSync(path.join(f.project, "tasks")).find((name) => name.startsWith(`${id}-`))!), "utf8"), /secret-auto-answer/)

    // Exactly one questioner and one answerer child session, reused across exchanges and the human pause.
    const children = await childrenOf(sessionID)
    assert.equal(children.length, 2, "one questioner and one answerer session")
    const questioner = children.find((child) => (child.metadata?.devRover as { role?: string } | undefined)?.role === "auto-plan.questioner")
    const answerer = children.find((child) => (child.metadata?.devRover as { role?: string } | undefined)?.role === "auto-plan.answerer")
    assert.ok(questioner && answerer, JSON.stringify(children.map((child) => child.metadata)))
    assert.equal(questionerSessions.size, 1, "the same questioner session answered every exchange")
    assert.equal(answererSessions.size, 1, "the same answerer session answered every exchange")
    assert.deepEqual([...questionerSessions], [questioner.id])
    assert.deepEqual([...answererSessions], [answerer.id])
    assert.equal(questionerAnswers, 3, "one questioner session handled ordinary, sensitive and draft turns")
    assert.equal(answererAnswers, 1, "the sensitive question skipped the answerer")
    assert.equal(childSessionIds.filter((session) => session !== questioner.id).length, 0)
    for (const child of [questioner, answerer]) {
      assert.equal(child.parentID, sessionID, "the child is a native child of the plan session")
      assert.equal(child.model?.providerID, "fake", "the child inherits the plan session's model")
      assert.equal(child.model?.id, "fast", "the child inherits the plan session's model")
      const rules = new Map((child.permissions ?? []).map((rule) => [rule.action, rule.effect]))
      for (const action of ["question", "subagent", "edit", "shell"]) {
        assert.equal(rules.get(action), "deny", `${action} is denied in the read-only child`)
      }
    }
    assert.deepEqual(filesContaining(f.project, "secret-auto-answer"), [], "the exchange log is not written into the repository")

    // The main session received the auto-plan playbook and the auto-plan tool; the plan gate was used.
    const mainRequests = requestsOf(sessionID)
    const firstMain = mainRequests.find((request) => requestText(request).includes("start the automatic plan"))
    assert.ok(firstMain, "the main plan turn started")
    assert.ok(toolNames(firstMain!).includes(AUTO_PLAN_TOOL))
    assert.match(requestText(firstMain!), /dev-rover — Automatic Plan/)
    const entries = await host.session.instructions.entry.list({ sessionID }) as ReadonlyArray<{ key: string; value?: string }>
    assert.ok(!entries.some((entry) => entry.key === AUTO_PLAN_KEY), "the automatic plan entry leaves the session after the plan is submitted")
    const logs = await state.pluginContext!.storage.get(
      `projects/${projectKeyOf(f.project)}/auto-plan-log/${encodeURIComponent(id)}/${encodeURIComponent(sessionID)}`,
    ) as Array<{ type: string; question?: string; answer?: string; citations?: unknown[]; draft?: unknown }>
    assert.deepEqual(logs.map((entry) => entry.type), [
      "question", "answer",
      "question", "human-question", "human-answer",
      "draft",
    ])
    assert.ok(logs.some((entry) => entry.type === "answer" && entry.answer === "secret-auto-answer: reuse exportCsv" && entry.citations?.length === 3))
    assert.ok(logs.some((entry) => entry.type === "human-answer" && entry.answer === "Keep the public CSV endpoint contract."))
    assert.ok(logs.some((entry) => entry.type === "draft"))
  })

  it("stops before any child session opens when a declared directions group file is missing, writing nothing", async () => {
    const f = fixture({ group: true })
    const id = await draftTask(f.tracker)
    const before = readFileSync(path.join(f.project, "tasks", readdirSync(path.join(f.project, "tasks")).find((name) => name.startsWith(`${id}-`))!), "utf8")
    const sessionID = await mainSession(f.project, "main", false)
    state.script = commandReport

    await host.session.command({ sessionID, name: "dev-rover", text: `plan ${id} --auto` })
    const refusal = await assistantSays(sessionID, /automatic plan cannot start/)
    await host.session.wait({ sessionID })

    assert.match(refusal, /directions group "backend".*does not exist/)
    assert.deepEqual(await childrenOf(sessionID), [], "no questioner or answerer was opened")
    assert.equal((await f.tracker.fetch(id)).description, "## Summary\n\nTo do.")
    assert.deepEqual(await f.tracker.markers(id), [])
    const tasksFile = path.join(f.project, "tasks", readdirSync(path.join(f.project, "tasks")).find((name) => name.startsWith(`${id}-`))!)
    assert.equal(readFileSync(tasksFile, "utf8"), before, "no tracker or repository write happened")
    const scanned = await state.pluginContext!.storage.scan({ prefix: `projects/${projectKeyOf(f.project)}/auto-plan/` })
    assert.deepEqual(scanned.entries, [], "no automatic plan state was persisted")
  })

  it("leaves /dev-rover plan without --auto unchanged: no auto-plan tool, context, or child session", async () => {
    const f = fixture({ directions: "- Keep API responses stable.\n" })
    const id = await draftTask(f.tracker)
    const sessionID = await mainSession(f.project)
    state.script = (request) => {
      const report = commandReport(request)
      if (report) return report
      const last = request.body.messages?.at(-1)
      if (last?.role === "tool") return { text: "Planned." }
      if (toolNames(request).includes("dev_rover_plan")) {
        return { tool: { name: "dev_rover_plan", input: { title: "Export invoices as CSV", repos: ["."], sections } } }
      }
      return { text: "OK" }
    }

    await host.session.command({ sessionID, name: "dev-rover", text: `plan ${id}` })
    await until("the normal plan to be written", async () => ((await f.tracker.markers(id)).some((marker) => marker.marker === "Planned") ? true : undefined))
    await host.session.wait({ sessionID })

    assert.deepEqual(await childrenOf(sessionID), [], "a normal plan opens no automatic child session")
    const requests = requestsOf(sessionID)
    const turn = requests.find((request) => requestText(request).includes("start the plan of this work item"))
    assert.ok(turn, "the normal plan turn ran")
    assert.ok(!toolNames(turn!).includes(AUTO_PLAN_TOOL), "the normal plan tool set does not include the auto-plan tool")
    assert.match(requestText(turn!), /dev-rover — Plan/)
    assert.doesNotMatch(requestText(turn!), /dev-rover — Automatic Plan/)
    const entries = await host.session.instructions.entry.list({ sessionID }) as ReadonlyArray<{ key: string }>
    assert.ok(!entries.some((entry) => entry.key === AUTO_PLAN_KEY))
    assert.ok(requests.some((request) => toolNames(request).includes("dev_rover_plan")), "the normal plan tool is unchanged")
  })

  it("refuses dev_rover_auto_plan in a worker child and in a session that is not a plan", async () => {
    const f = fixture()
    const sessionID = await mainSession(f.project)
    const results: string[] = []
    state.script = (request) => {
      const last = request.body.messages?.at(-1)
      if (last?.role === "tool" && typeof last.content === "string") {
        results.push(last.content)
        return { text: "Understood" }
      }
      return { tool: { name: AUTO_PLAN_TOOL, input: {} } }
    }
    const child = await host.session.create({
      parentID: sessionID,
      title: "Fixture auto-plan child",
      metadata: { devRover: { role: "auto-plan.questioner" } },
    })
    // Offer the tool in both sessions so the refusal is exercised, not the withdrawal outside a plan.
    await host.session.instructions.entry.put({ sessionID: child.id, key: AUTO_PLAN_KEY, value: "fixture" })
    await host.session.prompt({ sessionID: child.id, text: "Try the write tool" })
    await host.session.wait({ sessionID: child.id })
    assert.equal(results.length, 1)
    assert.match(results[0]!, /worker or child session/)

    results.length = 0
    await host.session.instructions.entry.put({ sessionID, key: AUTO_PLAN_KEY, value: "fixture" })
    await host.session.prompt({ sessionID, text: "Try the write tool outside a plan" })
    await host.session.wait({ sessionID })
    assert.equal(results.length, 1)
    assert.match(results[0]!, /runs only in a \/dev-rover plan session/)

    // The child sessions are read-only by configuration.
    const denied = new Map(AUTO_PLAN_PERMISSIONS.map((rule) => [rule.action, rule.effect]))
    for (const action of ["question", "subagent", "edit", "shell"]) assert.equal(denied.get(action), "deny", action)
    assert.ok(existsSync(path.join(f.project, ".dev-rover", "config.jsonc")))
  })
})
