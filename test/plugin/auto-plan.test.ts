import assert from "node:assert/strict"
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs"
import path from "node:path"
import { describe, it } from "node:test"
import { LocalMdTracker } from "../../src/adapters/local-md.ts"
import { AUTO_PLAN_PERMISSIONS } from "../../src/plugin/auto-plan.ts"
import { AUTO_PLAN_KEY, AUTO_PLAN_TOOL } from "../../src/plugin/prompts.ts"
import type { LlmAnswer, LlmRequest } from "../support/fake-llm.ts"
import { commitFiles, gitFixture } from "../support/git.ts"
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

const SUMMARY_MARKER = "dev-rover▸ automatic plan -"

function readableQuestion(question: string, category = "ordinary"): string {
  return `Question (${category}): ${question}\n\n\`\`\`json\n${JSON.stringify({ type: "question", question, category })}\n\`\`\``
}

function readableDraft(title: string, draft: Record<string, unknown>, confidence = 95): string {
  return `Draft: ${title || "(untitled)"}\n\n\`\`\`json\n${JSON.stringify({ type: "draft", confidence, draft })}\n\`\`\``
}

function readableAnswer(question: string, body: { answer: string; reversibility: string; citations: Array<Record<string, unknown>> }): string {
  const sources = body.citations.map((citation) => {
    if (citation.kind === "direction") return `- direction \`${String(citation.path)}\`: "${String(citation.quote)}"`
    if (citation.kind === "code") {
      const repo = citation.repo ? `${String(citation.repo)}:` : ""
      return `- code \`${repo}${String(citation.path)}:${String(citation.startLine)}-${String(citation.endLine)}\`: "${String(citation.excerpt)}"`
    }
    return `- container \`${String(citation.path)}\`: "${String(citation.quote)}"`
  })
  return `Question: ${question}\nAnswer: ${body.answer}\nSources:\n${sources.join("\n")}\n\n\`\`\`json\n${JSON.stringify(body)}\n\`\`\``
}

async function summaryTexts(sessionID: string): Promise<string[]> {
  return (await history(sessionID))
    .filter((message) => message.type === "synthetic")
    .map((message) => message.text ?? "")
    .filter((text) => text.includes(SUMMARY_MARKER))
}

/** The plan session's terminal summary line, whether delivered into history or still a pending notice of the interrupted turn. */
async function sessionSummaryTexts(sessionID: string): Promise<string[]> {
  const delivered = await summaryTexts(sessionID)
  const pending = await host.session.inbox.list({ sessionID }) as Array<{ type: string; payload?: { text?: string; description?: string } }>
  const notices = pending
    .filter((item) => item.type === "synthetic")
    .map((item) => item.payload?.text ?? item.payload?.description ?? "")
    .filter((text) => text.includes(SUMMARY_MARKER))
  return [...delivered, ...notices]
}

/** Every synthetic summary or failure line of the plan session. */
async function summaryNotices(sessionID: string): Promise<string[]> {
  return (await history(sessionID))
    .filter((message) => message.type === "synthetic")
    .map((message) => message.text ?? "")
    .filter((text) => text.includes(SUMMARY_MARKER) || /could not be shown/i.test(text))
}

/** One completed-subagent entry per finished helper turn, from history or still pending in the interrupted turn's inbox. */
async function completedSubagentEntries(sessionID: string): Promise<string[]> {
  const delivered = (await history(sessionID))
    .filter((message) => message.type === "synthetic")
    .map((message) => message.text ?? "")
  const pending = await host.session.inbox.list({ sessionID }) as Array<{ type: string; payload?: { text?: string; description?: string } }>
  const notices = pending
    .filter((item) => item.type === "synthetic")
    .map((item) => item.payload?.text ?? item.payload?.description ?? "")
  return [...delivered, ...notices].filter((text) => text.includes('<background-result kind="subagent"'))
}

async function noteVisibleHelper(sessionID: string, sid: string, seen: Set<string>): Promise<void> {
  if ((await childrenOf(sessionID)).some((child) => child.id === sid)) seen.add(sid)
}

function firstDialogueQuestioner(call: number): LlmAnswer {
  if (call === 1) return { text: readableQuestion("Which helper should export use?") }
  if (call === 2) return { text: readableQuestion("Which API contract should the export expose?", "contract") }
  return { text: readableDraft("Export invoices as CSV", { title: "Export invoices as CSV", repos: ["."], sections }) }
}

function firstDialogueAnswerer(call: number, citations: Array<Record<string, unknown>>): LlmAnswer {
  if (call === 1) {
    return {
      text: readableAnswer("Which helper should export use?", {
        answer: "secret-rejected-answer: introduce a new helper",
        reversibility: "uncertain",
        citations: [{ kind: "code", path: "src/export.ts", startLine: 1, endLine: 3, excerpt: "return rows.join(',')" }],
      }),
    }
  }
  return {
    text: readableAnswer("Which helper should export use?", {
      answer: "secret-auto-answer: reuse exportCsv",
      reversibility: "reversible",
      citations,
    }),
  }
}

