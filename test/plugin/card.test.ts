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
    assert.match(card, /^\*\*Where\*\* — merge, dev turn 2\.$/m)
    assert.match(card, /^\*\*What happened\*\* — ABC-1 stopped: merge not approved by the human\.$/m)
    assert.match(card, /^\*\*What to do\*\* — `\/dev-rover resume ABC-1` to be asked again/m)
  })

  it("gives every label its own block, so a chat renderer cannot join them", () => {
    const card = runCard(state({ stopReason: "merge not approved by the human" }), "halt")
    const paragraphs = card.split("\n\n")
    for (const label of ["Where", "What happened", "What to do"]) {
      assert.ok(paragraphs.some((paragraph) => paragraph.startsWith(`**${label}** — `)), `${label} is its own paragraph`)
    }
  })

  it("never doubles the full stop the reason already ends with", () => {
    const card = runCard(state({ stopReason: "the suite times out." }), "halt")
    assert.match(card, /\*\*What happened\*\* — ABC-1 stopped: the suite times out\.\n/)
  })

  it("shows the action the worker gave, then the resume", () => {
    const card = runCard(state({ stopReason: "check-fixer is blocked: the suite times out", stopAction: "raise the wait timeouts of test/plugin/plugin.test.ts" }), "halt")
    assert.match(card, /^\*\*What to do\*\* — raise the wait timeouts of test\/plugin\/plugin\.test\.ts\. Then `\/dev-rover resume ABC-1`\.$/m)
  })

  it("names a concrete step even when a blocked worker gave no action", () => {
    const card = runCard(state({ stopReason: "check-fixer is blocked: the suite times out" }), "halt")
    assert.match(card, /^\*\*What to do\*\* — provide what the worker named above/m)
    assert.doesNotMatch(card, /sort out the cause above/)
  })

  it("names a red main first", () => {
    assert.match(runCard(state({ stopReason: "CI failed on main", mainRed: true }), "halt"), /^🟥 \*\*RED MAIN\*\*/)
  })

  it("pauses without asking anything when the human stopped the run", () => {
    const card = runCard(state({ stopReason: STOPPED_BY_HUMAN }), "halt")
    assert.match(card, /^⏸️ \*\*PAUSED\*\* · ABC-1/)
    assert.match(card, /ABC-1 stopped on your request/)
    assert.match(card, /^\*\*Where\*\* — merge, dev turn 2\.$/m)
    assert.match(card, /^\*\*To go on\*\* — `\/dev-rover resume ABC-1`\.$/m)
  })

  it("closes with done", () => {
    assert.match(runCard(state({ status: "done" }), "halt"), /^✅ \*\*DONE\*\* · ABC-1[\s\S]+ABC-1 is done/)
  })

  it("lists pull requests and the board as their own blocks", () => {
    const card = runCard(state({
      status: "done",
      route: [{ repos: ["a"], release: false, summary: "hello" }, { repos: ["b"], release: false, summary: "world" }],
      legs: [{ status: "done", repos: { a: { pullRequest: { url: "https://example.test/pr/1" } } } }, { status: "done", repos: {} }],
    } as Partial<RunState>), "halt")
    assert.match(card, /^\*\*Pull requests\*\* — https:\/\/example\.test\/pr\/1$/m)
    assert.match(card, /^\*\*Route of ABC-1\*\*/m)
    assert.match(card, /^\*\*Next\*\* — nothing/m)
  })
})
