import assert from "node:assert/strict"
import { describe, it } from "node:test"
import { STOPPED_BY_HUMAN } from "../../src/engine/engine.ts"
import type { RunState } from "../../src/engine/types.ts"
import { abstractOf, runCard, runHeader } from "../../src/plugin/card.ts"
import { MONO } from "../../src/plugin/format.ts"

function state(extra: Partial<RunState>): RunState {
  return {
    taskId: "ABC-1", task: { id: "ABC-1", title: "Say hello to the world", status: "in_progress", description: "", acceptanceCriteria: [] },
    status: "stopped", step: "merge", phase: "pre-merge", devTurn: 2, turnNo: 2, fixTurns: 0, mergeAttempts: 0, seq: 3,
    route: [{ repos: ["."], release: false, summary: "hello" }], leg: 0, legs: [{ status: "active", repos: {} }],
    releaseParams: {}, changeRequest: [], integrity: [],
    ...extra,
  } as RunState
}

describe("run card", () => {
  it("opens with the state and says what to do", () => {
    const card = runCard(state({ stopReason: "merge not approved by the human" }), "halt")
    const lines = card.split("\n")
    assert.equal(lines[0], "🟥 dev-rover▸ DECISION - ABC-1 · Say hello to the world")
    assert.match(card, /^\*\*Where\*\* — merge, dev turn 2\.$/m)
    assert.match(card, /^\*\*What happened\*\* — ABC-1 stopped: merge not approved by the human\.$/m)
    assert.match(card, /^\*\*What do I do now\?\*\*$/m)
    assert.match(card, /^1\. ↻︎ \*\*Decide the next step\*\* — `\/dev-rover resume ABC-1` to be asked again/m)
  })

  it("gives every label its own block, so a chat renderer cannot join them", () => {
    const card = runCard(state({ stopReason: "merge not approved by the human" }), "halt")
    const paragraphs = card.split("\n\n")
    for (const label of ["Where", "What happened", "What do I do now?"]) {
      assert.ok(paragraphs.some((paragraph) => paragraph.startsWith(`**${label}**`)), `${label} is its own paragraph`)
    }
    assert.ok(paragraphs.at(-2)!.startsWith("**What do I do now?**"), "the block is the last text")
  })

  it("never doubles the full stop the reason already ends with", () => {
    const card = runCard(state({ stopReason: "the suite times out." }), "halt")
    assert.match(card, /\*\*What happened\*\* — ABC-1 stopped: the suite times out\.\n/)
  })

  it("shows the action the worker gave, then the resume", () => {
    const card = runCard(state({ stopReason: "check-fixer is blocked: the suite times out", stopAction: "raise the wait timeouts of test/plugin/plugin.test.ts" }), "halt")
    assert.match(card, /^🟥 dev-rover▸ ACTION - ABC-1 · Say hello to the world\n\n\*\*Where\*\* — merge, dev turn 2\.$/m)
    assert.match(card, /^1\. ▸ \*\*Unblock the run\*\* — raise the wait timeouts of test\/plugin\/plugin\.test\.ts\. Then `\/dev-rover resume ABC-1`\.$/m)
  })

  it("names an analysis gap when the plan changed", () => {
    const card = runCard(state({ stopReason: "plan changed since the run started" }), "halt")
    assert.match(card, /^🟥 dev-rover▸ ANALYSIS GAP - ABC-1 · Say hello to the world\n/)
    assert.match(card, /^1\. ▤ \*\*Refine the work item\*\*/m)
  })

  it("names a concrete step even when a blocked worker gave no action", () => {
    const card = runCard(state({ stopReason: "check-fixer is blocked: the suite times out" }), "halt")
    assert.match(card, /^1\. ▸ \*\*Provide what the worker named\*\* — provide what the worker named above/m)
    assert.doesNotMatch(card, /sort out the cause above/)
  })

  it("names a red main first", () => {
    assert.match(runCard(state({ stopReason: "CI failed on main", mainRed: true }), "halt"), /^🟥 dev-rover▸ RED MAIN - ABC-1 · Say hello to the world\n/)
  })

  it("resumes a spent development budget only with the next value", () => {
    const card = runCard(state({
      stopReason: "the review still requires changes after 2 development turns: the development budget is spent: continue with `/dev-rover resume ABC-1 --max-dev-turns=3`",
      devBudgetSpent: 2,
    }), "halt")

    assert.match(card, /^🟥 dev-rover▸ BUDGET - ABC-1 · Say hello to the world\n/)
    assert.match(card, /resume with `\/dev-rover resume ABC-1 --max-dev-turns=3`, which raises the budget\.$/)
    assert.doesNotMatch(card, /Then `\/dev-rover resume ABC-1`\./)
  })

  it("names the limit when it forbids the next development budget", () => {
    const card = runCard(state({
      stopReason: "the review still requires changes after 2 development turns: the development budget is spent, and the project limit limits[\"run.max_dev_turns\"] forbids 3 (must be at most 2): raise that limit, then resume",
      devBudgetSpent: 2,
    }), "halt")

    assert.match(card, /raise `limits\["run\.max_dev_turns"\]` in the project configuration, then `\/dev-rover resume ABC-1 --max-dev-turns=3`\.$/)
  })

  it("shows the running turn when it runs ahead of the charged budget", () => {
    const card = runCard(state({ devTurn: 1, turnNo: 3, stopReason: "merge not approved by the human" }), "halt")
    assert.match(card, /^\*\*Where\*\* — merge, dev turn 3\.$/m)
  })

  it("pauses without asking anything when the human stopped the run", () => {
    const card = runCard(state({ stopReason: STOPPED_BY_HUMAN }), "halt")
    assert.match(card, /^⏸️ dev-rover▸ PAUSED - ABC-1 · Say hello to the world/)
    assert.match(card, /ABC-1 stopped on your request/)
    assert.match(card, /^\*\*Where\*\* — merge, dev turn 2\.$/m)
    assert.match(card, /^\*\*What do I do now\?\*\*$/m)
    assert.match(card, /^1\. ↻︎ \*\*Resume the run\*\* — `\/dev-rover resume ABC-1`\.$/m)
  })

  it("closes with done", () => {
    const card = runCard(state({ status: "done" }), "halt")
    assert.match(card, /^✅ dev-rover▸ DONE - ABC-1 · Say hello to the world\n\nABC-1 is done/)
    assert.doesNotMatch(card, /What do I do now\?/)
  })

  it("lists pull requests and the board as their own blocks", () => {
    const card = runCard(state({
      status: "done",
      route: [{ repos: ["a"], release: false, summary: "hello" }, { repos: ["b"], release: false, summary: "world" }],
      legs: [{ status: "done", repos: { a: { pullRequest: { url: "https://example.test/pr/1" } } } }, { status: "done", repos: {} }],
    } as Partial<RunState>), "halt")
    assert.match(card, /^\*\*Pull requests\*\* — https:\/\/example\.test\/pr\/1$/m)
    assert.match(card, new RegExp(`^${MONO.flag} dev-rover▸ route ABC-1 - 2 of 2 legs done · legs: halt\\n\\n\\| Leg \\| Repositories \\| Delivers \\| Status \\|$`, "m"))
    assert.match(card, /^\*\*Next\*\* — nothing/m)
  })

  it("closes with the repositories, the commits on the target branch and the time, at a glance", () => {
    const card = runCard(state({
      status: "done", devTurn: 2,
      workflows: { ".": { pushBranch: true, mergeMode: "local-merge", mainBranch: "main", ciAdapter: "none", ciTargets: [] } },
      legs: [{ status: "done", repos: { ".": { landed: [{ sha: "0123456789abcdef", subject: "ABC-1: add the export" }, { sha: "fedcba9876543210", subject: "ABC-1: fix the header" }] } } }],
    } as Partial<RunState>), "halt", { elapsed: 65 * 60_000 })
    const lines = card.split("\n")
    assert.equal(lines[0], "✅ dev-rover▸ DONE - ABC-1 · Say hello to the world")
    assert.match(card, /^\*\*Repositories\*\* — the project · 2 development turns\.$/m)
    assert.match(card, /^\*\*Commits on the target branch\*\*\n\n- main · `0123456789` ABC-1: add the export\n- main · `fedcba9876` ABC-1: fix the header$/m)
    assert.match(card, /^\*\*Time\*\* — 1 h 05 min in this session\.$/m)
  })

  it("names what already reached the target branch when the run stops after it", () => {
    const card = runCard(state({
      stopReason: "CI failed on main", mainRed: true,
      legs: [{ status: "active", repos: { api: { landed: [{ sha: "0123456789abcdef", subject: "ABC-1: add" }] } } }],
    } as Partial<RunState>), "halt")
    assert.match(card, /- api → main · `0123456789` ABC-1: add/)
  })
})

