import assert from "node:assert/strict"
import { describe, it } from "node:test"
import { MalformedReportError, parseWorkReport } from "../../src/engine/reports.ts"

describe("work report", () => {
  it("keeps the action the worker says the human must take", () => {
    assert.deepEqual(
      parseWorkReport({ status: "BLOCKED", summary: "red", blocker: "the suite times out", action: "raise its wait timeouts" }),
      { status: "BLOCKED", summary: "red", blocker: "the suite times out", action: "raise its wait timeouts" },
    )
  })

  it("drops an empty action and rejects one that is not text", () => {
    assert.deepEqual(parseWorkReport({ status: "DONE", summary: "ok", action: "" }), { status: "DONE", summary: "ok" })
    assert.throws(() => parseWorkReport({ status: "BLOCKED", summary: "red", action: 42 }), MalformedReportError)
  })
})
