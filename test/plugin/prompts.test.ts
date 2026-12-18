import assert from "node:assert/strict"
import { describe, it } from "node:test"
import type { PullExplainBrief } from "../../src/engine/pull.ts"
import {
  botContext, capturePrompt, chatLanguageDirective, commandReplyInstructions, extractReport, isPrActionsRequest, isPrExplainRequest, isWorkerReport, phaseContext, playbook,
  PR_ACTIONS_KEY, PR_EXPLAIN_KEY, prActionsContext, prActionsKickoff, prActionsTools, prExplainContext, prExplainKickoff, prExplainTools, withoutPullActions, withoutPullActionsMessages, withoutPullExplain, withoutPullExplainMessages,
} from "../../src/plugin/prompts.ts"
import { prDecisionInstructions, type PrDecision } from "../../src/plugin/prompts.ts"

describe("chat language directive", () => {
  const brief = { task: { id: "1", title: "Say hello" }, language: "en" }
  const fields = [{ key: "assignee", prompt: "Assignee", required: false }]
  const decision: PrDecision = {
    number: 7, headSha: "a".repeat(40), actions: ["approve", "comment"],
    mergeMethod: "merge", warnNoReview: false, report: "**Pull request #7**",
  }
  const explainBrief: PullExplainBrief = {
    mode: "explain",
    pull: {
      number: 7, url: "https://github.com/acme/app/pull/7", title: "Export", description: "D", author: "octocat",
      state: "open", merged: false, draft: false, base: "main", headSha: "a".repeat(40), headRef: "b", headRepo: "acme/app", fork: false,
    },
    commits: [], files: [], filesTruncated: false,
    actions: [
      { key: "comment", label: "Comment" },
      { key: "review", label: "Go on with the reviewers" },
      { key: "accept", label: "Accept" },
      { key: "reject", label: "Reject" },
    ],
  }

  it("returns nothing for auto and a binding directive naming the configured language otherwise", () => {
    assert.equal(chatLanguageDirective("auto"), "")
    assert.equal(chatLanguageDirective(undefined), "")
    for (const language of ["it", "en"]) {
      const directive = chatLanguageDirective(language)
      assert.match(directive, new RegExp(`"${language}"`))
      assert.match(directive, /conversational prose/i)
      assert.match(directive, /even when the human writes in another language/i)
    }
  })

  it("leaves every covered context and prompt byte-for-byte unchanged for auto", () => {
    const auto = "auto"
    assert.equal(phaseContext("plan", brief, "", auto), phaseContext("plan", brief))
    assert.equal(phaseContext("explore", brief, "", auto), phaseContext("explore", brief))
    assert.equal(botContext("greeting", auto), botContext("greeting"))
    assert.equal(prExplainContext(explainBrief, auto), prExplainContext(explainBrief))
    assert.equal(prDecisionInstructions({ ...decision, chatLanguage: auto }), prDecisionInstructions(decision))
    assert.equal(commandReplyInstructions("report", true, auto), commandReplyInstructions("report", true))
    assert.equal(commandReplyInstructions("report", false, auto), commandReplyInstructions("report", false))
    assert.equal(capturePrompt("en", [], auto), capturePrompt("en"))
    assert.equal(capturePrompt("en", fields, auto), capturePrompt("en", fields))
    for (const text of [
      phaseContext("plan", brief, "", auto), phaseContext("explore", brief, "", auto), botContext("greeting", auto),
      prDecisionInstructions({ ...decision, chatLanguage: auto }), commandReplyInstructions("report", true, auto),
      commandReplyInstructions("report", false, auto), capturePrompt("en", [], auto),
    ]) assert.doesNotMatch(text, /configured chat language/i)
  })

  it("puts the binding directive in every covered context and prompt when a concrete language is configured", () => {
    const directive = chatLanguageDirective("it")
    for (const text of [
      phaseContext("plan", brief, "", "it"),
      phaseContext("explore", brief, "", "it"),
      botContext("greeting", "it"),
      prDecisionInstructions({ ...decision, chatLanguage: "it" }),
    ]) {
      assert.ok(text.includes(directive), text.slice(0, 300))
      assert.match(text, /"it"/)
    }
    assert.ok(prDecisionInstructions({ ...decision, chatLanguage: "it" }).includes(directive))
    // The tracker content language stays the one the brief and capture prompt carry.
    assert.match(phaseContext("plan", brief, "", "it"), /"language": "en"/)
    const capture = capturePrompt("en", fields, "it")
    assert.ok(capture.includes(directive))
    assert.match(capture, /tracker language: "en"/)
    assert.match(capture, /Declared placement fields/)
  })

  it("replaces the init summary language line with the directive only for a concrete language", () => {
    const automatic = commandReplyInstructions("report", true, "auto")
    assert.match(automatic, /Write in the user's language if known, otherwise use the system locale/)
    const italian = commandReplyInstructions("report", true, "it")
    assert.ok(italian.includes(chatLanguageDirective("it")))
    assert.doesNotMatch(italian, /user's language if known/)
    assert.match(italian, /"it"/)
  })

  it("adds no directive to fixed reports", () => {
    for (const report of ["report", "**dev-rover doctor**", "**dev-rover setup**"]) {
      const text = commandReplyInstructions(report, false, "it")
      assert.equal(text, commandReplyInstructions(report, false))
      assert.ok(!text.includes(chatLanguageDirective("it")))
    }
  })
})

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

describe("developer playbook — answers are conditional", () => {
  const dev = playbook("roles/dev.md")

  it("says answers applies only when the change request names comment:<id> and is omitted otherwise", () => {
    assert.match(dev, /`answers` applies only when the change request names a pull-request comment \(`comment:<id>`\)/)
    assert.match(dev, /omit `answers`/)
  })

  it("does not show answers in the unconditional DONE report example", () => {
    const start = dev.indexOf("Your **last message is only this JSON**")
    const end = dev.indexOf('or `{ "status": "BLOCKED"')
    assert.ok(start >= 0 && end > start, "the DONE example precedes the BLOCKED line")
    const sample = dev.slice(start, end)
    assert.match(sample, /"proofs":/)
    assert.doesNotMatch(sample, /"answers"/)
  })
})

describe("verdict decision prompt", () => {
  it("lists exactly the declared actions, asks the text only where it belongs, and names the tool", () => {
    const text = prDecisionInstructions({
      number: 7, headSha: "a".repeat(40), actions: ["approve", "request-changes", "comment", "merge", "close"],
      mergeMethod: "squash", warnNoReview: true, report: "**Pull request #7**",
    })
    assert.match(text, /approve, request changes, comment, merge, close/)
    assert.match(text, /Only for approve, request changes, comment: the text/)
    assert.match(text, /"verbatim" first and "refine with AI" second/)
    assert.match(text, /dev_rover_pr/)
    assert.match(text, /"mergeMethod":"squash"/)
    assert.match(text, /"warnNoReview":true/)
  })

  it("offers only the actions an adapter declares", () => {
    const text = prDecisionInstructions({
      number: 7, headSha: "a".repeat(40), actions: ["approve", "comment", "close"],
      mergeMethod: "merge", warnNoReview: false, report: "report",
    })
    assert.match(text, /approve, comment, close/)
    assert.doesNotMatch(text, /request changes/)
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
    actions: [
      { key: "comment", label: "Comment" },
      { key: "review", label: "Go on with the reviewers" },
      { key: "accept", label: "Accept" },
      { key: "reject", label: "Reject" },
    ],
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
    for (const label of ["Comment", "Go on with the reviewers", "Accept", "Reject"]) assert.ok(text.includes(label), label)
    assert.match(text, /closed or merged pull request[\s\S]*no action/i)
  })

  it("keeps the seven parts and the four actions free of stage names and of `/dev-rover` commands", () => {
    const text = playbook("phases/pr-explain.md")
    const between = (from: string, to: string): string => {
      const start = text.indexOf(from)
      const end = text.indexOf(to)
      assert.ok(start >= 0 && end > start, `the playbook carries "${from}" before "${to}"`)
      return text.slice(start, end)
    }
    const stages = ["identified", "explained", "reviewed", "findings agreed", "published", "decided"]
    const blocks = {
      "seven parts": between("1. **Context**", "Each part is 2 to 6 lines"),
      "four actions": between("## The four actions", "These are intents, not executions"),
    }
    for (const [name, block] of Object.entries(blocks)) {
      for (const stage of stages) assert.doesNotMatch(block, new RegExp(`\\b${stage}\\b`, "i"), `the ${name} name the stage "${stage}"`)
      assert.doesNotMatch(block, /\/dev-rover/, `the ${name} name a /dev-rover command`)
    }
  })

  it("states that each action records the choice and what it triggers, and repeats the tool's line without claiming an execution", () => {
    const text = playbook("phases/pr-explain.md")
    const actions = text.slice(text.indexOf("## The four actions"), text.indexOf("These are intents, not executions"))
    assert.match(actions, /\*\*Comment\*\* — Records the choice: nothing is posted to the pull request yet\./)
    assert.match(actions, /\*\*Go on with the reviewers\*\* — Records the choice and runs the reviewers and the coordinator on this head in the same turn\./)
    assert.match(actions, /\*\*Accept\*\* — Records the choice: nothing is sent to the pull request yet\./)
    assert.match(actions, /\*\*Reject\*\* — Records the choice: nothing is sent to the pull request yet\./)
    assert.doesNotMatch(actions, /`(?:comment|review|accept|reject)`/, "no label-to-key table")
    assert.doesNotMatch(actions, /\/dev-rover/, "the four actions name no command")
  })

  it("keeps the four labels fixed and tells the turn to pass the chosen label verbatim to dev_rover_pr", () => {
    const text = playbook("phases/pr-explain.md")
    assert.match(text, /four action labels are fixed English labels[\s\S]*never translate them/)
    assert.match(text, /Pass the chosen label verbatim to `dev_rover_pr`/)
    assert.match(text, /"action": "Go on with the reviewers"/)
  })

  it("tells the turn to show the same-turn review output verbatim and never claim the next invocation runs it", () => {
    const text = playbook("phases/pr-explain.md")
    assert.match(text, /Choosing \*\*Go on with the reviewers\*\*\s+records the choice and\s+immediately runs the selected reviewers and the coordinator on this head in the\s+same turn/)
    assert.match(text, /Show the tool's review output verbatim in\s+chat, without summarizing it/)
    assert.match(text, /cannot run or is blocked[\s\S]*show that reason verbatim/)
    assert.match(text, /already reviewed[\s\S]*show the tool's skipped line verbatim/)
    assert.doesNotMatch(text, /next time this pull request is read/)
    assert.doesNotMatch(text, /next `\/dev-rover pr/)
  })

  it("tells the turn to repeat the tool's line and claim no execution", () => {
    const text = playbook("phases/pr-explain.md")
    assert.match(text, /[Rr]epeat the tool's line[\s\S]*adds? no claim (?:that|of) a review, a comment or a verdict/)
    assert.match(text, /recorded key and the chosen\s+label verbatim/)
  })

  it("says which files were read, which are counts only and which patch the forge omitted", () => {
    const text = playbook("phases/pr-explain.md")
    assert.match(text, /Name the files you read from their diff; say which files you\s+know only from their counts[\s\S]*forge sent no patch/)
    assert.match(text, /Never present a file you did not read as\s+if you had read it/)
  })

  it("repeats no part of an unchanged head and opens a moved head with the changed-head line", () => {
    const text = playbook("phases/pr-explain.md")
    assert.match(text, /When the brief carries `changedSince`, open with that line[\s\S]*all seven parts in full/)
    assert.match(text, /`unchanged`[\s\S]*nothing changed since that explanation[\s\S]*repeat no part of the seven/)
  })

  it("tells the turn to say the tool's one line back and that nothing reached the forge", () => {
    const text = playbook("phases/pr-explain.md")
    assert.match(text, /The tool answers in one line: say it back to the human,[\s\S]*nothing\s+has been written to the forge\./)
  })

  it("drops the brief from the system prompt once the turn is over, keeping the other parts", () => {
    const block = `<context key="${PR_EXPLAIN_KEY}">\n${prExplainContext(brief)}\n</context>`
    const parts = [{ type: "text", text: "core instructions" }, { type: "text", text: block }, { type: "text", text: "plan instructions" }]
    const stripped = withoutPullExplain(parts)
    assert.deepEqual(stripped.map((part) => part.text), ["core instructions", "", "plan instructions"])
    assert.deepEqual(withoutPullExplain([{ type: "text", text: "core instructions" }]), [{ type: "text", text: "core instructions" }])
  })

  it("drops the brief's own message and its removal notice once the turn is over, keeping the others", () => {
    const block = `<context key="${PR_EXPLAIN_KEY}">\n${prExplainContext(brief)}\n</context>`
    const messages = [
      { role: "user", content: [{ type: "text", text: "the human's own words" }] },
      { role: "system", content: [{ type: "text", text: block }] },
      { role: "system", content: [{ type: "text", text: `The context under "${PR_EXPLAIN_KEY}" no longer applies. Disregard it.` }] },
      { role: "user", content: prExplainKickoff(brief) },
    ]
    assert.deepEqual(withoutPullExplainMessages(messages), [messages[0], messages[3]])
    assert.deepEqual(withoutPullExplainMessages([{ role: "user", content: "nothing of the turn" }]), [{ role: "user", content: "nothing of the turn" }])
  })

  it("narrows the explanation turn to the recorder and the read-only tools", () => {
    const all = {
      dev_rover_pr: {}, read: {}, glob: {}, grep: {}, list: {},
      shell: {}, edit: {}, write: {}, webfetch: {}, websearch: {}, task: {}, dev_rover_run: {}, dev_rover_docs: {},
    }
    assert.deepEqual(Object.keys(prExplainTools(all)).sort((a, b) => a.localeCompare(b)), ["dev_rover_pr", "glob", "grep", "list", "read"])
    assert.equal(isPrExplainRequest({ role: "user", metadata: { [PR_EXPLAIN_KEY]: true } }), true)
    assert.equal(isPrExplainRequest({ role: "user", metadata: {} }), false)
    assert.equal(isPrExplainRequest({ role: "assistant", metadata: { [PR_EXPLAIN_KEY]: true } }), false)
    assert.equal(isPrExplainRequest(undefined), false)
  })
})

describe("pr step actions prompt", () => {
  const actionsBrief = {
    step: "review" as const,
    pull: { number: 7, headSha: "a".repeat(40), state: "open" as const },
    actions: [
      { key: "publish" as const, label: "Publish the findings" },
      { key: "decide" as const, label: "Decide" },
      { key: "reply" as const, label: "Reply" },
      { key: "address" as const, label: "Address" },
      { key: "redo-review" as const, label: "Redo the review" },
    ],
  }

  it("carries only the engine-built action table and state, never forge-authored text", () => {
    const context = prActionsContext(actionsBrief)
    assert.match(context, /## Brief/)
    assert.match(context, /"step": "review"/)
    assert.match(context, /"state": "open"/)
    assert.match(context, /"label": "Publish the findings"/)
    assert.match(context, /"label": "Redo the review"/)
    const briefSection = context.slice(context.indexOf("## Brief"))
    assert.doesNotMatch(briefSection, /description|title|Export invoices|@@ -1 \+1 @@/)
    assert.match(prActionsKickoff(actionsBrief), /^dev-rover pr #7 · review actions\./)
    assert.match(prActionsKickoff(actionsBrief), /dev_rover_pr/)
  })

  it("narrows the step-actions turn to the recorder and the read-only tools", () => {
    const all = { dev_rover_pr: {}, read: {}, glob: {}, grep: {}, list: {}, shell: {}, edit: {}, write: {}, webfetch: {}, websearch: {} }
    assert.deepEqual(Object.keys(prActionsTools(all)).sort((a, b) => a.localeCompare(b)), ["dev_rover_pr", "glob", "grep", "list", "read"])
    assert.equal(isPrActionsRequest({ role: "user", metadata: { [PR_ACTIONS_KEY]: true } }), true)
    assert.equal(isPrActionsRequest({ role: "assistant", metadata: { [PR_ACTIONS_KEY]: true } }), false)
    assert.equal(isPrActionsRequest(undefined), false)
  })

  it("drops the step-actions brief and removal notice once the turn is over, keeping the other parts", () => {
    const block = `<context key="${PR_ACTIONS_KEY}">\n${prActionsContext(actionsBrief)}\n</context>`
    const parts = [{ type: "text", text: "core instructions" }, { type: "text", text: block }, { type: "text", text: "plan instructions" }]
    assert.deepEqual(withoutPullActions(parts).map((part) => part.text), ["core instructions", "", "plan instructions"])
    const messages = [
      { role: "user", content: [{ type: "text", text: "the human's own words" }] },
      { role: "system", content: [{ type: "text", text: block }] },
      { role: "system", content: [{ type: "text", text: `The context under "${PR_ACTIONS_KEY}" no longer applies. Disregard it.` }] },
      { role: "user", content: prActionsKickoff(actionsBrief) },
    ]
    assert.deepEqual(withoutPullActionsMessages(messages), [messages[0], messages[3]])
  })
})
