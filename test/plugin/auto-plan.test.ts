import assert from "node:assert/strict"
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs"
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

  it("shows the one short summary line once when the automatic plan stops with an error, without changing the outcome or recording", async () => {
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
          return { text: readableQuestion("Which helper should export use?") }
        }
        return { text: "not json" }
      }
      if (text.includes("Auto-plan Answerer")) {
        return {
          text: readableAnswer("Which helper should export use?", {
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
    await until("the summary after the error stop", async () => (await summaryTexts(sessionID)).length > 0 ? true : undefined)
    await host.session.wait({ sessionID })

    assert.equal(requestsOf(sessionID).length, 2, "the completed-subagent reports and summary added no model turn")
    const summaries = await summaryTexts(sessionID)
    assert.equal(summaries.length, 1, "one summary line at the error stop")
    assert.equal(summaries[0], `▤ dev-rover▸ automatic plan - ${id} · 1 accepted exchange`)
    assert.doesNotMatch(summaries[0]!, /secret-error-answer|Which helper|directions\.md|return rows|\n/, "the summary carries no dialogue, path or transcript content")
    const entries = await completedSubagentEntries(sessionID)
    assert.equal(entries.length, 4, "the questioner, answerer and two malformed questioner turns each left one completed entry")
    assert.ok(entries.some((entry) => entry.includes("secret-error-answer: reuse exportCsv")))

    const task = await f.tracker.fetch(id)
    assert.equal(task.title, "Failing export invoices", "the errored plan changed no title")
    assert.equal(task.description, "## Summary\n\nTo do.", "the errored plan changed no description")
    assert.deepEqual(await f.tracker.markers(id), [], "the errored plan wrote no tracker comment or transition")
    assert.deepEqual(filesContaining(f.project, "secret-error-answer"), [], "the dialogue is not written into repository files")
    assert.deepEqual(filesContaining(f.project, SUMMARY_MARKER), [])
    const prefix = `projects/${projectKeyOf(f.project)}`
    const record = await state.pluginContext!.storage.get(`${prefix}/auto-plan/${encodeURIComponent(id)}/${encodeURIComponent(sessionID)}`) as { status: string }
    assert.equal(record.status, "failed")
    const logs = await state.pluginContext!.storage.get(`${prefix}/auto-plan-log/${encodeURIComponent(id)}/${encodeURIComponent(sessionID)}`) as Array<{ type: string }>
    assert.deepEqual(logs.map((entry) => entry.type), ["question", "answer", "error"], "showing the summary changed no recording")
    assertNoReportInModelRequests(sessionID, "secret-error-answer")
  })

  it("shows no summary line while paused on a blocking question or after a retried draft rejection, then shows the one short line when the plan ends", async () => {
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
          return { text: readableQuestion("Which API contract should the export expose?", "contract") }
        }
        if (questionerCalls === 2) {
          return { text: readableDraft("", { title: "", repos: [], sections: { Summary: "TBD" } }) }
        }
        return { text: readableDraft("Export invoices as CSV", { title: "Export invoices as CSV", repos: ["."], sections }) }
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
    assert.deepEqual(await summaryNotices(sessionID), [], "no summary while paused on the blocking question")
    assert.equal((await f.tracker.fetch(id)).description, "## Summary\n\nTo do.")

    await host.session.prompt({ sessionID, text: "Keep the public CSV endpoint contract." })
    await assistantSays(sessionID, /Draft ready\./)
    await host.session.wait({ sessionID })
    assert.deepEqual(await summaryNotices(sessionID), [], "no summary after a retried draft rejection before the gate")
    const prefix = `projects/${projectKeyOf(f.project)}`
    const logsBeforeGate = await state.pluginContext!.storage.get(`${prefix}/auto-plan-log/${encodeURIComponent(id)}/${encodeURIComponent(sessionID)}`) as Array<{ type: string }>
    assert.deepEqual(logsBeforeGate.map((entry) => entry.type), ["question", "human-question", "human-answer", "draft-rejected", "draft"])
    const entriesBeforeGate = await completedSubagentEntries(sessionID)
    assert.equal(entriesBeforeGate.length, 3, "a completed entry for the sensitive question, the rejected draft attempt and the corrected draft")
    assert.ok(entriesBeforeGate.some((entry) => entry.includes("Draft: Export invoices as CSV")), "the corrected draft turn shows its title")
    assert.ok(entriesBeforeGate.some((entry) => entry.includes("\"Summary\":\"TBD\"")), "the rejected draft attempt stays visible")

    await host.session.prompt({ sessionID, text: "Submit the ready plan." })
    await until("the plan to be written", async () => ((await f.tracker.markers(id)).some((marker) => marker.marker === "Planned") ? true : undefined))
    await host.session.wait({ sessionID })

    const summaries = await summaryTexts(sessionID)
    assert.equal(summaries.length, 1, "one summary line when the dialogue ends")
    assert.equal(summaries[0], `▤ dev-rover▸ automatic plan - ${id} · 1 accepted exchange`, "the human intervention counts, the rejected draft and draft turn do not")
    assert.doesNotMatch(summaries[0]!, /Which API contract|Keep the public CSV endpoint contract|TBD|Summary is required|Draft ready\./, "the summary carries no dialogue or rejection detail")
    const entriesAfterGate = await completedSubagentEntries(sessionID)
    assert.equal(entriesAfterGate.length, 3, "the terminal summary adds no helper entry")
    assertNoReportInModelRequests(sessionID)
  })

  it("shows the one short summary line when the human stops the automatic plan at the exchange cap", async () => {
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
        return { text: readableQuestion(`Question ${questionerCalls}?`) }
      }
      if (text.includes("Auto-plan Answerer")) {
        return {
          text: readableAnswer(`Question ${questionerCalls}?`, {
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

    const summaries = await summaryTexts(sessionID)
    assert.equal(summaries.length, 1, "one summary line at the human stop")
    assert.equal(summaries[0], `▤ dev-rover▸ automatic plan - ${id} · 2 accepted exchanges`, "the answered question and the cap intervention count")
    assert.doesNotMatch(summaries[0]!, /Question 1|secret-cap-answer|Reached 1 exchanges|Human answer: stop/, "the summary carries no dialogue, path or cap text")
    const entries = await completedSubagentEntries(sessionID)
    assert.equal(entries.length, 2, "one completed entry for the question and one for the answer")
    assert.ok(entries.some((entry) => entry.includes("secret-cap-answer: reuse exportCsv")))
    assert.equal(requestsOf(sessionID).length, 3, "the completed-subagent reports added no extra model turn")
    assertNoReportInModelRequests(sessionID, "secret-cap-answer")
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
          return { text: readableQuestion("Which helper should export use?") }
        }
        return { text: readableDraft("Export invoices as CSV", { title: "Export invoices as CSV", repos: ["."], sections }) }
      }
      if (text.includes("Auto-plan Answerer")) {
        return {
          text: readableAnswer("Which helper should export use?", {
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
    assert.ok(!failures[0]!.includes("secret-failure-answer"), "the failure line carries no dialogue content")
    assert.deepEqual(await summaryTexts(sessionID), [], "no summary line replaces the failure line")
    assert.ok((await history(sessionID)).some((message) => message.type === "synthetic" && (message.text ?? "").includes("secret-failure-answer")), "the completed helper entries stay in the session history")
    const logs = await readOriginal(`projects/${projectKeyOf(f.project)}/auto-plan-log/${encodeURIComponent(id)}/${encodeURIComponent(sessionID)}`) as Array<{ type: string }>
    assert.deepEqual(logs.map((entry) => entry.type), ["question", "answer", "draft"], "the recording stays untouched")
    assert.deepEqual(filesContaining(f.project, "secret-failure-answer"), [])
    assert.deepEqual(filesContaining(f.project, SUMMARY_MARKER), [])
    assertNoReportInModelRequests(sessionID, "secret-failure-answer")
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

  it("shows the one short summary line for an automatic plan amendment without leaking dialogue into the work item, amendment comment or repository", async () => {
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
          return { text: readableQuestion("Which helper should export use?") }
        }
        return {
          text: readableDraft("Export invoices as CSV", {
            title: "Export invoices as CSV",
            repos: ["."],
            sections,
            amendment: "Closes the currency gap with the recorded helper decision.",
          }),
        }
      }
      if (text.includes("Auto-plan Answerer")) {
        return {
          text: readableAnswer("Which helper should export use?", {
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
    const gateSummary = String(approval.metadata?.summary ?? "")
    assert.match(gateSummary, /Amend the plan of/, "the plan runs as an amendment")
    const secretPieces = [
      SUMMARY_MARKER,
      "dev-rover▸ transcript -",
      "secret-amendment-answer",
      "Which helper should export use?",
      "return rows.join(',')",
    ]
    for (const piece of secretPieces) {
      assert.ok(!gateSummary.includes(piece), `the approval gate summary omits dialogue content: ${piece}`)
    }
    await host.permission.reply({ sessionID, requestID: approval.id, decision: "once" })
    await until("the Plan amendment comment", async () => ((await f.tracker.markers(id)).some((marker) => marker.marker === "Plan amendment") ? true : undefined))
    await host.session.wait({ sessionID })

    const task = await f.tracker.fetch(id)
    assert.equal(task.title, "Export invoices as CSV")
    for (const piece of secretPieces) {
      assert.ok(!task.description.includes(piece), `the work item description omits dialogue content: ${piece}`)
    }
    const markers = await f.tracker.markers(id)
    const amendment = markers.find((marker) => marker.marker === "Plan amendment")
    assert.ok(amendment, "the Plan amendment comment was written")
    assert.match(amendment.body, /Closes the currency gap/)
    const markerText = markers.map((marker) => marker.body).join("\n")
    for (const piece of secretPieces) {
      assert.ok(!markerText.includes(piece), `tracker comments omit dialogue content: ${piece}`)
    }
    const tasksText = readFileSync(path.join(f.project, "tasks", readdirSync(path.join(f.project, "tasks")).find((name) => name.startsWith(`${id}-`))!), "utf8")
    for (const piece of secretPieces) {
      assert.ok(!tasksText.includes(piece), `tracker files omit dialogue content: ${piece}`)
    }
    assert.deepEqual(filesContaining(f.project, "dev-rover▸ transcript -"), [], "no transcript is written into repository files")
    assert.deepEqual(filesContaining(f.project, SUMMARY_MARKER), [], "the summary is not written into repository files")
    assert.deepEqual(filesContaining(f.project, "secret-amendment-answer"), [])
    const summaries = await summaryTexts(sessionID)
    assert.equal(summaries.length, 1, "the plan session shows one summary line")
    assert.equal(summaries[0], `▤ dev-rover▸ automatic plan - ${id} · 1 accepted exchange`)
    assert.doesNotMatch(summaries[0]!, /secret-amendment-answer|Which helper|return rows/, "the summary carries no dialogue content")
    const entries = await completedSubagentEntries(sessionID)
    assert.equal(entries.length, 3)
    assert.ok(entries.some((entry) => entry.includes("secret-amendment-answer: reuse exportCsv") && entry.includes("return rows.join(',')")))
    assertNoReportInModelRequests(sessionID, "secret-amendment-answer")
  })

  it("shows the summary line only once when the same automatic plan reaches a terminal outcome twice", async () => {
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
          return { text: readableQuestion("Which helper should export use?") }
        }
        return { text: readableDraft("Export invoices as CSV", { title: "Export invoices as CSV", repos: ["."], sections }) }
      }
      if (text.includes("Auto-plan Answerer")) {
        return {
          text: readableAnswer("Which helper should export use?", {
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
    assert.equal((await summaryTexts(sessionID)).length, 1, "one summary line after the declined gate")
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
    assert.equal((await summaryTexts(sessionID)).length, 1, "the summary line is shown only once for the same plan session")
  })

  it("reports 0 accepted exchanges without a failure line for an empty log", async () => {
    const f = fixture({
      directions: "- Export files stay deterministic.\n",
      source: "export function exportCsv(rows: string[]) {\n  return rows.join(',')\n}\n",
    })
    const id = await draftTask(f.tracker, "Empty log export invoices")
    const sessionID = await mainSession(f.project, "main", false)
    let questionerCalls = 0
    state.script = (request) => {
      const text = requestText(request)
      if (text.includes("Auto-plan Questioner")) {
        questionerCalls++
        if (questionerCalls === 1) return { text: readableQuestion("Which helper should export use?") }
        return { text: readableDraft("Export invoices as CSV", { title: "Export invoices as CSV", repos: ["."], sections }) }
      }
      if (text.includes("Auto-plan Answerer")) {
        return {
          text: readableAnswer("Which helper should export use?", {
            answer: "reuse exportCsv",
            reversibility: "reversible",
            citations: [{ kind: "code", path: "src/export.ts", startLine: 1, endLine: 3, excerpt: "return rows.join(',')" }],
          }),
        }
      }
      const last = request.body.messages?.at(-1)
      const lastText = messageText(request, true)
      if (last?.role === "tool" && lastText.includes('"status":"draft"')) {
        const result = JSON.parse(lastText) as { draft: unknown }
        return { tool: { name: "dev_rover_plan", input: result.draft } }
      }
      if (last?.role === "tool") return { text: "Plan complete." }
      return { tool: { name: AUTO_PLAN_TOOL, input: {} } }
    }

    await host.session.command({ sessionID, name: "dev-rover", text: `plan ${id} --auto` })
    const approval = await until("the plan approval", async () => (await host.permission.list({ sessionID }))
      .find((request: PermissionRequest) => request.action === "dev-rover.plan"))
    const prefix = `projects/${projectKeyOf(f.project)}`
    await state.pluginContext!.storage.set(`${prefix}/auto-plan-log/${encodeURIComponent(id)}/${encodeURIComponent(sessionID)}`, [] as never)
    await host.permission.reply({ sessionID, requestID: approval.id, decision: "once" })
    await until("the plan to be written", async () => ((await f.tracker.markers(id)).some((marker) => marker.marker === "Planned") ? true : undefined))
    await host.session.wait({ sessionID })

    const summaries = await summaryTexts(sessionID)
    assert.equal(summaries.length, 1, "one summary line for the empty log")
    assert.equal(summaries[0], `▤ dev-rover▸ automatic plan - ${id} · 0 accepted exchanges`)
    assert.deepEqual((await summaryNotices(sessionID)).filter((line) => /could not be shown/i.test(line)), [], "no failure line for an empty log")
    assert.equal((await f.tracker.fetch(id)).title, "Export invoices as CSV")
    assert.ok((await completedSubagentEntries(sessionID)).length >= 2, "the completed-subagent entries stay in the history")
    assertNoReportInModelRequests(sessionID)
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

  it("stops with only the opening list when no child is eligible: no binding, record, helper sessions, model turn or tracker write", async () => {
    const f = fixture()
    const epic = await epicWithDescription(f.tracker)
    const finished = await draftChildTask(f.tracker, "Finished", epic, { status: "done" })
    const planned = await draftChildTask(f.tracker, "Planned", epic)
    await f.tracker.comment(planned, "Planned", "**[dev-rover] Planned**")
    const nested = await draftChildTask(f.tracker, "Nested", epic, { type: "epic" })
    await draftChildTask(f.tracker, "Deep", nested)
    const outside = await draftChildTask(f.tracker, "Outside", epic, { status: "new" })
    const before = new Map<string, string>()
    for (const id of [epic, finished, planned, nested, outside]) before.set(id, taskFileText(f.project, id))
    const sessionID = await mainSession(f.project, "main", false)

    await host.session.command({ sessionID, name: "dev-rover", text: `plan ${epic} --auto` })
    const opening = await until("the zero-eligible opening list", async () => (await batchNotices(sessionID)).find((text) => text.includes("· opening")))
    await host.session.wait({ sessionID })

    assert.match(opening, /Eligible sub-issues \(dependency order\):\nnone/)
    assert.match(opening, new RegExp(`Skipped:\\n- ${finished}: already finished\\n- ${planned}: already planned \\(has a \\[dev-rover\\] Planned comment\\)\\n- ${nested}: it is a container itself\\n- ${outside}: ${outside} is in "new"; a plan starts only from: draft, ready, in_progress, blocked`))
    assert.deepEqual(await batchNotices(sessionID), [opening], "only the opening list is posted; no final report and no model turn")
    assert.equal(requestsOf(sessionID).length, 0, "no model turn starts")
    assert.deepEqual(await childrenOf(sessionID), [], "no questioner or answerer opens")
    assert.equal(await state.pluginContext!.storage.get(`sessions/${sessionID}`), undefined, "the session is not bound to a plan")
    const prefix = `projects/${projectKeyOf(f.project)}`
    assert.deepEqual((await state.pluginContext!.storage.scan({ prefix: `${prefix}/auto-plan/` })).entries, [], "no auto-plan record is saved")
    assert.deepEqual((await state.pluginContext!.storage.scan({ prefix: `${prefix}/auto-plan-batch/` })).entries, [], "no batch state is saved")
    const entries = await host.session.instructions.entry.list({ sessionID }) as ReadonlyArray<{ key: string }>
    assert.ok(!entries.some((entry) => entry.key === AUTO_PLAN_KEY))
    for (const [id, text] of before) {
      assert.equal(taskFileText(f.project, id), text, `${id}: no tracker write`)
    }
    for (const id of [epic, finished, nested, outside]) assert.deepEqual(await f.tracker.markers(id), [], `${id}: no comment`)
    assert.deepEqual((await f.tracker.markers(planned)).map((marker) => marker.marker), ["Planned"], "the already-planned child keeps its own marker")
  })

  it("refuses plain plan on a container and keeps a container-type item with no children on the ordinary path", async () => {
    const f = fixture({ directions: "- Export files stay deterministic.\n" })
    const epic = await epicWithDescription(f.tracker)
    const child = await draftChildTask(f.tracker, "Export", epic)
    const childBefore = taskFileText(f.project, child)
    const plainSession = await mainSession(f.project, "main", false)
    state.script = commandReport

    await host.session.command({ sessionID: plainSession, name: "dev-rover", text: `plan ${epic}` })
    const refusal = await assistantSays(plainSession, /holds other work items/)
    await host.session.wait({ sessionID: plainSession })
    assert.match(refusal, new RegExp(`${epic} is a epic: it holds other work items`))
    assert.equal(taskFileText(f.project, child), childBefore)
    assert.deepEqual(await childrenOf(plainSession), [])

    const emptyEpic = (await f.tracker.create({ type: "epic", title: "Empty epic", description: "## Summary\n\nTo do." })).id
    await f.tracker.transition(emptyEpic, "draft")
    const sessionID = await mainSession(f.project)
    state.script = (request) => {
      const text = requestText(request)
      if (text.includes("Auto-plan Questioner")) {
        if (text.includes("Latest answered question")) return { text: readableDraft("Plan for empty epic", { title: "Plan for empty epic", repos: ["."], sections }) }
        return { text: readableQuestion("Which helper should export use?") }
      }
      if (text.includes("Auto-plan Answerer")) {
        return { text: readableAnswer("Which helper should export use?", { answer: "Reuse exportCsv.", reversibility: "reversible", citations: [{ kind: "direction", path: ".dev-rover/directions.md", quote: "Export files stay deterministic." }] }) }
      }
      const last = request.body.messages?.at(-1)
      const lastText = messageText(request, true)
      const tool = lastToolText(request)
      if (last?.role === "tool") {
        if (lastText.includes('"status":"draft"')) return { tool: { name: "dev_rover_plan", input: JSON.parse(lastText).draft } }
        return { text: "Plan complete." }
      }
      if (tool?.includes("runs only in a /dev-rover plan session")) return { text: "Plan complete." }
      return { tool: { name: AUTO_PLAN_TOOL, input: {} } }
    }

    await host.session.command({ sessionID, name: "dev-rover", text: `plan ${emptyEpic} --auto` })
    await until("the empty container-type item to be planned as an ordinary item", async () => ((await f.tracker.markers(emptyEpic)).some((marker) => marker.marker === "Planned") ? true : undefined))
    await host.session.wait({ sessionID })
    assert.equal((await f.tracker.fetch(emptyEpic)).status, "ready", "the empty container-type item follows the ordinary single-item plan path")
    assert.deepEqual(await batchNotices(sessionID), [], "no container batch notice for an item that is not a container")
  })

  it("stops the batch on a declined approval gate and leaves remaining sub-issues not started and individually plannable", async () => {
    const f = fixture({
      directions: "- Export files stay deterministic.\n",
      source: "export function exportCsv(rows: string[]) {\n  return rows.join(',')\n}\n",
    })
    const epic = await epicWithDescription(f.tracker)
    const first = await draftChildTask(f.tracker, "Export", epic)
    const second = await draftChildTask(f.tracker, "Import", epic)
    const skipped = await draftChildTask(f.tracker, "Skipped planned", epic)
    await f.tracker.comment(skipped, "Planned", "**[dev-rover] Planned**")
    const firstBefore = taskFileText(f.project, first)
    const secondBefore = taskFileText(f.project, second)
    const sessionID = await mainSession(f.project, "main", false)
    const helperTasks: string[] = []
    state.script = (request) => {
      const text = requestText(request)
      if (text.includes("Auto-plan Questioner")) {
        helperTasks.push(childIdOf(request))
        const sid = String(request.headers["x-session-id"] ?? "")
        return { text: (questionerTurnsBySession(sid).next() === 1) ? readableQuestion(`Which approach for ${childIdOf(request)}?`) : readableDraft("Plan for export", { title: "Plan for export", repos: ["."], sections }) }
      }
      if (text.includes("Auto-plan Answerer")) {
        helperTasks.push(childIdOf(request))
        return { text: readableAnswer(`Which approach for ${first}?`, { answer: "secret-declined-container-answer", reversibility: "reversible", citations: [{ kind: "code", path: "src/export.ts", startLine: 1, endLine: 3, excerpt: "return rows.join(',')" }] }) }
      }
      const toolText = lastToolText(request)
      if (toolText !== undefined) {
        if (toolText.includes('"status":"draft"')) return { tool: { name: "dev_rover_plan", input: JSON.parse(toolText).draft } }
        if (toolText.includes("Automatic plan stopped")) return { text: "Batch stopped." }
        return { text: "Continue." }
      }
      return { tool: { name: AUTO_PLAN_TOOL, input: {} } }
    }

    await host.session.command({ sessionID, name: "dev-rover", text: `plan ${epic} --auto` })
    const approval = await until("the first child plan approval", async () => (await host.permission.list({ sessionID })).find((request: PermissionRequest) => request.action === "dev-rover.plan"))
    await host.permission.reply({ sessionID, requestID: approval.id, decision: "reject" })
    const reportNotice = await until("the final report after the declined gate", async () => (await batchNotices(sessionID)).find((text) => text.includes("· report")))
    await host.session.wait({ sessionID })

    assert.deepEqual(helperTasks, [first, first, first], "no helper pair opens for the next sub-issue after the stop")
    const children = await childrenOf(sessionID)
    assert.equal(children.length, 2, "only the stopped sub-issue has a questioner/answerer pair")
    assert.ok(children.every((child) => (child.metadata?.devRover as { task?: string }).task === first))
    assert.match(reportNotice, /Planned:\nnone/)
    assert.match(reportNotice, new RegExp(`Stopped:\\n- ${first}: the approval gate was declined`))
    assert.match(reportNotice, new RegExp(`Not started:\\n- ${second}: not started after a stop`))
    assert.match(reportNotice, new RegExp(`Skipped:\\n- ${skipped}: already planned`))
    assert.equal(taskFileText(f.project, first), firstBefore, "the declined sub-issue is unwritten")
    assert.equal(taskFileText(f.project, second), secondBefore, "the not-started sub-issue is unwritten")
    assert.deepEqual(await f.tracker.markers(first), [], "no comment or transition on the stopped sub-issue")
    assert.deepEqual(await f.tracker.markers(second), [])
    const prefix = `projects/${projectKeyOf(f.project)}`
    const record = await state.pluginContext!.storage.get(`${prefix}/auto-plan/${encodeURIComponent(first)}/${encodeURIComponent(sessionID)}`) as { status: string; error?: string }
    assert.equal(record.status, "stopped")
    assert.equal(record.error, "the approval gate was declined")
    const logs = await state.pluginContext!.storage.get(`${prefix}/auto-plan-log/${encodeURIComponent(first)}/${encodeURIComponent(sessionID)}`) as Array<{ type: string; message?: string }>
    assert.equal(logs.at(-1)?.type, "stopped")
    assert.equal(logs.at(-1)?.message, "the approval gate was declined")
    assert.equal((await state.pluginContext!.storage.get(`${prefix}/auto-plan/${encodeURIComponent(second)}/${encodeURIComponent(sessionID)}`)), undefined, "the not-started sub-issue has no record")
    assert.equal((await summaryTexts(sessionID)).length, 1, "the per-child summary line is still shown")
    const entries = await host.session.instructions.entry.list({ sessionID }) as ReadonlyArray<{ key: string }>
    assert.ok(!entries.some((entry) => entry.key === AUTO_PLAN_KEY), "the auto-plan entry leaves at batch end")
    assert.equal(((await state.pluginContext!.storage.get(`sessions/${sessionID}`)) as { activePlan?: unknown } | undefined)?.activePlan, undefined, "the active plan is cleared")
    assert.equal(requestsOf(sessionID).length, 3, "the opening notice, summary and final report add no model turn")
    for (const request of requestsOf(sessionID)) assert.ok(!requestText(request).includes(BATCH_MARKER))

    // The not-started sub-issue can still be planned individually in a new session.
    const secondSession = await mainSession(f.project)
    state.script = (request) => {
      const text = requestText(request)
      if (text.includes("Auto-plan Questioner")) {
        const sid = String(request.headers["x-session-id"] ?? "")
        return { text: questionerTurnsBySession(sid).next() === 1 ? readableQuestion("Which approach for import?") : readableDraft("Plan for import", { title: "Plan for import", repos: ["."], sections }) }
      }
      if (text.includes("Auto-plan Answerer")) {
        return { text: readableAnswer("Which approach for import?", { answer: "Reuse exportCsv.", reversibility: "reversible", citations: [{ kind: "code", path: "src/export.ts", startLine: 1, endLine: 3, excerpt: "return rows.join(',')" }] }) }
      }
      const last = request.body.messages?.at(-1)
      const lastText = messageText(request, true)
      if (last?.role === "tool") {
        if (lastText.includes('"status":"draft"')) return { tool: { name: "dev_rover_plan", input: JSON.parse(lastText).draft } }
        return { text: "Plan complete." }
      }
      return { tool: { name: AUTO_PLAN_TOOL, input: {} } }
    }
    await host.session.command({ sessionID: secondSession, name: "dev-rover", text: `plan ${second} --auto` })
    await until("the not-started sub-issue to be planned individually", async () => ((await f.tracker.markers(second)).some((marker) => marker.marker === "Planned") ? true : undefined))
    await host.session.wait({ sessionID: secondSession })
    assert.equal((await f.tracker.fetch(second)).title, "Plan for import")
    assert.equal(taskFileText(f.project, first), firstBefore, "the stopped sub-issue stays unwritten")
  })

  it("stops the batch at the exchange cap and on a dialogue error, keeping remaining sub-issues unwritten", async () => {
    for (const mode of ["cap", "error"] as const) {
      const f = fixture({
        directions: "- Export files stay deterministic.\n",
        source: "export function exportCsv(rows: string[]) {\n  return rows.join(',')\n}\n",
      })
      const epic = await epicWithDescription(f.tracker)
      const first = await draftChildTask(f.tracker, "Export", epic)
      const second = await draftChildTask(f.tracker, "Import", epic)
      const sessionID = await mainSession(f.project)
      const recordKey = `projects/${projectKeyOf(f.project)}/auto-plan/${encodeURIComponent(first)}/${encodeURIComponent(sessionID)}`
      const helperTasks: string[] = []
      let questionerCalls = 0
      state.script = async (request) => {
        const text = requestText(request)
        if (text.includes("Auto-plan Questioner")) {
          helperTasks.push(childIdOf(request))
          questionerCalls++
          if (mode === "error" && questionerCalls > 1) return { text: "not json" }
          return { text: readableQuestion(`Question ${questionerCalls}?`) }
        }
        if (text.includes("Auto-plan Answerer")) {
          helperTasks.push(childIdOf(request))
          return {
            text: readableAnswer(`Question ${questionerCalls}?`, {
              answer: "secret-stop-batch-answer",
              reversibility: "reversible",
              citations: [{ kind: "code", path: "src/export.ts", startLine: 1, endLine: 3, excerpt: "return rows.join(',')" }],
            }),
          }
        }
        const toolText = lastToolText(request)
        if (toolText !== undefined) {
          if (toolText.includes('"reason":"cap"')) return { tool: { name: AUTO_PLAN_TOOL, input: { answer: "stop" } } }
          if (toolText.includes('"status":"stopped"') || toolText.includes('"status":"error"')) return { text: "Stopped." }
          return { text: "Continue." }
        }
        if (mode === "cap") {
          const record = await state.pluginContext!.storage.get(recordKey) as Record<string, unknown>
          await state.pluginContext!.storage.set(recordKey, { ...record, cap: 1 } as never)
        }
        return { tool: { name: AUTO_PLAN_TOOL, input: {} } }
      }

      await host.session.command({ sessionID, name: "dev-rover", text: `plan ${epic} --auto` })
      const reportNotice = await until(`the final report after the ${mode} stop`, async () => (await batchNotices(sessionID)).find((text) => text.includes("· report")))
      await host.session.wait({ sessionID })

      assert.ok(helperTasks.every((task) => task === first), `${mode}: no helper pair opens for the next sub-issue`)
      const children = await childrenOf(sessionID)
      assert.equal(children.length, 2, `${mode}: only the stopped sub-issue has a helper pair`)
      const expectedReason = mode === "cap" ? /Automatic planning stopped at 1 exchanges on the human's request\./ : /the questioner produced malformed output twice/
      assert.match(reportNotice, new RegExp(`Stopped:\\n- ${first}: `))
      assert.match(reportNotice, expectedReason)
      assert.match(reportNotice, new RegExp(`Not started:\\n- ${second}: not started after a stop`))
      assert.match(reportNotice, /Planned:\nnone/)
      assert.equal((await f.tracker.fetch(first)).description, "## Summary\n\nTo do.")
      assert.equal((await f.tracker.fetch(second)).description, "## Summary\n\nTo do.")
      assert.deepEqual(await f.tracker.markers(first), [])
      assert.deepEqual(await f.tracker.markers(second), [])
      const prefix = `projects/${projectKeyOf(f.project)}`
      const record = await state.pluginContext!.storage.get(`${prefix}/auto-plan/${encodeURIComponent(first)}/${encodeURIComponent(sessionID)}`) as { status: string }
      assert.equal(record.status, mode === "cap" ? "stopped" : "failed")
      const logs = await state.pluginContext!.storage.get(`${prefix}/auto-plan-log/${encodeURIComponent(first)}/${encodeURIComponent(sessionID)}`) as Array<{ type: string }>
      assert.equal(logs.at(-1)?.type, mode === "cap" ? "stopped" : "error")
      assert.equal((await state.pluginContext!.storage.get(`${prefix}/auto-plan/${encodeURIComponent(second)}/${encodeURIComponent(sessionID)}`)), undefined)
      assert.equal((await summaryTexts(sessionID)).length, 1, `${mode}: the per-child summary line is shown`)
      assert.equal(((await state.pluginContext!.storage.get(`sessions/${sessionID}`)) as { activePlan?: unknown } | undefined)?.activePlan, undefined)
      assert.equal(requestsOf(sessionID).length, mode === "cap" ? 3 : 2, `${mode}: the opening notice, summary and final report add no model turn`)
      for (const request of requestsOf(sessionID)) {
        assert.ok(!requestText(request).includes(BATCH_MARKER), `${mode}: batch notices never enter model requests`)
        assert.ok(!requestText(request).includes("secret-stop-batch-answer"), `${mode}: helper dialogue never enters model requests`)
      }
    }
  })

  it("stops the batch when a sub-issue is interrupted during a child turn, leaving the remaining sub-issue not started", async () => {
    const f = fixture({
      directions: "- Export files stay deterministic.\n",
      source: "export function exportCsv(rows: string[]) {\n  return rows.join(',')\n}\n",
    })
    const epic = await epicWithDescription(f.tracker)
    const first = await draftChildTask(f.tracker, "Export", epic)
    const second = await draftChildTask(f.tracker, "Import", epic)
    const sessionID = await mainSession(f.project)
    let questionerCalls = 0
    let enteredSecondQuestioner!: () => void
    const secondQuestionerStarted = new Promise<void>((resolve) => { enteredSecondQuestioner = resolve })
    let releaseQuestioner: ((answer: LlmAnswer) => void) | undefined
    state.script = (request) => {
      const text = requestText(request)
      if (text.includes("Auto-plan Questioner")) {
        questionerCalls++
        if (questionerCalls === 1) return { text: readableQuestion("Which helper should export use?") }
        enteredSecondQuestioner()
        return new Promise<LlmAnswer>((resolve) => { releaseQuestioner = resolve })
      }
      if (text.includes("Auto-plan Answerer")) {
        return {
          text: readableAnswer("Which helper should export use?", {
            answer: "secret-interrupted-batch-answer: reuse exportCsv",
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
      await host.session.command({ sessionID, name: "dev-rover", text: `plan ${epic} --auto` })
      await secondQuestionerStarted
      const interrupted = await host.session.interrupt({ sessionID })
      assert.equal(interrupted.interrupted, true, "the main plan turn was interrupted")
      const reportNotice = await until("the final report after the interruption", async () => (await batchNotices(sessionID)).find((text) => text.includes("· report")), 30_000)
      await host.session.wait({ sessionID })
      assert.match(reportNotice, /Planned:\nnone/)
      assert.match(reportNotice, new RegExp(`Stopped:\\n- ${first}: the plan was stopped`))
      assert.match(reportNotice, new RegExp(`Not started:\\n- ${second}: not started after a stop`))
    } finally {
      releaseQuestioner?.({ text: readableDraft("Late export draft", { title: "Late export draft", repos: ["."], sections }) })
    }

    const children = await childrenOf(sessionID)
    assert.equal(children.length, 2, "only the interrupted sub-issue has a helper pair")
    assert.ok(children.every((child) => (child.metadata?.devRover as { task?: string }).task === first))
    assert.equal((await f.tracker.fetch(first)).description, "## Summary\n\nTo do.")
    assert.equal((await f.tracker.fetch(second)).description, "## Summary\n\nTo do.")
    assert.deepEqual(await f.tracker.markers(first), [])
    assert.deepEqual(await f.tracker.markers(second), [])
    const prefix = `projects/${projectKeyOf(f.project)}`
    const record = await state.pluginContext!.storage.get(`${prefix}/auto-plan/${encodeURIComponent(first)}/${encodeURIComponent(sessionID)}`) as { status: string }
    assert.equal(record.status, "failed")
    const logs = await state.pluginContext!.storage.get(`${prefix}/auto-plan-log/${encodeURIComponent(first)}/${encodeURIComponent(sessionID)}`) as Array<{ type: string }>
    assert.equal(logs.at(-1)?.type, "error")
    assert.equal((await state.pluginContext!.storage.get(`${prefix}/auto-plan/${encodeURIComponent(second)}/${encodeURIComponent(sessionID)}`)), undefined)
    assert.equal((await sessionSummaryTexts(sessionID)).length, 1, "the per-child summary line is shown at the interruption")
    assert.equal(requestsOf(sessionID).length, 1, "the opening notice, summary and final report add no model turn")
    for (const request of requestsOf(sessionID)) {
      assert.ok(!requestText(request).includes(BATCH_MARKER))
      assert.ok(!requestText(request).includes("secret-interrupted-batch-answer"))
    }
  })

  it("stops the batch when activating the next sub-issue fails after a prior write, leaving later sub-issues not started and unwritten", async () => {
    const f = fixture({
      directions: "- Export files stay deterministic.\n",
      source: "export function exportCsv(rows: string[]) {\n  return rows.join(',')\n}\n",
    })
    const epic = await epicWithDescription(f.tracker)
    const first = await draftChildTask(f.tracker, "Export", epic)
    const second = await draftChildTask(f.tracker, "Import", epic)
    const third = await draftChildTask(f.tracker, "Report", epic)
    const epicBefore = taskFileText(f.project, epic)
    const secondBefore = taskFileText(f.project, second)
    const thirdBefore = taskFileText(f.project, third)
    const sessionID = await mainSession(f.project)
    const helperTasks: string[] = []
    const drafts: string[] = []
    const turns = new Map<string, number>()
    let activatedSecondRun = false
    state.script = async (request) => {
      const text = requestText(request)
      if (text.includes("Auto-plan Questioner")) {
        const childId = childIdOf(request)
        helperTasks.push(childId)
        const sid = String(request.headers["x-session-id"] ?? "")
        const turn = (turns.get(sid) ?? 0) + 1
        turns.set(sid, turn)
        if (turn === 1) return { text: readableQuestion(`Which approach for ${childId}?`) }
        drafts.push(childId)
        return { text: readableDraft(`Plan for ${childId}`, { title: `Plan for ${childId}`, repos: ["."], sections }) }
      }
      if (text.includes("Auto-plan Answerer")) {
        const childId = childIdOf(request)
        helperTasks.push(childId)
        return {
          text: readableAnswer(`Which approach for ${childId}?`, {
            answer: `Reuse exportCsv for ${childId}`,
            reversibility: "reversible",
            citations: [{ kind: "code", path: "src/export.ts", startLine: 1, endLine: 3, excerpt: "return rows.join(',')" }],
          }),
        }
      }
      const toolText = lastToolText(request)
      if (toolText !== undefined) {
        if (toolText.includes('"status":"draft"')) {
          if (!activatedSecondRun) {
            activatedSecondRun = true
            // Between the first child's draft and its approval, the next sub-issue gets an active run,
            // so its activation fails inside the batch's next-child step after the first write.
            await state.pluginContext!.storage.set(`projects/${projectKeyOf(f.project)}/runs/${second}`, { taskId: second, status: "active" } as never)
          }
          return { tool: { name: "dev_rover_plan", input: JSON.parse(toolText).draft } }
        }
        if (toolText.includes("Automatic plan stopped")) return { text: "Batch stopped." }
        return { text: "Continue." }
      }
      return { tool: { name: AUTO_PLAN_TOOL, input: {} } }
    }

    await host.session.command({ sessionID, name: "dev-rover", text: `plan ${epic} --auto` })
    const reportNotice = await until("the final report after the activation error", async () => (await batchNotices(sessionID)).find((text) => text.includes("· report")))
    await host.session.wait({ sessionID })

    assert.ok(helperTasks.length > 0)
    assert.ok(helperTasks.every((task) => task === first), "no later sub-issue opens a questioner/answerer pair")
    assert.deepEqual(drafts, [first], "only the first sub-issue drafts")
    const children = await childrenOf(sessionID)
    assert.equal(children.length, 2, "only the written sub-issue has a helper pair")
    assert.ok(children.every((child) => (child.metadata?.devRover as { task?: string }).task === first))
    assert.match(reportNotice, new RegExp(`Planned:\\n- ${first} · `))
    assert.match(reportNotice, new RegExp(`Stopped:\\n- ${second}: a run on ${second} is active`))
    assert.match(reportNotice, new RegExp(`Not started:\\n- ${third}: not started after a stop`))
    assert.equal(taskFileText(f.project, first).includes(`title: Plan for ${first}`), true, "the first sub-issue was written through the unchanged gate")
    assert.equal(taskFileText(f.project, second), secondBefore, "the stopped sub-issue has no tracker write")
    assert.equal(taskFileText(f.project, third), thirdBefore, "the not-started sub-issue has no tracker write")
    assert.equal(taskFileText(f.project, epic), epicBefore, "the container is untouched")
    assert.deepEqual(await f.tracker.markers(second), [], "the stopped sub-issue has no comment or transition")
    assert.deepEqual(await f.tracker.markers(third), [], "the not-started sub-issue has no comment or transition")
    assert.deepEqual(await f.tracker.markers(epic), [], "the container has no comment")
    const prefix = `projects/${projectKeyOf(f.project)}`
    assert.equal((await state.pluginContext!.storage.get(`${prefix}/auto-plan/${encodeURIComponent(first)}/${encodeURIComponent(sessionID)}`) as { status: string }).status, "draft-ready")
    assert.equal(await state.pluginContext!.storage.get(`${prefix}/auto-plan/${encodeURIComponent(second)}/${encodeURIComponent(sessionID)}`), undefined, "the failed activation wrote no record for the next sub-issue")
    assert.equal(await state.pluginContext!.storage.get(`${prefix}/auto-plan/${encodeURIComponent(third)}/${encodeURIComponent(sessionID)}`), undefined, "the not-started sub-issue has no record")
    const storedBatch = await state.pluginContext!.storage.get(`${prefix}/auto-plan-batch/${encodeURIComponent(sessionID)}`) as {
      status: string
      planned: Array<{ id: string }>
      stopped: Array<{ id: string; reason: string }>
      notStarted: Array<{ id: string; reason: string }>
      current?: string
    }
    assert.equal(storedBatch.status, "complete")
    assert.deepEqual(storedBatch.planned.map((entry) => entry.id), [first])
    assert.deepEqual(storedBatch.stopped.map((entry) => entry.id), [second])
    assert.match(storedBatch.stopped[0]!.reason, new RegExp(`a run on ${second} is active`))
    assert.deepEqual(storedBatch.notStarted, [{ id: third, reason: "not started after a stop" }])
    assert.equal(storedBatch.current, undefined)
    assert.equal(requestsOf(sessionID).length, 3, "the opening notice, summary and final report add no model turn")
    for (const request of requestsOf(sessionID)) assert.ok(!requestText(request).includes(BATCH_MARKER))
    const entries = await host.session.instructions.entry.list({ sessionID }) as ReadonlyArray<{ key: string }>
    assert.ok(!entries.some((entry) => entry.key === AUTO_PLAN_KEY), "the auto-plan entry leaves at batch end")
    assert.equal(((await state.pluginContext!.storage.get(`sessions/${sessionID}`)) as { activePlan?: unknown } | undefined)?.activePlan, undefined, "the active plan is cleared")
  })

  it("stops the batch when activating the first sub-issue fails after preflight, leaving the container and every sub-issue unwritten and later sub-issues not started", async () => {
    const f = fixture({
      directions: "- Export files stay deterministic.\n",
      source: "export function exportCsv(rows: string[]) {\n  return rows.join(',')\n}\n",
    })
    const epic = await epicWithDescription(f.tracker)
    const first = await draftChildTask(f.tracker, "Export", epic)
    const second = await draftChildTask(f.tracker, "Import", epic)
    const third = await draftChildTask(f.tracker, "Report", epic)
    const epicBefore = taskFileText(f.project, epic)
    const firstBefore = taskFileText(f.project, first)
    const secondBefore = taskFileText(f.project, second)
    const thirdBefore = taskFileText(f.project, third)
    const sessionID = await mainSession(f.project)
    const attempt = "the first helper session could not be created"
    let createAttempts = 0
    state.onSessionCall = (call) => {
      if (call.method !== "create" || call.input.parentID !== sessionID) return
      createAttempts++
      throw new Error(attempt)
    }
    try {
      await host.session.command({ sessionID, name: "dev-rover", text: `plan ${epic} --auto` })
      const reportNotice = await until("the final report after the first-child activation error", async () => (await batchNotices(sessionID)).find((text) => text.includes("· report")))
      await host.session.wait({ sessionID })

      assert.equal(createAttempts, 1, "only the first sub-issue attempts to open a helper session")
      assert.equal((await childrenOf(sessionID)).length, 0, "no questioner/answerer pair opens")
      const notices = await batchNotices(sessionID)
      const opening = notices.find((text) => text.includes("· opening"))
      assert.ok(opening, "the opening notice was posted before activation")
      assert.match(opening, new RegExp(`Eligible sub-issues \\(dependency order\\):\\n- ${first} · `))
      assert.match(opening, new RegExp(`- ${second} · `))
      assert.match(opening, new RegExp(`- ${third} · `))
      assert.match(reportNotice, /Planned:\nnone/)
      assert.match(reportNotice, new RegExp(`Stopped:\\n- ${first}: [^\\n]*${attempt}`))
      assert.match(reportNotice, new RegExp(`Not started:\\n- ${second}: not started after a stop\\n- ${third}: not started after a stop`))
      assert.match(reportNotice, /Skipped:\nnone/)

      assert.equal(taskFileText(f.project, epic), epicBefore, "the container is untouched")
      assert.equal(taskFileText(f.project, first), firstBefore, "the stopped sub-issue has no tracker write")
      assert.equal(taskFileText(f.project, second), secondBefore, "the first not-started sub-issue has no tracker write")
      assert.equal(taskFileText(f.project, third), thirdBefore, "the second not-started sub-issue has no tracker write")
      assert.deepEqual(await f.tracker.markers(epic), [], "the container has no comment or transition")
      assert.deepEqual(await f.tracker.markers(first), [], "the stopped sub-issue has no comment or transition")
      assert.deepEqual(await f.tracker.markers(second), [], "the first not-started sub-issue has no comment or transition")
      assert.deepEqual(await f.tracker.markers(third), [], "the second not-started sub-issue has no comment or transition")
      const prefix = `projects/${projectKeyOf(f.project)}`
      for (const childId of [first, second, third]) {
        assert.equal(await state.pluginContext!.storage.get(`${prefix}/auto-plan/${encodeURIComponent(childId)}/${encodeURIComponent(sessionID)}`), undefined, `${childId}: no auto-plan record is written`)
      }
      const storedBatch = await state.pluginContext!.storage.get(`${prefix}/auto-plan-batch/${encodeURIComponent(sessionID)}`) as {
        status: string
        planned: Array<{ id: string }>
        stopped: Array<{ id: string; reason: string }>
        notStarted: Array<{ id: string; reason: string }>
        current?: string
      }
      assert.equal(storedBatch.status, "complete")
      assert.deepEqual(storedBatch.planned, [])
      assert.deepEqual(storedBatch.stopped.map((entry) => entry.id), [first])
      assert.ok(storedBatch.stopped[0]!.reason.includes(attempt))
      assert.deepEqual(storedBatch.notStarted, [
        { id: second, reason: "not started after a stop" },
        { id: third, reason: "not started after a stop" },
      ])
      assert.equal(storedBatch.current, undefined)
      assert.equal(requestsOf(sessionID).length, 0, "the opening notice and final report add no model turn")
      const entries = await host.session.instructions.entry.list({ sessionID }) as ReadonlyArray<{ key: string }>
      assert.ok(!entries.some((entry) => entry.key === AUTO_PLAN_KEY), "no auto-plan entry is left behind")
      assert.equal(((await state.pluginContext!.storage.get(`sessions/${sessionID}`)) as { activePlan?: unknown } | undefined)?.activePlan, undefined, "the active plan is cleared")
    } finally {
      state.onSessionCall = undefined
    }
  })

  it("preserves pre-container checks: directions fail before preflight, an active container run is refused and a preflight read failure opens nothing", async () => {
    // Missing directions group fails before the preflight and before any notice, tracker read or helper session.
    // A broken tasks entry would fail the preflight if it were reached; the directions refusal must win.
    const missing = fixture({ group: true })
    const missingEpic = await epicWithDescription(missing.tracker)
    const missingChild = await draftChildTask(missing.tracker, "Export", missingEpic)
    const missingBefore = taskFileText(missing.project, missingChild)
    const missingSession = await mainSession(missing.project, "main", false)
    const brokenMissing = path.join(missing.project, "tasks", "broken.md")
    mkdirSync(brokenMissing)
    const missingReads: string[] = []
    const originalFetch = LocalMdTracker.prototype.fetch
    const originalChildren = LocalMdTracker.prototype.children
    const originalMarkers = LocalMdTracker.prototype.markers
    LocalMdTracker.prototype.fetch = async function (this: LocalMdTracker, id: string) {
      missingReads.push(`fetch:${id}`)
      return originalFetch.call(this, id)
    }
    LocalMdTracker.prototype.children = async function (this: LocalMdTracker, id: string) {
      missingReads.push(`children:${id}`)
      return originalChildren.call(this, id)
    }
    LocalMdTracker.prototype.markers = async function (this: LocalMdTracker, id: string) {
      missingReads.push(`markers:${id}`)
      return originalMarkers.call(this, id)
    }
    try {
      state.script = commandReport
      await host.session.command({ sessionID: missingSession, name: "dev-rover", text: `plan ${missingEpic} --auto` })
      const refusal = await assistantSays(missingSession, /automatic plan cannot start/)
      await host.session.wait({ sessionID: missingSession })
      assert.match(refusal, /directions group "backend".*does not exist/)
      assert.deepEqual(missingReads, [], "directions validate before any tracker read of the preflight")
      assert.deepEqual(await batchNotices(missingSession), [], "no opening list before directions validate")
      assert.deepEqual(await childrenOf(missingSession), [])
      assert.equal(taskFileText(missing.project, missingChild), missingBefore)
      assert.deepEqual((await state.pluginContext!.storage.scan({ prefix: `projects/${projectKeyOf(missing.project)}/auto-plan/` })).entries, [])
    } finally {
      LocalMdTracker.prototype.fetch = originalFetch
      LocalMdTracker.prototype.children = originalChildren
      LocalMdTracker.prototype.markers = originalMarkers
      rmSync(brokenMissing, { recursive: true, force: true })
    }

    // An active run on the target container is refused before container handling.
    const active = fixture()
    const activeEpic = await epicWithDescription(active.tracker)
    const activeChild = await draftChildTask(active.tracker, "Export", activeEpic)
    const activeBefore = taskFileText(active.project, activeChild)
    const activeSession = await mainSession(active.project, "main", false)
    await state.pluginContext!.storage.set(`projects/${projectKeyOf(active.project)}/runs/${activeEpic}`, { taskId: activeEpic, status: "active" } as never)
    state.script = commandReport
    await host.session.command({ sessionID: activeSession, name: "dev-rover", text: `plan ${activeEpic} --auto` })
    const activeRefusal = await assistantSays(activeSession, /a run on/)
    await host.session.wait({ sessionID: activeSession })
    assert.match(activeRefusal, new RegExp(`a run on ${activeEpic} is active`))
    assert.deepEqual(await batchNotices(activeSession), [])
    assert.deepEqual(await childrenOf(activeSession), [])
    assert.equal(taskFileText(active.project, activeChild), activeBefore)

    // A preflight read failure opens no helper sessions and writes nothing.
    const failing = fixture()
    const failingEpic = await epicWithDescription(failing.tracker)
    const failingChild = await draftChildTask(failing.tracker, "Export", failingEpic)
    const failingBefore = taskFileText(failing.project, failingChild)
    const failingSession = await mainSession(failing.project, "main", false)
    state.script = commandReport
    // A directory posing as a work item file makes the tracker read fail during the preflight.
    const broken = path.join(failing.project, "tasks", "broken.md")
    mkdirSync(broken)
    try {
      await host.session.command({ sessionID: failingSession, name: "dev-rover", text: `plan ${failingEpic} --auto` })
      const failure = await assistantSays(failingSession, /EISDIR|directory|read|failed/i)
      await host.session.wait({ sessionID: failingSession })
      assert.ok(failure.length > 0)
    } finally {
      rmSync(broken, { recursive: true, force: true })
    }
    assert.deepEqual(await batchNotices(failingSession), [], "no opening list and no final report")
    assert.deepEqual(await childrenOf(failingSession), [], "no questioner or answerer opens")
    assert.equal(taskFileText(failing.project, failingChild), failingBefore, "no tracker write")
    assert.deepEqual((await state.pluginContext!.storage.scan({ prefix: `projects/${projectKeyOf(failing.project)}/auto-plan/` })).entries, [])
    assert.deepEqual((await state.pluginContext!.storage.scan({ prefix: `projects/${projectKeyOf(failing.project)}/auto-plan-batch/` })).entries, [])
  })
})

const questionerTurnsBySession = (() => {
  const counters = new Map<string, number>()
  return (sessionID: string) => ({
    next: () => {
      const value = (counters.get(sessionID) ?? 0) + 1
      counters.set(sessionID, value)
      return value
    },
  })
})()
