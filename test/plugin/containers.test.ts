import assert from "node:assert/strict"
import { describe, it } from "node:test"
import {
  type PermissionRequest,
  REPORT,
  WAIT_TIMEOUT,
  WORK_ITEM,
  childrenOf,
  commandReport,
  containerOf,
  effectiveDirectory,
  fx,
  host,
  launch,
  launched,
  mainSession,
  messages,
  reportSays,
  requestsOf,
  state,
  tracker,
  until,
} from "../support/plugin-host.ts"

describe("plugin in OpenCode — containers", { timeout: 900_000 }, () => {
  it("runs the work items of a container together, each with its own gate", async () => {
    const epic = await tracker.create({ type: "epic", title: "Greetings", description: "## Summary\n\nGreetings." })
    const ids: string[] = []
    for (const title of ["Say hi", "Say bye"]) {
      const { id } = await tracker.create({ title, description: WORK_ITEM.replace("Say hello.", `${title}.`), parent: epic.id })
      await tracker.transition(id, "ready")
      await tracker.comment(id, "Planned", "**[dev-rover] Planned**")
      ids.push(id)
    }
    state.script = (request) => commandReport(request) ?? { text: REPORT }
    const sessionID = await mainSession()

    await launch(sessionID, `run ${epic.id} --parallel-work-items=2`)

    await until("the container to finish", async () => ((await host.session.get({ sessionID })).title === `✅ ${epic.id} · Greetings` ? true : undefined))
    for (const id of ids) assert.equal((await tracker.fetch(id)).status, "done")
    const children = await childrenOf(sessionID)
    assert.equal(children.length, 4)
    for (const id of ids) {
      const workers = children.filter((child) => child.title?.startsWith(`dev-rover · ${id} · `))
      assert.equal(workers.length, 2)
      const dirs = workers.map((child) => effectiveDirectory(requestsOf(child.id)[0]!))
      assert.ok(dirs[0] !== fx.project && dirs[0] === dirs[1])
    }
    assert.ok(requestsOf(sessionID).slice(1).every((request) => !request.body.tools?.length))
    const texts = await until("the container summary in chat", async () => {
      const all = await messages(sessionID)
      return all.some((t) => t.includes(`2 of 2 work items done`)) ? all : undefined
    })
    assert.ok(texts.some((t) => t.includes(`2 of 2 work items done`)), texts.join("\n"))
    for (const id of ids) {
      assert.ok(texts.some((t) => t.includes(`▶️ dev-rover▸ run ${epic.id}▸${id} - starting`)), `missing starting line for ${id}:\n${texts.join("\n")}`)
      assert.ok(texts.some((t) => t.includes(`✅ dev-rover▸ run ${epic.id}▸${id} - done`)), `missing done line for ${id}:\n${texts.join("\n")}`)
    }
    const done = texts.find((t) => t.includes("2 of 2 work items done"))!
    assert.doesNotMatch(done, /What do I do now\?/, "a finished container offers nothing to do")
    const preview = texts.find((t) => t.includes("up to 2 at a time"))
    assert.ok(preview, texts.join("\n"))
    assert.ok(preview.includes(`**${epic.id}** · Greetings`), preview)
    assert.match(preview, /--parallel-work-items=2\s+flag --parallel-work-items/)
    assert.match(preview, /--max-dev-turns=3\s+default/)
  })

  it("starts a container child whose Route names a repository discovery found", async () => {
    const epic = await tracker.create({ type: "epic", title: "Routed greetings", description: "## Summary\n\nGreetings." })
    const routed = WORK_ITEM.replace("## Tasks", "## Route\n\n1. app: say hello\n\n## Tasks")
    const { id } = await tracker.create({ title: "Say hi", description: routed, parent: epic.id })
    await tracker.transition(id, "ready")
    await tracker.comment(id, "Planned", "**[dev-rover] Planned**")
    state.script = (request) => commandReport(request) ?? { text: REPORT }
    const sessionID = await mainSession()

    await launch(sessionID, `run ${epic.id}`)

    const card = await reportSays(sessionID, new RegExp(`(?:✅ \\*\\*DONE\\*\\*|🟥 \\*\\*STOPPED\\*\\*) · ${epic.id}`))
    assert.match(card, new RegExp(`^✅ \\*\\*DONE\\*\\* · ${epic.id}`))
    assert.equal((await tracker.fetch(id)).status, "done")
    const texts = await messages(sessionID)
    assert.ok(texts.some((text) => text.includes(`▶️ dev-rover▸ run ${epic.id}▸${id} - starting`)), texts.join("\n"))
    assert.ok(texts.some((text) => text.includes(`✅ dev-rover▸ run ${epic.id}▸${id} - done`)), texts.join("\n"))
    assert.ok(!texts.some((text) => text.includes("repositories that were not found")), texts.join("\n"))
  })

  it("refuses a container child whose Route names a repository discovery did not find", async () => {
    const epic = await tracker.create({ type: "epic", title: "Unknown route greetings", description: "## Summary\n\nGreetings." })
    const routed = WORK_ITEM.replace("## Tasks", "## Route\n\n1. ledger: say hello\n\n## Tasks")
    const { id } = await tracker.create({ title: "Say hi", description: routed, parent: epic.id })
    await tracker.transition(id, "ready")
    await tracker.comment(id, "Planned", "**[dev-rover] Planned**")
    state.script = (request) => commandReport(request) ?? { text: REPORT }
    const sessionID = await mainSession()

    await launch(sessionID, `run ${epic.id}`)

    const card = await reportSays(sessionID, new RegExp(`🟥 \\*\\*STOPPED\\*\\* · ${epic.id}`))
    assert.match(card, new RegExp(`- ${id}: the route of ${id} names repositories that were not found under repos\\.discovery\\.roots: ledger`))
  })

  it("pauses a container on request, lists what is left and offers the resume at the end", async () => {
    const { epic, ids } = await containerOf("Pausable greetings", ["Say hi", "Say bye"])
    const sessionID = await mainSession(fx.project, "main", false)
    state.script = (request) => commandReport(request) ?? { text: REPORT }

    await launch(sessionID, `run ${epic} --parallel-work-items=1`)
    const approval = await until("the container launch approval", async () => (await host.permission.list({ sessionID }))
      .find((request: PermissionRequest) => request.action === "dev-rover.run"), WAIT_TIMEOUT)
    await host.permission.reply({ sessionID, requestID: approval.id, decision: "once" })
    const merge = await until("the first work item's merge gate", async () => (await host.permission.list({ sessionID }))
      .find((request: PermissionRequest) => request.action === "dev-rover.merge"), WAIT_TIMEOUT)

    await host.session.command({ sessionID, name: "dev-rover", text: `stop ${epic}` })
    await host.permission.reply({ sessionID, requestID: merge.id, decision: "reject" }).catch(() => {})

    const card = await reportSays(sessionID, new RegExp(`⏸️ \\*\\*PAUSED\\*\\* · ${epic}`))
    assert.match(card, new RegExp(`- ${ids[0]}: stopped with /dev-rover stop`))
    assert.match(card, new RegExp(`- ${ids[1]}: the container's run was stopped`))
    assert.match(card, /^\*\*What do I do now\?\*\*$/m)
    assert.match(card, new RegExp(`^1\\. 🔁 \\*\\*Resume the container\\*\\* — \`/dev-rover resume ${epic}\` goes on with what is left\\.$`, "m"))
    const log = await messages(sessionID)
    assert.ok(log.some((t) => t.includes(`▶️ dev-rover▸ run ${epic}▸${ids[0]} - starting`)), `missing starting line:\n${log.join("\n")}`)
    assert.ok(log.some((t) => t.includes(`■ dev-rover▸ run ${epic}▸${ids[0]} - stopped: stopped with /dev-rover stop`)), `missing stopped line:\n${log.join("\n")}`)
    launched.delete(sessionID)
  })
})
