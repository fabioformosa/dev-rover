import assert from "node:assert/strict"
import { describe, it } from "node:test"
import { AutoPlanSummaries } from "../../src/application/auto-plan-summary.ts"
import type { AutoPlanLogEntry } from "../../src/engine/auto-plan.ts"

const record = { taskId: "ABC-1", planSessionId: "ses_plan", status: "draft-ready" }

function harness(options: {
  record?: unknown
  log?: AutoPlanLogEntry[] | Error
  postFails?: Error
} = {}) {
  const posted: string[] = []
  const errors: unknown[] = []
  let reads = 0
  const summaries = new AutoPlanSummaries()
  const show = (key = "project/ses_plan/ABC-1") => summaries.show({
    key,
    taskId: "ABC-1",
    sessionID: "ses_plan",
    ports: {
      async loadRecord() {
        reads++
        return "record" in options ? options.record : record
      },
      async loadLog() {
        if (options.log instanceof Error) throw options.log
        return options.log ?? []
      },
      async post(text) {
        if (options.postFails) throw options.postFails
        posted.push(text)
      },
      reportPostError: (error) => errors.push(error),
    },
  })
  return { show, posted, errors, reads: () => reads }
}

describe("automatic plan summary notice", () => {
  it("posts the short summary line once per work item and plan session", async () => {
    const h = harness({
      log: [
        { at: "1", type: "question", question: "Which helper?", category: "ordinary" },
        { at: "2", type: "answer", question: "Which helper?", answer: "secret-answer", reversibility: "reversible", citations: [] },
      ],
    })

    await h.show()
    await h.show()

    assert.deepEqual(h.posted, ["▤ dev-rover▸ automatic plan - ABC-1 · 1 accepted exchange"])
    assert.equal(h.reads(), 1, "the second call is a no-op")
  })

  it("renders an empty log as zero accepted exchanges without a failure line", async () => {
    const h = harness({ log: [] })

    await h.show()

    assert.deepEqual(h.posted, ["▤ dev-rover▸ automatic plan - ABC-1 · 0 accepted exchanges"])
  })

  it("posts nothing and leaves the key free when the recording does not exist yet", async () => {
    const h = harness({ record: undefined })

    await h.show()
    assert.deepEqual(h.posted, [], "a missing record posts nothing")

    const late = harness({ log: [] })
    await late.show()
    assert.equal(late.posted.length, 1, "a later terminal outcome still shows the summary")
  })

  it("releases the one-shot guard when the missing recording is retried", async () => {
    let record: unknown = undefined
    const posted: string[] = []
    const summaries = new AutoPlanSummaries()
    const show = () => summaries.show({
      key: "project/ses_plan/ABC-1",
      taskId: "ABC-1",
      sessionID: "ses_plan",
      ports: {
        async loadRecord() { return record },
        async loadLog() { return [] },
        async post(text) { posted.push(text) },
      },
    })

    await show()
    assert.deepEqual(posted, [])
    record = { taskId: "ABC-1", planSessionId: "ses_plan" }
    await show()
    assert.equal(posted.length, 1)
  })

  it("reports one short failure line without dialogue when the recording is unreadable and keeps the guard closed", async () => {
    const h = harness({ record: { taskId: "OTHER", planSessionId: "ses_plan" } })

    await h.show()
    await h.show()

    assert.equal(h.posted.length, 1)
    assert.match(h.posted[0]!, /^🟥 dev-rover▸ transcript - ABC-1 automatic plan\n\nthe transcript could not be shown: the automatic plan record is unreadable$/)
    assert.equal(h.reads(), 1, "an unreadable recording is not retried in the same session")
  })

  it("reports the failure line when reading the log fails, keeping the error in one line", async () => {
    const h = harness({ log: new Error("recording\nunavailable") })

    await h.show()

    assert.equal(h.posted.length, 1)
    assert.match(h.posted[0]!, /the transcript could not be shown: recording unavailable$/)
  })

  it("never throws when posting the failure line fails, and reports it", async () => {
    const failure = new Error("session gone")
    const h = harness({ log: new Error("recording unavailable"), postFails: failure })

    await h.show()

    assert.deepEqual(h.posted, [])
    assert.deepEqual(h.errors, [failure])
  })
})
