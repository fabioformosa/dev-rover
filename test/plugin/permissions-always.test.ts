import "./permissions-ask.rules.ts"
import assert from "node:assert/strict"
import { describe, it } from "node:test"
import { type LlmAnswer, type LlmRequest } from "../support/fake-llm.ts"
import {
  type PermissionRequest,
  REPORT,
  type SessionInfo,
  WAIT_TIMEOUT,
  commandReport,
  fx,
  host,
  launch,
  mainSession,
  messages,
  requestsOf,
  state,
  tracker,
  until,
} from "../support/plugin-host.ts"

const sections = {
  Summary: "Say goodbye when the program ends.",
  Context: "The program greets at start.",
  "Acceptance criteria": "- the program says goodbye",
  Tasks: "- [ ] add the goodbye",
  Testability: "**Preconditions**: none.\n\n**Steps**\n1. run it\n\n**Cleanup**: nothing.",
}

/** A model that delivers the plan whenever the plan tool is offered, and answers anything else. */
function plans(title: string): (request: LlmRequest) => LlmAnswer | undefined {
  return (request) => {
    const last = request.body.messages?.at(-1)
    if (last?.role === "tool") return { text: "Planned." }
    if (request.body.tools?.some((tool) => tool.function?.name === "dev_rover_plan")) {
      return { tool: { name: "dev_rover_plan", input: { title, repos: ["."], sections } } }
    }
    return { text: "OK" }
  }
}

async function draft(title: string) {
  const { id } = await tracker.create({ title, description: "## Summary\n\nTo do." })
  await tracker.transition(id, "draft")
  return id
}

describe("plugin in OpenCode — no rule, an always, and a worker", { timeout: 1_500_000 }, () => {
  it("proceeds with no rule for the action, without a request or an approval line", async () => {
    // Nobody answers: a prompt would hold the capture here instead of letting it write.
    const sessionID = await mainSession(fx.project, "Capture", false)
    const draft_ = { title: "Export invoices", draftNotice: "Draft: not planned yet.", description: "Export the paid invoices as CSV." }
    state.script = (call) => commandReport(call) ?? { text: JSON.stringify(draft_) }

    void host.session.command({ sessionID, name: "dev-rover", text: "capture Export invoices" })
    const reply = await until("the capture reply", async () => {
      const all = await messages(sessionID)
      return all.find((text) => text.includes("Created **DR-"))
    }, WAIT_TIMEOUT)

    const id = /DR-\d+/.exec(reply)?.[0]
    assert.ok(id, reply)
    assert.deepEqual(await host.permission.list({ sessionID }), [], "no rule raises no request")
    assert.equal((await messages(sessionID)).some((text) => text.includes("dev-rover▸ approval -")), false, "no rule posts no approval line")
    assert.doesNotMatch((await host.session.get({ sessionID })).title, /^🟥/, "no rule sets no waiting beacon")
  })

  it("keeps an `always` for the action, for every resource, after a reply on one work item", async () => {
    const first = await draft("Say goodbye")
    state.script = plans("Say goodbye")
    const sessionA = await mainSession(fx.project, "main", false)

    void host.session.command({ sessionID: sessionA, name: "dev-rover", text: `plan ${first}` })
    const request = await until("the plan prompt", async () => (await host.permission.list({ sessionID: sessionA }))
      .find((entry: PermissionRequest) => entry.action === "dev-rover.plan"), WAIT_TIMEOUT)
    assert.deepEqual(request.resources, [first])
    await host.permission.reply({ sessionID: sessionA, requestID: request.id, decision: "always" })
    await until("the first plan to be written", async () => ((await tracker.markers(first)).some((marker) => marker.marker === "Planned") ? true : undefined), WAIT_TIMEOUT)

    // A second work item, another resource and another session: the saved `always` covers it, so
    // nobody is asked again. Without `save: ["*"]` the prompt would hold this plan here forever.
    const second = await draft("Say hello again")
    const sessionB = await mainSession(fx.project, "main", false)
    void host.session.command({ sessionID: sessionB, name: "dev-rover", text: `plan ${second}` })
    await until("the second plan to be written", async () => ((await tracker.markers(second)).some((marker) => marker.marker === "Planned") ? true : undefined), WAIT_TIMEOUT)

    assert.deepEqual(await host.permission.list({ sessionID: sessionB }), [], "the `always` answered for the other resource too")
  })

  it("denies a worker's request that would ask, with the reason the model reads", async () => {
    const { id } = await tracker.create({ title: "Say hello", description: "## Summary\n\nSay hello.\n\n## Acceptance criteria\n\n- hello\n\n## Tasks\n\n- [ ] hello\n\n## Testability\n\n**Steps**\n1. hello" })
    await tracker.transition(id, "ready")
    await tracker.comment(id, "Planned", "**[dev-rover] Planned**")
    const sessionID = await mainSession(fx.project, "main", false)
    let dev: SessionInfo | undefined
    state.script = async (request) => {
      const requester = String(request.headers["x-session-id"])
      if (requester === sessionID) return commandReport(request) ?? { text: "Acknowledged." }
      if (request.body.messages?.some((message) => message.role === "tool")) return { text: REPORT }
      const session = await host.session.get({ sessionID: requester })
      if (session.title?.includes(" · dev turn #")) {
        dev = session
        return { tool: { name: "shell", input: { command: "node --version" } } }
      }
      return { text: REPORT }
    }

    // The run's own gates have no rule here: the run starts and merges without asking.
    await launch(sessionID, `run ${id} --reviewers=none`)
    await until("the done message", async () => (await messages(sessionID)).some((text) => text.includes(`${id} is done`)), WAIT_TIMEOUT)

    assert.ok(dev, "the dev worker ran")
    const results = (requestsOf(dev.id).at(-1)?.body.messages ?? [])
      .filter((message) => message.role === "tool")
      .map((message) => String(message.content))
    assert.equal(results.length, 1)
    assert.match(results[0]!, /worker sessions run unattended/, "the worker reads why it was denied")
    assert.match(results[0]!, /nobody can approve/)
    assert.match(results[0]!, /allow it in the OpenCode permissions/, "the denial says what to do")
  })
})