describe("run header", () => {
  it("opens with the work item, its summary and the parameters", () => {
    const header = runHeader(
      { id: "ABC-1", title: "Export invoices", status: "Ready", url: "https://t/ABC-1", description: "## Summary\n\nAccountants copy\nthe list by hand.\n\n## Context\n\nMore." },
      "--legs=halt (default)", "Drive mode: manual",
    )
    assert.equal(header, "ABC-1 · Export invoices\nReady · https://t/ABC-1\n\nAccountants copy the list by hand.\n\n--legs=halt (default)\nDrive mode: manual")
  })

  it("takes the first paragraph without a Summary section, and cuts a long one", () => {
    assert.equal(abstractOf("Users need a CSV export.\n\nDetails follow."), "Users need a CSV export.")
    assert.equal(abstractOf("## Context\n\nSome context."), "Some context.")
    const long = abstractOf(`## Summary\n\n${"word ".repeat(200)}`)
    assert.ok(long.length <= 300 && long.endsWith("…"))
  })

  it("shows an HTML summary as its text", () => {
    const description = "<h2>Summary</h2>\n<div data-type=\"panel-info\"><p>Accountants copy<br>the list by hand.</p></div>\n<h2>Context</h2>"

    assert.equal(abstractOf(description, "html"), "Accountants copy the list by hand.")
  })
})