function firstDialogueMain(request: LlmRequest): LlmAnswer {
  const last = request.body.messages?.at(-1)
  const lastText = messageText(request, true)
  if (last?.role !== "tool") return { tool: { name: AUTO_PLAN_TOOL, input: {} } }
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

function assertNoReportInModelRequests(sessionID: string, ...secrets: string[]): void {
  const requests = requestsOf(sessionID)
  assert.ok(requests.length > 0, "the plan session made model requests")
  for (const request of requests) {
    const text = requestText(request)
    assert.ok(!text.includes('<background-result kind="subagent"'), "a completed-subagent report never enters a plan model request")
    assert.ok(!text.includes(SUMMARY_MARKER), "the terminal summary never re-enters a model request")
    for (const secret of secrets) assert.ok(!text.includes(secret), "helper dialogue never enters a model request")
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
  const files: Record<string, string> = {
    ".dev-rover/config.jsonc": JSON.stringify({
      tracker: { adapter: "local-md", language: "en" },
      run: { reviewers: [] },
    }),
    ".dev-rover/repo.jsonc": JSON.stringify({
      checks: [],
      vcs: { main_branch: "main" },
      ...(options.group ? { directions_group: "backend" } : {}),
    }),
  }
  if (options.directions !== undefined) files[".dev-rover/directions.md"] = options.directions
  if (options.source !== undefined) files["src/export.ts"] = options.source
  const f = gitFixture("auto-plan", { files, message: "fixture configuration" })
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

describe("plugin in OpenCode — automatic plan", { timeout: 1_500_000 }, () => {
  it("runs /dev-rover plan --auto with one stable questioner and answerer, completed entries for every helper turn including a rejected retry, a human interruption, the unchanged approval gate and write path, and a store-only log", async () => {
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
    const seenWhileWorking = new Set<string>()
    const citations = [
      { kind: "direction", path: ".dev-rover/directions.md", quote: "Export files stay deterministic." },
      { kind: "code", path: "src/export.ts", startLine: 1, endLine: 3, excerpt: "return rows.join(',')" },
      { kind: "container", path: "parent.description", quote: "Exports stay in the billing boundary." },
    ]
    state.script = async (request) => {
      const sid = String(request.headers["x-session-id"] ?? "")
      const text = requestText(request)
      if (text.includes("Auto-plan Questioner")) {
        childSessionIds.push(sid)
        questionerSessions.add(sid)
        await noteVisibleHelper(sessionID, sid, seenWhileWorking)
        return firstDialogueQuestioner(++questionerAnswers)
      }
      if (text.includes("Auto-plan Answerer")) {
        answererSessions.add(sid)
        await noteVisibleHelper(sessionID, sid, seenWhileWorking)
        return firstDialogueAnswerer(++answererAnswers, citations)
      }
      return firstDialogueMain(request)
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

    // Exactly one questioner and one answerer normal linked child session, visible as subagents while working and reused across exchanges and the human pause.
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
    assert.equal(answererAnswers, 2, "the same answerer session handled the rejected attempt and its accepted retry; the sensitive question skipped it")
    assert.equal(childSessionIds.filter((session) => session !== questioner.id).length, 0)
    for (const child of [questioner, answerer]) {
      assert.ok(child.id.startsWith("ses_") && !child.id.startsWith("ses_aut_"), `a normal session id, not a run session: ${child.id}`)
      assert.equal(child.parentID, sessionID, "the child is a native linked child of the plan session")
      assert.ok(seenWhileWorking.has(child.id), "the client can list the helper as a subagent while it works")
      assert.deepEqual(child.metadata?.devRover, { task: id, role: `auto-plan.${child === questioner ? "questioner" : "answerer"}`, phase: "plan" }, "the helper keeps its metadata")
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
    const instructionEntries = await host.session.instructions.entry.list({ sessionID }) as ReadonlyArray<{ key: string; value?: string }>
    assert.ok(!instructionEntries.some((entry) => entry.key === AUTO_PLAN_KEY), "the automatic plan entry leaves the session after the plan is submitted")
    const logs = await state.pluginContext!.storage.get(
      `projects/${projectKeyOf(f.project)}/auto-plan-log/${encodeURIComponent(id)}/${encodeURIComponent(sessionID)}`,
    ) as Array<{ type: string; question?: string; category?: string; attempt?: number; reason?: string; answer?: string; reversibility?: string; citations?: unknown[]; draft?: { title?: string } }>
    assert.deepEqual(logs.map((entry) => entry.type), [
      "question", "answer-rejected", "answer",
      "question", "human-question", "human-answer",
      "draft",
    ])
    const [firstQuestion, rejectedEntry, answerEntry, secondQuestion, humanQuestion, humanAnswer, draftEntry] = logs
    assert.ok(firstQuestion?.type === "question")
    assert.equal(firstQuestion.question, "Which helper should export use?")
    assert.equal(firstQuestion.category, "ordinary")
    assert.ok(rejectedEntry?.type === "answer-rejected")
    assert.equal(rejectedEntry.question, "Which helper should export use?")
    assert.equal(rejectedEntry.attempt, 1)
    assert.match(rejectedEntry.reason ?? "", /reversibility/)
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

    // Every finished helper turn left one completed-subagent entry in the plan session with readable text then fenced protocol JSON.
    const subagentEntries = await completedSubagentEntries(sessionID)
    assert.equal(subagentEntries.length, 5, "one completed-subagent entry per finished helper turn, including the rejected retry")
    const questionerEntries = subagentEntries.filter((entry) => entry.includes(`description="dev-rover · ${id} · auto-plan questioner"`))
    const answererEntries = subagentEntries.filter((entry) => entry.includes(`description="dev-rover · ${id} · auto-plan answerer"`))
    assert.equal(questionerEntries.length, 3, "three questioner turns: ordinary, sensitive and draft")
    assert.equal(answererEntries.length, 2, "two answerer turns: the rejected attempt and its accepted retry")
    const expectReadableThenJson = (entry: string, readable: string, protocol: Record<string, unknown>) => {
      const readableAt = entry.indexOf(readable)
      const fenceAt = entry.indexOf("```json", readableAt + 1)
      const jsonAt = entry.indexOf(JSON.stringify(protocol), fenceAt + 1)
      assert.ok(readableAt !== -1, `the readable block appears: ${readable}`)
      assert.ok(fenceAt > readableAt, "the protocol JSON follows in a fenced json block")
      assert.ok(jsonAt > fenceAt, "the unchanged protocol JSON is inside the fence")
    }
    expectReadableThenJson(questionerEntries[0]!, "Question (ordinary): Which helper should export use?", {
      type: "question", question: "Which helper should export use?", category: "ordinary",
    })
    assert.ok(answererEntries[0]!.includes("Question: Which helper should export use?"))
    assert.ok(answererEntries[0]!.includes("Answer: secret-rejected-answer: introduce a new helper"))
    assert.ok(answererEntries[0]!.includes("Sources:"))
    expectReadableThenJson(answererEntries[0]!, "Question: Which helper should export use?", {
      answer: "secret-rejected-answer: introduce a new helper",
      reversibility: "uncertain",
      citations: [{ kind: "code", path: "src/export.ts", startLine: 1, endLine: 3, excerpt: "return rows.join(',')" }],
    })
    assert.ok(answererEntries[1]!.includes("Question: Which helper should export use?"))
    assert.ok(answererEntries[1]!.includes("Answer: secret-auto-answer: reuse exportCsv"))
    assert.ok(answererEntries[1]!.includes("Sources:"))
    for (const source of [
      "- direction `.dev-rover/directions.md`: \"Export files stay deterministic.\"",
      "- code `src/export.ts:1-3`: \"return rows.join(',')\"",
      "- container `parent.description`: \"Exports stay in the billing boundary.\"",
    ]) assert.ok(answererEntries[1]!.includes(source), `the answerer entry lists its citation: ${source}`)
    expectReadableThenJson(answererEntries[1]!, "Question: Which helper should export use?", {
      answer: "secret-auto-answer: reuse exportCsv",
      reversibility: "reversible",
      citations,
    })
    expectReadableThenJson(questionerEntries[1]!, "Question (contract): Which API contract should the export expose?", {
      type: "question", question: "Which API contract should the export expose?", category: "contract",
    })
    expectReadableThenJson(questionerEntries[2]!, "Draft: Export invoices as CSV", {
      type: "draft", confidence: 95, draft: { title: "Export invoices as CSV", repos: ["."], sections },
    })

    // The terminal summary is one short line naming the work item and the accepted exchange count (one answer plus one human intervention).
    const summaries = await summaryTexts(sessionID)
    assert.equal(summaries.length, 1, "one short summary line in the plan session")
    const summary = summaries[0]!
    assert.equal(summary, `▤ dev-rover▸ automatic plan - ${id} · 2 accepted exchanges`)
    assert.doesNotMatch(summary, /secret-auto-answer|secret-rejected-answer|Which helper|Which API contract|directions\.md|return rows|\n/, "the summary carries no path, link or transcript content")
    assert.ok(!(await history(sessionID)).some((message) => (message.text ?? "").includes("dev-rover▸ transcript -")), "no full transcript notice is posted")
    assert.equal(mainRequests.length, 5, "the completed-subagent reports added no extra model turn: kickoff, question result, draft result, the instructions-entry removal follow-up and its tool error")
    assert.ok(mainRequests.some((request) => requestText(request).includes("Written:")), "the main model made its normal follow-up request after the gate result")
    assertNoReportInModelRequests(sessionID, "secret-auto-answer", "secret-rejected-answer")
    assert.deepEqual(filesContaining(f.project, SUMMARY_MARKER), [], "the summary is not written into repository files")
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
    commitFiles(f.project, Object.fromEntries(skills.map(([id, marker]) => [
      `.opencode/skills/${id}/SKILL.md`,
      `---\nname: ${id}\ndescription: Fixture skill ${id}.\n---\n\n${marker}\n`,
    ])), "fixture skills")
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
    assert.deepEqual(await summaryNotices(sessionID), [], "a normal conversational plan shows no summary or failure notice")
  })

  it("shows the one short summary line after a declined approval gate without touching the work item, tracker or repository", async () => {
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
          return { text: readableQuestion("Which helper should export use?") }
        }
        return { text: readableDraft("Export invoices as CSV", { title: "Export invoices as CSV", repos: ["."], sections }) }
      }
      if (text.includes("Auto-plan Answerer")) {
        return {
          text: readableAnswer("Which helper should export use?", {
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
    const gateSummary = String(approval.metadata?.summary ?? "")
    assert.doesNotMatch(gateSummary, /secret-declined-answer/, "the helper dialogue stays out of the approval gate summary")
    assert.doesNotMatch(gateSummary, /dev-rover▸ automatic plan -/, "the terminal summary stays out of the approval gate summary")
    await host.permission.reply({ sessionID, requestID: approval.id, decision: "reject" })
    await until("the summary after the declined gate", async () => (await summaryTexts(sessionID)).length > 0 ? true : undefined)
    await host.session.wait({ sessionID })

    const summaries = await summaryTexts(sessionID)
    assert.equal(summaries.length, 1, "one summary line after the declined gate")
    assert.equal(summaries[0], `▤ dev-rover▸ automatic plan - ${id} · 1 accepted exchange`)
    assert.doesNotMatch(summaries[0]!, /secret-declined-answer|Which helper|directions\.md|return rows|Export invoices/, "the summary carries no dialogue, path or gate outcome")
    const entries = await completedSubagentEntries(sessionID)
    assert.equal(entries.length, 3, "one completed entry per finished questioner, answerer and draft turn")
    assert.ok(entries.some((entry) => entry.includes("secret-declined-answer: reuse exportCsv") && entry.includes("Sources:")), "the answerer entry shows its readable answer and sources")
    const requests = requestsOf(sessionID)
    assert.ok(requests.some((request) => messageText(request, true).includes("did not approve")), "the main model made its normal follow-up request after the gate result")
    assert.equal(requests.length, 3, "the completed-subagent reports added no extra model turn")
    assertNoReportInModelRequests(sessionID, "secret-declined-answer")
    const task = await f.tracker.fetch(id)
    assert.equal(task.title, "Declined export invoices", "the declined plan changed no title")
    assert.equal(task.description, "## Summary\n\nTo do.", "the declined plan changed no description")
    assert.deepEqual(await f.tracker.markers(id), [], "the declined plan wrote no tracker comment or transition")
    assert.deepEqual(filesContaining(f.project, "secret-declined-answer"), [], "the dialogue is not written into repository files")
    assert.deepEqual(filesContaining(f.project, SUMMARY_MARKER), [])
  })

  it("shows the one short summary line once when the automatic plan is interrupted during a child turn, leaving the outcome unchanged", async () => {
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
          return { text: readableQuestion("Which helper should export use?") }
        }
        enteredSecondQuestioner()
        return new Promise<LlmAnswer>((resolve) => { releaseQuestioner = resolve })
      }
      if (text.includes("Auto-plan Answerer")) {
        return {
          text: readableAnswer("Which helper should export use?", {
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
      await until("the summary after the interruption", async () => (await sessionSummaryTexts(sessionID)).length > 0 ? true : undefined, 30_000)
      await host.session.wait({ sessionID })
    } finally {
      releaseQuestioner?.({ text: readableDraft("Late export draft", { title: "Late export draft", repos: ["."], sections }) })
    }

    assert.equal(requestsOf(sessionID).length, 1, "the completed-subagent reports and summary added no model turn")
    const summaries = await sessionSummaryTexts(sessionID)
    assert.equal(summaries.length, 1, "one summary line at the interruption")
    assert.equal(summaries[0], `▤ dev-rover▸ automatic plan - ${id} · 1 accepted exchange`)
    assert.doesNotMatch(summaries[0]!, /secret-interrupted-answer|Which helper|directions\.md|return rows|Late export draft|\n/, "the summary carries no dialogue, path or interrupted turn")
    const entries = await completedSubagentEntries(sessionID)
    assert.ok(entries.some((entry) => entry.includes("secret-interrupted-answer: reuse exportCsv")), "the finished answer turn keeps its completed entry")
    assert.ok(entries.every((entry) => !entry.includes("Late export draft")), "the interrupted child turn left no completed entry after the interruption")

    const task = await f.tracker.fetch(id)
    assert.equal(task.title, "Interrupted export invoices", "the interrupted plan changed no title")
    assert.equal(task.description, "## Summary\n\nTo do.", "the interrupted plan changed no description")
    assert.deepEqual(await f.tracker.markers(id), [], "the interrupted plan wrote no tracker comment or transition")
    assert.deepEqual(filesContaining(f.project, "secret-interrupted-answer"), [], "the dialogue is not written into repository files")
    assert.deepEqual(filesContaining(f.project, SUMMARY_MARKER), [])
    const prefix = `projects/${projectKeyOf(f.project)}`
    const record = await state.pluginContext!.storage.get(`${prefix}/auto-plan/${encodeURIComponent(id)}/${encodeURIComponent(sessionID)}`) as { status: string; draft?: unknown }
    assert.equal(record.status, "failed", "the interrupted plan stopped without a draft")
    assert.equal(record.draft, undefined)
    const logs = await state.pluginContext!.storage.get(`${prefix}/auto-plan-log/${encodeURIComponent(id)}/${encodeURIComponent(sessionID)}`) as Array<{ type: string }>
    assert.deepEqual(logs.map((entry) => entry.type), ["question", "answer", "error"], "the summary changed no recorded entry")
    assert.equal((await sessionSummaryTexts(sessionID)).length, 1, "the summary stays once in the plan session")
  })

  it("filters auto-plan helper reports out of plan-session compaction requests while keeping normal plan context", async () => {
    const f = fixture({
      directions: "- Export files stay deterministic.\n",
      source: "export function exportCsv(rows: string[]) {\n  return rows.join(',')\n}\n",
    })
    const id = await draftTask(f.tracker, "Compacted export invoices")
    const sessionID = await mainSession(f.project)
    let questionerCalls = 0
    const citations = [{ kind: "code", path: "src/export.ts", startLine: 1, endLine: 3, excerpt: "return rows.join(',')" }]
    state.script = (request) => {
      const text = requestText(request)
      if (text.includes("You MUST summarize the conversation above")) {
        return { text: "## Objective\n- Compaction summary for the plan session." }
      }
      if (text.includes("Auto-plan Questioner")) {
        questionerCalls++
        if (questionerCalls === 1) return { text: readableQuestion("Which helper should export use?") }
        return { text: readableDraft("Export invoices as CSV", { title: "Export invoices as CSV", repos: ["."], sections }) }
      }
      if (text.includes("Auto-plan Answerer")) {
        return {
          text: readableAnswer("Which helper should export use?", {
            answer: "secret-compaction-answer: reuse exportCsv",
            reversibility: "reversible",
            citations,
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
    await until("the compacted plan to be written", async () => ((await f.tracker.markers(id)).some((marker) => marker.marker === "Planned") ? true : undefined))
    await host.session.wait({ sessionID })

    const entries = await completedSubagentEntries(sessionID)
    assert.ok(entries.some((entry) => entry.includes("secret-compaction-answer: reuse exportCsv")), "the helper report is in the plan session history")

    const before = requestsOf(sessionID).length
    await host.session.compact({ sessionID })
    const compaction = await until("the plan-session compaction request", async () => requestsOf(sessionID)
      .slice(before)
      .find((request) => requestText(request).includes("You MUST summarize the conversation above")))
    await host.session.wait({ sessionID })

    const text = requestText(compaction)
    assert.ok(text.includes("start the automatic plan of this work item"), "normal plan context reaches the compaction request")
    assert.ok(!text.includes('<background-result kind="subagent"'), "no completed-subagent report enters the compaction request")
    assert.ok(!text.includes("secret-compaction-answer"), "no helper dialogue enters the compaction request")
    assert.ok(!text.includes("Which helper should export use?"), "no helper question enters the compaction request")
    assert.ok(!text.includes(SUMMARY_MARKER), "the terminal summary notice enters no compaction request")
    assertNoReportInModelRequests(sessionID, "secret-compaction-answer")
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

const BATCH_MARKER = "dev-rover▸ automatic plan batch -"

async function batchNotices(sessionID: string): Promise<string[]> {
  const delivered = (await history(sessionID))
    .filter((message) => message.type === "synthetic")
    .map((message) => message.text ?? "")
  const pending = await host.session.inbox.list({ sessionID }) as Array<{ type: string; payload?: { text?: string; description?: string } }>
  const notices = pending
    .filter((item) => item.type === "synthetic")
    .map((item) => item.payload?.text ?? item.payload?.description ?? "")
  return [...delivered, ...notices].filter((text) => text.includes(BATCH_MARKER))
}

function lastToolText(request: LlmRequest): string | undefined {
  const messages = request.body.messages ?? []
  for (let index = messages.length - 1; index >= 0; index--) {
    const message = messages[index]!
    if (message.role !== "tool") continue
    return typeof message.content === "string" ? message.content : JSON.stringify(message.content ?? "")
  }
  return undefined
}

function plainRequestText(request: LlmRequest): string {
  return (request.body.messages ?? [])
    .map((message) => typeof message.content === "string" ? message.content : JSON.stringify(message.content ?? ""))
    .join("\n")
}

function childIdOf(request: LlmRequest): string {
  const match = /"taskId":\s*"([^"]+)"/.exec(plainRequestText(request))
  assert.ok(match, "the helper prompt names the child work item")
  return match[1]!
}

function containerBatchMain(request: LlmRequest): LlmAnswer {
  const last = request.body.messages?.at(-1)
  const lastText = messageText(request, true)
  const tool = lastToolText(request)
  if (last?.role === "tool") {
    if (lastText.includes('"status":"draft"')) {
      const result = JSON.parse(lastText) as { draft: unknown }
      return { tool: { name: "dev_rover_plan", input: result.draft } }
    }
    if (lastText.includes("Next sub-issue:")) return { tool: { name: AUTO_PLAN_TOOL, input: {} } }
    if (lastText.includes("Automatic plan batch complete.") || lastText.includes("Automatic plan stopped")) return { text: "Batch finished." }
    return { tool: { name: AUTO_PLAN_TOOL, input: {} } }
  }
  if (tool?.includes("Next sub-issue:")) return { tool: { name: AUTO_PLAN_TOOL, input: {} } }
  if (tool?.includes("Automatic plan batch complete.") || tool?.includes("Automatic plan stopped") || tool?.includes("runs only in a /dev-rover plan session")) return { text: "Batch finished." }
  return { tool: { name: AUTO_PLAN_TOOL, input: {} } }
}

async function epicWithDescription(tracker: LocalMdTracker, title = "Invoices epic") {
  const description = "## Summary\n\nExports stay in the billing boundary.\n\n## Acceptance criteria\n\n- Exports remain deterministic"
  return (await tracker.create({ type: "epic", title, description })).id
}

async function draftChildTask(tracker: LocalMdTracker, title: string, parent: string, options: { type?: string; status?: string } = {}) {
  const { id } = await tracker.create({ title, description: "## Summary\n\nTo do.", parent, ...(options.type ? { type: options.type } : {}) })
  if (options.status !== undefined) await tracker.transition(id, options.status)
  else await tracker.transition(id, "draft")
  return id
}

function taskFilePath(project: string, id: string): string {
  const files = readdirSync(path.join(project, "tasks")).filter((name) => name.startsWith(`${id}-`))
  assert.equal(files.length, 1)
  return path.join(project, "tasks", files[0]!)
}

function taskFileText(project: string, id: string): string {
  return readFileSync(taskFilePath(project, id), "utf8")
}

interface HelperTurnObserver {
  opening?: string
  byHelper: Map<string, Array<{ task: string; role: string }>>
}

/** Records the opening notice and the helper sessions present when a helper session makes its first turn. */
async function noteFirstHelperTurn(sessionID: string, sid: string, observer: HelperTurnObserver): Promise<void> {
  if (!observer.opening) {
    const synthetic = (await history(sessionID)).filter((message) => message.type === "synthetic").map((message) => message.text ?? "")
    observer.opening = synthetic.find((text) => text.includes("· opening"))
  }
  if (observer.byHelper.has(sid)) return
  const children = await childrenOf(sessionID)
  observer.byHelper.set(sid, children.map((child) => {
    const devRover = child.metadata?.devRover as { task?: string; role?: string } | undefined
    return { task: String(devRover?.task ?? ""), role: String(devRover?.role ?? "") }
  }))
}

/** Asserts that each child's first helper turn sees its fresh pair and only the pairs of earlier children. */
function assertFreshPairsPerTurn(expectedOrder: string[], helpersByChild: Map<string, { questioners: Set<string>; answerers: Set<string> }>, childrenAtFirstHelperTurn: Map<string, Array<{ task: string; role: string }>>): void {
  for (const [index, childId] of expectedOrder.entries()) {
    const seen = helpersByChild.get(childId)!
    for (const sid of [...seen.questioners, ...seen.answerers]) {
      const snapshot = childrenAtFirstHelperTurn.get(sid)
      assert.ok(snapshot, `${childId}: its helper turn was observed`)
      const prefix = expectedOrder.slice(0, index + 1)
      assert.equal(snapshot.length, prefix.length * 2, `${childId}: only pairs of this and earlier sub-issues exist when its first helper turn starts`)
      assert.deepEqual(new Set(snapshot.map((child) => child.task)), new Set(prefix))
      for (const later of expectedOrder.slice(index + 1)) {
        assert.ok(!snapshot.some((child) => child.task === later), `${childId}: the pair of later sub-issue ${later} does not open before its turn`)
      }
    }
  }
}

describe("plugin in OpenCode — automatic plan of a container", { timeout: 1_500_000 }, () => {
  it("plans eligible direct sub-issues sequentially in blocks order in one session with fresh pairs, separate logs, the container untouched and the final report", async () => {
    const f = fixture({
      directions: "- Export files stay deterministic.\n",
      source: "export function exportCsv(rows: string[]) {\n  return rows.join(',')\n}\n",
    })
    const epic = await epicWithDescription(f.tracker)
    const epicBefore = await f.tracker.fetch(epic)
    const epicFileBefore = taskFileText(f.project, epic)
    // Tracker order is C, A, B; C is blocked by A and B, so the dependency order is A, B, C.
    const report = await draftChildTask(f.tracker, "Report", epic)
    const exportChild = await draftChildTask(f.tracker, "Export", epic)
    const importChild = await draftChildTask(f.tracker, "Import", epic)
    await f.tracker.link(exportChild, report, "blocks")
    await f.tracker.link(importChild, report, "blocks")
    const alreadyPlanned = await draftChildTask(f.tracker, "Already planned", epic)
    await f.tracker.comment(alreadyPlanned, "Planned", "**[dev-rover] Planned**")
    const expectedOrder = [exportChild, importChild, report]
    const sessionID = await mainSession(f.project)

    const helpersByChild = new Map<string, { questioners: Set<string>; answerers: Set<string> }>()
    const questionerTurns = new Map<string, number>()
    const drafts: string[] = []
    const helperTurns: HelperTurnObserver = { byHelper: new Map() }
    const citations = [{ kind: "container", path: "parent.description", quote: "Exports stay in the billing boundary." }]
    state.script = async (request) => {
      const text = requestText(request)
      const sid = String(request.headers["x-session-id"] ?? "")
      if (text.includes("Auto-plan Questioner")) {
        const childId = childIdOf(request)
        const seen = helpersByChild.get(childId) ?? { questioners: new Set<string>(), answerers: new Set<string>() }
        seen.questioners.add(sid)
        helpersByChild.set(childId, seen)
        await noteFirstHelperTurn(sessionID, sid, helperTurns)
        const turn = (questionerTurns.get(sid) ?? 0) + 1
        questionerTurns.set(sid, turn)
        if (childId === exportChild && turn === 2) {
          return { text: readableDraft("Invalid draft", { title: "Invalid draft", repos: ["."], sections: { Summary: "Incomplete" } }) }
        }
        if (turn === 1) return { text: readableQuestion(`Which approach for ${childId}?`) }
        drafts.push(childId)
        return { text: readableDraft(`Plan for ${childId}`, { title: `Plan for ${childId}`, repos: ["."], sections }) }
      }
      if (text.includes("Auto-plan Answerer")) {
        const childId = childIdOf(request)
        const seen = helpersByChild.get(childId) ?? { questioners: new Set<string>(), answerers: new Set<string>() }
        seen.answerers.add(sid)
        helpersByChild.set(childId, seen)
        await noteFirstHelperTurn(sessionID, sid, helperTurns)
        return {
          text: readableAnswer(`Which approach for ${childId}?`, {
            answer: `Reuse exportCsv for ${childId}`,
            reversibility: "reversible",
            citations,
          }),
        }
      }
      return containerBatchMain(request)
    }

    const sessionCalls: Array<{ method: "create" | "synthetic"; input: Record<string, unknown> }> = []
    state.onSessionCall = (call) => {
      if (call.method === "synthetic" && call.input.sessionID === sessionID) sessionCalls.push(call)
      if (call.method === "create" && call.input.parentID === sessionID) sessionCalls.push(call)
    }
    try {
      await host.session.command({ sessionID, name: "dev-rover", text: `plan ${epic} --auto` })
      await until("every sub-issue to be planned", async () => {
        const written = await Promise.all(expectedOrder.map((id) => f.tracker.markers(id).then((markers) => markers.some((marker) => marker.marker === "Planned"))))
        return written.every(Boolean) ? true : undefined
      })
      await host.session.wait({ sessionID })
    } finally {
      state.onSessionCall = undefined
    }

    const openingCallIndex = sessionCalls.findIndex((call) => call.method === "synthetic" && String(call.input.text ?? "").includes("· opening"))
    const firstHelperCallIndex = sessionCalls.findIndex((call) => call.method === "create")
    assert.ok(openingCallIndex !== -1, "the opening synthetic notice was posted")
    assert.ok(firstHelperCallIndex !== -1, "the first helper session was created")
    assert.ok(openingCallIndex < firstHelperCallIndex, "the opening notice is posted before any questioner/answerer session opens")
    const noticeCalls = sessionCalls.filter((call) => call.method === "synthetic" && String(call.input.text ?? "").includes(BATCH_MARKER))
    assert.ok(noticeCalls.length >= 2, "the opening notice and final report were posted as synthetic notices")
    assert.ok(noticeCalls.every((call) => call.input.resume === false), "batch notices are posted with resume:false, adding no model turn")

    const notices = await batchNotices(sessionID)
    const opening = notices.find((text) => text.includes("· opening"))!
    const reportNotice = notices.find((text) => text.includes("· report"))!
    assert.ok(opening && reportNotice, JSON.stringify(notices))
    const openingIndex = opening.indexOf(expectedOrder[0]!)
    assert.ok(openingIndex !== -1)
    assert.ok(expectedOrder.every((id, index) => opening.indexOf(id) > (index === 0 ? openingIndex - 1 : opening.indexOf(expectedOrder[index - 1]!))), "eligible sub-issues are listed in dependency order")
    assert.match(opening, new RegExp(`Skipped:\\n- ${alreadyPlanned}: already planned \\(has a \\[dev-rover\\] Planned comment\\)`))
    assert.match(reportNotice, /Planned:\n- [^\n]+\n- [^\n]+\n- [^\n]+/)
    assert.match(reportNotice, /Stopped:\nnone/)
    assert.match(reportNotice, /Not started:\nnone/)
    assert.match(reportNotice, new RegExp(`Skipped:\\n- ${alreadyPlanned}: already planned`))
    for (const childId of expectedOrder) {
      const plannedIndex = reportNotice.indexOf(childId)
      assert.ok(plannedIndex !== -1, `the final report lists ${childId} as planned`)
    }
    assert.ok(helperTurns.opening, "the synthetic opening notice is already in session history before the first questioner/answerer turn starts")
    assert.match(helperTurns.opening!, new RegExp(`Eligible sub-issues \\(dependency order\\):\\n- ${expectedOrder[0]} · `))

    // Every eligible child got its own fresh helper pair and its own record/log, in order.
    const allChildren = await childrenOf(sessionID)
    const questionerIds = allChildren.filter((child) => (child.metadata?.devRover as { role?: string } | undefined)?.role === "auto-plan.questioner")
    const answererIds = allChildren.filter((child) => (child.metadata?.devRover as { role?: string } | undefined)?.role === "auto-plan.answerer")
    assert.equal(questionerIds.length, 3, "one fresh questioner per sub-issue")
    assert.equal(answererIds.length, 3, "one fresh answerer per sub-issue")
    assert.equal(new Set(allChildren.map((child) => child.id)).size, 6, "earlier pairs stay as inactive linked children")
    for (const childId of expectedOrder) {
      const seen = helpersByChild.get(childId)
      assert.ok(seen)
      assert.equal(seen.questioners.size, 1, `${childId}: its own questioner reused across its exchanges`)
      assert.equal(seen.answerers.size, 1, `${childId}: its own answerer reused across its exchanges`)
      const questioner = allChildren.find((child) => seen.questioners.has(child.id))
      const answerer = allChildren.find((child) => seen.answerers.has(child.id))
      assert.ok(questioner && answerer)
      assert.equal((questioner.metadata?.devRover as { task?: string }).task, childId)
      assert.equal((answerer.metadata?.devRover as { task?: string }).task, childId)
      assert.equal(questioner.parentID, sessionID)
      assert.equal(answerer.parentID, sessionID)
      for (const child of [questioner, answerer]) {
        const rules = child.permissions ?? []
        for (const action of ["question", "subagent", "edit", "shell", "webfetch", "websearch"]) {
          assert.ok(rules.some((rule) => rule.action === action && rule.resource === "*" && rule.effect === "deny"), `${action} stays denied`)
        }
      }
    }
    assertFreshPairsPerTurn(expectedOrder, helpersByChild, helperTurns.byHelper)
    assert.deepEqual(drafts, expectedOrder, "sub-issues are drafted and written in dependency order")

    const prefix = `projects/${projectKeyOf(f.project)}`
    for (const childId of expectedOrder) {
      const record = await state.pluginContext!.storage.get(`${prefix}/auto-plan/${encodeURIComponent(childId)}/${encodeURIComponent(sessionID)}`) as {
        taskId: string; planSessionId: string; status: string; parent?: { id: string; description: string; acceptanceCriteria: string[] }; brief: { parent?: { task: { id: string } } }
      }
      assert.equal(record.taskId, childId)
      assert.equal(record.planSessionId, sessionID)
      assert.equal(record.status, "draft-ready")
      assert.equal(record.parent?.id, epic)
      assert.match(record.parent?.description ?? "", /Exports stay in the billing boundary/)
      assert.ok(record.parent?.acceptanceCriteria.includes("Exports remain deterministic"), "the container acceptance criteria reach the child brief as parent context")
      assert.equal(record.brief.parent?.task.id, epic)
      const logs = await state.pluginContext!.storage.get(`${prefix}/auto-plan-log/${encodeURIComponent(childId)}/${encodeURIComponent(sessionID)}`) as Array<{ type: string }>
      assert.ok(logs.some((entry) => entry.type === "draft"))
      const task = await f.tracker.fetch(childId)
      assert.equal(task.title, `Plan for ${childId}`)
      assert.equal(task.status, "ready")
    }
    const exportLogs = await state.pluginContext!.storage.get(`${prefix}/auto-plan-log/${encodeURIComponent(exportChild)}/${encodeURIComponent(sessionID)}`) as Array<{ type: string }>
    assert.ok(exportLogs.some((entry) => entry.type === "draft-rejected"), "a validation rejection retried within the sub-issue without stopping the batch")
    assert.ok(exportLogs.some((entry) => entry.type === "draft"))
    const importLogs = await state.pluginContext!.storage.get(`${prefix}/auto-plan-log/${encodeURIComponent(importChild)}/${encodeURIComponent(sessionID)}`) as Array<{ type: string }>
    assert.ok(!importLogs.some((entry) => entry.type === "draft-rejected"), "the sibling starts with its own fresh log")

    // The container and the skipped child were never changed.
    assert.deepEqual(await f.tracker.fetch(epic), epicBefore)
    assert.equal(taskFileText(f.project, epic), epicFileBefore)
    assert.deepEqual(await f.tracker.markers(epic), [])
    assert.equal((await f.tracker.fetch(alreadyPlanned)).title, "Already planned")
    assert.deepEqual((await f.tracker.markers(alreadyPlanned)).map((marker) => marker.marker), ["Planned"])

    // Per-child summary lines and read-only notices stay out of model requests.
    const summaries = await summaryTexts(sessionID)
    assert.equal(summaries.length, 3, "one existing summary line per planned sub-issue")
    for (const childId of expectedOrder) assert.ok(summaries.some((line) => line.includes(childId)), `summary line for ${childId}`)
    const instructionEntries = await host.session.instructions.entry.list({ sessionID }) as ReadonlyArray<{ key: string; value?: string }>
    assert.ok(!instructionEntries.some((entry) => entry.key === AUTO_PLAN_KEY), "the AUTO_PLAN_KEY entry leaves the session at batch end")
    const requests = requestsOf(sessionID)
    assert.equal(requests.length, 7, "the opening notice and final report add no model turn")
    for (const request of requests) {
      const text = requestText(request)
      assert.ok(!text.includes(BATCH_MARKER), "batch notices never enter model requests")
      assert.ok(!text.includes("Eligible sub-issues (dependency order):"), "the opening notice is not in model requests")
      assert.ok(!text.includes('<background-result kind="subagent"'), "helper reports stay out of model requests")
    }
    const sessionRecord = await state.pluginContext!.storage.get(`sessions/${sessionID}`) as { activePlan?: unknown } | undefined
    assert.equal(sessionRecord?.activePlan, undefined, "the active plan is cleared at batch end")
    const storedBatch = await state.pluginContext!.storage.get(`${prefix}/auto-plan-batch/${encodeURIComponent(sessionID)}`) as { status: string; planned: Array<{ id: string }>; current?: string }
    assert.equal(storedBatch.status, "complete")
    assert.deepEqual(storedBatch.planned.map((entry) => entry.id), expectedOrder)
    assert.equal(storedBatch.current, undefined)
  })
})
