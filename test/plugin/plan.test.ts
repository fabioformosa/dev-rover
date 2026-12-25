import assert from "node:assert/strict"
import { existsSync, mkdtempSync, readFileSync } from "node:fs"
import path from "node:path"
import { describe, it } from "node:test"
import { packageRoot, parseChangelog } from "../../src/plugin/bot.ts"
import {
  type PermissionRequest,
  WAIT_TIMEOUT,
  answered,
  assertNotices,
  assistantSays,
  chatReply,
  commandReport,
  containerOf,
  fx,
  history,
  host,
  launch,
  launched,
  mainSession,
  messages,
  planned,
  reportSays,
  requestsOf,
  root,
  state,
  tracker,
  until,
} from "../support/plugin-host.ts"

describe("plugin in OpenCode — plan, bot and container outcomes", { timeout: 1_500_000 }, () => {
  it("stops a container when a work item blocks, lists what is left and offers the resume", async () => {
    const { epic, ids } = await containerOf("Blocked greetings", ["Say hi", "Say bye"])
    const sessionID = await mainSession()
    state.script = (request) => commandReport(request) ?? {
      text: JSON.stringify({ status: "BLOCKED", summary: "The greeting needs an owner.", blocker: "the greeting needs an owner" }),
    }

    await launch(sessionID, `run ${epic} --parallel-work-items=1`)

    const card = await reportSays(sessionID, new RegExp(`🟥 dev-rover▸ STOPPED - ${epic}`))
    assert.match(card, new RegExp(`^🟥 dev-rover▸ STOPPED - ${epic} · Blocked greetings$`, "m"))
    assert.match(card, new RegExp(`- ${ids[0]}: dev is blocked: the greeting needs an owner`))
    assert.match(card, new RegExp(`- ${ids[1]}: not started after a stop`))
    assert.match(card, /^\*\*What do I do now\?\*\*$/m)
    assert.match(card, new RegExp(`^1\\. ↻︎ \\*\\*Resume the container\\*\\* — once the stops are sorted out, \`/dev-rover resume ${epic}\` goes on with what is left\\.$`, "m"))
    launched.delete(sessionID)
  })
  it("offers the run again when a container launch is refused at the approval", async () => {
    const { epic } = await containerOf("Unconfirmed greetings", ["Say hi"])
    const sessionID = await mainSession(fx.project, "main", false)
    state.script = commandReport

    await launch(sessionID, `run ${epic}`)
    const approval = await until("the container launch approval", async () => (await host.permission.list({ sessionID }))
      .find((request: PermissionRequest) => request.action === "dev-rover.run"), WAIT_TIMEOUT)
    assert.deepEqual(approval.resources, [epic])
    await host.permission.reply({ sessionID, requestID: approval.id, decision: "reject" })

    const card = await reportSays(sessionID, new RegExp(`⏸️ dev-rover▸ NOT STARTED - ${epic}`))
    assert.match(card, new RegExp(`^⏸️ dev-rover▸ NOT STARTED - ${epic}$`, "m"))
    assert.match(card, /launch was not confirmed/)
    assert.match(card, /^\*\*What do I do now\?\*\*$/m)
    assert.match(card, new RegExp(`^1\\. ▸ \\*\\*Run it again\\*\\* — \`/dev-rover run ${epic}\` again, after you confirm the launch$`, "m"))
  })
  it("offers the run when a container is stopped at the approval", async () => {
    const { epic } = await containerOf("Stopped launch greetings", ["Say hi"])
    const sessionID = await mainSession(fx.project, "main", false)
    state.script = commandReport

    await launch(sessionID, `run ${epic}`)
    const approval = await until("the container launch approval", async () => (await host.permission.list({ sessionID }))
      .find((request: PermissionRequest) => request.action === "dev-rover.run"), WAIT_TIMEOUT)
    await host.session.command({ sessionID, name: "dev-rover", text: `stop ${epic}` })
    await host.permission.reply({ sessionID, requestID: approval.id, decision: "reject" }).catch(() => {})

    const card = await reportSays(sessionID, new RegExp(`⏸️ dev-rover▸ PAUSED - ${epic}`))
    assert.match(card, new RegExp(`^⏸️ dev-rover▸ PAUSED - ${epic}$`, "m"))
    assert.match(card, /You stopped the launch: nothing changed\./)
    assert.match(card, /^\*\*What do I do now\?\*\*$/m)
    assert.match(card, new RegExp(`^1\\. ▸ \\*\\*Run it when you are ready\\*\\* — \`/dev-rover run ${epic}\`$`, "m"))
    launched.delete(sessionID)
  })
  it("offers the run when a single work item is stopped at the launch approval", async () => {
    const id = await planned("Stop before the launch")
    const sessionID = await mainSession(fx.project, "main", false)
    state.script = commandReport

    await launch(sessionID, `run ${id}`)
    const approval = await until("the run launch approval", async () => (await host.permission.list({ sessionID }))
      .find((request: PermissionRequest) => request.action === "dev-rover.run"), WAIT_TIMEOUT)
    await host.session.command({ sessionID, name: "dev-rover", text: `stop ${id}` })
    await host.permission.reply({ sessionID, requestID: approval.id, decision: "reject" }).catch(() => {})

    const card = await reportSays(sessionID, new RegExp(`⏸️ dev-rover▸ PAUSED - ${id}`))
    assert.match(card, new RegExp(`^⏸️ dev-rover▸ PAUSED - ${id}$`, "m"))
    assert.match(card, /^\*\*What do I do now\?\*\*$/m)
    assert.match(card, new RegExp(`^1\\. ▸ \\*\\*Run it when you are ready\\*\\* — \`/dev-rover run ${id}\`$`, "m"))
    launched.delete(sessionID)
  })
  it("plans a work item: the model delivers with the plan tool, the engine writes after the gate", async () => {
    const { id } = await tracker.create({ title: "Say goodbye", description: "## Summary\n\nTo do." })
    await tracker.transition(id, "draft")
    const sections = {
      Summary: "Say goodbye when the program ends.",
      Context: "The program greets at start.",
      "Acceptance criteria": "- the program says goodbye",
      Tasks: "- [ ] add the goodbye",
      Testability: "**Preconditions**: none.\n\n**Steps**\n1. run it\n\n**Cleanup**: nothing.",
    }
    state.script = (request) => {
      const last = request.body.messages?.at(-1)
      if (last?.role === "tool") return { text: "Planned." }
      if (request.body.tools?.some((t) => t.function?.name === "dev_rover_plan")) return { tool: { name: "dev_rover_plan", input: { title: "Say goodbye", repos: ["."], sections } } }
      return { text: "OK" }
    }
    const sessionID = await mainSession()

    await host.session.command({ sessionID, name: "dev-rover", text: `plan ${id}` })

    await until("the plan to be written", async () => ((await tracker.markers(id)).some((m) => m.marker === "Planned") ? true : undefined))
    await host.session.wait({ sessionID })
    const user = (await history(sessionID)).find((message) => message.type === "user")
    assert.match(user?.text ?? "", /^\/dev-rover plan /)
    assert.equal(await chatReply(sessionID, user!.text!), "Planned.")
    await assertNotices(sessionID, [
      "▶️ dev-rover▸ plan - starting the plan",
      "▶️ dev-rover▸ plan - resolving the project",
      "▶️ dev-rover▸ plan - reading the work item",
      "▶️ dev-rover▸ plan - starting the plan turn",
    ])
    const task = await tracker.fetch(id)
    assert.equal(task.status, "ready")
    assert.deepEqual(task.acceptanceCriteria, ["the program says goodbye"])
    assert.ok(answered.includes("dev-rover.plan"))
  })
  it("starts a bot conversation from the installed package without project configuration, then admits nothing new", async () => {
    const directory = mkdtempSync(path.join(root, "bot-"))
    const sessionID = await mainSession(directory)
    state.script = commandReport
    // The greeting mirrors whatever this checkout ships: a release with its changelog section, or a
    // -dev target whose version has none yet. Pinning a version here would fail at the next release.
    const installed = JSON.parse(readFileSync(path.join(packageRoot(), "package.json"), "utf8")) as { version: string }
    const shipped = parseChangelog(readFileSync(path.join(packageRoot(), "CHANGELOG.md"), "utf8"))
    const section = shipped.find((candidate) => candidate.version === installed.version)
    const entryText = async () => {
      const entries = await host.session.instructions.entry.list({ sessionID }) as ReadonlyArray<{ key: string; value?: string }>
      const entry = entries.find((candidate) => candidate.key === "dev-rover")
      assert.ok(entry, JSON.stringify(entries))
      return entry.value ?? ""
    }

    await host.session.command({ sessionID, name: "dev-rover", text: "bot" })
    await host.session.wait({ sessionID })

    await assertNotices(sessionID, [
      "▶️ dev-rover▸ bot - reading the installed package",
      "▶️ dev-rover▸ bot - starting the greeting turn",
    ])
    const first = await entryText()
    assert.match(first, /dev_rover_docs/)
    assert.match(first, /CHANGELOG\.md/)
    if (section) {
      assert.ok(first.includes(`Installed version: **${installed.version}**`), "the greeting names the installed version")
      assert.ok(first.includes(section.body), "the installed version's shipped section is announced")
    } else {
      assert.match(first, /What is new is unavailable/, "a build without a section says so instead of inventing one")
      assert.ok(first.includes(installed.version), first)
    }
    assert.ok((await history(sessionID)).some((message) => message.type === "user" && message.text?.startsWith("/dev-rover bot")))
    assert.equal(existsSync(path.join(directory, ".dev-rover")), false, "bot needs no project configuration")

    await host.session.command({ sessionID, name: "dev-rover", text: "bot" })
    await host.session.wait({ sessionID })

    const second = await entryText()
    if (section) assert.ok(second.includes(`Nothing changed since **${installed.version}**`), second)
    else {
      assert.match(second, /What is new is unavailable/, "still no section to announce")
      assert.ok(second.includes(installed.version), second)
    }
  })
  it("refuses bot in a phase session and refuses every phase in a bot session without an approval", async () => {
    const { id } = await tracker.create({ title: "Bot refusal", description: "## Summary\n\nTo do." })
    await tracker.transition(id, "draft")
    state.script = commandReport

    const phase = await mainSession()
    await host.session.command({ sessionID: phase, name: "dev-rover", text: `plan ${id}` })
    await host.session.wait({ sessionID: phase })
    await host.session.command({ sessionID: phase, name: "dev-rover", text: "bot" })
    const refused = await assistantSays(phase, /this session hosts a plan: start the bot in a new session/)
    assert.match(refused, /start the bot in a new session/, "a phase session refuses bot")

    const bot = await mainSession(fx.project, "bot", false)
    await host.session.command({ sessionID: bot, name: "dev-rover", text: "bot" })
    await host.session.wait({ sessionID: bot })

    for (const [text, phaseName] of [["plan DR-404", "plan"], ["explore DR-404", "explore"], ["run DR-404", "run"], ["resume DR-404", "run"]] as const) {
      await host.session.command({ sessionID: bot, name: "dev-rover", text })
      const refusal = await assistantSays(bot, new RegExp(`this session hosts a bot: start the ${phaseName} in a new session`))
      assert.match(refusal, /Each phase gets its own session|start the/, text)
    }

    assert.deepEqual(await host.permission.list({ sessionID: bot }), [], "no approval is asked in a bot session")
    assert.ok(!(await messages(bot)).some((text) => /launch confirmation|DID NOT START/.test(text)), "the run request never reaches the tool")
  })
  it("offers dev_rover_docs in a bot session and answers from the shipped files, refusing a name it does not ship", async () => {
    const directory = mkdtempSync(path.join(root, "bot-docs-"))
    const sessionID = await mainSession(directory)
    // Read the shipped changelog from its own file: the tool must return exactly what this package carries,
    // whichever version that is. Its oldest section is already released, so it stays in the file.
    const shipped = readFileSync(path.join(packageRoot(), "CHANGELOG.md"), "utf8")
    const oldest = parseChangelog(shipped).at(-1)!
    let offered: string[] = []
    state.script = (request) => {
      const reply = commandReport(request)
      if (reply) return reply
      offered = (request.body.tools ?? []).map((tool) => tool.function?.name ?? "")
      if (!offered.includes("dev_rover_docs")) return { text: "No documents tool." }
      const results = (request.body.messages ?? []).filter((message) => message.role === "tool")
      if (results.length === 0) return { tool: { name: "dev_rover_docs", input: { name: "CHANGELOG.md" } } }
      if (results.length === 1) return { tool: { name: "dev_rover_docs", input: { name: "docs/deploy.md" } } }
      return { text: "Answered from the shipped documents." }
    }

    await host.session.command({ sessionID, name: "dev-rover", text: "bot" })
    await host.session.wait({ sessionID })

    assert.ok(offered.includes("dev_rover_docs"), "a bot turn offers the documents tool")
    const results = (requestsOf(sessionID).at(-1)?.body.messages ?? [])
      .filter((message) => message.role === "tool").map((message) => String(message.content))
    assert.equal(results.length, 2)
    assert.ok(results[0]!.includes(`## [${oldest.version}]`), "the shipped changelog came back")
    assert.ok(results[0]!.includes(oldest.body), "with the section text intact")
    // The tool's input schema lists the shipped names: a name it does not ship comes back as an error
    // naming the tool and the documents it does have, never as another file.
    assert.match(results[1]!, /dev_rover_docs/)
    assert.match(results[1]!, /README\.md[\s\S]*CHANGELOG\.md[\s\S]*docs\/integration-presets\.md/)
    assert.match(results[1]!, /docs\/deploy\.md/, "the refusal names the requested document")
    assert.doesNotMatch(results[1]!, /## \[/, "an unshipped name returns no document")
  })
})
