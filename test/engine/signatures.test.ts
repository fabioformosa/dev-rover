import assert from "node:assert/strict"
import { describe, it } from "node:test"
import { type Invoker, type Step } from "../../src/adapters/operations.ts"
import { OperationTracker, parseMarker, withData } from "../../src/adapters/tracker-ops.ts"
import { startRun } from "../../src/engine/engine.ts"
import { startExplore, submitExplore } from "../../src/engine/explore.ts"
import { startPlan, submitPlan } from "../../src/engine/plan.ts"
import { DEFAULT_SIGNATURE, replyHeader, reviewHeader, trackerMarkerHeader } from "../../src/engine/presentation.ts"
import { loadTemplates } from "../../src/template/index.ts"
import { exploreHarness, harness, planHarness, refined, testConfig, testTask } from "../support/fakes.ts"

describe("presentation signatures - headers", () => {
  it("keeps every default header exactly as before", () => {
    assert.equal(DEFAULT_SIGNATURE, "dev-rover")
    assert.equal(trackerMarkerHeader(DEFAULT_SIGNATURE, "Planned"), "**[dev-rover] Planned**")
    assert.equal(reviewHeader(), "**dev-rover** · automated review")
    assert.equal(replyHeader("octocat"), "**dev-rover** · on behalf of @octocat")
  })

  it("trims a signature and renders Unicode and emoji literally", () => {
    assert.equal(trackerMarkerHeader("  🤖 Acme Bot  ", "Planned"), "**[🤖 Acme Bot] Planned**")
    assert.equal(reviewHeader("  Ünïcode Bot  "), "**Ünïcode Bot** · automated review")
    assert.equal(replyHeader("octocat", "  🤖 Acme Bot  "), "**🤖 Acme Bot** · on behalf of @octocat")
  })

  it("neutralizes Markdown and HTML metacharacters so the signature cannot break the header or inject markup", () => {
    const signature = "*[Acme] <b>**"
    const rendered = "\\*\\[Acme\\] &lt;b&gt;\\*\\*"
    const header = trackerMarkerHeader(signature, "Planned")

    assert.equal(header, `**[${rendered}] Planned**`, "the escaped signature is displayed literally inside the header")
    assert.equal(reviewHeader(signature), `**${rendered}** · automated review`)
    assert.equal(replyHeader("octocat", signature), `**${rendered}** · on behalf of @octocat`)
    assert.ok(header.startsWith("**"), "the header keeps its Markdown bold wrapper")
    assert.ok(header.endsWith("Planned**"), "the marker label stays intact at the end")
    assert.doesNotMatch(header, /<b>/, "HTML tags are escaped")
    assert.equal((header.match(/(?<!\\)\*\*/g) ?? []).length, 2, "only the header's own bold delimiters remain unescaped")
    assert.doesNotMatch(reviewHeader(signature), /<b>/)
    assert.doesNotMatch(replyHeader("octocat", signature), /<b>/)
  })
})

