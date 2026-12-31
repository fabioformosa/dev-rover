import assert from "node:assert/strict"
import { mkdirSync, symlinkSync, writeFileSync } from "node:fs"
import path from "node:path"
import { describe, it } from "node:test"
import {
  advanceAutoPlan,
  answererPrompt,
  applyRecordedResolutions,
  AUTO_PLAN_EXCHANGE_BLOCK,
  countAutoPlanExchanges,
  newAutoPlanRecord,
  parseQuestionerTurn,
  questionerPrompt,
  renderAutoPlanSummary,
  renderAutoPlanTranscriptFailure,
  verifyAnswer,
  verifyCitation,
  type AutoPlanChildPort,
  type AutoPlanLogEntry,
  type AutoPlanRecord,
  type AutoPlanStorePort,
} from "../../src/engine/auto-plan.ts"
import { startPlan, validatePlanDraft } from "../../src/engine/plan.ts"
import { planHarness, refined, testTask } from "../support/fakes.ts"
import { tempDir } from "../support/temp.ts"

class MemoryAutoPlanStore implements AutoPlanStorePort {
  records = new Map<string, AutoPlanRecord>()
  logs = new Map<string, AutoPlanLogEntry[]>()

  private key(taskId: string, planSessionId: string) {
    return `${taskId}/${planSessionId}`
  }

  async loadAutoPlan(taskId: string, planSessionId: string) {
    const record = this.records.get(this.key(taskId, planSessionId))
    return record ? structuredClone(record) : undefined
  }

  async saveAutoPlan(record: AutoPlanRecord) {
    this.records.set(this.key(record.taskId, record.planSessionId), structuredClone(record))
  }

  async loadAutoPlanLog(taskId: string, planSessionId: string) {
    return structuredClone(this.logs.get(this.key(taskId, planSessionId)) ?? [])
  }

  async appendAutoPlanLog(taskId: string, planSessionId: string, entry: AutoPlanLogEntry) {
    const key = this.key(taskId, planSessionId)
    this.logs.set(key, [...(this.logs.get(key) ?? []), structuredClone(entry)])
  }
}

class FakeChildren implements AutoPlanChildPort {
  questionerPrompts: string[] = []
  answererPrompts: string[] = []
  private questions: Array<string | Error>
  private answers: Array<string | Error>

  constructor(questions: Array<string | Error>, answers: Array<string | Error> = []) {
    this.questions = [...questions]
    this.answers = [...answers]
  }

  private next(queue: Array<string | Error>, label: string): string {
    const value = queue.shift()
    if (value === undefined) throw new Error(`no scripted ${label} reply left`)
    if (value instanceof Error) throw value
    return value
  }

  async askQuestioner(prompt: string) {
    this.questionerPrompts.push(prompt)
    return this.next(this.questions, "questioner")
  }

  async askAnswerer(prompt: string) {
    this.answererPrompts.push(prompt)
    return this.next(this.answers, "answerer")
  }
}

const directionContent = "- Export files stay deterministic.\n- Money is never rounded twice.\n"
const parentTask = testTask({
  id: "EPIC-1",
  title: "Invoices epic",
  description: "## Summary\n\nInvoices stay downloadable.\n\n## Context\n\nExports belong to the billing bounded context.",
  acceptanceCriteria: ["Invoice downloads stay available"],
})

function setup(options: { amending?: boolean; record?: boolean } = {}) {
  const dir = tempDir("auto-plan-")
  mkdirSync(path.join(dir, "src"), { recursive: true })
  writeFileSync(path.join(dir, "src", "export.ts"), [
    "export function exportCsv(rows: string[]) {",
    "  return rows.join(',')",
    "}",
    "",
  ].join("\n"))
  const directionPath = path.join(dir, ".dev-rover", "directions.md")
  mkdirSync(path.dirname(directionPath), { recursive: true })
  writeFileSync(directionPath, directionContent)
  const h = planHarness({ task: testTask({ status: "Draft", description: "Export invoices.", acceptanceCriteria: [] }) })
  const deps = h.deps
  const sessionId = "ses_plan"
  const recordStore = new MemoryAutoPlanStore()
  const task = h.tracker.items.get("ABC-1")!
  const make = async () => {
    const brief = await startPlan(deps, "ABC-1")
    const record = newAutoPlanRecord({
      taskId: "ABC-1",
      planSessionId: sessionId,
      questionerSessionId: "ses_q",
      answererSessionId: "ses_a",
      brief: { ...brief, parent: { task: parentTask, siblings: [] } },
      directions: [{ scope: "project", target: "project", path: directionPath, content: directionContent }],
      parent: { id: parentTask.id, title: parentTask.title, description: parentTask.description, acceptanceCriteria: parentTask.acceptanceCriteria },
    })
    await recordStore.saveAutoPlan(record)
    return { brief: record.brief, record }
  }
  const advance = async (children: FakeChildren, input?: { answer?: string; leaveOpen?: boolean }) => {
    const stored = await recordStore.loadAutoPlan("ABC-1", sessionId)
    assert.ok(stored)
    return advanceAutoPlan({
      store: recordStore,
      taskId: "ABC-1",
      planSessionId: sessionId,
      children,
      verification: { projectDir: dir, repos: [{ name: ".", path: dir }] },
      brief: stored.brief,
      validateDraft: (raw) => validatePlanDraft(deps, task, options.amending === true, raw),
      ...(input ? { input } : {}),
    })
  }
  return { dir, directionPath, h, deps, task, sessionId, recordStore, make, advance }
}

const question = (text: string, category = "ordinary") => JSON.stringify({ type: "question", question: text, category })
const draftTurn = (draft: unknown = refined, confidence: unknown = 95) => JSON.stringify({ type: "draft", confidence, draft })
const draftWithoutConfidence = (draft: unknown = refined) => JSON.stringify({ type: "draft", draft })
const goodAnswer = JSON.stringify({
  answer: "Reuse the existing export helper.",
  reversibility: "reversible",
  citations: [{ kind: "code", path: "src/export.ts", startLine: 1, endLine: 3, excerpt: "export function exportCsv(rows: string[]) {" }],
})

