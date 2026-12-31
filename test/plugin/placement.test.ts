import assert from "node:assert/strict"
import path from "node:path"
import { describe, it } from "node:test"
import { git } from "../support/git.ts"
import {
  REPORT,
  WAIT_TIMEOUT,
  childrenOf,
  commandReport,
  fx,
  host,
  launch,
  mainSession,
  messages,
  planned,
  requestsOf,
  state,
  tracker,
  until,
} from "../support/plugin-host.ts"

describe("plugin in OpenCode — placement", { timeout: 1_500_000 }, () => {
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
})