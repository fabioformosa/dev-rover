import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { cpSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs"
import path from "node:path"
import { describe, it } from "node:test"
import { LocalMdTracker } from "../../src/adapters/local-md.ts"
import { AUTO_PLAN_KEY } from "../../src/plugin/prompts.ts"
import { loadTemplates } from "../../src/template/index.ts"
import { fakeRuntime } from "../support/fake-runtime.ts"
import { gitFixture } from "../support/git.ts"
import { tempDir } from "../support/temp.ts"

const templates = loadTemplates({ "*": "builtin:work-item", bug: "builtin:bug" }, { projectDir: ".", requireAcceptanceCriteria: true })
const sections = {
  Summary: "Accountants export the invoice list as CSV.",
  Context: "The invoice list page already loads every invoice of the period.",
  "Acceptance criteria": "- The invoice list has an Export CSV button",
  Tasks: "- [ ] Add the export endpoint",
  Testability: "**Preconditions**\n- none _(revert)_\n\n**Steps**\n1. export\n\n**Cleanup**\n- nothing",
}
const direction = "- Export files stay deterministic.\n"
const answer = JSON.stringify({
  answer: "Reuse exportCsv.",
  reversibility: "reversible",
  citations: [{ kind: "direction", path: ".dev-rover/directions.md", quote: "Export files stay deterministic." }],
})

function questionerTurn(childId: string, turn: number) {
  if (turn === 1) return JSON.stringify({ type: "question", question: `Which approach for ${childId}?`, category: "ordinary" })
  return JSON.stringify({
    type: "draft", confidence: 95,
    draft: { title: `Plan for ${childId}`, repos: ["."], sections },
  })
}

let fixtureTemplate: string | undefined
function fixtureTemplateDir(): string {
  fixtureTemplate ??= gitFixture("auto-plan-app", {
    files: {
      ".dev-rover/config.jsonc": JSON.stringify({
        tracker: { adapter: "local-md", language: "en" },
        run: { reviewers: [] },
      }),
      ".dev-rover/repo.jsonc": JSON.stringify({
        checks: [],
        vcs: { main_branch: "main" },
      }),
      ".dev-rover/directions.md": direction,
    },
    message: "fixture configuration",
  }).project
  return fixtureTemplate
}

function fixture(options: { group?: boolean } = {}) {
  const dir = tempDir("dev-rover-auto-plan-app-")
  cpSync(fixtureTemplateDir(), dir, { recursive: true })
  if (options.group) {
    writeFileSync(path.join(dir, ".dev-rover", "repo.jsonc"), JSON.stringify({
      checks: [],
      vcs: { main_branch: "main" },
      directions_group: "backend",
    }))
  }
  const tracker = new LocalMdTracker({ dir: path.join(dir, "tasks"), prefix: "DR", templates })
  return { dir, tracker }
}

async function epicWith(tracker: LocalMdTracker, titles: Record<string, [title: string, status?: string, type?: string]>) {
  const epic = (await tracker.create({ type: "epic", title: "Invoices epic", description: "## Summary\n\nExports stay in the billing boundary." })).id
  const children: Record<string, string> = {}
  for (const [key, [title, status = "draft", type]] of Object.entries(titles)) {
    const { id } = await tracker.create({ title, description: "## Summary\n\nTo do.", parent: epic, ...(type ? { type } : {}) })
    await tracker.transition(id, status)
    children[key] = id
  }
  return { epic, children }
}

function projectKey(dir: string): string {
  return createHash("sha1").update(path.resolve(dir).toLowerCase()).digest("hex").slice(0, 12)
}

function taskText(dir: string, id: string): string {
  const files = readdirSync(path.join(dir, "tasks")).filter((name) => name.startsWith(`${id}-`))
  assert.equal(files.length, 1)
  return readFileSync(path.join(dir, "tasks", files[0]!), "utf8")
}

function batchNotices(notices: ReadonlyArray<{ text?: string; description?: string }>): string[] {
  return notices.filter((notice) => notice.text?.includes("dev-rover▸ automatic plan batch -")).map((notice) => notice.text ?? notice.description ?? "")
}

function batchNotice(notices: ReadonlyArray<{ text?: string; description?: string }>, kind: "opening" | "report"): string | undefined {
  return batchNotices(notices).find((text) => text.split("\n")[0]!.endsWith(`· ${kind}`))
}

function parsed(raw: unknown): Record<string, unknown> {
  if (typeof raw !== "string") return raw as Record<string, unknown>
  try {
    const value = JSON.parse(raw) as unknown
    return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : { raw: String(value) }
  } catch {
    return { raw }
  }
}

function summaryNotices(notices: ReadonlyArray<{ text?: string; description?: string }>): string[] {
  return notices.filter((notice) => notice.text?.includes("dev-rover▸ automatic plan -")).map((notice) => notice.text ?? notice.description ?? "")
}

describe("automatic plan of a container below the OpenCode host boundary", () => {
  it("stops with only the opening list when no child is eligible, touching nothing", async () => {
    const f = fixture()
    const { epic, children } = await epicWith(f.tracker, {
      finished: ["Finished", "done"],
      planned: ["Already planned", "draft"],
      nested: ["Nested", "draft", "epic"],
      outside: ["Outside", "new"],
    })
    await f.tracker.comment(children.planned!, "Planned", "**[dev-rover] Planned**")
    const { id: deep } = await f.tracker.create({ title: "Deep", description: "## Summary\n\nTo do.", parent: children.nested! })
    await f.tracker.transition(deep, "draft")
    const before = new Map(Object.values(children).map((id) => [id, taskText(f.dir, id)]))
    const runtime = fakeRuntime({ directory: f.dir, model: { providerID: "fake", id: "fast" } })

    await runtime.command(`plan ${epic} --auto`)

    const notices = batchNotices(runtime.notices)
    assert.equal(notices.length, 1, "only the opening list is posted")
    assert.match(notices[0]!, /Eligible sub-issues \(dependency order\):\nnone/)
    assert.match(notices[0]!, new RegExp(`Skipped:\\n- ${children.finished}: already finished`))
    assert.match(notices[0]!, new RegExp(`- ${children.planned}: already planned \\(has a \\[dev-rover\\] Planned comment\\)`))
    assert.match(notices[0]!, new RegExp(`- ${children.nested}: it is a container itself`))
    assert.match(notices[0]!, new RegExp(`- ${children.outside}: ${children.outside} is in "new"; a plan starts only from: draft, ready, in_progress, blocked`))
    assert.equal(runtime.prompts.length, 0, "no model turn starts")
    assert.equal([...runtime.sessions.values()].filter((session) => session.parentID).length, 0, "no helper pair opens")
    assert.equal(runtime.storage.values.get("sessions/ses_main"), undefined, "the session is not bound to a plan")
    const prefix = `projects/${projectKey(f.dir)}`
    assert.deepEqual([...runtime.storage.values.keys()].filter((key) => key.startsWith(`${prefix}/auto-plan/`)), [], "no auto-plan record is saved")
    assert.deepEqual([...runtime.storage.values.keys()].filter((key) => key.startsWith(`${prefix}/auto-plan-batch/`)), [], "no batch state is saved")
    for (const [id, text] of before) assert.equal(taskText(f.dir, id), text, `${id}: no tracker write`)
  })

  it("stops the batch on a declined approval gate, leaves the rest not started and the first child unwritten", async () => {
    const f = fixture()
    const { epic, children } = await epicWith(f.tracker, {
      first: ["Export", "draft"],
      second: ["Import", "draft"],
      skipped: ["Skipped planned", "draft"],
    })
    await f.tracker.comment(children.skipped!, "Planned", "**[dev-rover] Planned**")
    const firstBefore = taskText(f.dir, children.first!)
    const secondBefore = taskText(f.dir, children.second!)
    const runtime = fakeRuntime({ directory: f.dir, model: { providerID: "fake", id: "fast" }, permissionAnswers: [false] })

    await runtime.command(`plan ${epic} --auto`)
    runtime.answerHelpers({
      questioner: [questionerTurn(children.first!, 1), questionerTurn(children.first!, 2)],
      answerer: [answer],
    })
    const draft = parsed(await runtime.autoPlanTool({}))
    assert.equal(draft.status, "draft", JSON.stringify(draft))
    const prefix = `projects/${projectKey(f.dir)}`
    const result = await runtime.planTool(draft.draft)
    assert.match(result, /did not approve/)
    assert.match(result, /Automatic plan stopped: no later sub-issue starts\./)

    const report = batchNotice(runtime.notices, "report")!
    assert.ok(report, batchNotices(runtime.notices).join("\n"))
    assert.match(report, /Planned:\nnone/)
    assert.match(report, new RegExp(`Stopped:\\n- ${children.first}: the approval gate was declined`))
    assert.match(report, new RegExp(`Not started:\\n- ${children.second}: not started after a stop`))
    assert.match(report, new RegExp(`Skipped:\\n- ${children.skipped}: already planned`))
    assert.equal(taskText(f.dir, children.first!), firstBefore, "the declined child is unwritten")
    assert.equal(taskText(f.dir, children.second!), secondBefore, "the not-started child is unwritten")
    assert.deepEqual(await f.tracker.markers(children.first!), [])
    assert.deepEqual(await f.tracker.markers(children.second!), [])
    const record = runtime.storage.values.get(`${prefix}/auto-plan/${encodeURIComponent(children.first!)}/${encodeURIComponent("ses_main")}`) as { status: string; error?: string }
    assert.equal(record.status, "stopped")
    assert.equal(record.error, "the approval gate was declined")
    const logs = runtime.storage.values.get(`${prefix}/auto-plan-log/${encodeURIComponent(children.first!)}/${encodeURIComponent("ses_main")}`) as Array<{ type: string; message?: string }>
    assert.equal(logs.at(-1)?.type, "stopped")
    assert.equal(logs.at(-1)?.message, "the approval gate was declined")
    assert.equal(runtime.storage.values.get(`${prefix}/auto-plan/${encodeURIComponent(children.second!)}/${encodeURIComponent("ses_main")}`), undefined, "the not-started child has no record")
    assert.equal(summaryNotices(runtime.notices).length, 1, "the per-child summary line is shown")
    assert.equal(runtime.entries().has(AUTO_PLAN_KEY), false, "the auto-plan entry leaves at batch end")
    assert.equal((runtime.storage.values.get("sessions/ses_main") as { activePlan?: unknown } | undefined)?.activePlan, undefined, "the active plan is cleared")
    assert.equal([...runtime.sessions.values()].filter((session) => session.parentID).length, 2, "only the stopped sub-issue has a helper pair")
  })

  it("still plans the not-started sub-issue individually in a new session", async () => {
    const f = fixture()
    const { epic, children } = await epicWith(f.tracker, { first: ["Export", "draft"], second: ["Import", "draft"] })
    const firstRun = fakeRuntime({ directory: f.dir, sessionID: "ses_first", model: { providerID: "fake", id: "fast" }, permissionAnswers: [false] })
    await firstRun.command(`plan ${epic} --auto`)
    firstRun.answerHelpers({ questioner: [questionerTurn(children.first!, 1), questionerTurn(children.first!, 2)], answerer: [answer] })
    const draft = parsed(await firstRun.autoPlanTool({}))
    assert.equal(draft.status, "draft", JSON.stringify(draft))
    await firstRun.planTool(draft.draft)

    const secondRun = fakeRuntime({ directory: f.dir, sessionID: "ses_second", model: { providerID: "fake", id: "fast" } })
    await secondRun.command(`plan ${children.second} --auto`)
    secondRun.answerHelpers({ questioner: [questionerTurn(children.second!, 1), questionerTurn(children.second!, 2)], answerer: [answer] })
    const secondDraft = parsed(await secondRun.autoPlanTool({}))
    assert.equal(secondDraft.status, "draft", JSON.stringify(secondDraft))
    await secondRun.planTool(secondDraft.draft)

    assert.equal((await f.tracker.fetch(children.second!)).title, `Plan for ${children.second}`)
    assert.deepEqual((await f.tracker.markers(children.first!)), [], "the stopped sub-issue stays unwritten")
  })

  it("stops the batch at the exchange cap and on a dialogue error, keeping the remaining child unwritten", async () => {
    for (const mode of ["cap", "error"] as const) {
      const f = fixture()
      const { epic, children } = await epicWith(f.tracker, { first: ["Export", "draft"], second: ["Import", "draft"] })
      const runtime = fakeRuntime({ directory: f.dir, model: { providerID: "fake", id: "fast" } })
      await runtime.command(`plan ${epic} --auto`)
      const prefix = `projects/${projectKey(f.dir)}`
      const recordKey = `${prefix}/auto-plan/${encodeURIComponent(children.first!)}/${encodeURIComponent("ses_main")}`
      if (mode === "cap") {
        const record = runtime.storage.values.get(recordKey) as Record<string, unknown>
        runtime.storage.values.set(recordKey, { ...record, cap: 1 })
        runtime.answerHelpers({ questioner: [questionerTurn(children.first!, 1)], answerer: [answer] })
        const capped = parsed(await runtime.autoPlanTool({}))
        assert.equal(capped.status, "question")
        assert.equal(capped.reason, "cap")
        const stopped = parsed(await runtime.autoPlanTool({ answer: "stop" }))
        assert.equal(stopped.status, "stopped")
      } else {
        runtime.answerHelpers({ questioner: ["not json", "not json"] })
        const failed = parsed(await runtime.autoPlanTool({}))
        assert.equal(failed.status, "error")
      }
      const report = batchNotice(runtime.notices, "report")!
      assert.ok(report, `${mode}: final report`)
      assert.match(report, new RegExp(`Stopped:\\n- ${children.first}: `))
      assert.match(report, new RegExp(`Not started:\\n- ${children.second}: not started after a stop`))
      assert.match(report, /Planned:\nnone/)
      assert.equal((await f.tracker.fetch(children.first!)).description, "## Summary\n\nTo do.")
      assert.equal((await f.tracker.fetch(children.second!)).description, "## Summary\n\nTo do.")
      assert.deepEqual(await f.tracker.markers(children.first!), [])
      assert.deepEqual(await f.tracker.markers(children.second!), [])
      const record = runtime.storage.values.get(recordKey) as { status: string }
      assert.equal(record.status, mode === "cap" ? "stopped" : "failed")
      const logs = runtime.storage.values.get(`${prefix}/auto-plan-log/${encodeURIComponent(children.first!)}/${encodeURIComponent("ses_main")}`) as Array<{ type: string }>
      assert.equal(logs.at(-1)?.type, mode === "cap" ? "stopped" : "error")
      assert.equal(runtime.storage.values.get(`${prefix}/auto-plan/${encodeURIComponent(children.second!)}/${encodeURIComponent("ses_main")}`), undefined)
      assert.equal(summaryNotices(runtime.notices).length, 1, `${mode}: the per-child summary line is shown`)
      assert.equal((runtime.storage.values.get("sessions/ses_main") as { activePlan?: unknown } | undefined)?.activePlan, undefined)
      assert.equal([...runtime.sessions.values()].filter((session) => session.parentID).length, 2)
    }
  })

  it("stops the batch when activating the next sub-issue fails after a prior write, leaving the last child not started", async () => {
    const f = fixture()
    const { epic, children } = await epicWith(f.tracker, {
      first: ["Export", "draft"],
      second: ["Import", "draft"],
      third: ["Report", "draft"],
    })
    const secondBefore = taskText(f.dir, children.second!)
    const thirdBefore = taskText(f.dir, children.third!)
    const runtime = fakeRuntime({ directory: f.dir, model: { providerID: "fake", id: "fast" } })
    await runtime.command(`plan ${epic} --auto`)
    runtime.answerHelpers({
      questioner: [questionerTurn(children.first!, 1), questionerTurn(children.first!, 2)],
      answerer: [answer],
    })
    const draft = parsed(await runtime.autoPlanTool({}))
    assert.equal(draft.status, "draft", JSON.stringify(draft))
    assert.equal(draft.status, "draft", JSON.stringify(draft))
    const prefix = `projects/${projectKey(f.dir)}`
    runtime.storage.values.set(`${prefix}/runs/${children.second}`, { taskId: children.second, status: "active" })
    const result = await runtime.planTool(draft.draft)
    assert.match(result, /Automatic plan stopped: no later sub-issue starts\./)

    const report = batchNotice(runtime.notices, "report")!
    assert.match(report, new RegExp(`Planned:\\n- ${children.first} · `))
    assert.match(report, new RegExp(`Stopped:\\n- ${children.second}: a run on ${children.second} is active`))
    assert.match(report, new RegExp(`Not started:\\n- ${children.third}: not started after a stop`))
    assert.match(taskText(f.dir, children.first!), new RegExp(`title: Plan for ${children.first}`))
    assert.equal(taskText(f.dir, children.second!), secondBefore)
    assert.equal(taskText(f.dir, children.third!), thirdBefore)
    assert.deepEqual(await f.tracker.markers(children.second!), [])
    assert.deepEqual(await f.tracker.markers(children.third!), [])
    assert.equal(runtime.storage.values.get(`${prefix}/auto-plan/${encodeURIComponent(children.first!)}/${encodeURIComponent("ses_main")}`) !== undefined, true)
    assert.equal(runtime.storage.values.get(`${prefix}/auto-plan/${encodeURIComponent(children.second!)}/${encodeURIComponent("ses_main")}`), undefined)
    const storedBatch = runtime.storage.values.get(`${prefix}/auto-plan-batch/${encodeURIComponent("ses_main")}`) as {
      status: string; planned: Array<{ id: string }>; stopped: Array<{ id: string; reason: string }>; notStarted: Array<{ id: string; reason: string }>; current?: string
    }
    assert.equal(storedBatch.status, "complete")
    assert.deepEqual(storedBatch.planned.map((entry) => entry.id), [children.first])
    assert.deepEqual(storedBatch.stopped.map((entry) => entry.id), [children.second])
    assert.match(storedBatch.stopped[0]!.reason, new RegExp(`a run on ${children.second} is active`))
    assert.deepEqual(storedBatch.notStarted, [{ id: children.third, reason: "not started after a stop" }])
    assert.equal(storedBatch.current, undefined)
  })

  it("stops the batch when activating the first sub-issue fails after preflight, writing nothing", async () => {
    const f = fixture()
    const { epic, children } = await epicWith(f.tracker, {
      first: ["Export", "draft"],
      second: ["Import", "draft"],
      third: ["Report", "draft"],
    })
    const before = new Map(Object.values(children).map((id) => [id, taskText(f.dir, id)]))
    const runtime = fakeRuntime({
      directory: f.dir,
      model: { providerID: "fake", id: "fast" },
      createFault: (input) => input.parentID ? new Error("the first helper session could not be created") : undefined,
    })

    await runtime.command(`plan ${epic} --auto`)

    const notices = batchNotices(runtime.notices)
    const opening = batchNotice(runtime.notices, "opening")!
    const report = batchNotice(runtime.notices, "report")!
    assert.ok(opening && report, notices.join("\n"))
    assert.match(opening, new RegExp(`Eligible sub-issues \\(dependency order\\):\\n- ${children.first} · `))
    assert.match(report, /Planned:\nnone/)
    assert.match(report, new RegExp(`Stopped:\\n- ${children.first}: [^\\n]*the first helper session could not be created`))
    assert.match(report, new RegExp(`Not started:\\n- ${children.second}: not started after a stop\\n- ${children.third}: not started after a stop`))
    assert.match(report, /Skipped:\nnone/)
    for (const [id, text] of before) assert.equal(taskText(f.dir, id), text, `${id}: no tracker write`)
    for (const id of Object.values(children)) assert.deepEqual(await f.tracker.markers(id), [])
    const prefix = `projects/${projectKey(f.dir)}`
    for (const id of Object.values(children)) {
      assert.equal(runtime.storage.values.get(`${prefix}/auto-plan/${encodeURIComponent(id)}/${encodeURIComponent("ses_main")}`), undefined)
    }
    const storedBatch = runtime.storage.values.get(`${prefix}/auto-plan-batch/${encodeURIComponent("ses_main")}`) as {
      status: string; planned: unknown[]; stopped: Array<{ id: string; reason: string }>; notStarted: Array<{ id: string; reason: string }>; current?: string
    }
    assert.equal(storedBatch.status, "complete")
    assert.deepEqual(storedBatch.planned, [])
    assert.deepEqual(storedBatch.stopped.map((entry) => entry.id), [children.first])
    assert.match(storedBatch.stopped[0]!.reason, /the first helper session could not be created/)
    assert.deepEqual(storedBatch.notStarted, [
      { id: children.second, reason: "not started after a stop" },
      { id: children.third, reason: "not started after a stop" },
    ])
    assert.equal(storedBatch.current, undefined)
    assert.equal(runtime.prompts.length, 0, "the opening notice and final report add no model turn")
    assert.equal(runtime.entries().has(AUTO_PLAN_KEY), false)
    assert.equal((runtime.storage.values.get("sessions/ses_main") as { activePlan?: unknown } | undefined)?.activePlan, undefined)
  })

  it("stops the batch when a sub-issue is interrupted during a child turn, leaving the rest not started", async () => {
    const f = fixture()
    const { epic, children } = await epicWith(f.tracker, { first: ["Export", "draft"], second: ["Import", "draft"] })
    const runtime = fakeRuntime({ directory: f.dir, model: { providerID: "fake", id: "fast" } })
    await runtime.command(`plan ${epic} --auto`)
    const controller = new AbortController()
    controller.abort()
    const result = await runtime.autoPlanTool({}, { signal: controller.signal })
    assert.match(String(result), /the plan was stopped/)

    const report = batchNotice(runtime.notices, "report")!
    assert.match(report, /Planned:\nnone/)
    assert.match(report, new RegExp(`Stopped:\\n- ${children.first}: the plan was stopped`))
    assert.match(report, new RegExp(`Not started:\\n- ${children.second}: not started after a stop`))
    assert.equal((await f.tracker.fetch(children.first!)).description, "## Summary\n\nTo do.")
    assert.equal((await f.tracker.fetch(children.second!)).description, "## Summary\n\nTo do.")
    assert.deepEqual(await f.tracker.markers(children.first!), [])
    assert.equal(summaryNotices(runtime.notices).length, 1)
  })

  it("preserves the pre-container checks: directions fail before preflight, an active run is refused and a read failure opens nothing", async () => {
    const missing = fixture({ group: true })
    const { epic } = await epicWith(missing.tracker, { first: ["Export", "draft"] })
    const missingRuntime = fakeRuntime({ directory: missing.dir })
    await missingRuntime.command(`plan ${epic} --auto`)
    assert.match(missingRuntime.lastReport()!.report, /automatic plan cannot start: .*directions group "backend".*does not exist/)
    assert.deepEqual(batchNotices(missingRuntime.notices), [], "no opening list before directions validate")
    assert.equal([...missingRuntime.sessions.values()].filter((session) => session.parentID).length, 0)
    assert.equal(missingRuntime.storage.values.size, 0, "no read, notice or write happened")

    const active = fixture()
    const activeEpic = await epicWith(active.tracker, { first: ["Export", "draft"] })
    const activeBefore = taskText(active.dir, activeEpic.children.first!)
    const activeRuntime = fakeRuntime({ directory: active.dir })
    activeRuntime.storage.values.set(`projects/${projectKey(active.dir)}/runs/${activeEpic.epic}`, { taskId: activeEpic.epic, status: "active" })
    await activeRuntime.command(`plan ${activeEpic.epic} --auto`)
    assert.match(activeRuntime.lastReport()!.report, new RegExp(`a run on ${activeEpic.epic} is active`))
    assert.deepEqual(batchNotices(activeRuntime.notices), [])
    assert.equal([...activeRuntime.sessions.values()].filter((session) => session.parentID).length, 0)
    assert.equal(taskText(active.dir, activeEpic.children.first!), activeBefore)

    const failing = fixture()
    const failingEpic = await epicWith(failing.tracker, { first: ["Export", "draft"] })
    mkdirSync(path.join(failing.dir, "tasks", "broken.md"), { recursive: true })
    const failingRuntime = fakeRuntime({ directory: failing.dir })
    await failingRuntime.command(`plan ${failingEpic.epic} --auto`)
    assert.ok((failingRuntime.lastReport()?.report ?? "").length > 0, "the read failure is reported")
    assert.deepEqual(batchNotices(failingRuntime.notices), [], "no opening list and no final report")
    assert.equal([...failingRuntime.sessions.values()].filter((session) => session.parentID).length, 0)
    assert.deepEqual([...failingRuntime.storage.values.keys()].filter((key) => key.includes("/auto-plan/") || key.includes("/auto-plan-batch/")), [])
  })
})

describe("automatic plan summary timing below the OpenCode host boundary", () => {
  it("shows no summary while paused on a blocking question or holding a draft, then one summary after the terminal plan", async () => {
    const f = fixture()
    const { id } = await f.tracker.create({ title: "Export invoices", description: "## Summary\n\nTo do." })
    await f.tracker.transition(id, "draft")
    const runtime = fakeRuntime({ directory: f.dir, model: { providerID: "fake", id: "fast" } })
    await runtime.command(`plan ${id} --auto`)
    runtime.answerHelpers({
      questioner: [
        JSON.stringify({ type: "question", question: "Which API contract should the export expose?", category: "contract" }),
        questionerTurn(id, 2),
      ],
    })
    const blocked = parsed(await runtime.autoPlanTool({}))
    assert.equal(blocked.status, "question")
    assert.equal(blocked.reason, "sensitive")
    assert.deepEqual(summaryNotices(runtime.notices), [], "no summary while paused on a blocking question")

    const draft = parsed(await runtime.autoPlanTool({ answer: "Keep the public CSV endpoint contract." }))
    assert.deepEqual(summaryNotices(runtime.notices), [], "no summary before the approval gate")
    assert.equal(draft.status, "draft", JSON.stringify(draft))
    const written = await runtime.planTool(draft.draft)
    assert.match(written, /Written:/, written)

    const summaries = summaryNotices(runtime.notices)
    assert.equal(summaries.length, 1, `one summary line once the dialogue ends\n${JSON.stringify(runtime.notices)}`)
    assert.match(summaries[0]!, new RegExp(`automatic plan - ${id} · 1 accepted exchange$`))
    assert.doesNotMatch(summaries[0]!, /Which API contract|Keep the public CSV endpoint contract/)
  })
})
