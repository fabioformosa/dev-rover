import assert from "node:assert/strict"
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs"
import path from "node:path"
import { describe, it } from "node:test"
import { LocalMdTracker } from "../../src/adapters/local-md.ts"
import { AUTO_PLAN_PERMISSIONS } from "../../src/plugin/auto-plan.ts"
import { AUTO_PLAN_KEY, AUTO_PLAN_TOOL } from "../../src/plugin/prompts.ts"
import type { LlmAnswer, LlmRequest } from "../support/fake-llm.ts"
import { commitFile, gitFixture } from "../support/git.ts"
import {
  type PermissionRequest,
  assistantSays,
  childrenOf,
  commandReport,
  history,
  host,
  mainSession,
  projectKeyOf,
  requestsOf,
  state,
  templates,
  until,
} from "../support/plugin-host.ts"

async function transcriptTexts(sessionID: string): Promise<string[]> {
  return (await history(sessionID))
    .filter((message) => message.type === "synthetic")
    .map((message) => message.text ?? "")
    .filter((text) => text.includes("dev-rover▸ transcript -"))
}

/** The plan session's transcript view, whether delivered into history or still a pending notice of the interrupted turn. */
async function sessionTranscriptTexts(sessionID: string): Promise<string[]> {
  const delivered = await transcriptTexts(sessionID)
  const pending = await host.session.inbox.list({ sessionID }) as Array<{ type: string; payload?: { text?: string; description?: string } }>
  const notices = pending
    .filter((item) => item.type === "synthetic")
    .map((item) => item.payload?.text ?? item.payload?.description ?? "")
    .filter((text) => text.includes("dev-rover▸ transcript -"))
  return [...delivered, ...notices]
}

/** Every synthetic line about the transcript, including a short failure notice instead of the heading. */
async function transcriptNotices(sessionID: string): Promise<string[]> {
  return (await history(sessionID))
    .filter((message) => message.type === "synthetic")
    .map((message) => message.text ?? "")
    .filter((text) => /dev-rover▸ transcript -|could not be shown/i.test(text))
}

function assertNoTranscriptInModelRequests(sessionID: string, secret: string): void {
  const requests = requestsOf(sessionID)
  assert.ok(requests.length > 0, "the plan session made model requests")
  for (const request of requests) {
    const text = requestText(request)
    assert.ok(!text.includes("dev-rover▸ transcript -"), "the transcript never re-enters a model request")
    assert.ok(!text.includes(secret), "transcript content never re-enters a model request")
  }
}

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