describe("automatic plan — protocol and verification", () => {
  it("accepts an ordinary question answered with reversible choices and valid direction, code and container citations", async () => {
    const f = setup()
    await f.make()
    const answer = JSON.stringify({
      answer: "Use the existing export path and the project direction.",
      reversibility: "reversible",
      citations: [
        { kind: "direction", path: ".dev-rover/directions.md", quote: "Export files stay deterministic." },
        { kind: "code", path: "src/export.ts", startLine: 1, endLine: 3, excerpt: "return rows.join(',')" },
        { kind: "container", path: "parent.description", quote: "Exports belong to the billing bounded context." },
      ],
    })
    const children = new FakeChildren([question("Which export path?"), draftTurn()], [answer])

    const result = await f.advance(children)

    assert.equal(result.status, "draft")
    assert.ok(result.status === "draft")
    assert.equal(result.draft.title, refined.title)
    assert.deepEqual(children.answererPrompts.length, 1)
    assert.match(children.answererPrompts[0]!, /Export files stay deterministic/)
    assert.match(children.answererPrompts[0]!, /Which export path\?/)
    assert.deepEqual(f.h.journal, [], "the automatic dialogue writes nothing to the tracker")
  })

  it("skips the answerer for every sensitive category and returns one blocking question for the human", async () => {
    const cases = [
      { category: "contract", text: "Which API contract should the export expose?" },
      { category: "data", text: "Which retention rule applies to exported rows?" },
      { category: "security", text: "Which authentication boundary guards the export?" },
      { category: "shared-environment", text: "May the export change the shared staging bucket?" },
      { category: "irreversible", text: "May the export delete the old invoice archive?" },
    ]
    for (const { category, text } of cases) {
      const f = setup()
      await f.make()
      const children = new FakeChildren([question(text, category), draftTurn()])

      const first = await f.advance(children)

      assert.deepEqual(first, {
        status: "question",
        question: text,
        reason: "sensitive",
        category,
      }, category)
      assert.equal(children.answererPrompts.length, 0, `${category}: a sensitive question never reaches the answerer`)
    }
  })

  it("rejects non-reversible, uncertain, uncited and unresolvable answers, retrying once in the same answerer", async () => {
    const cases: Array<{ name: string; reply: string; expected: RegExp }> = [
      { name: "non-reversible", reply: JSON.stringify({ answer: "Change the API.", reversibility: "irreversible", citations: [{ kind: "code", path: "src/export.ts", startLine: 1, endLine: 3, excerpt: "exportCsv" }] }), expected: /reversibility/ },
      { name: "uncertain", reply: JSON.stringify({ answer: "Maybe.", reversibility: "uncertain", citations: [{ kind: "code", path: "src/export.ts", startLine: 1, endLine: 3, excerpt: "exportCsv" }] }), expected: /reversibility/ },
      { name: "missing citation", reply: JSON.stringify({ answer: "Use it.", reversibility: "reversible", citations: [] }), expected: /at least one citation/ },
      { name: "missing direction quote", reply: JSON.stringify({ answer: "Use it.", reversibility: "reversible", citations: [{ kind: "direction", path: ".dev-rover/directions.md", quote: "A quote that is not there" }] }), expected: /not present/ },
      { name: "missing file", reply: JSON.stringify({ answer: "Use it.", reversibility: "reversible", citations: [{ kind: "code", path: "src/missing.ts", startLine: 1, endLine: 1, excerpt: "x" }] }), expected: /does not exist/ },
      { name: "directory path", reply: JSON.stringify({ answer: "Use it.", reversibility: "reversible", citations: [{ kind: "code", path: "src", startLine: 1, endLine: 1, excerpt: "x" }] }), expected: /not a regular file/ },
      { name: "wrong line range", reply: JSON.stringify({ answer: "Use it.", reversibility: "reversible", citations: [{ kind: "code", path: "src/export.ts", startLine: 2, endLine: 2, excerpt: "export function" }] }), expected: /excerpt is not in/ },
      { name: "unknown container path", reply: JSON.stringify({ answer: "Use it.", reversibility: "reversible", citations: [{ kind: "container", path: "parent.unknown", quote: "x" }] }), expected: /container path/ },
      { name: "malformed reply", reply: "not json", expected: /not a JSON object/ },
    ]
    for (const testCase of cases) {
      const f = setup()
      await f.make()
      const children = new FakeChildren([
        question("How should this work?"),
        draftTurn(),
      ], [testCase.reply, testCase.reply])

      const result = await f.advance(children)

      assert.equal(result.status, "question", testCase.name)
      assert.ok(result.status === "question")
      assert.equal(result.question, "How should this work?", `${testCase.name}: presents the concrete question to the human`)
      assert.equal(result.reason, "invalid-answer", testCase.name)
      assert.match(result.detail ?? "", testCase.expected, testCase.name)
      assert.equal(children.answererPrompts.length, 2, `${testCase.name}: answerer is prompted once and retried once`)
      assert.match(children.answererPrompts[1]!, /previous answer was rejected/, testCase.name)
      assert.match(children.answererPrompts[1]!, testCase.expected, testCase.name)
      const log = await f.recordStore.loadAutoPlanLog("ABC-1", "ses_plan")
      assert.equal(log.filter((entry) => entry.type === "answer-rejected").length, 2, testCase.name)
      assert.ok(log.some((entry) => entry.type === "human-question"), testCase.name)
    }
  })

  it("retries an invalid answer once and accepts a valid retry in the same answerer session", async () => {
    const f = setup()
    await f.make()
    const bad = JSON.stringify({ answer: "No citation", reversibility: "reversible", citations: [] })
    const children = new FakeChildren([question("How should this work?"), draftTurn()], [bad, goodAnswer])

    const result = await f.advance(children)

    assert.equal(result.status, "draft")
    assert.equal(children.answererPrompts.length, 2)
    const log = await f.recordStore.loadAutoPlanLog("ABC-1", "ses_plan")
    assert.deepEqual(log.map((entry) => entry.type), ["question", "answer-rejected", "answer", "draft"])
  })

  it("verifies citations directly against loaded directions, repository code and parent indications", () => {
    const dir = tempDir("auto-plan-verify-")
    mkdirSync(path.join(dir, "src"), { recursive: true })
    writeFileSync(path.join(dir, "src", "a.ts"), "const one = 1\nconst two = 2\n")
    const verification = {
      projectDir: dir,
      repos: [{ name: ".", path: dir }],
      directions: [{ scope: "project" as const, target: "project", path: path.join(dir, ".dev-rover", "directions.md"), content: "- Keep it simple\n" }],
      parent: { id: "EPIC-1", title: "Epic", description: "The billing boundary stays.", acceptanceCriteria: ["One invoice at a time"] },
    }

    assert.equal(verifyCitation({ kind: "direction", path: ".dev-rover/directions.md", quote: "Keep it simple" }, verification), undefined)
    assert.match(verifyCitation({ kind: "direction", path: ".dev-rover/directions.md", quote: "Other" }, verification) ?? "", /not present/)
    assert.equal(verifyCitation({ kind: "code", path: "src/a.ts", startLine: 1, endLine: 2, excerpt: "const two = 2" }, verification), undefined)
    assert.match(verifyCitation({ kind: "code", path: "src/a.ts", startLine: 1, endLine: 1, excerpt: "const two = 2" }, verification) ?? "", /excerpt is not in/)
    assert.equal(verifyCitation({ kind: "container", path: "parent.acceptanceCriteria", quote: "One invoice at a time" }, verification), undefined)
    assert.match(verifyCitation({ kind: "container", path: "parent.description", quote: "Missing" }, verification) ?? "", /not present/)
    assert.equal(verifyAnswer(JSON.stringify({ answer: "ok", reversibility: "reversible", citations: [{ kind: "container", path: "parent.description", quote: "billing boundary" }] }), verification).ok, true)
  })

  it("fails a code citation that names a directory or escapes its repository through a symbolic link", () => {
    const repo = tempDir("auto-plan-verify-repo-")
    const outside = tempDir("auto-plan-verify-outside-")
    mkdirSync(path.join(repo, "src"), { recursive: true })
    writeFileSync(path.join(repo, "src", "a.ts"), "const one = 1\n")
    const secret = path.join(outside, "secret.txt")
    writeFileSync(secret, "const secret = 42\n")
    symlinkSync(secret, path.join(repo, "src", "link.ts"), "file")
    const verification = { projectDir: repo, repos: [{ name: ".", path: repo }], directions: [] }

    assert.match(verifyCitation({ kind: "code", path: "src", startLine: 1, endLine: 1, excerpt: "x" }, verification) ?? "", /not a regular file/)
    const linked = verifyAnswer(JSON.stringify({
      answer: "Read the link.",
      reversibility: "reversible",
      citations: [{ kind: "code", path: "src/link.ts", startLine: 1, endLine: 1, excerpt: "const secret = 42" }],
    }), verification)
    assert.equal(linked.ok, false)
    assert.ok(!linked.ok)
    assert.match(linked.reason, /resolves outside its repository/)
  })
})

