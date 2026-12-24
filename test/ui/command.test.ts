import assert from "node:assert/strict"
import { describe, it } from "node:test"
import { registerDevRoverUi, UI_COMMAND, UI_USAGE, type UiCommandDefinition } from "../../src/plugin/ui.ts"
import { UI_REPLY_KEY } from "../../src/plugin/prompts.ts"
import { exchangeToken, fakeHost, portOf, request, tokenOf } from "./helpers.ts"

interface SyntheticCall {
  readonly sessionID: string
  readonly text: string
  readonly description?: string
  readonly resume?: boolean
  readonly metadata?: Record<string, unknown>
}

function fakeSession() {
  const synthetics: SyntheticCall[] = []
  const prompts: unknown[] = []
  return {
    synthetics,
    prompts,
    session: {
      async synthetic(input: SyntheticCall) {
        synthetics.push(input)
      },
      async prompt(input: unknown) {
        prompts.push(input)
        throw new Error("a model turn must not start")
      },
    },
  }
}

async function run(command: UiCommandDefinition, text: string, sessionID = "ses_ui"): Promise<void> {
  await command.execute({ sessionID, prompt: { text } })
}

describe("/dev-rover-ui command", () => {
  it("starts lazily, prints a complete bootstrap URL without a model turn and reuses the server", async () => {
    const host = fakeHost()
    const { session, synthetics, prompts } = fakeSession()
    const ui = registerDevRoverUi({ session } as never, host)
    try {
      assert.equal(ui.command.name, UI_COMMAND)
      assert.equal(ui.runtime.address, undefined, "registration itself starts nothing")

      await run(ui.command, "")
      await run(ui.command, "")
      assert.equal(prompts.length, 0, "no model turn was started")
      assert.equal(synthetics.length, 2)
      for (const call of synthetics) {
        assert.equal(call.sessionID, "ses_ui")
        assert.equal(call.resume, false, "the synthetic reply wakes no model")
        assert.equal(call.metadata?.[UI_REPLY_KEY], true)
        assert.match(call.text, /^dev-rover UI: http:\/\/127\.0\.0\.1:\d+\/#token=[A-Za-z0-9_-]+$/)
        assert.equal(call.description, call.text)
      }
      const firstUrl = /http:\/\/127\.0\.0\.1:\d+\/#token=[A-Za-z0-9_-]+/.exec(synthetics[0]!.text)![0]
      const secondUrl = /http:\/\/127\.0\.0\.1:\d+\/#token=[A-Za-z0-9_-]+/.exec(synthetics[1]!.text)![0]
      assert.equal(portOf(firstUrl), portOf(secondUrl), "both replies point at the same server")
      assert.notEqual(tokenOf(firstUrl), tokenOf(secondUrl), "each invocation mints a fresh token")
      assert.deepEqual(host.browserUrls, [firstUrl, secondUrl])
      assert.equal((await exchangeToken(firstUrl)).status, 200)
    } finally {
      await ui.dispose()
    }
  })

  it("shares one initialisation promise for concurrent invocations", async () => {
    const host = fakeHost()
    const { session, synthetics, prompts } = fakeSession()
    const ui = registerDevRoverUi({ session } as never, host)
    try {
      await Promise.all([run(ui.command, ""), run(ui.command, ""), run(ui.command, "")])
      const urls = synthetics.map((call) => /http:\/\/127\.0\.0\.1:\d+\/#token=[A-Za-z0-9_-]+/.exec(call.text)![0])
      assert.equal(urls.length, 3)
      assert.equal(new Set(urls.map(portOf)).size, 1)
      assert.equal(new Set(urls.map(tokenOf)).size, 3)
      assert.equal(host.disposalRegistrations(), 1)
      assert.equal(prompts.length, 0)
    } finally {
      await ui.dispose()
    }
  })

  it("rejects extra arguments and flags deterministically without starting the server or a model turn", async () => {
    const host = fakeHost()
    const { session, synthetics, prompts } = fakeSession()
    const ui = registerDevRoverUi({ session } as never, host)
    try {
      await run(ui.command, " extra")
      await run(ui.command, "--port 3000")
      await run(ui.command, "--help")
      assert.equal(ui.runtime.address, undefined, "invalid input never starts the server")
      assert.deepEqual(synthetics.map((call) => call.text), [UI_USAGE, UI_USAGE, UI_USAGE])
      assert.ok(synthetics.every((call) => call.resume === false && call.metadata?.[UI_REPLY_KEY] === true))
      assert.equal(host.browserUrls.length, 0, "no browser is opened for rejected input")
      assert.equal(prompts.length, 0)
    } finally {
      await ui.dispose()
    }
  })

  it("still replies with the URL when the browser fails and stops serving on disposal", async () => {
    const host = fakeHost({ openBrowser: () => { throw new Error("no browser here") } })
    const { session, synthetics } = fakeSession()
    const ui = registerDevRoverUi({ session } as never, host)
    await run(ui.command, "")
    const url = /http:\/\/127\.0\.0\.1:\d+\/#token=[A-Za-z0-9_-]+/.exec(synthetics[0]!.text)![0]
    const port = portOf(url)
    assert.equal((await request({ port, path: "/" })).status, 200)

    await ui.dispose()
    await ui.dispose()
    await assert.rejects(request({ port, path: "/" }), (error: NodeJS.ErrnoException) => error.code === "ECONNREFUSED")
  })
})
