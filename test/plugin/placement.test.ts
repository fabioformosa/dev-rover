import assert from "node:assert/strict"
import { mkdirSync, writeFileSync } from "node:fs"
import path from "node:path"
import { describe, it } from "node:test"
import { LocalMdTracker } from "../../src/adapters/local-md.ts"
import { git, gitFixture } from "../support/git.ts"
import {
  REPORT,
  type SessionInfo,
  WAIT_TIMEOUT,
  WORK_ITEM,
  assistantSays,
  childrenOf,
  commandReport,
  effectiveDirectory,
  fixtureRoots,
  fx,
  history,
  host,
  launch,
  mainSession,
  messages,
  planned,
  requestsOf,
  state,
  templates,
  tracker,
  until,
} from "../support/plugin-host.ts"

describe("plugin in OpenCode - placement", { timeout: 1_500_000 }, () => {
  it("moves a native child into a Git worktree without moving the parent or losing the link", async () => {
    const worktree = path.join(fx.root, "native-child-worktree")
    git(fx.project, "worktree", "add", "--quiet", "--detach", worktree)
    const parentID = await mainSession()
    const child = await host.session.create({ parentID, location: { directory: worktree }, title: "Placement probe" })
    assert.equal(path.normalize(child.location.directory), fx.project)

    await host.session.move({ sessionID: child.id, directory: worktree })
    await host.session.wait({ sessionID: child.id })

    const children = await childrenOf(parentID)
    assert.deepEqual(children.map(({ id }) => id), [child.id])
    assert.equal(children[0]?.parentID, parentID)
    assert.equal(path.normalize(children[0]!.location.directory), worktree)
    assert.equal(path.normalize((await host.session.get({ sessionID: parentID })).location.directory), fx.project)
  })
  it("stops before the worktree when the check is missing, without opening a form", async () => {
    const preflight = gitFixture("preflight")
    fixtureRoots.push(preflight.root)
    const directory = preflight.project
    mkdirSync(path.join(directory, ".dev-rover"))
    writeFileSync(path.join(directory, ".dev-rover", "config.jsonc"), JSON.stringify({
      tracker: { adapter: "local-md", options: { dir: "tasks" } },
      run: { reviewers: [] },
    }))
    const localTracker = new LocalMdTracker({ dir: path.join(directory, "tasks"), prefix: "DR", templates })
    const { id } = await localTracker.create({ title: "Preflight a greeting", description: WORK_ITEM })
    await localTracker.transition(id, "ready")
    await localTracker.comment(id, "Planned", "**[dev-rover] Planned**")
    const sessionID = await mainSession(directory, "Run preflight")
    state.script = commandReport

    await launch(sessionID, `run ${id}`)
    const card = await assistantSays(sessionID, /No check is declared for the project/)

    assert.match(card, /A local check is the command that proves a change did not break the repository/)
    assert.ok(card.includes("Set the check in the repository's main checkout"))
    assert.match(card, /\/dev-rover resume/)
    assert.deepEqual(await host.session.form.list({ sessionID }), [], "no form was opened")
    assert.equal((await host.permission.list({ sessionID })).length, 0, "the launch approval was answered, not pending")
    assert.equal((await localTracker.fetch(id)).status, "blocked")
  })
  it("resumes in a new chat without reparenting previous workers", async () => {
    const id = await planned("Resume the review")
    const sessionID = await mainSession()
    state.script = (request) => commandReport(request) ?? { text: REPORT }
    state.placementFault = (session) => session.title === `dev-rover · ${id} · coordinator turn #1`
      ? { ...session, location: { ...session.location, directory: fx.project } }
      : session
    try {
      await launch(sessionID, `run ${id}`)
      await until("the failed review placement", async () => (await messages(sessionID))
        .find((text) => text.includes(`${id} stopped: could not place coordinator`) && text.includes(`is at ${fx.project}`)), WAIT_TIMEOUT)
      await until("the stopped checkpoint", async () => (await tracker.markers(id)).find((marker) => marker.marker === "Stopped"), WAIT_TIMEOUT)
    } finally {
      state.placementFault = undefined
    }
    const original = await childrenOf(sessionID)
    const dev = original.find((child) => child.title?.endsWith(" · dev turn #1"))
    assert.ok(dev)
    assert.ok((await messages(dev.id)).includes(REPORT))
    const failed = original.find((child) => child.title?.endsWith(" · coordinator turn #1"))
    assert.ok(failed)
    assert.deepEqual(requestsOf(failed.id), [])

    const resumedID = await mainSession()
    await launch(resumedID, `resume ${id}`)
    await until("the resumed run to finish", async () => (await messages(resumedID)).find((text) => text.includes(`${id} is done`)), WAIT_TIMEOUT)
    const resumed = await childrenOf(resumedID)
    assert.equal(resumed.length, 1)
    assert.match(resumed[0]!.title ?? "", / · coordinator turn #1$/)
    assert.equal(resumed[0]!.location.directory, dev.location.directory)
    assert.deepEqual((await childrenOf(sessionID)).map((child) => child.id), original.map((child) => child.id))
  })
  it("routes assignments in native children and falls back after a correctly placed router gives an invalid answer", async () => {
    const { id } = await tracker.create({ title: "Say hi", description: WORK_ITEM })
    await tracker.transition(id, "ready")
    await tracker.comment(id, "Planned", "**[dev-rover] Planned**")
    const ROUTED = JSON.stringify({ layer: "eco", reason: "a one-line greeting" })
    state.script = (request) => {
      const reply = commandReport(request)
      const input = JSON.stringify(request.body.messages)
      if (reply) return reply
      if (!input.includes("dev-rover — Model router")) return { text: REPORT }
      return { text: input.includes(String.raw`\"role\": \"coordinator\"`) ? "no decision" : ROUTED }
    }
    const sessionID = await mainSession()

    await launch(sessionID, `run ${id} --drive-mode=cruise`)

    await until("the run to finish", async () => ((await tracker.fetch(id)).status === "done" ? true : undefined))
    const texts = await until("the done message", async () => {
      const all = await messages(sessionID)
      return all.some((t) => t.includes(`${id} is done`)) ? all : undefined
    })
    const line = texts.find((t) => t.includes("⇄ dev-rover▸ model router - dev turn #1 → fake/fast (eco) — a one-line greeting"))
    assert.ok(line, texts.join("\n"))
    const router = /router session (\S+)/.exec(line)![1]!
    const children = await childrenOf(sessionID)
    const routers = children.filter((child) => child.title?.includes(" · router · "))
    assert.equal(routers.length, 2)
    assert.ok(routers.some((child) => child.id === router))
    for (const child of routers) {
      assert.equal(path.normalize(child.location.directory), fx.project)
      assert.equal(effectiveDirectory(requestsOf(child.id)[0]!), fx.project)
      assert.ok(requestsOf(child.id).every((r) => !r.body.tools?.length))
    }
    const context = JSON.stringify(await history(router))
    assert.ok(context.includes("a one-line greeting"), "the reason stays in the router's session")
    assert.ok(texts.some((text) => text.includes("the router could not classify coordinator") && text.includes("cruise is used")), texts.join("\n"))
    assert.ok(texts.some((t) => /Drive mode: \*\*cruise\*\* \(flag --drive-mode\)/.test(t)), "the confirmation names the drive mode")
  })
  it("stops on a router placement failure instead of falling back to a worker", async () => {
    const id = await planned("Fail to link a router")
    const sessionID = await mainSession()
    state.script = (request) => commandReport(request) ?? { text: REPORT }
    state.placementFault = (session) => session.title?.startsWith(`dev-rover · ${id} · router ·`) ? { ...session, parentID: undefined } : session
    try {
      await launch(sessionID, `run ${id} --drive-mode=cruise`)
      await until("a stopped router placement", async () => (await messages(sessionID))
        .find((text) => text.includes(`${id} stopped: could not place router`) && text.includes("not linked")), WAIT_TIMEOUT)
      await until("the stopped checkpoint", async () => (await tracker.markers(id)).find((marker) => marker.marker === "Stopped"), WAIT_TIMEOUT)
      assert.equal((await tracker.fetch(id)).status, "blocked")
      const children = await childrenOf(sessionID)
      assert.equal(children.length, 1)
      assert.match(children[0]!.title ?? "", / · router · dev turn #1$/)
      assert.deepEqual(requestsOf(children[0]!.id), [])
      assert.deepEqual(await history(children[0]!.id), [])
      const standalone = (await host.session.list({ parentID: null, search: `dev-rover · ${id} ·` })).data as SessionInfo[]
      assert.ok(standalone.every((session) => session.id === sessionID))
    } finally {
      state.placementFault = undefined
    }
  })
})