describe("automatic plan — human resolution, bounds and drafts", () => {
  it("resumes with a binding human decision recorded in Context, keeps an open question in Open questions and returns the validated draft", async () => {
    const f = setup()
    await f.make()
    const drafted = {
      ...refined,
      sections: { ...refined.sections, Context: "The invoice list page already loads every invoice of the period." },
    }
    const children = new FakeChildren([
      question("Which API contract?", "contract"),
      draftTurn(drafted),
    ])
    await f.advance(children)
    assert.equal(children.answererPrompts.length, 0)

    const result = await f.advance(children, { answer: "Keep the existing CSV endpoint contract." })

    assert.equal(result.status, "draft")
    assert.ok(result.status === "draft")
    assert.match(result.draft.sections.Context!, /Human decision — Which API contract\?: Keep the existing CSV endpoint contract\./)
    assert.match(children.questionerPrompts[1]!, /Keep the existing CSV endpoint contract\./)
    const record = await f.recordStore.loadAutoPlan("ABC-1", "ses_plan")
    assert.deepEqual(record?.decisions, [{ question: "Which API contract?", answer: "Keep the existing CSV endpoint contract." }])
    assert.deepEqual(f.h.journal, [])
  })

  it("records a question left open in Open questions and continues to the draft", async () => {
    const f = setup()
    await f.make()
    const children = new FakeChildren([question("Which legacy format?", "data"), draftTurn()])
    await f.advance(children)

    const result = await f.advance(children, { leaveOpen: true })

    assert.equal(result.status, "draft")
    assert.ok(result.status === "draft")
    assert.match(result.draft.sections["Open questions"] ?? "", /Which legacy format\?/)
    const record = await f.recordStore.loadAutoPlan("ABC-1", "ses_plan")
    assert.deepEqual(record?.openQuestions, ["Which legacy format?"])
    const log = await f.recordStore.loadAutoPlanLog("ABC-1", "ses_plan")
    assert.deepEqual(log.map((entry) => entry.type), ["question", "human-question", "human-open", "draft"])
  })

  it("keeps the answerer prompt carrying binding human decisions on later exchanges", async () => {
    const f = setup()
    await f.make()
    const children = new FakeChildren([
      question("Which security boundary?", "security"),
      question("Which helper?"),
      draftTurn(),
    ], [goodAnswer])
    await f.advance(children)
    await f.advance(children, { answer: "Do not log invoice rows." })
    const result = await f.advance(children)

    assert.equal(result.status, "draft")
    assert.match(children.answererPrompts[0]!, /Do not log invoice rows\./)
    assert.match(children.questionerPrompts[1]!, /Do not log invoice rows\./)
  })

  it("sends back an invalid draft once with the problems and stops with an explicit error on the second failure", async () => {
    const f = setup()
    await f.make()
    const invalid = { title: "", repos: [], sections: { Summary: "TBD" } }
    const children = new FakeChildren([question("Which helper?"), draftTurn(invalid), draftTurn(invalid)], [goodAnswer])

    const result = await f.advance(children)

    assert.equal(result.status, "error")
    assert.ok(result.status === "error")
    assert.match(result.error, /still invalid after one retry/)
    assert.equal(children.questionerPrompts.length, 3, "the draft is sent back exactly once")
    assert.match(children.questionerPrompts[2]!, /The final draft was rejected/)
    const log = await f.recordStore.loadAutoPlanLog("ABC-1", "ses_plan")
    assert.equal(log.filter((entry) => entry.type === "draft-rejected").length, 2)
    assert.equal(log.at(-1)?.type, "error")
    assert.deepEqual(f.h.journal, [], "an invalid draft writes nothing")
  })

  it("accepts a corrected draft sent back once with the problems", async () => {
    const f = setup()
    await f.make()
    const invalid = { title: "", repos: [], sections: { Summary: "TBD" } }
    const children = new FakeChildren([question("Which helper?"), draftTurn(invalid), draftTurn()], [goodAnswer])

    const result = await f.advance(children)

    assert.equal(result.status, "draft")
    assert.equal(children.questionerPrompts.length, 3)
    assert.match(children.questionerPrompts[2]!, /Acceptance criteria/)
  })

  it("refuses a zero-exchange draft, asks the questioner to continue interviewing, and accepts the draft after a recorded exchange", async () => {
    const f = setup()
    await f.make()
    const children = new FakeChildren([
      draftTurn(),
      question("Does the existing description cover every requirement?"),
      draftTurn(),
    ], [goodAnswer])

    const result = await f.advance(children)

    assert.equal(result.status, "draft", JSON.stringify(result))
    assert.equal(children.questionerPrompts.length, 3)
    assert.match(children.questionerPrompts[1]!, /Continue interviewing/i)
    assert.match(children.questionerPrompts[1]!, /exchange/i)
    const log = await f.recordStore.loadAutoPlanLog("ABC-1", "ses_plan")
    assert.deepEqual(log.map((entry) => entry.type), ["draft-rejected", "question", "answer", "draft"])
    const rejected = log[0]
    assert.ok(rejected && rejected.type === "draft-rejected")
    assert.match(rejected.problems.join(" "), /exchange/i)
    const record = await f.recordStore.loadAutoPlan("ABC-1", "ses_plan")
    assert.equal(record?.exchanges, 1, "the refusal did not count as an exchange")
    assert.equal(countAutoPlanExchanges(log), 1, "the refused draft adds no accepted exchange")
    const summary = renderAutoPlanSummary(log, "ABC-1")
    assert.equal(summary, "▤ dev-rover▸ automatic plan - ABC-1 · 1 accepted exchange")
    assert.doesNotMatch(summary, /Does the existing description cover every requirement\?/)
  })

  it("refuses drafts with missing, non-integer, out-of-range or below-gate confidence with a clear reason", async () => {
    const range = [/confidence/i, /integer/i, /0 to 100/]
    const belowGate = [/confidence/i, /\b80\b/, /\b95\b/]
    const cases: Array<{ name: string; turn: string; expected: RegExp[] }> = [
      { name: "missing", turn: draftWithoutConfidence(), expected: range },
      { name: "non-integer", turn: draftTurn(refined, 95.5), expected: range },
      { name: "string", turn: draftTurn(refined, "95"), expected: range },
      { name: "out of range", turn: draftTurn(refined, 101), expected: range },
      { name: "below the gate", turn: draftTurn(refined, 80), expected: belowGate },
    ]
    for (const testCase of cases) {
      const f = setup()
      await f.make()
      const children = new FakeChildren([
        question("Which helper?"),
        testCase.turn,
        question("Any other constraint?"),
        draftTurn(),
      ], [goodAnswer, goodAnswer])

      const result = await f.advance(children)

      assert.equal(result.status, "draft", `${testCase.name}: ${JSON.stringify(result)}`)
      assert.equal(children.questionerPrompts.length, 4, testCase.name)
      assert.match(children.questionerPrompts[2]!, /Continue interviewing/i, testCase.name)
      const log = await f.recordStore.loadAutoPlanLog("ABC-1", "ses_plan")
      assert.deepEqual(log.map((entry) => entry.type), ["question", "answer", "draft-rejected", "question", "answer", "draft"], testCase.name)
      const rejected = log[2]
      assert.ok(rejected && rejected.type === "draft-rejected", testCase.name)
      const reason = rejected.problems.join(" ")
      for (const pattern of testCase.expected) assert.match(reason, pattern, testCase.name)
      assert.equal((await f.recordStore.loadAutoPlan("ABC-1", "ses_plan"))?.exchanges, 2, `${testCase.name}: refusals do not add exchanges`)
    }
  })

  it("fails the plan after two consecutive refused drafts with no question in between", async () => {
    const f = setup()
    await f.make()
    const children = new FakeChildren([
      question("Which helper?"),
      draftTurn(refined, 50),
      draftTurn(refined, 80),
    ], [goodAnswer])

    const result = await f.advance(children)

    assert.equal(result.status, "error")
    assert.ok(result.status === "error")
    assert.match(result.error, /two consecutive refused drafts/i)
    assert.equal(children.questionerPrompts.length, 3)
    assert.match(children.questionerPrompts[2]!, /Continue interviewing/i)
    assert.match(children.questionerPrompts[2]!, /confidence/i)
    assert.match(children.questionerPrompts[2]!, /\b50\b/)
    assert.match(children.questionerPrompts[2]!, /\b95\b/)
    const log = await f.recordStore.loadAutoPlanLog("ABC-1", "ses_plan")
    assert.deepEqual(log.map((entry) => entry.type), ["question", "answer", "draft-rejected", "draft-rejected", "error"])
    const record = await f.recordStore.loadAutoPlan("ABC-1", "ses_plan")
    assert.equal(record?.status, "failed")
    assert.equal(record?.exchanges, 1, "refused drafts never increment exchanges")
  })

  it("resets the consecutive-refusal count when an ordinary question is answered between refused drafts", async () => {
    const f = setup()
    await f.make()
    const children = new FakeChildren([
      question("Which helper?"),
      draftTurn(refined, 80),
      question("Any other constraint?"),
      draftTurn(refined, 80),
      draftTurn(),
    ], [goodAnswer, goodAnswer])

    const result = await f.advance(children)

    assert.equal(result.status, "draft", JSON.stringify(result))
    assert.equal(children.questionerPrompts.length, 5)
    const log = await f.recordStore.loadAutoPlanLog("ABC-1", "ses_plan")
    assert.deepEqual(log.map((entry) => entry.type), [
      "question", "answer",
      "draft-rejected",
      "question", "answer",
      "draft-rejected",
      "draft",
    ])
    assert.equal(log.filter((entry) => entry.type === "draft-rejected").length, 2)
    const record = await f.recordStore.loadAutoPlan("ABC-1", "ses_plan")
    assert.equal(record?.status, "draft-ready")
    assert.equal(record?.exchanges, 2)
  })

  it("counts a gate refusal of a corrected draft toward the consecutive refused drafts", async () => {
    const f = setup()
    await f.make()
    const invalid = { title: "", repos: [], sections: { Summary: "TBD" } }
    const children = new FakeChildren([
      question("Which helper?"),
      draftTurn(refined, 80),
      draftTurn(invalid, 95),
      draftTurn(refined, 80),
    ], [goodAnswer])

    const result = await f.advance(children)

    assert.equal(result.status, "error")
    assert.ok(result.status === "error")
    assert.match(result.error, /two consecutive refused drafts/i)
    assert.equal(children.questionerPrompts.length, 4)
    const log = await f.recordStore.loadAutoPlanLog("ABC-1", "ses_plan")
    assert.deepEqual(log.map((entry) => entry.type), [
      "question", "answer",
      "draft-rejected",
      "draft-rejected", "draft-rejected",
      "error",
    ])
    assert.deepEqual(
      log.filter((entry) => entry.type === "draft-rejected").map((entry) => entry.attempt),
      [1, 1, 2],
      "the rejected corrected draft is the second consecutive refusal",
    )
    assert.equal((await f.recordStore.loadAutoPlan("ABC-1", "ses_plan"))?.status, "failed")
  })

  it("applies the confidence and exchange gate to a corrected draft after a validation rejection", async () => {
    const f = setup()
    await f.make()
    const invalid = { title: "", repos: [], sections: { Summary: "TBD" } }
    const children = new FakeChildren([
      question("Which helper?"),
      draftTurn(invalid),
      draftTurn(refined, 80),
      draftTurn(),
    ], [goodAnswer])

    const result = await f.advance(children)

    assert.equal(result.status, "draft", JSON.stringify(result))
    assert.equal(children.questionerPrompts.length, 4)
    assert.match(children.questionerPrompts[3]!, /Continue interviewing/i)
    assert.match(children.questionerPrompts[3]!, /confidence/i)
    assert.match(children.questionerPrompts[3]!, /\b80\b/)
    assert.match(children.questionerPrompts[3]!, /\b95\b/)
    const log = await f.recordStore.loadAutoPlanLog("ABC-1", "ses_plan")
    assert.deepEqual(log.map((entry) => entry.type), ["question", "answer", "draft-rejected", "draft-rejected", "draft"])
    const gateRejection = log[3]
    assert.ok(gateRejection && gateRejection.type === "draft-rejected")
    assert.match(gateRejection.problems.join(" "), /confidence/i)
    assert.match(gateRejection.problems.join(" "), /\b80\b/)
    assert.match(gateRejection.problems.join(" "), /\b95\b/)
    assert.equal((await f.recordStore.loadAutoPlan("ABC-1", "ses_plan"))?.exchanges, 1)
  })

  it("requests an amendment for a stopped-run plan before returning the draft", async () => {
    const f = setup({ amending: true })
    await f.make()
    const children = new FakeChildren([question("Which helper?"), draftTurn(), draftTurn()], [goodAnswer])

    const first = await f.advance(children)

    assert.equal(first.status, "error")
    assert.ok(first.status === "error")
    assert.match(first.error, /amendment/)

    const f2 = setup({ amending: true })
    await f2.make()
    const amended = { ...refined, amendment: "Close the failed check gap." }
    const children2 = new FakeChildren([question("Which helper?"), draftTurn(amended)], [goodAnswer])
    const result = await f2.advance(children2)
    assert.equal(result.status, "draft")
    assert.ok(result.status === "draft")
    assert.equal(result.draft.amendment, "Close the failed check gap.")
  })

  it("stops at 25 exchanges and asks whether to continue with another block or stop", async () => {
    const f = setup()
    await f.make()
    const children = new FakeChildren([
      ...Array.from({ length: AUTO_PLAN_EXCHANGE_BLOCK }, (_, index) => question(`Question ${index + 1}?`)),
      question("Question 26?"),
      draftTurn(),
    ], [
      ...Array.from({ length: AUTO_PLAN_EXCHANGE_BLOCK + 1 }, () => goodAnswer),
    ])

    const capped = await f.advance(children)

    assert.equal(capped.status, "question")
    assert.ok(capped.status === "question")
    assert.equal(capped.reason, "cap")
    assert.match(capped.question, /Reached 25 exchanges\. Continue with another block of 25 or stop\?/)
    assert.equal(children.questionerPrompts.length, AUTO_PLAN_EXCHANGE_BLOCK)
    const record = await f.recordStore.loadAutoPlan("ABC-1", "ses_plan")
    assert.equal(record?.exchanges, AUTO_PLAN_EXCHANGE_BLOCK)
    assert.equal(record?.cap, 25)

    const continued = await f.advance(children, { answer: "continue" })

    assert.equal(continued.status, "draft")
    const after = await f.recordStore.loadAutoPlan("ABC-1", "ses_plan")
    assert.equal(after?.exchanges, 26)
    assert.equal(after?.cap, 50)
  })

  it("stops the flow when the human answers stop at the exchange cap", async () => {
    const f = setup()
    await f.make()
    const children = new FakeChildren([
      ...Array.from({ length: AUTO_PLAN_EXCHANGE_BLOCK }, (_, index) => question(`Question ${index + 1}?`)),
    ], Array.from({ length: AUTO_PLAN_EXCHANGE_BLOCK }, () => goodAnswer))
    await f.advance(children)

    const stopped = await f.advance(children, { answer: "stop" })

    assert.equal(stopped.status, "stopped")
    const record = await f.recordStore.loadAutoPlan("ABC-1", "ses_plan")
    assert.equal(record?.status, "stopped")
  })

  it("retries a malformed questioner reply once in the same session and fails explicitly after a second one", async () => {
    const f = setup()
    await f.make()
    const children = new FakeChildren(["not json", "still not json"])

    const result = await f.advance(children)

    assert.equal(result.status, "error")
    assert.ok(result.status === "error")
    assert.match(result.error, /questioner produced malformed output twice/)
    assert.equal(children.questionerPrompts.length, 2)
    assert.match(children.questionerPrompts[1]!, /previous reply was rejected/)
  })

  it("fails explicitly when a child session throws, keeping the state and log for a retry", async () => {
    const f = setup()
    await f.make()
    const children = new FakeChildren([new Error("child session stalled")])

    const result = await f.advance(children)

    assert.equal(result.status, "error")
    assert.ok(result.status === "error")
    assert.match(result.error, /questioner session failed: child session stalled/)
    const record = await f.recordStore.loadAutoPlan("ABC-1", "ses_plan")
    assert.equal(record?.status, "failed")
    assert.ok((await f.recordStore.loadAutoPlanLog("ABC-1", "ses_plan")).some((entry) => entry.type === "error"))
  })

  it("appends the full ordered exchange log with rejected attempts, human resolution and final draft", async () => {
    const f = setup()
    await f.make()
    const bad = JSON.stringify({ answer: "Uncited", reversibility: "reversible", citations: [] })
    const children = new FakeChildren([
      question("Which contract?", "contract"),
      question("Which helper?"),
      draftTurn(),
    ], [bad, goodAnswer])
    await f.advance(children)
    await f.advance(children, { answer: "Keep the public contract." })
    const result = await f.advance(children)

    assert.equal(result.status, "draft")
    const log = await f.recordStore.loadAutoPlanLog("ABC-1", "ses_plan")
    assert.deepEqual(log.map((entry) => entry.type), [
      "question", "human-question", "human-answer",
      "question", "answer-rejected", "answer",
      "draft",
    ])
    const questionEntries = log.filter((entry) => entry.type === "question")
    assert.deepEqual(questionEntries.map((entry) => ({ question: entry.question, category: entry.category })), [
      { question: "Which contract?", category: "contract" },
      { question: "Which helper?", category: "ordinary" },
    ])
    const humanQuestion = log.find((entry) => entry.type === "human-question")
    assert.ok(humanQuestion && humanQuestion.type === "human-question")
    assert.equal(humanQuestion.question, "Which contract?")
    assert.equal(humanQuestion.reason, "sensitive")
    assert.equal(humanQuestion.category, "contract")
    const humanAnswer = log.find((entry) => entry.type === "human-answer")
    assert.ok(humanAnswer && humanAnswer.type === "human-answer")
    assert.equal(humanAnswer.question, "Which contract?")
    assert.equal(humanAnswer.answer, "Keep the public contract.")
    const rejected = log.find((entry) => entry.type === "answer-rejected")
    assert.ok(rejected && rejected.type === "answer-rejected")
    assert.equal(rejected.question, "Which helper?")
    assert.equal(rejected.attempt, 1)
    assert.match(rejected.reason, /at least one citation/)
    const accepted = log.find((entry) => entry.type === "answer")
    assert.ok(accepted && accepted.type === "answer")
    assert.equal(accepted.question, "Which helper?")
    assert.equal(accepted.answer, "Reuse the existing export helper.")
    assert.equal(accepted.reversibility, "reversible")
    assert.deepEqual(accepted.citations, [{
      kind: "code", path: "src/export.ts", startLine: 1, endLine: 3, excerpt: "export function exportCsv(rows: string[]) {",
    }])
    const final = log.at(-1)
    assert.ok(final && final.type === "draft")
    assert.equal(final.draft.title, refined.title)
    assert.deepEqual(f.h.journal, [], "nothing from the log reaches the tracker")
    assert.equal(f.h.tracker.updates.length, 0)
    assert.equal(f.h.tracker.comments.length, 0)
  })
})

