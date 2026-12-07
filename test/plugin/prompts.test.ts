import assert from "node:assert/strict"
import { describe, it } from "node:test"
import type { PullExplainBrief } from "../../src/engine/pull.ts"
import { capturePrompt, extractReport, isWorkerReport, playbook, prExplainContext, prExplainKickoff } from "../../src/plugin/prompts.ts"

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

describe("capture prompt", () => {
  it("lists the declared placement fields, in declaration order, only when there are any", () => {
    const plain = capturePrompt("it")
    assert.doesNotMatch(plain, /Declared placement fields/)
    assert.doesNotMatch(plain, /one native `question` call/)

    const fields = [
      { key: "assignee", prompt: "Assignee (GitHub login)", required: false },
      { key: "milestone", prompt: "Milestone", required: false, values: ["Release 1.0.0"], default: "Release 1.0.0" },
    ]
    const withPlacement = capturePrompt("it", fields)
    assert.match(withPlacement, /one native `question` call/)
    const declared = /Declared placement fields: (\[.*\])/.exec(withPlacement)
    assert.ok(declared, withPlacement)
    assert.deepEqual(JSON.parse(declared[1]!), fields)
    assert.match(withPlacement, /"placement":\{"assignee":"<answer>","milestone":"<answer>"\}/)
  })
})

describe("pr explain prompt", () => {
  const head = "a".repeat(40)
  const brief: PullExplainBrief = {
    mode: "explain",
    pull: {
      number: 7, url: "https://github.com/acme/app/pull/7", title: "Export invoices as CSV",
      description: "Downloads a month of invoices.", author: "octocat", state: "open", merged: false,
      draft: false, base: "main", headSha: head, headRef: "46-export", headRepo: "acme/app", fork: false,
    },
    commits: [{ sha: head, subject: "Add the button", author: "octocat" }],
    files: [{ path: "src/export.ts", status: "modified", additions: 12, deletions: 3, read: "diff", patch: "@@ -1 +1 @@" }],
    filesTruncated: false,
    actions: ["comment", "review", "accept", "reject"],
  }

  it("carries the playbook and the brief, patches included", () => {
    const context = prExplainContext(brief)
    assert.match(context, /Seven parts,\s+always in this order/)
    assert.match(context, /## Brief/)
    assert.match(context, /"number": 7/)
    assert.match(context, /"headSha": "a{40}"/)
    assert.match(context, /"patch": "@@ -1 \+1 @@"/)
  })

  it("starts the turn by naming the pull request to explain", () => {
    assert.match(prExplainKickoff(brief), /^dev-rover pr #7\./)
    assert.match(prExplainKickoff(brief), /dev_rover_pr/)
  })

  it("keeps the seven parts in the required order, the four actions and no stage or command", () => {
    const text = playbook("phases/pr-explain.md")
    const parts = ["**Context**", "**Problem**", "**Solution**", "**Approach**", "**Mechanics**", "**Strengths**", "**Limits**"]
    const positions = parts.map((part) => text.indexOf(part))
    assert.ok(positions.every((at) => at >= 0), "every part is named")
    assert.deepEqual([...positions].sort((a, b) => a - b), positions, "the parts are in the required order")
    assert.match(text, /2 to 6 lines/)
    assert.match(text, /Never name a stage of the work or a `\/dev-rover` command in the seven parts or in the four actions/)
    for (const key of ["comment", "review", "accept", "reject"]) assert.match(text, new RegExp("`" + key + "`"))
    assert.match(text, /closed or merged pull request[\s\S]*no action/i)
  })
})
