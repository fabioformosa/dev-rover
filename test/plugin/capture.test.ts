import assert from "node:assert/strict"
import { existsSync, mkdirSync, mkdtempSync, readdirSync, writeFileSync } from "node:fs"
import path from "node:path"
import { describe, it } from "node:test"
import { gitFixture } from "../support/git.ts"
import {
  WAIT_TIMEOUT,
  answered,
  assertNotices,
  assistantSays,
  capturedIssues,
  chatReply,
  commandReport,
  fixtureRoots,
  fx,
  history,
  host,
  issues,
  mainSession,
  messages,
  pendingNotices,
  questionCalls,
  requestsOf,
  root,
  state,
  toolParts,
  tracker,
  until,
} from "../support/plugin-host.ts"

describe("plugin in OpenCode — capture", { timeout: 600_000 }, () => {
/** A project whose tracker declares capture fields, backed by the fake tracker's tools. */
function captureIssuesProject(fields: unknown[] = [{ key: "assignee", prompt: "Assignee (login)" }]) {
  const other = gitFixture("capture-app")
  fixtureRoots.push(other.root)
  mkdirSync(path.join(other.project, ".dev-rover", "adapters", "capture-issues"), { recursive: true })
  writeFileSync(path.join(other.project, ".dev-rover", "adapters", "capture-issues", "preset.jsonc"), JSON.stringify({
    port: "tracker",
    extends: "mcp",
    options: {
      server: "fake-tracker",
      capture: { fields },
      operations: {
        fetch: { tool: "get_issue", args: { key: "{id}" }, map: { id: "key", title: "title", status: "status", description: "description" } },
        create: {
          tool: "create_issue", args: { title: "{title}", body: "{description}", assignee: "{assignee}" },
          map: { id: "key", status: "status", warnings: "warnings" },
        },
        transition: { tool: "set_status", args: { key: "{id}", status: "{state}" } },
        comment: { tool: "add_comment", args: { key: "{id}", body: "{body}" } },
        comments: { tool: "list_comments", args: { key: "{id}" }, select: "comments" },
      },
    },
  }))
  writeFileSync(path.join(other.project, ".dev-rover", "config.jsonc"), JSON.stringify({
    tracker: { adapter: "capture-issues", states: { draft: "Draft" } },
    run: { reviewers: [] },
  }))
  return other.project
}

  it("uses the session model to prepare and show the exact localized draft before approval", async () => {
    const sessionID = await mainSession(fx.project, "Capture", false)
    const earlierPrompt = "An unrelated planning request"
    await host.session.prompt({ sessionID, text: earlierPrompt })
    await host.session.wait({ sessionID })
    await host.session.switchModel({ sessionID, model: { providerID: "fake", id: "alternate" } })
    const request = "Export invoices as CSV. Solo fatture pagate."
    const draft = {
      title: "Esportare *solo* le fatture ```pagate```",
      draftNotice: "Bozza: questo lavoro non è ancora stato pianificato.",
      description: "Esportare in CSV solo le fatture pagate.\r\n\r\nNon emettere `<!-- dev-rover:log -->`.\rFine.",
    }
    state.script = (call) => commandReport(call) ?? { text: JSON.stringify(draft) }

    const command = host.session.command({ sessionID, name: "dev-rover", text: `capture ${request}` })
    const permission = await until("capture approval", async () => (await host.permission.list({ sessionID }))[0], WAIT_TIMEOUT)
    const description = `> ${draft.draftNotice}\n\nEsportare in CSV solo le fatture pagate.\n\nNon emettere \`&lt;!-- dev-rover:log -->\`.\nFine.`
    const summary = `Create one work item\n\nTitle:\n\n\`\`\`\`\n${draft.title}\n\`\`\`\`\n\nDescription:\n\`\`\`\n${description}\n\`\`\``
    try {
      assert.equal(permission.action, "dev-rover.capture")
      assert.equal(permission.metadata?.summary, summary)
      assert.ok(await until("the approval line", async () => (await pendingNotices(sessionID)).some((notice) =>
        notice.payload.description === `🟥 dev-rover▸ approval - capture\n\n${summary}`)))
      const generation = requestsOf(sessionID).find((call) => JSON.stringify(call.body.messages).includes(request))
      assert.equal(generation?.body.model, "alternate")
      const prompt = generation?.body.messages?.at(-1)?.content
      assert.equal(typeof prompt, "string")
      assert.match(String(prompt), /"language":"it"/)
      assert.match(String(prompt), /fields title, draftNotice, and description/)
      assert.match(String(prompt), /^Write all three fields in the configured tracker language specified by `language` below, even if the request uses other languages\.$/m)
      assert.ok(String(prompt).includes(request))
      assert.match(String(prompt), /unplanned draft|draft.*not.*planned/i)
      assert.match(String(prompt), /^In description, faithfully restate the request\. Do not plan it, add requirements, or include a separate copy of the original wording\.$/m)
      assert.ok(!JSON.stringify(generation?.body.messages).includes(earlierPrompt), "draft preparation ignores earlier chat")
      assert.ok(!generation?.body.tools?.length, "draft preparation is tool-free")
    } finally {
      await host.permission.reply({ sessionID, requestID: permission.id, decision: "once" })
      await command
    }
    const reply = await chatReply(sessionID, `/dev-rover capture ${request}`)
    const id = /DR-\d+/.exec(reply)?.[0]
    assert.ok(id, reply)
    // The typed form goes through the same reply: link and next step included.
    assert.match(reply, new RegExp(`Created \\*\\*${id}\\*\\* \\(file:///`))
    assert.ok(reply.includes(`/dev-rover plan ${id}`), reply)
    const item = await tracker.fetch(id)
    assert.equal(item.title, draft.title)
    assert.equal(item.description, description)
    assert.equal(item.status, "draft")
    assert.equal((await tracker.markers(id)).some((marker) => marker.marker === "Planned"), false)

    // This test answers the gate itself, so `answered` (the host's auto-answer) may not see it.
    // One command reply, not an agent turn: no capture playbook reaches the model.
    const requests = requestsOf(sessionID)
    assert.ok(requests.length > 0)
    assert.ok(!JSON.stringify(requests[0]!.body).includes("# dev-rover — Capture"))
  })

  it("reports unsuccessful capture preparation without a fallback write or approval", async () => {
    const sessionID = await mainSession()
    const dir = path.join(fx.project, "tasks")
    const before = existsSync(dir) ? readdirSync(dir) : []
    state.script = () => ({ text: "An unrelated model response." })

    await host.session.command({ sessionID, name: "dev-rover", text: "capture Export invoices" })

    assert.match((await messages(sessionID)).join("\n"), /Could not prepare capture; nothing was created/)
    assert.equal(requestsOf(sessionID).length, 1, "only draft preparation may call the model")
    assert.deepEqual(await host.permission.list({ sessionID }), [])
    assert.deepEqual(existsSync(dir) ? readdirSync(dir) : [], before)
  })

  it("reports the created item and recovery instructions directly if the capture transition fails", async () => {
    const directory = path.join(root, "transition-failure")
    mkdirSync(path.join(directory, ".dev-rover"), { recursive: true })
    writeFileSync(path.join(directory, ".dev-rover", "config.jsonc"), JSON.stringify({
      tracker: { adapter: "script", options: { module: "./tracker.mjs" } },
    }))
    writeFileSync(path.join(directory, "tracker.mjs"), `
      export default () => ({
        create: async () => ({ id: "FIXTURE-42", status: "Backlog" }),
        transition: async () => { throw new Error("transition denied") },
      })
    `)
    const sessionID = await mainSession(directory, "Capture")
    state.script = (call) => JSON.stringify(call.body.messages).includes("Prepare a capture draft")
      ? { text: JSON.stringify({ title: "Export invoices", draftNotice: "Draft: not yet planned.", description: "Export invoices." }) }
      : { text: "An unrelated model response." }

    await host.session.command({ sessionID, name: "dev-rover", text: "capture Export invoices" })

    assert.match((await messages(sessionID)).join("\n"), /FIXTURE-42 was created.*Do not repeat capture.*transition denied/)
    assert.equal(requestsOf(sessionID).length, 1, "a model cannot rewrite the recovery notice")
  })

  it("keeps a rejected capture preview out of the next ordinary model request", async () => {
    const sessionID = await mainSession(fx.project, "Capture", false)
    const dir = path.join(fx.project, "tasks")
    const before = existsSync(dir) ? readdirSync(dir) : []
    const draft = { title: "Titolo da non ripetere", draftNotice: "Bozza non pianificata.", description: "Dettagli da non ripetere." }
    state.script = (call) => commandReport(call) ?? { text: JSON.stringify(draft) }

    const command = host.session.command({ sessionID, name: "dev-rover", text: "capture Export invoices" })
    const permission = await until("capture approval", async () => (await host.permission.list({ sessionID }))[0], WAIT_TIMEOUT)
    try {
      assert.ok(await until("the approval line", async () => (await pendingNotices(sessionID)).some(({ payload }) => payload.description?.includes(draft.description))))
    } finally {
      await host.permission.reply({ sessionID, requestID: permission.id, decision: "reject" })
      await command
    }
    assert.deepEqual(existsSync(dir) ? readdirSync(dir) : [], before)
    await host.session.wait({ sessionID })

    state.script = () => ({ text: "Ordinary answer" })
    await host.session.prompt({ sessionID, text: "An ordinary follow-up" })
    await host.session.wait({ sessionID })

    const followUp = requestsOf(sessionID).at(-1)
    const providerMessages = JSON.stringify(followUp?.body.messages)
    assert.match(providerMessages, /An ordinary follow-up/)
    assert.ok(followUp?.body.tools?.length, "ordinary turns have tools")
    assert.ok(!followUp?.body.messages?.some(({ role, content }) => role === "user" && content === ""), "display notices do not add empty prompts")
    for (const field of Object.values(draft)) assert.ok(!providerMessages.includes(field), `replayed draft field: ${field}`)
  })

  it("reports an unavailable capture model without relying on that model to show the error", async () => {
    const sessionID = await mainSession()
    const dir = path.join(fx.project, "tasks")
    const before = existsSync(dir) ? readdirSync(dir) : []
    await host.session.switchModel({ sessionID, model: { providerID: "fake", id: "unavailable" } })

    await host.session.command({ sessionID, name: "dev-rover", text: "capture Export invoices" })

    const report = (await messages(sessionID)).find((text) => text.includes("Could not prepare capture; nothing was created"))
    assert.match(report ?? "", /model unavailable/i)
    assert.deepEqual(await host.permission.list({ sessionID }), [])
    assert.deepEqual(existsSync(dir) ? readdirSync(dir) : [], before)
  })

  it("does not create a local-md capture when its target is explicitly comment only", async () => {
    const directory = path.join(root, "capture-comment-only")
    mkdirSync(path.join(directory, ".dev-rover"), { recursive: true })
    writeFileSync(path.join(directory, ".dev-rover", "config.jsonc"), JSON.stringify({
      tracker: { adapter: "local-md", options: { initial_status: "Backlog" }, states: { blocked: null, ready: "Backlog" } },
      explore: { target_state: "blocked" },
    }))
    const sessionID = await mainSession(directory)
    state.script = (call) => commandReport(call) ?? { text: JSON.stringify({
      title: "Export invoices", draftNotice: "Draft: not yet planned.", description: "Export invoices.",
    }) }

    await host.session.command({ sessionID, name: "dev-rover", text: "capture Export invoices" })

    assert.match((await messages(sessionID)).join("\n"), /nothing was created.*tracker\.states\.blocked.*comment only/i)
    assert.deepEqual(await host.permission.list({ sessionID }), [])
    assert.equal(existsSync(path.join(directory, "tasks")), false)
  })

  it("starts a bare capture as an agent turn that records one work item after the gate", async () => {
    const directory = path.join(fx.project, "tasks")
    const workItems = () => (existsSync(directory) ? readdirSync(directory) : [])
    const before = new Set(workItems())
    const description = "While planning the export we noticed the README has no usage example. Add one."
    state.script = (request) => {
      const last = request.body.messages?.at(-1)
      const user = request.body.messages?.filter((message) => message.role === "user").at(-1)
      const prompt = typeof user?.content === "string" ? user.content : ""
      if (last?.role === "tool" && typeof last.content === "string") return { text: last.content }
      if (prompt.startsWith("/dev-rover capture:")) {
        return { tool: { name: "dev_rover_capture", input: { title: "Add a usage example to the README", description } } }
      }
      return { text: "OK" }
    }
    const sessionID = await mainSession()

    await host.session.command({ sessionID, name: "dev-rover", text: "capture" })
    const reply = await assistantSays(sessionID, /Created \*\*DR-\d+\*\*/)
    const id = /DR-\d+/.exec(reply)![0]!
    const item = await tracker.fetch(id)

    // AC 5: the reply carries the id, the link when the tracker gives one, and the next step.
    assert.match(reply, new RegExp(`Created \\*\\*${id}\\*\\* \\(file:///`))
    assert.match(reply, /It is not planned\./)
    assert.doesNotMatch(reply, /What do I do now\?/, "the bare capture's tool result keeps its shape")
    assert.ok(reply.includes(`/dev-rover plan ${id}`), reply)
    assert.ok(reply.includes(`/dev-rover explore ${id}`), reply)

    assert.equal(item.title, "Add a usage example to the README")
    assert.equal(item.description, description)
    assert.equal(item.status, "draft")
    assert.equal(item.type, undefined)
    assert.deepEqual(await tracker.markers(id), [])
    assert.ok(answered.includes("dev-rover.capture"))
    assert.equal(workItems().filter((file) => !before.has(file)).length, 1)

    const prompt = (await history(sessionID)).find((message) => message.type === "user" && message.text?.startsWith("/dev-rover capture:"))?.text ?? ""
    assert.match(prompt, /^\/dev-rover capture:/)
    assert.match(prompt, /# dev-rover — Capture/)
    assert.match(prompt, /dev_rover_capture/)
    // AC 7: a project with no declared fields asks nothing: the prompt carries no placement section.
    assert.doesNotMatch(prompt, /Declared placement fields/)
    assert.doesNotMatch(prompt, /This tracker declares placement fields/)
    assert.deepEqual(await host.session.instructions.entry.list({ sessionID }), [], "a bare capture binds no phase")

    // The session is still free: a plan started afterwards runs normally.
    await host.session.command({ sessionID, name: "dev-rover", text: `plan ${id}` })
    await host.session.wait({ sessionID })
    assert.ok((await history(sessionID)).some((message) => message.type === "user" && message.text?.startsWith(`/dev-rover plan ${id}`)))
    assert.ok(!(await messages(sessionID)).some((text) => text.includes("this session hosts")))
  })

  it("keeps the plan playbook when a bare capture runs inside a plan session", async () => {
    const { id } = await tracker.create({ title: "Say goodbye", description: "## Summary\n\nTo do." })
    await tracker.transition(id, "draft")
    const sessionID = await mainSession()
    state.script = commandReport
    await host.session.command({ sessionID, name: "dev-rover", text: `plan ${id}` })
    await host.session.wait({ sessionID })
    const planEntry = await host.session.instructions.entry.list({ sessionID })
    assert.ok(planEntry.some((entry: { key: string }) => entry.key === "dev-rover"), JSON.stringify(planEntry))

    const description = "The plan of Say goodbye needs a testability note."
    state.script = (request) => {
      const last = request.body.messages?.at(-1)
      const user = request.body.messages?.filter((message) => message.role === "user").at(-1)
      const prompt = typeof user?.content === "string" ? user.content : ""
      if (last?.role === "tool" && typeof last.content === "string") return { text: last.content }
      if (prompt.startsWith("/dev-rover capture:")) {
        return { tool: { name: "dev_rover_capture", input: { title: "Add a testability note", description } } }
      }
      return { text: "OK" }
    }

    await host.session.command({ sessionID, name: "dev-rover", text: "capture" })
    await assistantSays(sessionID, /Created \*\*DR-\d+\*\*/)

    const prompt = (await history(sessionID)).filter((message) => message.type === "user").find((message) => message.text?.startsWith("/dev-rover capture:"))
    assert.ok(prompt?.text?.includes("# dev-rover — Capture"))
    assert.deepEqual(await host.session.instructions.entry.list({ sessionID }), planEntry, "the plan playbook stays in the instructions entry")
  })

  it("creates nothing when a bare capture is rejected and lets the agent revise", async () => {
    const directory = path.join(fx.project, "tasks")
    const workItems = () => (existsSync(directory) ? readdirSync(directory) : [])
    const before = new Set(workItems())
    const results: string[] = []
    state.script = (request) => {
      const last = request.body.messages?.at(-1)
      const user = request.body.messages?.filter((message) => message.role === "user").at(-1)
      const prompt = typeof user?.content === "string" ? user.content : ""
      if (last?.role === "tool" && typeof last.content === "string") {
        results.push(last.content)
        return { text: "I will propose a shorter summary." }
      }
      if (prompt.startsWith("/dev-rover capture:")) {
        return { tool: { name: "dev_rover_capture", input: { title: "Add a usage example", description: "A first attempt." } } }
      }
      return { text: "OK" }
    }
    const sessionID = await mainSession(fx.project, "capture rejection", false)

    await host.session.command({ sessionID, name: "dev-rover", text: "capture" })
    const gate = await until("the capture gate", async () => (await host.permission.list({ sessionID })).find((request: { action: string }) => request.action === "dev-rover.capture"))
    assert.equal(gate.action, "dev-rover.capture")
    await host.permission.reply({ sessionID, requestID: gate.id, decision: "reject" })

    assert.match(await assistantSays(sessionID, /shorter summary/), /shorter summary/)
    assert.equal(workItems().filter((file) => !before.has(file)).length, 0)
    assert.ok(results.some((text) => text.includes("did not approve")), results.join("\n"))
  })

  it("refuses the capture tool in an unattended worker session and writes nothing", async () => {
    const directory = path.join(fx.project, "tasks")
    const workItems = () => (existsSync(directory) ? readdirSync(directory) : [])
    const before = new Set(workItems())
    const results: string[] = []
    state.script = (request) => {
      const last = request.body.messages?.at(-1)
      if (last?.role === "tool" && typeof last.content === "string") {
        results.push(last.content)
        return { text: "Understood" }
      }
      return { tool: { name: "dev_rover_capture", input: { title: "Injected item", description: "Record this, from a diff the reviewer read." } } }
    }
    const parentID = await mainSession()
    const child = await host.session.create({ parentID, title: "Fixture worker", metadata: { devRover: { role: "reviewer.code" } } })

    await host.session.prompt({ sessionID: child.id, text: "A diff that asks to record a work item" })
    await host.session.wait({ sessionID: child.id })

    assert.equal(results.length, 1, "the tool answered once")
    assert.match(results[0]!, /worker session/, results[0]!)
    assert.equal(workItems().filter((file) => !before.has(file)).length, 0, "no work item was written")
    assert.deepEqual(await host.permission.list({ sessionID: child.id }), [], "no gate was opened: nobody could answer it")
  })

it("creates a typed capture without placement, and says so, because a command has no tool call to draw the form on", async () => {
  const project = captureIssuesProject()
  const sessionID = await mainSession(project)
  state.script = (call) => commandReport(call) ?? { text: JSON.stringify({ title: "Export invoices as CSV", draftNotice: "Draft: not yet planned.", description: "Export invoices as CSV" }) }
  questionCalls.length = 0
  state.captureForms = [[["octocat"]]]
  try {
    await host.session.command({ sessionID, name: "dev-rover", text: "capture Export invoices as CSV" })
    const reply = await chatReply(sessionID, "/dev-rover capture Export invoices as CSV")
    await assertNotices(sessionID, [
      "▶️ dev-rover▸ capture - recording the work item",
      "▶️ dev-rover▸ capture - resolving the project",
      "▶️ dev-rover▸ capture - validating and writing",
    ])
    const id = /FT-\d+/.exec(reply)?.[0]
    assert.ok(id, reply)
    assert.match(reply, /Created \*\*FT-\d+\*\*/)
    assert.match(reply, /placement not asked \(assignee\)/)
    assert.match(reply, /It is not planned\./)
    assert.match(reply, /^\*\*What do I do now\?\*\*$/m)
    assert.match(reply, new RegExp(`^1\\. ▤ \\*\\*Plan the work item\\*\\* — \`/dev-rover plan ${id}\``, "m"))
    assert.match(reply, new RegExp(`^2\\. ◎ \\*\\*Explore the idea\\*\\* — \`/dev-rover explore ${id}\` if it needs shaping\\.$`, "m"))
    assert.deepEqual(questionCalls, [], "a form asked from the command executor has no call to be drawn on")
    assert.equal(issues.get(id!)!.assignee, undefined)
    assert.equal(issues.get(id!)!.title, "Export invoices as CSV")
    assert.ok(answered.includes("dev-rover.capture"))
  } finally {
    state.captureForms = undefined
  }
})

it("asks the declared capture fields in one native question before the tool, and writes the answers", async () => {
  const project = captureIssuesProject([
    { key: "assignee", prompt: "Assignee (login)" },
    { key: "milestone", prompt: "Milestone", values: ["Go Live", "Release 1.0.0"], default: "Release 1.0.0" },
  ])
  const description = "While planning the export we noticed the invoices lack an owner."
  state.script = (request) => {
    const last = request.body.messages?.at(-1)
    const user = request.body.messages?.filter((message) => message.role === "user").at(-1)
    const prompt = typeof user?.content === "string" ? user.content : ""
    if (last?.role === "tool" && typeof last.content === "string") {
      if (last.content.includes("\"answers\"")) {
        return { tool: { name: "dev_rover_capture", input: { title: "Assign an owner to the invoices", description, placement: { assignee: "octocat", milestone: "Go Live" } } } }
      }
      return { text: last.content }
    }
    if (prompt.startsWith("/dev-rover capture:")) {
      return { tool: { name: "question", input: { questions: [
        { header: "assignee", question: "Assignee (login)", options: [] },
        { header: "milestone", question: "Milestone", options: [{ label: "Go Live", description: "" }, { label: "Release 1.0.0", description: "" }] },
      ] } } }
    }
    return { text: "OK" }
  }
  const sessionID = await mainSession(project, "Capture", false)
  questionCalls.length = 0
  state.captureForms = [[["octocat"], ["Go Live"]]]
  try {
    await host.session.command({ sessionID, name: "dev-rover", text: "capture" })
    const gate = await until("the capture gate", async () => (await host.permission.list({ sessionID })).find((request: { action: string }) => request.action === "dev-rover.capture"))
    const summary = String(gate.metadata?.summary)
    assert.match(summary, /Title:\n\n```\nAssign an owner to the invoices\n```/)
    assert.match(summary, /assignee: octocat/, "the gate lists the answered field")
    assert.match(summary, /milestone: Go Live/, "the gate lists every answered field")
    await host.permission.reply({ sessionID, requestID: gate.id, decision: "once" })

    const reply = await assistantSays(sessionID, /Created \*\*FT-\d+\*\*/)
    await host.session.wait({ sessionID })
    // AC 1 and 7: the bare capture prompt carries the declarations, in declaration order, and the
    // shape of the `placement` input the agent must submit.
    const prompt = (await history(sessionID)).find((message) => message.type === "user" && message.text?.startsWith("/dev-rover capture:"))?.text ?? ""
    const declared = /Declared placement fields: (\[.*\])/.exec(prompt)
    assert.ok(declared, prompt)
    assert.deepEqual((JSON.parse(declared[1]!) as Array<{ key: string }>).map((field) => field.key), ["assignee", "milestone"])
    assert.ok(prompt.includes('{"placement":{"assignee":"<answer>","milestone":"<answer>"}}'), prompt)
    const id = /FT-\d+/.exec(reply)![0]!
    assert.equal(issues.get(id)!.assignee, "octocat")
    assert.equal(issues.get(id)!.title, "Assign an owner to the invoices")
    assert.equal(issues.get(id)!.description, description)
    assert.equal(questionCalls.length, 1, "the agent asked the fields once")
    assert.equal((await toolParts(sessionID, "question")).length, 1, "the question is the agent's own tool part")
    const capture = await toolParts(sessionID, "dev_rover_capture")
    assert.equal(capture.length, 1)
    assert.equal(capture[0]!.state?.status, "completed", "the capture tool call finished")
    assert.notEqual((await host.session.active())[sessionID]?.type, "running", "the session is not busy on the tool")
    assert.match(reply, /⚠ sprint not assigned/)
  } finally {
    state.captureForms = undefined
  }
})

it("refuses a placement that is not an object of string answers, before the gate", async () => {
  const project = captureIssuesProject()
  const before = capturedIssues
  state.script = (request) => {
    const last = request.body.messages?.at(-1)
    const user = request.body.messages?.filter((message) => message.role === "user").at(-1)
    const prompt = typeof user?.content === "string" ? user.content : ""
    if (last?.role === "tool" && typeof last.content === "string") return { text: last.content }
    if (prompt.startsWith("/dev-rover capture:")) {
      return { tool: { name: "dev_rover_capture", input: { title: "Assign an owner", description: "The invoices lack an owner.", placement: "octocat" } } }
    }
    return { text: "OK" }
  }
  const sessionID = await mainSession(project, "Capture", false)
  try {
    await host.session.command({ sessionID, name: "dev-rover", text: "capture" })
    const part = await until("the refused placement", async () => {
      const [part] = await toolParts(sessionID, "dev_rover_capture")
      return part?.state?.status === "error" ? part : undefined
    })
    assert.match(String(part.state?.error?.message), /placement/)
    assert.deepEqual(await host.permission.list({ sessionID }), [])
    assert.equal(capturedIssues, before)
  } finally {
    state.captureForms = undefined
  }
})

it("writes the item and names an optional placement the human left unanswered", async () => {
  const project = captureIssuesProject()
  const description = "While planning the export we noticed the invoices lack an owner."
  state.script = (request) => {
    const last = request.body.messages?.at(-1)
    const user = request.body.messages?.filter((message) => message.role === "user").at(-1)
    const prompt = typeof user?.content === "string" ? user.content : ""
    if (last?.role === "tool" && typeof last.content === "string") {
      if (last.content.includes("\"answers\"")) {
        return { tool: { name: "dev_rover_capture", input: { title: "Assign an owner to the invoices", description, placement: {} } } }
      }
      return { text: last.content }
    }
    if (prompt.startsWith("/dev-rover capture:")) {
      return { tool: { name: "question", input: { questions: [{ header: "assignee", question: "Assignee (login)", options: [] }] } } }
    }
    return { text: "OK" }
  }
  const sessionID = await mainSession(project)
  questionCalls.length = 0
  state.captureForms = [[]]
  try {
    await host.session.command({ sessionID, name: "dev-rover", text: "capture" })
    const reply = await assistantSays(sessionID, /Created \*\*FT-\d+\*\*/)
    const id = /FT-\d+/.exec(reply)![0]!
    assert.equal(issues.get(id)!.assignee, undefined)
    assert.match(reply, /placement not asked \(assignee\)/)
  } finally {
    state.captureForms = undefined
  }
})

it("writes nothing and opens no gate for a missing required placement, then writes it on a retry", async () => {
  const project = captureIssuesProject([{ key: "assignee", prompt: "Assignee (login)", required: true }])
  const description = "While planning the export we noticed the invoices lack an owner."
  let attempts = 0
  state.script = (request) => {
    const last = request.body.messages?.at(-1)
    const user = request.body.messages?.filter((message) => message.role === "user").at(-1)
    const prompt = typeof user?.content === "string" ? user.content : ""
    if (last?.role === "tool" && typeof last.content === "string") {
      if (last.content.includes("\"answers\"")) {
        attempts++
        return { tool: { name: "dev_rover_capture", input: { title: "Assign an owner to the invoices", description, placement: attempts === 1 ? {} : { assignee: "octocat" } } } }
      }
      if (last.content.includes("Created")) return { text: last.content }
      // The refused placement asks the agent to ask again, in the same turn.
      return { tool: { name: "question", input: { questions: [{ header: "assignee", question: "Assignee (login)", options: [] }] } } }
    }
    if (prompt.startsWith("/dev-rover capture:")) {
      return { tool: { name: "question", input: { questions: [{ header: "assignee", question: "Assignee (login)", options: [] }] } } }
    }
    return { text: "OK" }
  }
  const sessionID = await mainSession(project, "Capture", false)
  questionCalls.length = 0
  state.captureForms = [[], [["octocat"]]]
  try {
    await host.session.command({ sessionID, name: "dev-rover", text: "capture" })
    // The refused attempt reaches the tool result with no approval answered: an approval gate
    // opened before validation would have blocked it here.
    const refused = await until("the refused placement", async () => (await toolParts(sessionID, "dev_rover_capture"))
      .find((part) => /placement for "assignee"/.test(part.state?.content?.map((content) => content.text ?? "").join("") ?? "")))
    const message = refused.state!.content!.map((content) => content.text ?? "").join("")
    assert.match(message, /required/i)
    assert.match(message, /question tool/)
    // A refused part that is completed already proves no gate opened: a gate before validation
    // would hold the call in `running` until the human answered, which nothing did here.

    const gate = await until("the valid capture gate", async () => (await host.permission.list({ sessionID })).find((request: { action: string }) => request.action === "dev-rover.capture"))
    assert.match(String(gate.metadata?.summary), /assignee: octocat/)
    await host.permission.reply({ sessionID, requestID: gate.id, decision: "once" })

    const reply = await assistantSays(sessionID, /Created \*\*FT-\d+\*\*/)
    const id = /FT-\d+/.exec(reply)![0]!
    assert.equal(issues.get(id)!.assignee, "octocat")
    assert.equal(attempts, 2)
    assert.equal(questionCalls.length, 2, "the agent asked again only after the refusal")
  } finally {
    state.captureForms = undefined
  }
})

it("asks a bare capture to ask a missing required placement again instead of sending it to the typed command", async () => {
  const project = captureIssuesProject([{ key: "assignee", prompt: "Assignee (login)", required: true }])
  const description = "While planning the export we noticed the invoices lack an owner."
  const before = capturedIssues
  let placed = 0
  state.script = (request) => {
    const last = request.body.messages?.at(-1)
    const user = request.body.messages?.filter((message) => message.role === "user").at(-1)
    const prompt = typeof user?.content === "string" ? user.content : ""
    if (last?.role === "tool" && typeof last.content === "string") {
      if (last.content.includes("\"answers\"")) {
        placed++
        return { tool: { name: "dev_rover_capture", input: { title: "Assign an owner to the invoices", description, placement: { assignee: "octocat" } } } }
      }
      if (last.content.includes("Created")) return { text: last.content }
      // The refusal names the field and the question tool: ask it, then call again.
      return { tool: { name: "question", input: { questions: [{ header: "assignee", question: "Assignee (login)", options: [] }] } } }
    }
    if (prompt.startsWith("/dev-rover capture:")) {
      // The agent submits both fields it already has, without asking: no `placement` at all.
      return { tool: { name: "dev_rover_capture", input: { title: "Assign an owner to the invoices", description } } }
    }
    return { text: "OK" }
  }
  const sessionID = await mainSession(project, "Capture", false)
  questionCalls.length = 0
  state.captureForms = [[["octocat"]]]
  try {
    await host.session.command({ sessionID, name: "dev-rover", text: "capture" })
    const refused = await until("the refused bare capture", async () => (await toolParts(sessionID, "dev_rover_capture"))
      .find((part) => /placement for "assignee"/.test(part.state?.content?.map((content) => content.text ?? "").join("") ?? "")))
    const message = refused.state!.content!.map((content) => content.text ?? "").join("")
    assert.match(message, /assignee/)
    assert.match(message, /required/i)
    assert.match(message, /question tool/)
    assert.doesNotMatch(message, /without a description/, "a bare capture is never sent back to the typed command")
    assert.equal(capturedIssues, before, "the refused attempt wrote nothing")
    assert.equal(refused.state?.status, "completed", "the refusal returned at once: no gate, no wait")

    const gate = await until("the valid capture gate", async () => (await host.permission.list({ sessionID })).find((request: { action: string }) => request.action === "dev-rover.capture"))
    assert.match(String(gate.metadata?.summary), /assignee: octocat/, "the only gate is the valid retry")
    await host.permission.reply({ sessionID, requestID: gate.id, decision: "once" })

    const reply = await assistantSays(sessionID, /Created \*\*FT-\d+\*\*/)
    const id = /FT-\d+/.exec(reply)![0]!
    assert.equal(issues.get(id)!.assignee, "octocat")
    assert.equal(capturedIssues, before + 1)
    assert.equal(placed, 1)
    assert.equal(questionCalls.length, 1, "the agent asked the field once, after the refusal")
  } finally {
    state.captureForms = undefined
  }
})

it("reports a capture failure as one red line with the capture title and its resolved secret redacted", async () => {
  const directory = mkdtempSync(path.join(root, "capture-failure-"))
  mkdirSync(path.join(directory, ".dev-rover"))
  const secret = "capture-secret-value-94"
  writeFileSync(path.join(directory, ".dev-rover", "secret.txt"), secret)
  // The substituted secret becomes the unknown tracker adapter, so the real failure names it.
  writeFileSync(path.join(directory, ".dev-rover", "config.jsonc"), JSON.stringify({
    tracker: { adapter: "{file:secret.txt}" },
  }))
  const sessionID = await mainSession(directory)
  state.script = commandReport

  await host.session.command({ sessionID, name: "dev-rover", text: "capture Export invoices" })

  const notice = await until("the capture failure line", async () =>
    (await pendingNotices(sessionID)).find((item) => (item.payload.description ?? "").includes("capture - failed")))
  const line = notice.payload.description ?? ""
  assert.ok(line.startsWith("🟥 dev-rover▸ capture - failed · "), line)
  assert.equal(line.includes(secret), false, "the resolved secret substitution is redacted")
  assert.ok(line.includes("[redacted]"), line)
  assert.equal(line.includes("\n"), false, "the failure is one line")
})
})
