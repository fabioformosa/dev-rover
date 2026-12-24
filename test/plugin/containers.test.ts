import assert from "node:assert/strict"
import { mkdirSync, writeFileSync } from "node:fs"
import path from "node:path"
import { describe, it } from "node:test"
import { LocalMdTracker } from "../../src/adapters/local-md.ts"
import type { Brief } from "../../src/engine/types.ts"
import { commitFile, git, gitFixture } from "../support/git.ts"
import { tempDir } from "../support/temp.ts"
import {
  type PermissionRequest,
  REPORT,
  WAIT_TIMEOUT,
  WORK_ITEM,
  briefOfRequest,
  childrenOf,
  commandReport,
  containerOf,
  effectiveDirectory,
  fixtureRoots,
  fx,
  host,
  launch,
  launched,
  mainSession,
  messages,
  reportSays,
  requestsOf,
  state,
  templates,
  tracker,
  until,
} from "../support/plugin-host.ts"

describe("plugin in OpenCode — containers", { timeout: 1_500_000 }, () => {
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
    assert.match(done, new RegExp(`^✅ dev-rover▸ DONE - ${epic.id} · Greetings$`, "m"))
    assert.doesNotMatch(done, /What do I do now\?/, "a finished container offers nothing to do")
    const preview = texts.find((t) => t.includes("up to 2 at a time"))
    assert.ok(preview, texts.join("\n"))
    assert.ok(preview.includes(`**${epic.id}** · Greetings`), preview)
    assert.match(preview, /--parallel-work-items=2\s+flag --parallel-work-items/)
    assert.match(preview, /--max-dev-turns=3\s+default/)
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

    const card = await reportSays(sessionID, new RegExp(`⏸️ dev-rover▸ PAUSED - ${epic}`))
    assert.match(card, new RegExp(`^⏸️ dev-rover▸ PAUSED - ${epic} · Pausable greetings$`, "m"))
    assert.match(card, new RegExp(`- ${ids[0]}: stopped with /dev-rover stop`))
    assert.match(card, new RegExp(`- ${ids[1]}: the container's run was stopped`))
    assert.match(card, /^\*\*What do I do now\?\*\*$/m)
    assert.match(card, new RegExp(`^1\\. ↻︎ \\*\\*Resume the container\\*\\* — \`/dev-rover resume ${epic}\` goes on with what is left\\.$`, "m"))
    const log = await messages(sessionID)
    assert.ok(log.some((t) => t.includes(`▶️ dev-rover▸ run ${epic}▸${ids[0]} - starting`)), `missing starting line:\n${log.join("\n")}`)
    assert.ok(log.some((t) => t.includes(`■ dev-rover▸ run ${epic}▸${ids[0]} - stopped: stopped with /dev-rover stop`)), `missing stopped line:\n${log.join("\n")}`)
    launched.delete(sessionID)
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

    const card = await reportSays(sessionID, new RegExp(`(?:✅ dev-rover▸ DONE|🟥 dev-rover▸ STOPPED) - ${epic.id}`))
    assert.match(card, new RegExp(`^✅ dev-rover▸ DONE - ${epic.id} · Routed greetings$`, "m"))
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

    const card = await reportSays(sessionID, new RegExp(`🟥 dev-rover▸ STOPPED - ${epic.id}`))
    assert.match(card, new RegExp(`^🟥 dev-rover▸ STOPPED - ${epic.id} · Unknown route greetings$`, "m"))
    assert.match(card, new RegExp(`- ${id}: the route of ${id} names repositories that were not found under repos\\.discovery\\.roots: ledger`))
  })

  it("resumes a container child whose unstarted Route leg was amended to a repository discovery found", async () => {
    const repo = (name: string) => {
      const fixture = gitFixture(name)
      fixtureRoots.push(fixture.root)
      mkdirSync(path.join(fixture.project, ".dev-rover"), { recursive: true })
      commitFile(fixture.project, ".dev-rover/repo.jsonc", JSON.stringify({
        checks: [{ id: "node", run: "node --version" }],
        vcs: { main_branch: "main" },
      }))
      git(fixture.project, "push", "--quiet", "origin", "HEAD:main")
      return fixture
    }
    const helper = repo("helper")
    const legacy = repo("legacy")
    const app = repo("app")
    const directory = tempDir("dev-rover-routed-container-")
    fixtureRoots.push(directory)
    mkdirSync(path.join(directory, "repos"), { recursive: true })
    for (const [name, fixture] of [["helper", helper], ["legacy", legacy], ["app", app]] as const) {
      git(directory, "clone", "--quiet", fixture.origin, path.join(directory, "repos", name))
    }
    mkdirSync(path.join(directory, ".dev-rover"), { recursive: true })
    writeFileSync(path.join(directory, ".dev-rover", "config.jsonc"), JSON.stringify({
      tracker: { adapter: "local-md", options: { dir: "tasks" } },
      run: { reviewers: [] },
      repos: { discovery: { roots: ["repos"] } },
      vcs: { worktrees: "worktrees" },
    }))
    const localTracker = new LocalMdTracker({ dir: path.join(directory, "tasks"), prefix: "DR", templates })
    const epic = await localTracker.create({ type: "epic", title: "Routed resume", description: "## Summary\n\nGreetings." })
    const initial = WORK_ITEM.replace("## Tasks", "## Route\n\n1. helper: say hello\n2. legacy: say bye\n\n## Tasks")
    const { id } = await localTracker.create({ title: "Say hi", description: initial, parent: epic.id })
    await localTracker.transition(id, "ready")
    await localTracker.comment(id, "Planned", "**[dev-rover] Planned**")

    // The child is stopped on its own so the container path is exercised only when resuming the amended Route.
    const mains = new Set<string>()
    const devBriefs: Brief[] = []
    state.script = (request) => {
      const reply = commandReport(request)
      if (reply) return reply
      if (mains.has(String(request.headers["x-session-id"]))) return { text: REPORT }
      const text = (request.body.messages ?? []).map((message) => typeof message.content === "string" ? message.content : JSON.stringify(message.content)).join("\n")
      if (!text.includes("## Brief\n\n```json")) return { text: REPORT }
      const brief = briefOfRequest(request)
      if (brief.role === "dev") {
        devBriefs.push(brief)
        if (devBriefs.length === 1) {
          return { text: JSON.stringify({ status: "BLOCKED", summary: "The greeting needs an owner.", blocker: "the greeting needs an owner" }) }
        }
      }
      return { text: REPORT }
    }

    const stoppedSession = await mainSession(directory)
    mains.add(stoppedSession)
    await launch(stoppedSession, `run ${id}`)
    const stopped = await reportSays(stoppedSession, /the greeting needs an owner/)
    assert.match(stopped, /dev is blocked: the greeting needs an owner/)

    const amended = WORK_ITEM.replace("## Tasks", "## Route\n\n1. helper: say hello\n2. app: finish the greeting\n\n## Tasks")
    await localTracker.update(id, { title: "Say hi", description: amended })
    await localTracker.comment(id, "Plan amendment", "**[dev-rover] Plan amendment**\n\nThe second leg belongs to app.")

    const sessionID = await mainSession(directory)
    mains.add(sessionID)
    await launch(sessionID, `resume ${epic.id}`)
    const card = await reportSays(sessionID, new RegExp(`(?:✅ dev-rover▸ DONE|🟥 dev-rover▸ STOPPED) - ${epic.id}`))
    assert.match(card, new RegExp(`^✅ dev-rover▸ DONE - ${epic.id} · Routed resume$`, "m"))
    assert.equal((await localTracker.fetch(id)).status, "done")
    const texts = await messages(sessionID)
    assert.ok(!texts.some((text) => text.includes("repositories that were not found")), texts.join("\n"))
    assert.ok(devBriefs.some((brief) => brief.changeRequest.some((finding) => finding.source === "plan-amendment")), "the resumed child addressed the Plan amendment")
    const appLeg = devBriefs.find((brief) => brief.leg?.number === 2)
    assert.ok(appLeg, "the amended second leg ran")
    assert.deepEqual(appLeg.repos.map((repo) => repo.repo), ["app"], "the amended second leg ran on app, not legacy")
  })

  it("shows PARTLY DONE when a container ends with work items left and none stopped", async () => {
    const { epic, ids } = await containerOf("Cyclic greetings", ["Say hi", "Say bye"])
    await tracker.link(ids[0]!, ids[1]!, "blocks")
    await tracker.link(ids[1]!, ids[0]!, "blocks")
    const sessionID = await mainSession()

    await launch(sessionID, `run ${epic} --parallel-work-items=1`)

    const card = await reportSays(sessionID, new RegExp(`🟥 dev-rover▸ PARTLY DONE - ${epic}`))
    assert.match(card, new RegExp(`^🟥 dev-rover▸ PARTLY DONE - ${epic} · Cyclic greetings$`, "m"))
    assert.match(card, new RegExp(`^\\*\\*${epic}\\*\\*: 0 of 2 work items done\\.$`, "m"))
    assert.match(card, /^Not started:$/m)
    assert.match(card, new RegExp(`^- ${ids[0]}: blocked by ${ids[1]}$`, "m"))
    assert.match(card, new RegExp(`^- ${ids[1]}: blocked by ${ids[0]}$`, "m"))
    assert.match(card, /^\*\*Time\*\* — .+ in this session\.$/m)
    assert.match(card, /^\*\*What do I do now\?\*\*$/m)
    assert.match(card, new RegExp(`^1\\. ↻︎ \\*\\*Resume the container\\*\\* — once the stops are sorted out, \`/dev-rover resume ${epic}\` goes on with what is left\\.$`, "m"))
    launched.delete(sessionID)
  })
})