describe("plugin in OpenCode — automatic plan", { timeout: 900_000 }, () => {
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
        return { text: JSON.stringify({ type: "draft", confidence: 95, draft: { title: "Export invoices as CSV", repos: ["."], sections } }) }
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
      const rules = child.permissions ?? []
      for (const action of ["question", "subagent", "edit", "shell", "webfetch", "websearch"]) {
        assert.ok(rules.some((rule) => rule.action === action && rule.resource === "*" && rule.effect === "deny"), `${action} is denied in the read-only child`)
      }
      assert.ok(rules.some((rule) => rule.action === "external_directory" && rule.resource === "*" && rule.effect === "deny"), "external directory access is denied by default")
      const allowed = rules.filter((rule) => rule.action === "external_directory" && rule.effect === "allow")
      assert.deepEqual(allowed.map((rule) => rule.resource), [`${f.project.replaceAll("\\", "/")}/*`], "the project directory is the only scoped external allow")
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
    ) as Array<{ type: string; question?: string; category?: string; reason?: string; answer?: string; reversibility?: string; citations?: unknown[]; draft?: { title?: string } }>
    assert.deepEqual(logs.map((entry) => entry.type), [
      "question", "answer",
      "question", "human-question", "human-answer",
      "draft",
    ])
    const [firstQuestion, answerEntry, secondQuestion, humanQuestion, humanAnswer, draftEntry] = logs
    assert.ok(firstQuestion?.type === "question")
    assert.equal(firstQuestion.question, "Which helper should export use?")
    assert.equal(firstQuestion.category, "ordinary")
    assert.ok(answerEntry?.type === "answer")
    assert.equal(answerEntry.question, "Which helper should export use?")
    assert.equal(answerEntry.answer, "secret-auto-answer: reuse exportCsv")
    assert.equal(answerEntry.reversibility, "reversible")
    assert.deepEqual(answerEntry.citations, [
      { kind: "direction", path: ".dev-rover/directions.md", quote: "Export files stay deterministic." },
      { kind: "code", path: "src/export.ts", startLine: 1, endLine: 3, excerpt: "return rows.join(',')" },
      { kind: "container", path: "parent.description", quote: "Exports stay in the billing boundary." },
    ])
    assert.ok(secondQuestion?.type === "question")
    assert.equal(secondQuestion.question, "Which API contract should the export expose?")
    assert.equal(secondQuestion.category, "contract")
    assert.ok(humanQuestion?.type === "human-question")
    assert.equal(humanQuestion.question, "Which API contract should the export expose?")
    assert.equal(humanQuestion.reason, "sensitive")
    assert.equal(humanQuestion.category, "contract")
    assert.ok(humanAnswer?.type === "human-answer")
    assert.equal(humanAnswer.question, "Which API contract should the export expose?")
    assert.equal(humanAnswer.answer, "Keep the public CSV endpoint contract.")
    assert.ok(draftEntry?.type === "draft")
    assert.equal(draftEntry.draft?.title, "Export invoices as CSV")

    // The plan session shows one chronological read-only transcript after the plan is written.
    const transcripts = await transcriptTexts(sessionID)
    assert.equal(transcripts.length, 1, "one transcript message in the plan session")
    const transcript = transcripts[0]!
    assert.ok(transcript.startsWith(`▤ dev-rover▸ transcript - ${id} automatic plan\n\n**Question** (ordinary)\nWhich helper should export use?`))
    const order = [
      "Which helper should export use?",
      "secret-auto-answer: reuse exportCsv",
      ".dev-rover/directions.md",
      "Export files stay deterministic.",
      "src/export.ts:1-3",
      "return rows.join(',')",
      "parent.description",
      "Exports stay in the billing boundary.",
      "Blocking question: Which API contract should the export expose?",
      "Human answer: Keep the public CSV endpoint contract.",
    ]
    let from = -1
    for (const piece of order) {
      const at = transcript.indexOf(piece, from + 1)
      assert.ok(at > from, `${piece} appears in recorded order`)
      from = at
    }
    assert.doesNotMatch(transcript, /Export invoices as CSV/, "the draft and gate outcome are not part of the transcript")
    assert.doesNotMatch(transcript, /Planned with the template/, "the approval gate outcome is not part of the transcript")
    assert.ok(mainRequests.some((request) => requestText(request).includes("Written:")), "the main model made a follow-up request after the transcript was posted")
    assertNoTranscriptInModelRequests(sessionID, "secret-auto-answer")
    assert.deepEqual(filesContaining(f.project, "dev-rover▸ transcript -"), [], "the transcript is not written into repository files")
    assert.deepEqual(filesContaining(f.project, "secret-auto-answer"), [])
  })

  it("gives the auto-plan questioner the plan-phase skills while the answerer keeps its unchanged context", async () => {
    const f = fixture({
      directions: "- Export files stay deterministic.\n",
      source: "export function exportCsv(rows: string[]) {\n  return rows.join(',')\n}\n",
    })
    const skills = [
      ["interview-me", "INTERVIEW-ME-SKILL-MARKER"],
      ["spec-driven-development", "SPEC-DRIVEN-SKILL-MARKER"],
      ["planning-and-task-breakdown", "PLAN-TASKS-SKILL-MARKER"],
    ] as const
    for (const [id, marker] of skills) {
      mkdirSync(path.join(f.project, ".opencode", "skills", id), { recursive: true })
      commitFile(f.project, `.opencode/skills/${id}/SKILL.md`, `---\nname: ${id}\ndescription: Fixture skill ${id}.\n---\n\n${marker}\n`)
    }
    const id = await draftTask(f.tracker, "Skilled export invoices")
    const sessionID = await mainSession(f.project)
    let questionerCalls = 0
    state.script = (request) => {
      const text = requestText(request)
      if (text.includes("Auto-plan Questioner")) {
        questionerCalls++
        if (questionerCalls === 1) {
          return { text: JSON.stringify({ type: "question", question: "Which helper should export use?", category: "ordinary" }) }
        }
        return { text: JSON.stringify({ type: "draft", confidence: 95, draft: { title: "Export invoices as CSV", repos: ["."], sections } }) }
      }
      if (text.includes("Auto-plan Answerer")) {
        return {
          text: JSON.stringify({
            answer: "Reuse exportCsv.",
            reversibility: "reversible",
            citations: [{ kind: "code", path: "src/export.ts", startLine: 1, endLine: 3, excerpt: "return rows.join(',')" }],
          }),
        }
      }
      const last = request.body.messages?.at(-1)
      const lastText = messageText(request, true)
      if (last?.role === "tool") {
        if (lastText.includes('"status":"draft"')) {
          const result = JSON.parse(lastText) as { draft: unknown }
          return { tool: { name: "dev_rover_plan", input: result.draft } }
        }
        return { text: "Plan complete." }
      }
      return { tool: { name: AUTO_PLAN_TOOL, input: {} } }
    }

    await host.session.command({ sessionID, name: "dev-rover", text: `plan ${id} --auto` })
    await until("the skilled automatic plan to be written", async () => ((await f.tracker.markers(id)).some((marker) => marker.marker === "Planned") ? true : undefined))
    await host.session.wait({ sessionID })

    const children = await childrenOf(sessionID)
    const questioner = children.find((child) => (child.metadata?.devRover as { role?: string } | undefined)?.role === "auto-plan.questioner")
    const answerer = children.find((child) => (child.metadata?.devRover as { role?: string } | undefined)?.role === "auto-plan.answerer")
    assert.ok(questioner && answerer)
    const entryText = async (sessionID: string) => ((await host.session.instructions.entry.list({ sessionID })) as ReadonlyArray<{ key: string; value?: string }>)
      .map((entry) => entry.value ?? "").join("\n")
    const questionerEntry = await entryText(questioner.id)
    const answererEntry = await entryText(answerer.id)
    for (const [skillId, marker] of skills) {
      assert.match(questionerEntry, new RegExp(marker), `${skillId} is in the questioner context`)
      assert.ok(requestsOf(questioner.id).some((request) => requestText(request).includes(marker)), `${skillId} reaches the questioner model`)
      assert.doesNotMatch(answererEntry, new RegExp(marker), `${skillId} stays out of the answerer context`)
      assert.ok(!requestsOf(answerer.id).some((request) => requestText(request).includes(marker)), `${skillId} stays out of the answerer model`)
    }
    assert.match(questionerEntry, /# Skills of your role/)
    assert.doesNotMatch(answererEntry, /# Skills of your role/)
    assert.match(questionerEntry, /interview-me/)
    assert.match(questionerEntry, /Auto-plan Questioner/)
    assert.match(answererEntry, /Auto-plan Answerer/)
    const promptText = (requests: readonly LlmRequest[]) => requests
      .flatMap((request) => request.body.messages ?? [])
      .map((message) => typeof message.content === "string" ? message.content : JSON.stringify(message.content ?? ""))
      .join("\n")
    const questionerRequests = promptText(requestsOf(questioner.id))
    const answererRequests = promptText(requestsOf(answerer.id))
    assert.match(questionerRequests, /"type":"draft","confidence":95/, "the questioner model receives the draft shape with confidence")
    assert.match(questionerRequests, /"confidence" is an integer from 0 to 100/, "the questioner model receives the confidence type and range")
    assert.match(questionerRequests, /Follow the interview-me skill for the interview/, "the questioner model is told to follow interview-me")
    assert.doesNotMatch(answererRequests, /"type":"draft"/, "the answerer model receives no draft turn protocol")
    assert.doesNotMatch(answererRequests, /"confidence"/, "the answerer model receives no confidence field")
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
    assert.deepEqual(await transcriptNotices(sessionID), [], "a normal conversational plan shows no transcript or transcript notice")
  })

  it("shows the transcript after a declined approval gate without touching the work item, tracker or repository", async () => {
    const f = fixture({
      directions: "- Keep API responses stable.\n- Export files stay deterministic.\n",
      source: "export function exportCsv(rows: string[]) {\n  return rows.join(',')\n}\n",
    })
    const id = await draftTask(f.tracker, "Declined export invoices")
    const sessionID = await mainSession(f.project, "main", false)
    let questionerCalls = 0
    state.script = (request) => {
      const text = requestText(request)
      if (text.includes("Auto-plan Questioner")) {
        questionerCalls++
        if (questionerCalls === 1) {
          return { text: JSON.stringify({ type: "question", question: "Which helper should export use?", category: "ordinary" }) }
        }
        return { text: JSON.stringify({ type: "draft", confidence: 95, draft: { title: "Export invoices as CSV", repos: ["."], sections } }) }
      }
      if (text.includes("Auto-plan Answerer")) {
        return {
          text: JSON.stringify({
            answer: "secret-declined-answer: reuse exportCsv",
            reversibility: "reversible",
            citations: [{ kind: "code", path: "src/export.ts", startLine: 1, endLine: 3, excerpt: "return rows.join(',')" }],
          }),
        }
      }
      const last = request.body.messages?.at(-1)
      const lastText = messageText(request, true)
      if (last?.role === "tool") {
        if (lastText.includes("did not approve")) return { text: "Plan failed." }
        if (lastText.includes('"status":"draft"')) {
          const result = JSON.parse(lastText) as { draft: unknown }
          return { tool: { name: "dev_rover_plan", input: result.draft } }
        }
        return { text: "Plan failed." }
      }
      return { tool: { name: AUTO_PLAN_TOOL, input: {} } }
    }

    await host.session.command({ sessionID, name: "dev-rover", text: `plan ${id} --auto` })
    const approval = await until("the plan approval", async () => (await host.permission.list({ sessionID }))
      .find((request: PermissionRequest) => request.action === "dev-rover.plan"))
    const summary = String(approval.metadata?.summary ?? "")
    assert.doesNotMatch(summary, /secret-declined-answer/, "the transcript stays out of the approval gate summary")
    assert.doesNotMatch(summary, /dev-rover▸ transcript -/, "the transcript stays out of the approval gate summary")
    await host.permission.reply({ sessionID, requestID: approval.id, decision: "reject" })
    await until("the transcript after the declined gate", async () => (await transcriptTexts(sessionID)).length > 0 ? true : undefined)
    await host.session.wait({ sessionID })

    const transcripts = await transcriptTexts(sessionID)
    assert.equal(transcripts.length, 1, "one transcript message after the declined gate")
    const transcript = transcripts[0]!
    assert.match(transcript, /Which helper should export use\?/)
    assert.match(transcript, /secret-declined-answer: reuse exportCsv/)
    assert.match(transcript, /src\/export\.ts:1-3[\s\S]+return rows\.join\(','\)/)
    assert.doesNotMatch(transcript, /Export invoices as CSV/, "the gate outcome is not part of the transcript")
    const requests = requestsOf(sessionID)
    assert.ok(requests.some((request) => messageText(request, true).includes("did not approve")), "the main model made a follow-up request after the transcript was posted")
    assertNoTranscriptInModelRequests(sessionID, "secret-declined-answer")
    const task = await f.tracker.fetch(id)
    assert.equal(task.title, "Declined export invoices", "the declined plan changed no title")
    assert.equal(task.description, "## Summary\n\nTo do.", "the declined plan changed no description")
    assert.deepEqual(await f.tracker.markers(id), [], "the declined plan wrote no tracker comment or transition")
    assert.deepEqual(filesContaining(f.project, "secret-declined-answer"), [], "the transcript is not written into repository files")
    assert.deepEqual(filesContaining(f.project, "dev-rover▸ transcript -"), [])
  })

  it("shows the transcript once when the automatic plan stops with an error, without changing the outcome or recording", async () => {
    const f = fixture({
      directions: "- Export files stay deterministic.\n",
      source: "export function exportCsv(rows: string[]) {\n  return rows.join(',')\n}\n",
    })
    const id = await draftTask(f.tracker, "Failing export invoices")
    const sessionID = await mainSession(f.project)
    let questionerCalls = 0
    state.script = (request) => {
      const text = requestText(request)
      if (text.includes("Auto-plan Questioner")) {
        questionerCalls++
        if (questionerCalls === 1) {
          return { text: JSON.stringify({ type: "question", question: "Which helper should export use?", category: "ordinary" }) }
        }
        return { text: "not json" }
      }
      if (text.includes("Auto-plan Answerer")) {
        return {
          text: JSON.stringify({
            answer: "secret-error-answer: reuse exportCsv",
            reversibility: "reversible",
            citations: [{ kind: "code", path: "src/export.ts", startLine: 1, endLine: 3, excerpt: "return rows.join(',')" }],
          }),
        }
      }
      const last = request.body.messages?.at(-1)
      const lastText = messageText(request, true)
      if (last?.role === "tool") {
        if (lastText.includes('"status":"error"')) return { text: "Plan failed." }
        return { text: "Unexpected." }
      }
      return { tool: { name: AUTO_PLAN_TOOL, input: {} } }
    }

    await host.session.command({ sessionID, name: "dev-rover", text: `plan ${id} --auto` })
    await until("the transcript after the error stop", async () => (await transcriptTexts(sessionID)).length > 0 ? true : undefined)
    await host.session.wait({ sessionID })

    assert.equal(requestsOf(sessionID).length, 2, "showing the transcript added no model turn")
    const transcripts = await transcriptTexts(sessionID)
    assert.equal(transcripts.length, 1, "one transcript message at the error stop")
    const transcript = transcripts[0]!
    assert.ok(transcript.startsWith(`▤ dev-rover▸ transcript - ${id} automatic plan\n\n`))
    assert.match(transcript, /Which helper should export use\?/)
    assert.match(transcript, /secret-error-answer: reuse exportCsv/)
    assert.match(transcript, /src\/export\.ts:1-3[\s\S]+return rows\.join\(','\)/)

    const task = await f.tracker.fetch(id)
    assert.equal(task.title, "Failing export invoices", "the errored plan changed no title")
    assert.equal(task.description, "## Summary\n\nTo do.", "the errored plan changed no description")
    assert.deepEqual(await f.tracker.markers(id), [], "the errored plan wrote no tracker comment or transition")
    assert.deepEqual(filesContaining(f.project, "secret-error-answer"), [], "the transcript is not written into repository files")
    assert.deepEqual(filesContaining(f.project, "dev-rover▸ transcript -"), [])
    const prefix = `projects/${projectKeyOf(f.project)}`
    const record = await state.pluginContext!.storage.get(`${prefix}/auto-plan/${encodeURIComponent(id)}/${encodeURIComponent(sessionID)}`) as { status: string }
    assert.equal(record.status, "failed")
    const logs = await state.pluginContext!.storage.get(`${prefix}/auto-plan-log/${encodeURIComponent(id)}/${encodeURIComponent(sessionID)}`) as Array<{ type: string }>
    assert.deepEqual(logs.map((entry) => entry.type), ["question", "answer", "error"], "showing the transcript changed no recording")
  })

  it("shows no transcript while paused on a blocking question or after a retried draft rejection, then shows the intervention when the plan ends", async () => {
    const f = fixture()
    const id = await draftTask(f.tracker, "Paused export invoices")
    const sessionID = await mainSession(f.project)
    let questionerCalls = 0
    let draftFromTool: unknown
    state.script = (request) => {
      const text = requestText(request)
      if (text.includes("Auto-plan Questioner")) {
        questionerCalls++
        if (questionerCalls === 1) {
          return { text: JSON.stringify({ type: "question", question: "Which API contract should the export expose?", category: "contract" }) }
        }
        if (questionerCalls === 2) {
          return { text: JSON.stringify({ type: "draft", confidence: 95, draft: { title: "", repos: [], sections: { Summary: "TBD" } } }) }
        }
        return { text: JSON.stringify({ type: "draft", confidence: 95, draft: { title: "Export invoices as CSV", repos: ["."], sections } }) }
      }
      const last = request.body.messages?.at(-1)
      const lastText = messageText(request, true)
      if (last?.role === "tool") {
        if (lastText.includes('"status":"question"')) return { text: "Waiting for the human." }
        if (lastText.includes('"status":"draft"')) {
          const result = JSON.parse(lastText) as { draft: unknown }
          draftFromTool = result.draft
          return { text: "Draft ready." }
        }
        if (lastText.startsWith("Written:")) return { text: "Plan complete." }
        return { text: "Continue." }
      }
      if (lastText.includes("Keep the public CSV endpoint contract.")) {
        return { tool: { name: AUTO_PLAN_TOOL, input: { answer: "Keep the public CSV endpoint contract." } } }
      }
      if (lastText.includes("Submit the ready plan.")) {
        return { tool: { name: "dev_rover_plan", input: draftFromTool } }
      }
      return { tool: { name: AUTO_PLAN_TOOL, input: {} } }
    }

    await host.session.command({ sessionID, name: "dev-rover", text: `plan ${id} --auto` })
    await assistantSays(sessionID, /Waiting for the human\./)
    await host.session.wait({ sessionID })
    assert.deepEqual(await transcriptNotices(sessionID), [], "no transcript while paused on the blocking question")
    assert.equal((await f.tracker.fetch(id)).description, "## Summary\n\nTo do.")

    await host.session.prompt({ sessionID, text: "Keep the public CSV endpoint contract." })
    await assistantSays(sessionID, /Draft ready\./)
    await host.session.wait({ sessionID })
    assert.deepEqual(await transcriptNotices(sessionID), [], "no transcript after a retried draft rejection before the gate")
    const prefix = `projects/${projectKeyOf(f.project)}`
    const logsBeforeGate = await state.pluginContext!.storage.get(`${prefix}/auto-plan-log/${encodeURIComponent(id)}/${encodeURIComponent(sessionID)}`) as Array<{ type: string }>
    assert.deepEqual(logsBeforeGate.map((entry) => entry.type), ["question", "human-question", "human-answer", "draft-rejected", "draft"])

    await host.session.prompt({ sessionID, text: "Submit the ready plan." })
    await until("the plan to be written", async () => ((await f.tracker.markers(id)).some((marker) => marker.marker === "Planned") ? true : undefined))
    await host.session.wait({ sessionID })

    const transcripts = await transcriptTexts(sessionID)
    assert.equal(transcripts.length, 1, "one transcript message when the dialogue ends")
    const transcript = transcripts[0]!
    assert.match(transcript, /Blocking question: Which API contract should the export expose\?/)
    assert.match(transcript, /Human answer: Keep the public CSV endpoint contract\./)
    assert.doesNotMatch(transcript, /TBD|Summary is required|Draft ready\./, "the retried rejection and the draft are not part of the transcript")
  })

  it("shows the transcript when the human stops the automatic plan at the exchange cap", async () => {
    const f = fixture({
      directions: "- Export files stay deterministic.\n",
      source: "export function exportCsv(rows: string[]) {\n  return rows.join(',')\n}\n",
    })
    const id = await draftTask(f.tracker, "Stopped export invoices")
    const sessionID = await mainSession(f.project)
    const recordKey = `projects/${projectKeyOf(f.project)}/auto-plan/${encodeURIComponent(id)}/${encodeURIComponent(sessionID)}`
    let questionerCalls = 0
    state.script = async (request) => {
      const text = requestText(request)
      if (text.includes("Auto-plan Questioner")) {
        questionerCalls++
        return { text: JSON.stringify({ type: "question", question: `Question ${questionerCalls}?`, category: "ordinary" }) }
      }
      if (text.includes("Auto-plan Answerer")) {
        return {
          text: JSON.stringify({
            answer: "secret-cap-answer: reuse exportCsv",
            reversibility: "reversible",
            citations: [{ kind: "code", path: "src/export.ts", startLine: 1, endLine: 3, excerpt: "return rows.join(',')" }],
          }),
        }
      }
      const last = request.body.messages?.at(-1)
      const lastText = messageText(request, true)
      if (last?.role === "tool") {
        if (lastText.includes('"reason":"cap"')) return { tool: { name: AUTO_PLAN_TOOL, input: { answer: "stop" } } }
        if (lastText.includes('"status":"stopped"')) return { text: "Stopped." }
        return { text: "Continue." }
      }
      // Shrink the exchange cap of this fixture plan so the stop is reached with one exchange.
      const record = await state.pluginContext!.storage.get(recordKey) as Record<string, unknown>
      await state.pluginContext!.storage.set(recordKey, { ...record, cap: 1 } as never)
      return { tool: { name: AUTO_PLAN_TOOL, input: {} } }
    }

    await host.session.command({ sessionID, name: "dev-rover", text: `plan ${id} --auto` })
    await assistantSays(sessionID, /Stopped\./)
    await host.session.wait({ sessionID })

    const transcripts = await transcriptTexts(sessionID)
    assert.equal(transcripts.length, 1, "one transcript message at the human stop")
    const transcript = transcripts[0]!
    assert.match(transcript, /Question 1\?/)
    assert.match(transcript, /secret-cap-answer: reuse exportCsv/)
    assert.match(transcript, /Blocking question: Reached 1 exchanges\. Continue with another block of 25 or stop\?/)
    assert.match(transcript, /Human answer: stop/)
    const record = await state.pluginContext!.storage.get(recordKey) as { status: string }
    assert.equal(record.status, "stopped")
    assert.deepEqual(await f.tracker.markers(id), [], "the stopped plan wrote no tracker comment or transition")
  })

  it("reports a short failure line without changing the written outcome when the recording cannot be read", async () => {
    const f = fixture({
      directions: "- Export files stay deterministic.\n",
      source: "export function exportCsv(rows: string[]) {\n  return rows.join(',')\n}\n",
    })
    const id = await draftTask(f.tracker, "Unreadable transcript")
    const sessionID = await mainSession(f.project)
    let storage: { get(key: string): Promise<unknown> } | undefined
    let originalGet: ((key: string) => Promise<unknown>) | undefined
    let broke = false
    let questionerCalls = 0
    state.script = (request) => {
      const text = requestText(request)
      if (text.includes("Auto-plan Questioner")) {
        questionerCalls++
        if (questionerCalls === 1) {
          return { text: JSON.stringify({ type: "question", question: "Which helper should export use?", category: "ordinary" }) }
        }
        return { text: JSON.stringify({ type: "draft", confidence: 95, draft: { title: "Export invoices as CSV", repos: ["."], sections } }) }
      }
      if (text.includes("Auto-plan Answerer")) {
        return {
          text: JSON.stringify({
            answer: "secret-failure-answer: reuse exportCsv",
            reversibility: "reversible",
            citations: [{ kind: "code", path: "src/export.ts", startLine: 1, endLine: 3, excerpt: "return rows.join(',')" }],
          }),
        }
      }
      const last = request.body.messages?.at(-1)
      const lastText = messageText(request, true)
      if (last?.role === "tool") {
        if (lastText.includes('"status":"draft"')) {
          const result = JSON.parse(lastText) as { draft: unknown }
          storage = state.pluginContext!.storage as unknown as { get(key: string): Promise<unknown> }
          originalGet = storage.get.bind(storage)
          const get = originalGet
          storage.get = async (key: string) => {
            if (key.includes("/auto-plan-log/")) throw new Error("recording unavailable")
            return get(key)
          }
          broke = true
          return { tool: { name: "dev_rover_plan", input: result.draft } }
        }
        return { text: "Plan complete." }
      }
      return { tool: { name: AUTO_PLAN_TOOL, input: {} } }
    }

    try {
      await host.session.command({ sessionID, name: "dev-rover", text: `plan ${id} --auto` })
      await until("the plan to be written", async () => ((await f.tracker.markers(id)).some((marker) => marker.marker === "Planned") ? true : undefined))
      await until("the transcript failure line", async () => {
        const lines = (await history(sessionID)).filter((message) => message.type === "synthetic").map((message) => message.text ?? "")
        return lines.some((line) => /could not be shown/i.test(line)) ? true : undefined
      })
      await host.session.wait({ sessionID })
    } finally {
      if (broke && storage && originalGet) storage.get = originalGet
    }
    assert.ok(originalGet, "the recording read was made unreadable")
    const readOriginal = originalGet

    const task = await f.tracker.fetch(id)
    assert.equal(task.status, "ready", "the written plan outcome is unchanged")
    assert.equal(task.title, "Export invoices as CSV")
    assert.deepEqual((await f.tracker.markers(id)).map((marker) => marker.marker), ["Planned"])
    const lines = (await history(sessionID)).filter((message) => message.type === "synthetic").map((message) => message.text ?? "")
    const failures = lines.filter((line) => /could not be shown/i.test(line))
    assert.equal(failures.length, 1, "one short failure line in the plan session")
    assert.ok(failures[0]!.startsWith(`🟥 dev-rover▸ transcript - ${id} automatic plan\n\nthe transcript could not be shown: `))
    assert.ok(!failures[0]!.includes("secret-failure-answer"), "the failure line carries no transcript content")
    assert.ok(!(await history(sessionID)).some((message) => (message.text ?? "").includes("secret-failure-answer")), "the unreadable transcript content never reached the session")
    const logs = await readOriginal(`projects/${projectKeyOf(f.project)}/auto-plan-log/${encodeURIComponent(id)}/${encodeURIComponent(sessionID)}`) as Array<{ type: string }>
    assert.deepEqual(logs.map((entry) => entry.type), ["question", "answer", "draft"], "the recording stays untouched")
    assert.deepEqual(filesContaining(f.project, "secret-failure-answer"), [])
  })

  it("shows the transcript once when the automatic plan is interrupted during a child turn, leaving the outcome unchanged", async () => {
    const f = fixture({
      directions: "- Export files stay deterministic.\n",
      source: "export function exportCsv(rows: string[]) {\n  return rows.join(',')\n}\n",
    })
    const id = await draftTask(f.tracker, "Interrupted export invoices")
    const sessionID = await mainSession(f.project)
    let questionerCalls = 0
    let enteredSecondQuestioner!: () => void
    const secondQuestionerStarted = new Promise<void>((resolve) => { enteredSecondQuestioner = resolve })
    let releaseQuestioner: ((answer: LlmAnswer) => void) | undefined
    state.script = (request) => {
      const text = requestText(request)
      if (text.includes("Auto-plan Questioner")) {
        questionerCalls++
        if (questionerCalls === 1) {
          return { text: JSON.stringify({ type: "question", question: "Which helper should export use?", category: "ordinary" }) }
        }
        enteredSecondQuestioner()
        return new Promise<LlmAnswer>((resolve) => { releaseQuestioner = resolve })
      }
      if (text.includes("Auto-plan Answerer")) {
        return {
          text: JSON.stringify({
            answer: "secret-interrupted-answer: reuse exportCsv",
            reversibility: "reversible",
            citations: [{ kind: "code", path: "src/export.ts", startLine: 1, endLine: 3, excerpt: "return rows.join(',')" }],
          }),
        }
      }
      const last = request.body.messages?.at(-1)
      if (last?.role === "tool") return { text: "Plan interrupted." }
      return { tool: { name: AUTO_PLAN_TOOL, input: {} } }
    }

    try {
      await host.session.command({ sessionID, name: "dev-rover", text: `plan ${id} --auto` })
      await secondQuestionerStarted
      const interrupted = await host.session.interrupt({ sessionID })
      assert.equal(interrupted.interrupted, true, "the main plan turn was interrupted")
      await until("the transcript after the interruption", async () => (await sessionTranscriptTexts(sessionID)).length > 0 ? true : undefined, 30_000)
      await host.session.wait({ sessionID })
    } finally {
      releaseQuestioner?.({ text: JSON.stringify({ type: "draft", confidence: 95, draft: { title: "Late export draft", repos: ["."], sections } }) })
    }

    assert.equal(requestsOf(sessionID).length, 1, "showing the transcript added no model turn")
    const transcripts = await sessionTranscriptTexts(sessionID)
    assert.equal(transcripts.length, 1, "one transcript message at the interruption")
    const transcript = transcripts[0]!
    assert.ok(transcript.startsWith(`▤ dev-rover▸ transcript - ${id} automatic plan\n\n`))
    assert.match(transcript, /Which helper should export use\?/)
    assert.match(transcript, /secret-interrupted-answer: reuse exportCsv/)
    assert.match(transcript, /src\/export\.ts:1-3[\s\S]+return rows\.join\(','\)/)
    assert.doesNotMatch(transcript, /Late export draft/, "the interrupted child turn is not recorded")

    const task = await f.tracker.fetch(id)
    assert.equal(task.title, "Interrupted export invoices", "the interrupted plan changed no title")
    assert.equal(task.description, "## Summary\n\nTo do.", "the interrupted plan changed no description")
    assert.deepEqual(await f.tracker.markers(id), [], "the interrupted plan wrote no tracker comment or transition")
    assert.deepEqual(filesContaining(f.project, "secret-interrupted-answer"), [], "the transcript is not written into repository files")
    assert.deepEqual(filesContaining(f.project, "dev-rover▸ transcript -"), [])
    const prefix = `projects/${projectKeyOf(f.project)}`
    const record = await state.pluginContext!.storage.get(`${prefix}/auto-plan/${encodeURIComponent(id)}/${encodeURIComponent(sessionID)}`) as { status: string; draft?: unknown }
    assert.equal(record.status, "failed", "the interrupted plan stopped without a draft")
    assert.equal(record.draft, undefined)
    const logs = await state.pluginContext!.storage.get(`${prefix}/auto-plan-log/${encodeURIComponent(id)}/${encodeURIComponent(sessionID)}`) as Array<{ type: string }>
    assert.deepEqual(logs.map((entry) => entry.type), ["question", "answer", "error"], "the transcript view changed no recorded entry")
    assert.equal((await sessionTranscriptTexts(sessionID)).length, 1, "the transcript stays once in the plan session")
  })

  it("shows the transcript for an automatic plan amendment without leaking it into the work item, amendment comment or repository", async () => {
    const f = fixture({
      directions: "- Export files stay deterministic.\n",
      source: "export function exportCsv(rows: string[]) {\n  return rows.join(',')\n}\n",
    })
    const id = await draftTask(f.tracker, "Amended export invoices")
    await f.tracker.comment(id, "Stopped", "The run stopped: which currency format?", { v: 1, seq: 1, step: "dev", policy: {}, status: "stopped" })
    const sessionID = await mainSession(f.project, "main", false)
    let questionerCalls = 0
    state.script = (request) => {
      const text = requestText(request)
      if (text.includes("Auto-plan Questioner")) {
        questionerCalls++
        if (questionerCalls === 1) {
          return { text: JSON.stringify({ type: "question", question: "Which helper should export use?", category: "ordinary" }) }
        }
        return {
          text: JSON.stringify({
            type: "draft",
            confidence: 95,
            draft: {
              title: "Export invoices as CSV",
              repos: ["."],
              sections,
              amendment: "Closes the currency gap with the recorded helper decision.",
            },
          }),
        }
      }
      if (text.includes("Auto-plan Answerer")) {
        return {
          text: JSON.stringify({
            answer: "secret-amendment-answer: reuse exportCsv",
            reversibility: "reversible",
            citations: [{ kind: "code", path: "src/export.ts", startLine: 1, endLine: 3, excerpt: "return rows.join(',')" }],
          }),
        }
      }
      const last = request.body.messages?.at(-1)
      const lastText = messageText(request, true)
      if (last?.role === "tool") {
        if (lastText.includes('"status":"draft"')) {
          const result = JSON.parse(lastText) as { draft: unknown }
          return { tool: { name: "dev_rover_plan", input: result.draft } }
        }
        return { text: "Plan complete." }
      }
      return { tool: { name: AUTO_PLAN_TOOL, input: {} } }
    }

    await host.session.command({ sessionID, name: "dev-rover", text: `plan ${id} --auto` })
    const approval = await until("the plan approval", async () => (await host.permission.list({ sessionID }))
      .find((request: PermissionRequest) => request.action === "dev-rover.plan"))
    const summary = String(approval.metadata?.summary ?? "")
    assert.match(summary, /Amend the plan of/, "the plan runs as an amendment")
    const secretPieces = [
      "dev-rover▸ transcript -",
      "secret-amendment-answer",
      "Which helper should export use?",
      "return rows.join(',')",
    ]
    for (const piece of secretPieces) {
      assert.ok(!summary.includes(piece), `the approval gate summary omits transcript content: ${piece}`)
    }
    await host.permission.reply({ sessionID, requestID: approval.id, decision: "once" })
    await until("the Plan amendment comment", async () => ((await f.tracker.markers(id)).some((marker) => marker.marker === "Plan amendment") ? true : undefined))
    await host.session.wait({ sessionID })

    const task = await f.tracker.fetch(id)
    assert.equal(task.title, "Export invoices as CSV")
    for (const piece of secretPieces) {
      assert.ok(!task.description.includes(piece), `the work item description omits transcript content: ${piece}`)
    }
    const markers = await f.tracker.markers(id)
    const amendment = markers.find((marker) => marker.marker === "Plan amendment")
    assert.ok(amendment, "the Plan amendment comment was written")
    assert.match(amendment.body, /Closes the currency gap/)
    const markerText = markers.map((marker) => marker.body).join("\n")
    for (const piece of secretPieces) {
      assert.ok(!markerText.includes(piece), `tracker comments omit transcript content: ${piece}`)
    }
    const tasksText = readFileSync(path.join(f.project, "tasks", readdirSync(path.join(f.project, "tasks")).find((name) => name.startsWith(`${id}-`))!), "utf8")
    for (const piece of secretPieces) {
      assert.ok(!tasksText.includes(piece), `tracker files omit transcript content: ${piece}`)
    }
    assert.deepEqual(filesContaining(f.project, "dev-rover▸ transcript -"), [], "the transcript is not written into repository files")
    assert.deepEqual(filesContaining(f.project, "secret-amendment-answer"), [])
    const transcripts = await transcriptTexts(sessionID)
    assert.equal(transcripts.length, 1, "the plan session shows the transcript")
    assert.match(transcripts[0]!, /secret-amendment-answer: reuse exportCsv/)
    assert.match(transcripts[0]!, /return rows\.join\(','\)/)
  })

  it("shows the transcript only once when the same automatic plan reaches a terminal outcome twice", async () => {
    const f = fixture({
      directions: "- Export files stay deterministic.\n",
      source: "export function exportCsv(rows: string[]) {\n  return rows.join(',')\n}\n",
    })
    const id = await draftTask(f.tracker, "Resubmitted export invoices")
    const sessionID = await mainSession(f.project, "main", false)
    let questionerCalls = 0
    let draftFromTool: unknown
    state.script = (request) => {
      const text = requestText(request)
      if (text.includes("Auto-plan Questioner")) {
        questionerCalls++
        if (questionerCalls === 1) {
          return { text: JSON.stringify({ type: "question", question: "Which helper should export use?", category: "ordinary" }) }
        }
        return { text: JSON.stringify({ type: "draft", confidence: 95, draft: { title: "Export invoices as CSV", repos: ["."], sections } }) }
      }
      if (text.includes("Auto-plan Answerer")) {
        return {
          text: JSON.stringify({
            answer: "secret-guard-answer: reuse exportCsv",
            reversibility: "reversible",
            citations: [{ kind: "code", path: "src/export.ts", startLine: 1, endLine: 3, excerpt: "return rows.join(',')" }],
          }),
        }
      }
      const last = request.body.messages?.at(-1)
      const lastText = messageText(request, true)
      if (lastText.includes("Submit the plan again.")) return { tool: { name: "dev_rover_plan", input: draftFromTool } }
      if (last?.role === "tool") {
        if (lastText.includes("did not approve")) return { text: "Plan declined." }
        if (lastText.includes('"status":"draft"')) {
          const result = JSON.parse(lastText) as { draft: unknown }
          draftFromTool = result.draft
          return { tool: { name: "dev_rover_plan", input: result.draft } }
        }
        return { text: "Plan complete." }
      }
      return { tool: { name: AUTO_PLAN_TOOL, input: {} } }
    }

    await host.session.command({ sessionID, name: "dev-rover", text: `plan ${id} --auto` })
    const declined = await until("the first plan approval", async () => (await host.permission.list({ sessionID }))
      .find((request: PermissionRequest) => request.action === "dev-rover.plan"))
    await host.permission.reply({ sessionID, requestID: declined.id, decision: "reject" })
    await assistantSays(sessionID, /Plan declined\./)
    await host.session.wait({ sessionID })
    assert.equal((await transcriptTexts(sessionID)).length, 1, "one transcript after the declined gate")
    assert.deepEqual(await f.tracker.markers(id), [], "the declined plan wrote nothing")

    await host.session.prompt({ sessionID, text: "Submit the plan again." })
    const approved = await until("the second plan approval", async () => {
      const pending = await host.permission.list({ sessionID })
      return pending.find((request: PermissionRequest) => request.action === "dev-rover.plan" && request.id !== declined.id)
    })
    await host.permission.reply({ sessionID, requestID: approved.id, decision: "once" })
    await until("the resubmitted plan to be written", async () => ((await f.tracker.markers(id)).some((marker) => marker.marker === "Planned") ? true : undefined))
    await host.session.wait({ sessionID })

    assert.equal((await f.tracker.fetch(id)).title, "Export invoices as CSV")
    assert.equal((await transcriptTexts(sessionID)).length, 1, "the transcript is shown only once for the same plan session")
  })

  it("refuses every dev-rover write tool in a worker child and auto-plan outside a plan, writing nothing", async () => {
    const f = fixture()
    const sessionID = await mainSession(f.project)
    const results: string[] = []
    let nextTool: { name: string; input: unknown } = { name: AUTO_PLAN_TOOL, input: {} }
    const child = await host.session.create({
      parentID: sessionID,
      title: "Fixture auto-plan child",
      metadata: { devRover: { role: "auto-plan.questioner" } },
    })
    state.script = (request) => {
      const last = request.body.messages?.at(-1)
      const sid = String(request.headers["x-session-id"] ?? "")
      const isChild = sid === child.id
      const outsidePlanPrompt = last?.role === "user" && messageText(request, true).includes("Try the write tool outside a plan")
      const outsidePlanResult = sid === sessionID && last?.role === "tool" && typeof last.content === "string"
      if (isChild || outsidePlanPrompt || outsidePlanResult) {
        if (last?.role === "tool" && typeof last.content === "string") {
          results.push(last.content)
          return { text: "Understood" }
        }
        return { tool: nextTool }
      }
      return { text: "Noted." }
    }
    // Offer the auto-plan tool in the child so the refusal is exercised, not the withdrawal outside a plan.
    await host.session.instructions.entry.put({ sessionID: child.id, key: AUTO_PLAN_KEY, value: "fixture" })
    const refused = [
      { name: AUTO_PLAN_TOOL, input: {}, pattern: /worker or child session/ },
      { name: "dev_rover_plan", input: { title: "Export invoices as CSV", repos: ["."], sections }, pattern: /worker or child session/ },
      { name: "dev_rover_capture", input: { title: "Record", description: "Record this." }, pattern: /worker session/ },
      { name: "dev_rover_explore", input: { outcome: "discard", items: [] }, pattern: /worker or child session/ },
      { name: "dev_rover_pr", input: { number: 1, action: "comment", text: "x", delivery: "verbatim" }, pattern: /worker session/ },
    ]
    for (const tool of refused) {
      nextTool = { name: tool.name, input: tool.input }
      results.length = 0
      await host.session.prompt({ sessionID: child.id, text: `Try ${tool.name}` })
      await host.session.wait({ sessionID: child.id })
      assert.equal(results.length, 1, `${tool.name}: ${JSON.stringify(results)}`)
      assert.match(results[0]!, tool.pattern, tool.name)
    }
    assert.equal(existsSync(path.join(f.project, "tasks")) ? readdirSync(path.join(f.project, "tasks")).length : 0, 0, "no tracker write")
    assert.deepEqual(
      (await state.pluginContext!.storage.scan({ prefix: `projects/${projectKeyOf(f.project)}/` })).entries,
      [],
      "no plugin-store write from the refused child calls",
    )

    results.length = 0
    nextTool = { name: AUTO_PLAN_TOOL, input: {} }
    await host.session.instructions.entry.put({ sessionID, key: AUTO_PLAN_KEY, value: "fixture" })
    await host.session.prompt({ sessionID, text: "Try the write tool outside a plan" })
    await host.session.wait({ sessionID })
    assert.equal(results.length, 1)
    assert.match(results[0]!, /runs only in a \/dev-rover plan session/)
    assert.deepEqual(
      (await state.pluginContext!.storage.scan({ prefix: `projects/${projectKeyOf(f.project)}/` })).entries,
      [],
      "no plugin-store write outside a plan",
    )

    // The child sessions are read-only by configuration.
    const denied = new Map(AUTO_PLAN_PERMISSIONS.filter((rule) => rule.resource === "*").map((rule) => [rule.action, rule.effect]))
    for (const action of ["question", "subagent", "edit", "shell", "webfetch", "websearch", "external_directory"]) {
      assert.equal(denied.get(action), "deny", action)
    }
    assert.ok(existsSync(path.join(f.project, ".dev-rover", "config.jsonc")))
  })
})