describe("automatic plan — terminal summary", () => {
  it("counts answered questions and human interventions, leaving out retries, drafts and lifecycle entries", () => {
    const entries: AutoPlanLogEntry[] = [
      { at: "1", type: "question", question: "Which helper?", category: "ordinary" },
      { at: "2", type: "answer-rejected", question: "Which helper?", attempt: 1, reason: "uncited" },
      {
        at: "3", type: "answer", question: "Which helper?", answer: "Reuse exportCsv.", reversibility: "reversible",
        citations: [
          { kind: "direction", path: ".dev-rover/directions.md", quote: "Export files stay deterministic." },
          { kind: "code", repo: "app", path: "src/export.ts", startLine: 1, endLine: 3, excerpt: "return rows.join(',')" },
          { kind: "container", path: "parent.description", quote: "Exports stay in the billing boundary." },
        ],
      },
      { at: "4", type: "question", question: "Which contract?", category: "contract" },
      { at: "5", type: "human-question", question: "Which contract?", reason: "sensitive", category: "contract" },
      { at: "6", type: "human-answer", question: "Which contract?", answer: "Keep the public endpoint." },
      { at: "7", type: "draft-rejected", problems: ["Summary is required"], attempt: 1 },
      { at: "8", type: "draft", draft: { title: "Export invoices", sections: { Summary: "x" }, repos: ["."] } },
      { at: "9", type: "error", message: "stopped" },
    ]

    assert.equal(countAutoPlanExchanges(entries), 2, "one answered question and one human intervention")
    const summary = renderAutoPlanSummary(entries, "ABC-1")
    assert.equal(summary, "▤ dev-rover▸ automatic plan - ABC-1 · 2 accepted exchanges")
    assert.doesNotMatch(summary, /Which helper\?|Reuse exportCsv\.|directions\.md|summary|Export invoices|stopped/, "the line carries no dialogue, path or lifecycle detail")
    assert.doesNotMatch(summary, /\n/)
  })

  it("renders an empty log as 0 accepted exchanges without error", () => {
    assert.equal(countAutoPlanExchanges([]), 0)
    assert.equal(renderAutoPlanSummary([], "ABC-1"), "▤ dev-rover▸ automatic plan - ABC-1 · 0 accepted exchanges")
  })

  it("counts a question left open as one human intervention", () => {
    const entries: AutoPlanLogEntry[] = [
      { at: "1", type: "human-question", question: "Which legacy format?", reason: "sensitive", category: "data" },
      { at: "2", type: "human-open", question: "Which legacy format?" },
    ]
    assert.equal(countAutoPlanExchanges(entries), 1)
    assert.equal(renderAutoPlanSummary(entries, "ABC-1"), "▤ dev-rover▸ automatic plan - ABC-1 · 1 accepted exchange")
  })

  it("renders a short failure line without dialogue content when the transcript cannot be shown", () => {
    const line = renderAutoPlanTranscriptFailure("ABC-1", "recording unavailable")
    assert.match(line, /^🟥 dev-rover▸ transcript - ABC-1 automatic plan\n\nthe transcript could not be shown: recording unavailable$/)
    assert.doesNotMatch(line, /Which helper|secret-answer/)
  })
})

