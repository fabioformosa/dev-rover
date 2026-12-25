import "./permissions-allow-deny.rules.ts"
import assert from "node:assert/strict"
import { describe, it } from "node:test"
import {
  WAIT_TIMEOUT,
  commandReport,
  fx,
  host,
  mainSession,
  messages,
  requestsOf,
  state,
  tracker,
  until,
} from "../support/plugin-host.ts"

describe("plugin in OpenCode — an allow and a deny rule", { timeout: 1_500_000 }, () => {
  it("proceeds under an allow rule, with no permission request and no approval line", async () => {
    // Nobody answers: a prompt would hold the command here instead of letting it write.
    const sessionID = await mainSession(fx.project, "Capture", false)
    const draft = { title: "Export invoices", draftNotice: "Draft: not planned yet.", description: "Export the paid invoices as CSV." }
    state.script = (call) => commandReport(call) ?? { text: JSON.stringify(draft) }

    void host.session.command({ sessionID, name: "dev-rover", text: "capture Export invoices" })
    const reply = await until("the capture reply", async () => {
      const all = await messages(sessionID)
      return all.find((text) => text.includes("Created **DR-"))
    }, WAIT_TIMEOUT)

    const id = /DR-\d+/.exec(reply)?.[0]
    assert.ok(id, reply)
    assert.equal((await tracker.fetch(id)).title, draft.title, "the allow rule let the write through")
    assert.deepEqual(await host.permission.list({ sessionID }), [], "an `allow` raises no request")
    const all = await messages(sessionID)
    assert.equal(all.some((text) => text.includes("dev-rover▸ approval -")), false, "an `allow` posts no approval line")
    assert.doesNotMatch((await host.session.get({ sessionID })).title, /^🟥/, "an `allow` sets no waiting beacon")
  })

  it("refuses a denied gate with no prompt and writes nothing", async () => {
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
      if (last?.role === "tool") return { text: "Nothing was written." }
      if (request.body.tools?.some((t) => t.function?.name === "dev_rover_plan")) {
        return { tool: { name: "dev_rover_plan", input: { title: "Say goodbye", repos: ["."], sections } } }
      }
      return { text: "OK" }
    }
    // Nobody answers: a `deny` must refuse at once instead of opening a prompt.
    const sessionID = await mainSession(fx.project, "main", false)

    void host.session.command({ sessionID, name: "dev-rover", text: `plan ${id}` })
    const refused = await until("the refused plan", async () => {
      const seen = JSON.stringify(requestsOf(sessionID).map((request) => request.body.messages))
      return seen.includes("did not approve what would be written") ? seen : undefined
    }, WAIT_TIMEOUT)

    assert.match(refused, /did not approve what would be written/, "the model reads the refusal")
    assert.deepEqual(await host.permission.list({ sessionID }), [], "a `deny` refuses without a prompt")
    const item = await tracker.fetch(id)
    assert.equal(item.description, "## Summary\n\nTo do.", "the denied plan wrote nothing")
    assert.equal((await tracker.markers(id)).some((marker) => marker.marker === "Planned"), false)
  })
})
