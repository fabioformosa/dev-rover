import assert from "node:assert/strict"
import { describe, it } from "node:test"
import { STOPPED_BY_HUMAN } from "../../src/engine/engine.ts"
import type { RunState } from "../../src/engine/types.ts"
import { runCard } from "../../src/plugin/card.ts"

function state(extra: Partial<RunState>): RunState {
  return {
    taskId: "ABC-1", task: { id: "ABC-1", title: "Say hello to the world", status: "in_progress", description: "", acceptanceCriteria: [] },
    status: "stopped", step: "merge", phase: "pre-merge", devTurn: 2, fixTurns: 0, mergeAttempts: 0, seq: 3,
    route: [{ repos: ["."], release: false, summary: "hello" }], leg: 0, legs: [{ status: "active", repos: {} }],
    releaseParams: {}, changeRequest: [], integrity: [],
    ...extra,
  } as RunState
}

describe("run card", () => {
  it("opens with the state and says what to do", () => {
    const card = runCard(state({ stopReason: "merge not approved by the human" }), "halt")
    const lines = card.split("\n")
    assert.equal(lines[0], "🟥 **DECISION** · ABC-1 · Say hello to the world")
    assert.match(card, /Where: merge, dev turn 2\./)
    assert.match(card, /What happened: ABC-1 stopped: merge not approved by the human/)
    assert.match(card, /What to do: `\/dev-rover resume ABC-1` to be asked again/)
  })

  it("shows the action the worker gave, then the resume", () => {
    const card = runCard(state({ stopReason: "check-fixer is blocked: the suite times out", stopAction: "raise the wait timeouts of test/plugin/plugin.test.ts" }), "halt")
    assert.match(card, /What to do: raise the wait timeouts of test\/plugin\/plugin\.test\.ts\. Then `\/dev-rover resume ABC-1`\./)
  })

  it("names a concrete step even when a blocked worker gave no action", () => {
    const card = runCard(state({ stopReason: "check-fixer is blocked: the suite times out" }), "halt")
    assert.match(card, /What to do: provide what the worker named above/)
    assert.doesNotMatch(card, /sort out the cause above/)
  })

  it("names a red main first", () => {
    assert.match(runCard(state({ stopReason: "CI failed on main", mainRed: true }), "halt"), /^🟥 \*\*RED MAIN\*\*/)
  })

  it("pauses without asking anything when the human stopped the run", () => {
    const card = runCard(state({ stopReason: STOPPED_BY_HUMAN }), "halt")
    assert.match(card, /^⏸️ \*\*PAUSED\*\* · ABC-1/)
    assert.match(card, /ABC-1 stopped on your request/)
  })

  it("closes with done", () => {
    assert.match(runCard(state({ status: "done" }), "halt"), /^✅ \*\*DONE\*\* · ABC-1[\s\S]+ABC-1 is done/)
  })
})
