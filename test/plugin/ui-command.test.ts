import assert from "node:assert/strict"
import { describe, it } from "node:test"
import { fx, host, mainSession, pendingNotices, requestsOf, until } from "../support/plugin-host.ts"

describe("/dev-rover-ui in OpenCode", { timeout: 1_500_000 }, () => {
  it("is registered through the plugin command editor, rejects arguments deterministically and starts no model turn", async () => {
    const sessionID = await mainSession(fx.project, "ui command")

    await host.session.command({ sessionID, name: "dev-rover-ui", text: "--port 1234" })

    const notice = await until("the deterministic usage reply", async () => {
      const pending = await pendingNotices(sessionID)
      return pending.find((item) => item.type === "synthetic" && (item.payload.description ?? item.payload.text ?? "").includes("Usage: /dev-rover-ui"))
    }, 60_000)
    assert.ok(notice)
    assert.match(notice.payload.description ?? "", /no arguments or flags/i)
    assert.match(notice.payload.text ?? "", /Usage: \/dev-rover-ui/)
    await new Promise((resolve) => setTimeout(resolve, 100))
    assert.equal(requestsOf(sessionID).length, 0, "the command reply starts no model turn")
  })
})