describe("automatic plan — prompt hygiene", () => {
  it("send the decisions and directions to the agents as data, and leave them out of the reverts", () => {
    const projectDir = path.resolve("fixture-project", "p")
    const record = newAutoPlanRecord({
      taskId: "ABC-1",
      planSessionId: "ses_plan",
      questionerSessionId: "ses_q",
      answererSessionId: "ses_a",
      brief: {
        task: testTask({ status: "Draft" }),
        template: { name: "builtin:work-item", sections: [] } as never,
        conformance: [],
        blockedBy: [],
        targetState: "Ready",
        language: "en",
        descriptionFormat: "markdown",
        repos: ["."],
      },
      directions: [{ scope: "project", target: "project", path: path.join(projectDir, ".dev-rover", "directions.md"), content: "- Keep APIs stable\n" }],
    })
    record.decisions.push({ question: "Contract?", answer: "Keep the endpoint." })

    const q = questionerPrompt({ record, brief: record.brief, projectDir })
    const a = answererPrompt({ record, question: "How?", projectDir, repos: [{ name: ".", path: projectDir }] })

    assert.match(q, /Keep APIs stable/)
    assert.match(q, /Keep the endpoint\./)
    assert.match(a, /Keep the endpoint\./)
    assert.match(a, /Keep APIs stable/)
    const prose = applyRecordedResolutions({ sections: { Context: "Already has Keep the endpoint." } }, record.decisions, [], "markdown") as { sections: Record<string, string> }
    assert.match(prose.sections.Context!, /Human decision — Contract\?: Keep the endpoint\./, "unrelated prose does not hide the binding decision")
    assert.match(prose.sections.Context!, /Already has Keep the endpoint\./)

    const already = applyRecordedResolutions(
      { sections: { Context: "Already has Human decision — Contract?: Keep the endpoint." } },
      record.decisions,
      [],
      "markdown",
    ) as { sections: Record<string, string> }
    assert.equal(already.sections.Context, "Already has Human decision — Contract?: Keep the endpoint.", "the recorded decision line is not duplicated")
  })

  it("hands the confidence draft protocol and interview-me instruction to the questioner only", () => {
    const projectDir = path.resolve("fixture-project", "p")
    const record = newAutoPlanRecord({
      taskId: "ABC-1",
      planSessionId: "ses_plan",
      questionerSessionId: "ses_q",
      answererSessionId: "ses_a",
      brief: {
        task: testTask({ status: "Draft" }),
        template: { name: "builtin:work-item", sections: [] } as never,
        conformance: [],
        blockedBy: [],
        targetState: "Ready",
        language: "en",
        descriptionFormat: "markdown",
        repos: ["."],
      },
      directions: [],
    })

    const q = questionerPrompt({ record, brief: record.brief, projectDir })
    const a = answererPrompt({ record, question: "How?", projectDir, repos: [{ name: ".", path: projectDir }] })

    assert.match(q, /"type":"draft","confidence":95/, "the questioner draft shape carries confidence")
    assert.match(q, /"confidence" is an integer from 0 to 100/, "the questioner protocol states the confidence type and range")
    assert.match(q, /Follow the interview-me skill for the interview/, "the questioner prompt tells the model to follow interview-me")
    assert.doesNotMatch(a, /"type":"draft"/, "the answerer has no draft turn protocol")
    assert.doesNotMatch(a, /"confidence"/, "the answerer protocol carries no confidence field")
    assert.doesNotMatch(a, /interview-me/, "the answerer carries no interview-me instruction")
  })

  it("asks both helpers to lead with a readable block and end with the unchanged JSON in a fenced json block", () => {
    const projectDir = path.resolve("fixture-project", "p")
    const record = newAutoPlanRecord({
      taskId: "ABC-1",
      planSessionId: "ses_plan",
      questionerSessionId: "ses_q",
      answererSessionId: "ses_a",
      brief: {
        task: testTask({ status: "Draft" }),
        template: { name: "builtin:work-item", sections: [] } as never,
        conformance: [],
        blockedBy: [],
        targetState: "Ready",
        language: "en",
        descriptionFormat: "markdown",
        repos: ["."],
      },
      directions: [],
    })

    const q = questionerPrompt({ record, brief: record.brief, projectDir })
    const a = answererPrompt({ record, question: "How?", projectDir, repos: [{ name: ".", path: projectDir }] })

    assert.match(q, /Lead every reply with a short readable block for the human, then put the protocol JSON in one fenced ```json block at the end\./, "the questioner is told to lead with a readable block and fence the protocol JSON")
    assert.match(q, /On a question turn the readable block states the question and its category, for example: Question \(ordinary\): <the question>\./, "the questioner readable block names the question and its category with its example")
    assert.match(q, /On a draft turn the readable block states the draft title, for example: Draft: <the draft title>\./, "the questioner readable block names the draft title with its example")
    assert.match(a, /Lead every reply with a short readable block for the human, then put the protocol JSON in one fenced ```json block at the end\./, "the answerer is told to lead with a readable block and fence the protocol JSON")
    assert.match(a, /The readable block echoes the question, states the answer and lists its sources \(citations\): Question: <the question>, Answer: <the answer>, then Sources: with one line per citation\./, "the answerer readable block echoes the question, states the answer and lists its sources with their example")
  })

  it("keeps parsing and verification unchanged for readable replies with fenced protocol JSON", () => {
    const fenced = (body: unknown) => `Question (ordinary): Which helper?\n\nDraft: Export invoices\n\n\`\`\`json\n${JSON.stringify(body)}\n\`\`\``
    const question = parseQuestionerTurn(fenced({ type: "question", question: "Which helper?", category: "ordinary" }))
    assert.deepEqual(question, { kind: "question", question: { question: "Which helper?", category: "ordinary" } })
    const draft = parseQuestionerTurn(fenced({ type: "draft", confidence: 95, draft: { title: "Export invoices" } }))
    assert.equal(draft.kind, "draft")
    assert.equal(parseQuestionerTurn("Question (ordinary): Which helper?").kind, "invalid", "prose without the fenced JSON is still rejected")
    assert.equal(parseQuestionerTurn("Question (ordinary): Which helper?\n\n```json\n{\"type\":\"question\",\"question\":\"\",\"category\":\"ordinary\"}\n```").kind, "invalid")

    const dir = tempDir("auto-plan-readability-")
    const verification = { projectDir: dir, repos: [{ name: ".", path: dir }], directions: [] }
    const accepted = verifyAnswer(
      `Question: How?\nAnswer: Reuse the existing helper.\nSources:\n- container \`parent.description\`: "Exports stay in billing."\n\n\`\`\`json\n${JSON.stringify({
        answer: "Reuse the existing helper.",
        reversibility: "reversible",
        citations: [{ kind: "container", path: "parent.description", quote: "Exports stay in billing." }],
      })}\n\`\`\``,
      { ...verification, parent: { id: "EPIC-1", title: "Epic", description: "Exports stay in billing.", acceptanceCriteria: [] } },
    )
    assert.equal(accepted.ok, true)
    const rejected = verifyAnswer(
      `Question: How?\nAnswer: Maybe.\n\n\`\`\`json\n${JSON.stringify({ answer: "Maybe.", reversibility: "uncertain", citations: [{ kind: "container", path: "parent.description", quote: "Exports stay in billing." }] })}\n\`\`\``,
      { ...verification, parent: { id: "EPIC-1", title: "Epic", description: "Exports stay in billing.", acceptanceCriteria: [] } },
    )
    assert.equal(rejected.ok, false)
    assert.match(rejected.ok ? "" : rejected.reason, /reversibility/)
  })

  it("selects the fenced protocol JSON even when the readable block contains a brace", () => {
    const questionText = "Does exportCsv keep its signature {rows: string[]}?"
    const questionReply = `Question (ordinary): ${questionText}\n\n\`\`\`json\n${JSON.stringify({ type: "question", question: questionText, category: "ordinary" })}\n\`\`\``
    assert.deepEqual(parseQuestionerTurn(questionReply), { kind: "question", question: { question: questionText, category: "ordinary" } })

    const draftReply = `Draft: Export {invoices} as CSV\n\n\`\`\`json\n${JSON.stringify({ type: "draft", confidence: 95, draft: { title: "Export invoices as CSV" } })}\n\`\`\``
    const draft = parseQuestionerTurn(draftReply)
    assert.equal(draft.kind, "draft")
    assert.deepEqual(draft.kind === "draft" ? draft.draft : undefined, { title: "Export invoices as CSV" })

    const dir = tempDir("auto-plan-fence-braces-")
    const verification = { projectDir: dir, repos: [{ name: ".", path: dir }], directions: [] }
    const answerReply = `Question: Does exportCsv keep its signature {rows: string[]}?\nAnswer: Yes, keep the brace signature.\nSources:\n- container \`parent.description\`: "Exports stay in billing."\n\n\`\`\`json\n${JSON.stringify({
      answer: "Yes, keep the brace signature.",
      reversibility: "reversible",
      citations: [{ kind: "container", path: "parent.description", quote: "Exports stay in billing." }],
    })}\n\`\`\``
    const verified = verifyAnswer(answerReply, { ...verification, parent: { id: "EPIC-1", title: "Epic", description: "Exports stay in billing.", acceptanceCriteria: [] } })
    assert.equal(verified.ok, true)
    assert.deepEqual(verified.ok ? verified.value : undefined, {
      answer: "Yes, keep the brace signature.",
      reversibility: "reversible",
      citations: [{ kind: "container", path: "parent.description", quote: "Exports stay in billing." }],
    })
  })

  it("appends short decisions and open questions even when their text appears inside a longer word, and creates a missing Context section", () => {
    const applied = applyRecordedResolutions(
      { sections: { Summary: "S", Context: "The tool cannot overwrite existing files.", "Open questions": "- cannot decide yet" } },
      [{ question: "Allow overwrite?", answer: "no" }],
      ["no"],
      "markdown",
    ) as { sections: Record<string, string> }
    assert.match(applied.sections.Context!, /Human decision — Allow overwrite\?: no/)
    assert.match(applied.sections["Open questions"]!, /- no\b/)
    assert.match(applied.sections["Open questions"]!, /- cannot decide yet/)

    const missing = applyRecordedResolutions(
      { sections: { Summary: "S" } },
      [{ question: "Which helper?", answer: "Reuse the existing one." }],
      [],
      "markdown",
    ) as { sections: Record<string, string> }
    assert.match(missing.sections.Context ?? "", /Human decision — Which helper\?: Reuse the existing one\./)
  })

  it("appends a short decision even when the bare answer appears as a standalone word in unrelated Context", () => {
    const applied = applyRecordedResolutions(
      { sections: { Context: "There is no existing helper. The service currently has no retry limit." } },
      [{ question: "Allow overwrite?", answer: "no" }],
      [],
      "markdown",
    ) as { sections: Record<string, string> }
    assert.match(applied.sections.Context!, /Human decision — Allow overwrite\?: no/)
  })

  it("passes non-string sections through untouched while applying decisions and open questions to string sections", () => {
    const applied = applyRecordedResolutions(
      { sections: { Summary: "S", Context: "Existing.", "Acceptance criteria": ["One"], Tasks: { item: "Two" } } },
      [{ question: "Which helper?", answer: "Reuse the existing one." }],
      ["Which legacy format?"],
      "markdown",
    ) as { sections: Record<string, unknown> }
    assert.deepEqual(applied.sections["Acceptance criteria"], ["One"])
    assert.deepEqual(applied.sections.Tasks, { item: "Two" })
    assert.match(String(applied.sections.Context), /Human decision — Which helper\?: Reuse the existing one\./)
    assert.match(String(applied.sections["Open questions"]), /Which legacy format\?/)

    const nonStringContext = applyRecordedResolutions(
      { sections: { Summary: "S", Context: ["Existing"] } },
      [{ question: "Which helper?", answer: "Reuse the existing one." }],
      ["Which legacy format?"],
      "markdown",
    ) as { sections: Record<string, unknown> }
    assert.deepEqual(nonStringContext.sections.Context, ["Existing"], "a non-string Context is not overwritten")
    assert.match(String(nonStringContext.sections["Open questions"]), /Which legacy format\?/, "other string sections still receive resolutions")
  })
})
