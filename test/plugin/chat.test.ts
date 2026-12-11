import assert from "node:assert/strict"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs"
import path from "node:path"
import { after, describe, it } from "node:test"
import { BACKGROUND_NOTICE_KEY } from "../../src/plugin/prompts.ts"
import {
  WORK_ITEM,
  assertNotices,
  assistantSays,
  chatReply,
  commandReport,
  fx,
  history,
  host,
  launch,
  llm,
  mainSession,
  pendingNotices,
  permissionPoller,
  requestsOf,
  root,
  state,
  tracker,
  until,
} from "../support/plugin-host.ts"

/**
 * Runs after the host's own `after` (node runs top-level after hooks in registration order), so the
 * one loop has been asked to stop by the time this asserts it did.
 */
after(() => {
  assert.equal(permissionPoller.started, 1, "the file's before hook starts exactly one permission poller")
  assert.equal(permissionPoller.stopped, true, "the file's after hook stops the permission poller")
})

describe("plugin in OpenCode — chat", { timeout: 600_000 }, () => {
  it("serves every auto-approved session from the one permission poller of the process", async () => {
    const first = await mainSession()
    const second = await mainSession()
    assert.notEqual(first, second)

    const ticks = permissionPoller.ticks
    await until("the permission poller to tick twice", () => permissionPoller.ticks >= ticks + 2, 30_000)

    // A loop started per mainSession() would have made this 3: two sessions plus the one in `before`.
    assert.equal(permissionPoller.started, 1, "mainSession registers its session, it starts no loop")
  })

  it("keeps a repeated wake after a native worker report tool-free until the next user prompt", async () => {
    const parentID = await mainSession()
    state.script = () => ({ text: "Report received" })
    const child = await host.session.create({ parentID, title: "Fixture worker", metadata: { devRover: { role: "dev" } } })
    await host.session.prompt({ sessionID: child.id, text: "Report on the fixture" })
    await assistantSays(parentID, /Report received/)
    await host.session.wait({ sessionID: parentID })
    assert.equal(requestsOf(parentID)[0]?.body.tools?.length ?? 0, 0)

    // A wake can arrive after the preceding turn already consumed the child report.
    await host.session.synthetic({
      sessionID: parentID, text: "Progress notice", resume: true, metadata: { [BACKGROUND_NOTICE_KEY]: true },
    })
    await host.session.wait({ sessionID: parentID })
    assert.equal(requestsOf(parentID).length, 2)
    assert.equal(requestsOf(parentID)[1]?.body.tools?.length ?? 0, 0)

    await host.session.prompt({ sessionID: parentID, text: "Please help with something else" })
    await host.session.wait({ sessionID: parentID })
    assert.ok(requestsOf(parentID).at(-1)?.body.tools?.length)
  })

  it("omits tools instead of sending an empty array on a wake after a tool turn", async () => {
    const parentID = await mainSession()
    let answered = false
    state.script = (request) => {
      if (answered || request.body.messages?.at(-1)?.role === "tool") return { text: "Tool turn over" }
      answered = true
      return { tool: { name: "dev_rover_plan", input: { title: "Fixture", sections: {} } } }
    }
    await host.session.prompt({ sessionID: parentID, text: "Use a tool, then stop" })
    await host.session.wait({ sessionID: parentID })
    assert.ok(JSON.stringify(requestsOf(parentID).at(-1)?.body.messages).includes("\"tool\""), "the session now has tool history")

    state.script = () => ({ text: "Wake handled" })
    const child = await host.session.create({ parentID, title: "Fixture worker", metadata: { devRover: { role: "dev" } } })
    await host.session.prompt({ sessionID: child.id, text: "Report on the fixture" })
    await assistantSays(parentID, /Wake handled/)
    await host.session.wait({ sessionID: parentID })

    const wake = requestsOf(parentID).at(-1)!.body
    assert.equal(Object.hasOwn(wake, "tools"), false, "an empty tools array is rejected by strict providers")
  })

  it("initializes through the setup wizard in chat, then runs doctor", async () => {
    const directory = mkdtempSync(path.join(root, "setup-"))
    writeFileSync(path.join(directory, "package.json"), JSON.stringify({ scripts: { test: "node --test" } }))
    const sessionID = await mainSession(directory)
    const file = path.join(directory, ".dev-rover", "config.jsonc")
    const command = (text: string) => host.session.command({ sessionID, name: "dev-rover", text })
    state.script = commandReport

    await command("setup")
    await assistantSays(sessionID, /Choose a section[\s\S]+1\. ▸ \*\*Full setup: all options \(Recommended\)\*\*[\s\S]+2\. ▸ \*\*Review and save\*\*/)
    // A plugin-created native form reaches Desktop without the location its client stores forms under,
    // so the wizard asks in chat instead: a command reply is not dropped.
    assert.deepEqual(await host.session.form.list({ sessionID }), [])
    await command("setup answer #3")
    await assistantSays(sessionID, /tracker adapter/)
    await command("setup answer #1")
    await assistantSays(sessionID, /Markdown directory/)
    await command("setup answer work-items")
    await assistantSays(sessionID, /Work item ID prefix/)
    await command("setup answer #1")
    await assistantSays(sessionID, /Initial status/)
    await command("setup answer #1")
    await assistantSays(sessionID, /Finished states/)
    await command("setup answer #1")
    await assistantSays(sessionID, /Test tracker \(optional\)/)
    await command("setup answer #1")
    await assistantSays(sessionID, /Unsaved changes[\s\S]+1\. ▸ \*\*✓ Save and run doctor\*\*/)
    await command("setup answer #1")

    await assistantSays(sessionID, /Saved:[\s\S]+Doctor/)
    assert.match(readFileSync(file, "utf8"), /"dir": "work-items"/)
    assert.doesNotMatch(readFileSync(file, "utf8"), /"checks"/)
    assert.match(readFileSync(path.join(directory, ".gitignore"), "utf8"), /\.dev-rover\/config\.local\.jsonc/)
    const requests = llm.requests.filter((request) => request.headers["x-session-id"] === sessionID)
    assert.ok(requests.every((request) => (request.body.tools?.length ?? 0) === 0), "setup stays a command reply, with no tool call")
  })

  it("cancels the setup wizard without initializing the project", async () => {
    const directory = mkdtempSync(path.join(root, "setup-cancel-"))
    const sessionID = await mainSession(directory)
    state.script = commandReport
    await host.session.command({ sessionID, name: "dev-rover", text: "setup" })
    await assistantSays(sessionID, /Choose a section/)
    await host.session.command({ sessionID, name: "dev-rover", text: "setup cancel" })
    await assistantSays(sessionID, /cancelled.*Unsaved changes were discarded/)
    assert.equal(existsSync(path.join(directory, ".dev-rover")), false)
  })

  it("starts the setup wizard in chat and repeats the current question", async () => {
    const directory = mkdtempSync(path.join(root, "setup-chat-"))
    const sessionID = await mainSession(directory, null)
    const file = path.join(directory, ".dev-rover", "config.jsonc")
    const command = (text: string) => host.session.command({ sessionID, name: "dev-rover", text })
    state.script = commandReport

    await command("setup")
    await assistantSays(sessionID, /Choose a section[\s\S]+1\. ▸ \*\*Full setup: all options \(Recommended\)\*\*[\s\S]+2\. ▸ \*\*Review and save\*\*/)
    assert.deepEqual(await host.session.form.list({ sessionID }), [])
    await command("setup chat")
    await assistantSays(sessionID, /Choose a section[\s\S]+1\. ▸ \*\*Full setup: all options \(Recommended\)\*\*[\s\S]+2\. ▸ \*\*Review and save\*\*/)
    assert.deepEqual(await host.session.form.list({ sessionID }), [])

    await command("setup answer #2")
    await assistantSays(sessionID, /Unsaved changes[\s\S]+1\. ▸ \*\*✓ Save and run doctor\*\*/)
    // A question is recorded as the command that shows it. A bare `/dev-rover setup answer` would read to
    // the model rendering the reply as an incomplete command, and it would answer that instead of the question.
    const recorded = (await history(sessionID)).filter((message) => message.type === "user").map((message) => message.text ?? "")
    assert.equal(recorded.filter((text) => /^\/dev-rover setup answer\s*$/.test(text)).length, 0, `a question was recorded as an answer command with no value: ${recorded.join(" · ")}`)
    assert.equal(recorded.at(-1), "/dev-rover setup chat")
    assert.equal(existsSync(file), false)
    await command("setup answer #1")
    await assistantSays(sessionID, /Saved:[\s\S]+Doctor/)
    assert.equal(existsSync(file), true)
  })

  it("reports the init result even if the model returns no text", async () => {
    const directory = mkdtempSync(path.join(root, "init-no-text-"))
    const sessionID = await mainSession(directory)
    state.script = () => ({ text: "" })
    await host.session.command({ sessionID, name: "dev-rover", text: "init" })
    const notices = await pendingNotices(sessionID)
    const init = notices.find((notice) => notice.type === "synthetic" && /\/dev-rover init[\s\S]+wrote .*config\.jsonc/.test(notice.payload.description ?? ""))
    assert.ok(init)
    assert.match(init.payload.description ?? "", /^\*\*What do I do now\?\*\*$/m)
    assert.match(init.payload.description ?? "", /^1\. 🩺 \*\*Run doctor\*\* — `\/dev-rover doctor`/m)
  })

  it("shows init and its summary as chat messages, with one tool-free model call", async () => {
    const directory = mkdtempSync(path.join(root, "init-"))
    writeFileSync(path.join(directory, "package.json"), JSON.stringify({ scripts: { test: "node --test" } }))
    const sessionID = await mainSession(directory, null)
    const before = llm.requests.length
    const summary = "Configurazione creata. Ho rilevato il comando `npm test`, ma non l’ho eseguito."
    state.script = () => ({ text: summary })

    await host.session.command({ sessionID, name: "dev-rover", text: "init" })
    assert.equal(await chatReply(sessionID, "/dev-rover init"), summary)
    await assertNotices(sessionID, [
      "▸ /dev-rover init · preparing the starter configuration",
      "  · writing the starter configuration",
      "  · proposing the drive modes",
    ])
    assert.deepEqual(await pendingNotices(sessionID), [])
    assert.equal((await host.session.get({ sessionID })).title, "dev-rover init · complete")
    const requests = llm.requests.slice(before)
    assert.equal(requests.length, 1)
    assert.equal(requests[0]!.body.tools?.length ?? 0, 0)
    const input = JSON.stringify(requests[0]!.body.messages)
    assert.match(input, /wrote [^"]*config\.jsonc/)
    assert.match(input, /checks derived from the build files at every run \(not written\): test \(npm test\)/)
  })

  it("keeps a custom session title and leaves follow-up requests unchanged", async () => {
    const sessionID = await mainSession(fx.project, "My setup")
    await host.session.command({ sessionID, name: "dev-rover", text: "init" })
    await host.session.wait({ sessionID })
    assert.equal((await host.session.get({ sessionID })).title, "My setup")

    await host.session.prompt({ sessionID, text: "Can you help me with something else?" })
    await host.session.wait({ sessionID })
    const followUp = llm.requests.filter((request) => request.headers["x-session-id"] === sessionID).at(-1)!
    assert.ok(followUp.body.tools?.length)
    assert.doesNotMatch(JSON.stringify(followUp.body.messages), /This is a dev-rover command reply/)
  })

  for (const [text, expected] of [
    ["help", /Usage:/],
    ["config run.legs", /run\.legs\s+"halt"\s+default/],
    ["status DR-404", /knows no run of DR-404/],
    ["stop DR-404", /No run of DR-404 is active/],
    ["plan", /plan needs a task id/],
  ] as const) {
    it(`answers /dev-rover ${text} in chat with one tool-free model call`, async () => {
      const sessionID = await mainSession()
      state.script = commandReport

      await host.session.command({ sessionID, name: "dev-rover", text })

      assert.match(await chatReply(sessionID, `/dev-rover ${text}`), expected)
      assert.deepEqual(await pendingNotices(sessionID), [])
      const requests = llm.requests.filter((request) => request.headers["x-session-id"] === sessionID)
      assert.equal(requests.length, 1)
      assert.equal(requests[0]!.body.tools?.length ?? 0, 0)
    })
  }

  it("posts exactly the first acknowledgement line for help and config", async () => {
    for (const [text, activity] of [["help", "showing help"], ["config run.legs", "reading the configuration"]] as const) {
      const sessionID = await mainSession()
      state.script = commandReport

      await host.session.command({ sessionID, name: "dev-rover", text })
      await chatReply(sessionID, `/dev-rover ${text}`)

      await assertNotices(sessionID, [`▸ /dev-rover ${text} · ${activity}`])
    }
  })

  it("names the work item in the session title when the session has none", async () => {
    const sessionID = await mainSession(fx.project, null)
    state.script = commandReport

    await host.session.command({ sessionID, name: "dev-rover", text: "status DR-404" })

    assert.match(await chatReply(sessionID, "/dev-rover status DR-404"), /knows no run of DR-404/)
    assert.equal((await host.session.get({ sessionID })).title, "dev-rover status DR-404")
  })

  it("shows a run that does not start in the chat, and says what the refusal rests on", async () => {
    const { id } = await tracker.create({ title: "Never planned", description: WORK_ITEM })
    await tracker.transition(id, "ready")
    const sessionID = await mainSession(fx.project, null)
    state.script = commandReport

    await launch(sessionID, `run ${id}`)

    const didNotStart = await assistantSays(sessionID, /did not start: .*has not been planned/)
    assert.match(didNotStart, /no "\[dev-rover\] Planned" comment/)
    assert.match(didNotStart, /^\*\*What do I do now\?\*\*$/m)
    assert.match(didNotStart, new RegExp(`^1\\. ▶️ \\*\\*Run it again\\*\\* — \`/dev-rover run ${id}\` once the reason above is sorted out$`, "m"))
    assert.deepEqual((await pendingNotices(sessionID)).filter((notice) => /did not start/.test(notice.payload.description ?? "")), [])
    assert.equal((await host.session.get({ sessionID })).title, `🟥 ${id} · did not start · Never planned`)
  })

  it("does not send resolved credentials in the config report to the chat model", async () => {
    const directory = mkdtempSync(path.join(root, "private-config-"))
    mkdirSync(path.join(directory, ".dev-rover"))
    writeFileSync(path.join(directory, ".dev-rover", "secret.txt"), "fake-file-secret")
    writeFileSync(path.join(directory, ".dev-rover", "config.jsonc"), JSON.stringify({
      tracker: { adapter: "local-md", options: { token: "fake-inline-secret", custom: ["{file:secret.txt}", "{env:DEV_ROVER_TEST_CREDENTIAL}"] } },
    }))
    const sessionID = await mainSession(directory)
    state.script = commandReport
    process.env.DEV_ROVER_TEST_CREDENTIAL = "fake-environment-secret"
    try {
      await host.session.command({ sessionID, name: "dev-rover", text: "config tracker.options" })
      assert.match(await chatReply(sessionID, "/dev-rover config tracker.options"), /tracker\.options\.token\s+\[redacted\]/)
      const requests = llm.requests.filter((request) => request.headers["x-session-id"] === sessionID)
      assert.doesNotMatch(JSON.stringify(requests), /fake-(?:file|environment|inline)-secret/)
    } finally {
      delete process.env.DEV_ROVER_TEST_CREDENTIAL
    }
  })

  it("shows errors from /dev-rover doctor in chat", async () => {
    const directory = mkdtempSync(path.join(root, "broken-config-"))
    mkdirSync(path.join(directory, ".dev-rover"))
    writeFileSync(path.join(directory, ".dev-rover", "config.jsonc"), "{ invalid")
    const sessionID = await mainSession(directory)
    state.script = commandReport

    await host.session.command({ sessionID, name: "dev-rover", text: "doctor" })

    assert.match(await chatReply(sessionID, "/dev-rover doctor"), /configuration problems:/)
  })

  it("shows the doctor report on OpenCode skills in chat", async () => {
    const sessionID = await mainSession()
    state.script = commandReport

    await host.session.command({ sessionID, name: "dev-rover", text: "doctor" })

    const report = await chatReply(sessionID, "/dev-rover doctor")
    assert.match(report, /^\*\*dev-rover doctor\*\*/)
    await assertNotices(sessionID, [
      "▸ /dev-rover doctor · starting the check",
      "  · checking the project",
    ])
    assert.match(report, /[✓⚠] skills +/)
    assert.doesNotMatch(report, /missing: [^\n]*test-driven-development/, "a skill of the project")
  })

  it("answers a resume that cannot start in the chat", async () => {
    const sessionID = await mainSession()
    state.script = commandReport

    await launch(sessionID, "resume DR-404")

    // A pending inbox notice is folded away in Desktop: the reason has to reach the transcript.
    const reply = await assistantSays(sessionID, /■ DR-404 did not start: no work item DR-404/)
    assert.match(reply, /DID NOT START/)
    assert.match(reply, /^\*\*What do I do now\?\*\*$/m)
    assert.match(reply, /^1\. ▶️ \*\*Run it again\*\* — `\/dev-rover resume DR-404` once the reason above is sorted out$/m)
  })

it("starts /dev-rover explore as a conversation in chat", async () => {
    const sessionID = await mainSession()
    const question = "Who should receive the greeting?"
    state.script = () => ({ text: question })

    await host.session.command({ sessionID, name: "dev-rover", text: "explore new A greeting" })
    await host.session.wait({ sessionID })

    const user = (await history(sessionID)).find((message) => message.type === "user")
    assert.match(user?.text ?? "", /^\/dev-rover explore:/)
    assert.equal(await chatReply(sessionID, user!.text!), question)
    await assertNotices(sessionID, [
      "▸ /dev-rover explore new A greeting · starting the exploration",
      "  · resolving the project",
      "  · shaping the idea",
      "  · starting the explore turn",
    ])
    const system = requestsOf(sessionID)[0]!.body.messages?.filter((message) => message.role === "system").map((message) => message.content).join("\n") ?? ""
    const playbook = system.slice(system.indexOf("# dev-rover — Explore"))
    assert.match(playbook, /"language": "it"/)
    assert.match(playbook, /write the title and description of every new container and work item in the tracker language\s+\(`language` in the brief\)/i)
  })
})