describe("configurable tracker marker headers", () => {
  it("writes every marker of explore, plan and run with tracker.dev-rover-signature and leaves labels and bodies unchanged", async () => {
    const config = testConfig((c) => { c.tracker["dev-rover-signature"] = "Acme Bot" })

    const explored = exploreHarness({ config })
    await startExplore(explored.deps, { kind: "idea", idea: "Invoice exports" })
    await submitExplore(explored.deps, {
      outcome: "single",
      items: [{ key: "csv", type: "Story", title: "Export as CSV", sections: { Summary: "Accountants need it.", Scope: "The list page." } }],
    })
    assert.ok(explored.tracker.comments[0]!.body.startsWith("**[Acme Bot] Explored**\n\n"), explored.tracker.comments[0]!.body)

    const planned = planHarness({ config, task: testTask({ status: "Draft", description: "Export invoices.", acceptanceCriteria: [] }) })
    await startPlan(planned.deps, "ABC-1")
    await submitPlan(planned.deps, refined)
    const planComment = planned.tracker.comments[0]!
    assert.equal(planComment.marker, "Planned")
    assert.ok(planComment.body.startsWith("**[Acme Bot] Planned**\n\n"), planComment.body)
    assert.match(planComment.body, /\/dev-rover run ABC-1` in a new session/)

    const run = harness({ config })
    await startRun(run.deps, "ABC-1")
    assert.ok(run.tracker.comments.length >= 6)
    for (const comment of run.tracker.comments) {
      assert.ok(comment.body.startsWith(`**[Acme Bot] ${comment.marker}**\n\n`), `${comment.marker}: ${comment.body.slice(0, 60)}`)
    }
  })

  it("keeps the default headers when neither signature is set", async () => {
    const run = harness()
    await startRun(run.deps, "ABC-1")
    assert.equal(run.tracker.comments[0]!.body.slice(0, "**[dev-rover] Started**\n\n".length), "**[dev-rover] Started**\n\n")
  })

  it("recognises legacy Markdown, escaped-bracket Markdown and HTML headers, and any other signature", () => {
    const data = { seq: 1, status: "active" }
    const cases = [
      ["**[dev-rover] Started**\n\nGo.", "**[dev-rover] Started**"],
      ["**\\[dev-rover\\] Started**\n\nGo.", "**[dev-rover] Started**"],
      ["<p><strong>[dev-rover] Started</strong></p>\n\n<p>Go.</p>", undefined],
      ["**[Acme Bot] Started**\n\nGo.", "**[Acme Bot] Started**"],
      ["**\\[Acme Bot\\] Started**\n\nGo.", "**[Acme Bot] Started**"],
      ["<p><strong>[Acme Bot] Started</strong></p>\n\n<p>Go.</p>", undefined],
    ] as const
    for (const [text, header] of cases) {
      const parsed = parseMarker(text)
      assert.equal(parsed?.marker, "Started", text)
      if (header) assert.ok(parsed?.body.startsWith(header), `${text} -> ${parsed?.body}`)
      assert.equal(parsed?.data, undefined)
    }
    assert.equal(parseMarker("**ordinary bold**\n\nNot a marker"), undefined)
    assert.equal(parseMarker("**[dev-rover] Not a marker**"), undefined)
    assert.equal(parseMarker("**\\[dev-rover\\] Reviews**\n\nKept.\n\n```dev-rover-data\n" + JSON.stringify(data) + "\n```")?.data?.seq, 1)
  })

  it("reads the stable machine marker from the data block, independently of the visible signature, and returns data unchanged", () => {
    const calls: Array<{ tool: string; args: Record<string, unknown> }> = []
    const tools: Invoker = {
      async invoke(step: Step, call: { args: unknown }) {
        const args = call.args as Record<string, unknown>
        calls.push({ tool: step.tool!, args })
        if (step.tool === "add_comment") return { url: "https://tracker.test/1#c1" }
        if (step.tool === "list_comments") return { comments: calls.filter((c) => c.tool === "add_comment").map((c) => ({ body: String(c.args.text) })) }
        throw new Error(`unexpected ${step.tool}`)
      },
    }
    const operations = {
      fetch: { tool: "get_issue" },
      transition: { tool: "set_state" },
      comment: { tool: "add_comment", args: { key: "{id}", text: "{body}" } },
      comments: { tool: "list_comments", args: { key: "{id}" }, select: "comments" },
    }
    const templates = loadTemplates({ "*": "builtin:work-item" }, { projectDir: ".", requireAcceptanceCriteria: true })
    const tracker = new OperationTracker({ adapter: "fake", options: { operations }, invoker: tools, templates })
    const data = { seq: 7, step: "dev" }

    return (async () => {
      await tracker.comment("ABC-1", "Started", "**[Acme Bot] Started**\n\nGo.", data)
      const posted = String(calls[0]!.args.text)
      assert.ok(posted.startsWith("**[Acme Bot] Started**\n\nGo.\n\n```dev-rover-data\n"))
      const payload = JSON.parse(/```dev-rover-data\n(.*)\n```$/s.exec(posted)![1]!) as Record<string, unknown>
      assert.equal(payload["dev-rover-marker"], "Started")
      const markers = await tracker.markers("ABC-1")
      assert.equal(markers.length, 1)
      assert.equal(markers[0]!.marker, "Started")
      assert.deepEqual(markers[0]!.data, data, "the machine marker is not leaked into the marker data")
      assert.equal(markers[0]!.body, "**[Acme Bot] Started**\n\nGo.")

      // A different configuration or a renamed signature reads the same comment back: parseMarker has no configuration.
      const htmlRendered = `<p><strong>[Acme Bot] Started</strong></p>\n\n<p>Go.</p>\n\n<pre><code>${JSON.stringify({ ...data, "dev-rover-marker": "Started" })}</code></pre>`
      assert.deepEqual(parseMarker(htmlRendered), {
        marker: "Started",
        body: "<p><strong>[Acme Bot] Started</strong></p>\n\n<p>Go.</p>\n\n<pre>",
        data,
      })
      assert.equal(parseMarker(posted)?.marker, "Started", "the posted comment needs no configuration to be recognised")
    })()
  })

  it("keeps the machine marker with no other data and omits it from the returned data", () => {
    const body = withData("**[Acme Bot] Planned**\n\nReady.", undefined, "Planned")
    assert.match(body, /```dev-rover-data\n\{"dev-rover-marker":"Planned"\}\n```$/)
    const parsed = parseMarker(body)
    assert.equal(parsed?.marker, "Planned")
    assert.equal(parsed?.data, undefined)
    assert.equal(parsed?.body, "**[Acme Bot] Planned**\n\nReady.")
  })

  it("round-trips a marker written with a markup-containing signature, displaying it literally and keeping data unchanged", async () => {
    const calls: Array<{ tool: string; args: Record<string, unknown> }> = []
    const tools: Invoker = {
      async invoke(step: Step, call: { args: unknown }) {
        const args = call.args as Record<string, unknown>
        calls.push({ tool: step.tool!, args })
        if (step.tool === "add_comment") return { url: "https://tracker.test/1#c1" }
        if (step.tool === "list_comments") return { comments: calls.filter((c) => c.tool === "add_comment").map((c) => ({ body: String(c.args.text) })) }
        throw new Error(`unexpected ${step.tool}`)
      },
    }
    const operations = {
      fetch: { tool: "get_issue" },
      transition: { tool: "set_state" },
      comment: { tool: "add_comment", args: { key: "{id}", text: "{body}" } },
      comments: { tool: "list_comments", args: { key: "{id}" }, select: "comments" },
    }
    const templates = loadTemplates({ "*": "builtin:work-item" }, { projectDir: ".", requireAcceptanceCriteria: true })
    const tracker = new OperationTracker({ adapter: "fake", options: { operations }, invoker: tools, templates })
    const signature = "*[Acme] <b>**"
    const escaped = "\\*\\[Acme\\] &lt;b&gt;\\*\\*"
    const header = `**[${escaped}] Started**`
    const data = { seq: 3, step: "dev" }

    await tracker.comment("ABC-1", "Started", `${trackerMarkerHeader(signature, "Started")}\n\nGo.`, data)
    const posted = String(calls[0]!.args.text)
    assert.ok(posted.startsWith(`${header}\n\nGo.\n\n\`\`\`dev-rover-data\n`), posted)
    const payload = JSON.parse(/```dev-rover-data\n(.*)\n```$/s.exec(posted)![1]!) as Record<string, unknown>
    assert.equal(payload["dev-rover-marker"], "Started")

    const markers = await tracker.markers("ABC-1")
    assert.equal(markers.length, 1)
    assert.equal(markers[0]!.marker, "Started")
    assert.deepEqual(markers[0]!.data, data, "the machine marker is not leaked into the marker data")
    assert.equal(markers[0]!.body, `${header}\n\nGo.`)
  })

  it("recognises a marker from the machine marker even when the visible header cannot be parsed or names another label", () => {
    const data = { seq: 9, step: "dev" }
    const brokenHeader = "**broken header**"
    const comment = `${brokenHeader}\n\nGo.\n\n\`\`\`dev-rover-data\n${JSON.stringify({ ...data, "dev-rover-marker": "Started" })}\n\`\`\``
    assert.deepEqual(parseMarker(comment), {
      marker: "Started",
      body: `${brokenHeader}\n\nGo.`,
      data,
    })

    const mismatched = "**[Acme Bot] Planned**\n\nGo.\n\n```dev-rover-data\n{\"dev-rover-marker\":\"Started\"}\n```"
    assert.deepEqual(parseMarker(mismatched), {
      marker: "Started",
      body: "**[Acme Bot] Planned**\n\nGo.",
    })
  })

  it("rejects crafted non-matching headers in linear time", () => {
    const crafted = [
      `**[${"] ".repeat(50_000)}x`,
      `<strong>[${"] ".repeat(50_000)}x`,
    ]
    const started = performance.now()
    for (const text of crafted) assert.equal(parseMarker(text), undefined)
    const elapsed = performance.now() - started
    assert.ok(elapsed < 500, `parseMarker took ${elapsed.toFixed(1)}ms on crafted non-matching comments`)
  })
})
