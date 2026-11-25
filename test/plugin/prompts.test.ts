import assert from "node:assert/strict"
import { describe, it } from "node:test"
import { extractReport, isWorkerReport } from "../../src/plugin/prompts.ts"

/**
 * A worker owes the engine one JSON report. The check is only a shape test (the engine validates the
 * fields); it decides whether the turn is asked to finish again instead of stopping the run.
 */
describe("worker reports", () => {
  it("accepts the report alone, in a fence, or with prose around it", () => {
    assert.equal(isWorkerReport('{"status":"DONE","summary":"ok"}'), true)
    assert.equal(isWorkerReport('```json\n{"status":"BLOCKED","summary":"no","blocker":"why"}\n```'), true)
    assert.equal(isWorkerReport('Here it is:\n{"status":"DONE","summary":"ok"}\nDone.'), true)
  })

  it("refuses a progress note, an empty message and another report shape", () => {
    assert.equal(isWorkerReport("I'm running the suite in the background; I'll report when it finishes."), false)
    assert.equal(isWorkerReport(""), false)
    assert.equal(isWorkerReport('{"status":"published","summary":"ok"}'), false)
  })

  it("extracts a report the parser can validate", () => {
    assert.deepEqual(extractReport('prose\n{"status":"DONE","summary":"ok"}\n'), { status: "DONE", summary: "ok" })
  })
})
