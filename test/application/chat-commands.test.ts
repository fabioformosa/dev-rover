import assert from "node:assert/strict"
import { mkdirSync, writeFileSync } from "node:fs"
import path from "node:path"
import { describe, it } from "node:test"
import { fakeRuntime } from "../support/fake-runtime.ts"
import { tempDir } from "../support/temp.ts"

function project(files: Record<string, string> = {}): string {
  const dir = tempDir("dev-rover-chat-commands-")
  const defaults: Record<string, string> = {
    ".dev-rover/config.jsonc": JSON.stringify({ tracker: { adapter: "local-md", options: { dir: "tasks" } }, run: { reviewers: [] } }),
    ".dev-rover/repo.jsonc": JSON.stringify({ checks: [{ id: "node", run: "node --version" }], vcs: { main_branch: "main" } }),
  }
  for (const [file, content] of Object.entries({ ...defaults, ...files })) {
    const target = path.join(dir, file)
    mkdirSync(path.dirname(target), { recursive: true })
    writeFileSync(target, content)
  }
  return dir
}

const FIRST_ACTIVITY: Record<string, string> = {
  help: "showing help",
  "config run.legs": "reading the configuration",
  "status DR-404": "reading the run status",
  "stop DR-404": "stopping the run",
  plan: "starting the plan",
}

describe("chat commands below the OpenCode host boundary", () => {
  for (const [text, expected] of [
    ["help", /Usage:/],
    ["config run.legs", /run\.legs\s+"halt"\s+default/],
    ["status DR-404", /knows no run of DR-404/],
    ["stop DR-404", /No run of DR-404 is active/],
    ["plan", /plan needs a task id/],
  ] as const) {
    it(`answers /dev-rover ${text} with one tool-free command reply`, async () => {
      const runtime = fakeRuntime({ directory: project(), title: "main" })

      await runtime.command(text)

      const reply = runtime.lastReport()
      assert.ok(reply, "the command produced a reply")
      assert.match(reply.report, expected)
      assert.equal(reply.metadata.summarize, false)
      assert.equal(runtime.prompts.length, 1, "one command reply, no model turn")
      if (text !== "plan") {
        assert.deepEqual(runtime.notices.map((notice) => notice.text).filter(Boolean), [`\u25b6\ufe0f dev-rover▸ ${text.split(" ")[0]} - ${FIRST_ACTIVITY[text]}`])
      }
    })
  }

  it("names the work item in the session title when the session has none", async () => {
    const runtime = fakeRuntime({ directory: project() })

    await runtime.command("status DR-404")

    assert.match(runtime.lastReport()!.report, /knows no run of DR-404/)
    assert.equal(runtime.session().title, "dev-rover status DR-404")
  })

  it("posts exactly the first acknowledgement line for help and config", async () => {
    for (const [text, activity] of [["help", "showing help"], ["config run.legs", "reading the configuration"]] as const) {
      const runtime = fakeRuntime({ directory: project(), title: "main" })

      await runtime.command(text)

      const notices = runtime.notices.filter((notice) => notice.text?.trim())
      assert.equal(notices.length, 1, "the reply ends the acknowledgement; no later line follows")
      assert.match(notices[0]!.text!, new RegExp(`dev-rover▸ ${text.split(" ")[0]} - ${activity}$`))
    }
  })

  it("does not send resolved credentials in the config report", async () => {
    const directory = project({
      ".dev-rover/secret.txt": "fake-file-secret",
      ".dev-rover/config.jsonc": JSON.stringify({
        tracker: { adapter: "local-md", options: { token: "fake-inline-secret", custom: ["{file:secret.txt}", "{env:DEV_ROVER_TEST_CREDENTIAL}"] } },
      }),
    })
    process.env.DEV_ROVER_TEST_CREDENTIAL = "fake-environment-secret"
    try {
      const runtime = fakeRuntime({ directory, title: "main" })

      await runtime.command("config tracker.options")

      const report = runtime.lastReport()!.report
      assert.match(report, /tracker\.options\.token\s+\[redacted\]/)
      assert.doesNotMatch(report, /fake-(?:file|environment|inline)-secret/)
      assert.doesNotMatch(JSON.stringify(runtime.prompts), /fake-(?:file|environment|inline)-secret/)
    } finally {
      delete process.env.DEV_ROVER_TEST_CREDENTIAL
    }
  })

  it("shows a broken configuration as a doctor report", async () => {
    const runtime = fakeRuntime({ directory: project({ ".dev-rover/config.jsonc": "{ invalid" }), title: "main" })

    await runtime.command("doctor")

    assert.match(runtime.lastReport()!.report, /configuration problems:/)
  })

  it("reports the init result even when the model returns no text", async () => {
    const directory = tempDir("dev-rover-init-fallback-")
    const runtime = fakeRuntime({ directory, title: "main", renderCommandReply: false })

    await runtime.command("init")

    const fallback = runtime.notices.find((notice) => notice.text?.includes("/dev-rover init") && notice.text.includes("wrote"))
    assert.ok(fallback, runtime.notices.map((notice) => notice.text).join("\n"))
    assert.match(fallback.text!, /^\*\*What do I do now\?\*\*$/m)
    assert.match(fallback.text!, /^1\. .*Run doctor.*\/dev-rover doctor/m)
  })

  it("reports a resume that cannot start as a visible card", async () => {
    const runtime = fakeRuntime({ directory: project(), title: "main" })

    await runtime.command("resume DR-404")
    assert.ok(runtime.prompts.some((prompt) => prompt.metadata?.["dev-rover.run-request"] !== undefined), "the command asks the model to call the run tool")
    const result = await runtime.rover.runTool({ task: "DR-404" }, {
      sessionID: "ses_main",
      messageID: "msg_1",
      id: "call_1",
      signal: new AbortController().signal,
      progress: async () => {},
    })

    assert.match(result.content, /DR-404 did not start: no work item DR-404/)
    assert.match(result.content, /^\*\*What do I do now\?\*\*$/m)
    assert.match(result.content, /1\. .*Run it again.*\/dev-rover resume DR-404.*once the reason above is sorted out/)
  })
})
