import assert from "node:assert/strict"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs"
import path from "node:path"
import { setTimeout as sleep } from "node:timers/promises"
import { describe, it } from "node:test"
import { LocalMdTracker } from "../../src/adapters/local-md.ts"
import { commitFile, git, gitFixture } from "../support/git.ts"
import {
  type PermissionRequest,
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
  host,
  launch,
  launched,
  llm,
  mainSession,
  messages,
  noticeLines,
  pendingNotices,
  planned,
  reportSays,
  requestsOf,
  root,
  state,
  templates,
  tracker,
  until,
} from "../support/plugin-host.ts"

describe("plugin in OpenCode — run pipeline", { timeout: 1_500_000 }, () => {
  it("runs a planned work item: confirmation, worker sessions, merge gate, push, done", async () => {
    const { id } = await tracker.create({ title: "Say hello", description: WORK_ITEM })
    await tracker.transition(id, "ready")
    await tracker.comment(id, "Planned", "**[dev-rover] Planned**")
    const sessionID = await mainSession(fx.project, "main", false)
    const holdDev = Promise.withResolvers<void>()
    const remoteBefore = fx.remoteMain()
    const firstDev = Promise.withResolvers<SessionInfo>()
    state.script = async (request) => {
      const requester = String(request.headers["x-session-id"])
      if (requester === sessionID) return commandReport(request) ?? { text: "Worker update received." }
      if (request.body.messages?.some((m) => m.role === "tool")) return { text: REPORT }
      const session = await host.session.get({ sessionID: requester })
      if (session.title?.includes(" · dev turn #")) {
        firstDev.resolve(session)
        await holdDev.promise
        return { tool: { name: "fixture_edit", input: {} } }
      }
      return { text: REPORT }
    }
    const command = `run ${id} --reviewers=code`
    const gate = (action: string) => until(`the ${action} gate`, async () =>
      (await host.permission.list({ sessionID }) as readonly PermissionRequest[]).find((request) => request.action === `dev-rover.${action}` && request.resources.includes(id)), WAIT_TIMEOUT)

    try {
      await launch(sessionID, command)
      const approval = await gate("run")
      assert.equal(await until("the launch beacon", async () => {
        const title = (await host.session.get({ sessionID })).title
        return title === `🟥 ${id} · launch confirmation · Say hello` ? title : undefined
      }, WAIT_TIMEOUT), `🟥 ${id} · launch confirmation · Say hello`)
      assert.equal((await host.session.active())[sessionID]?.type, "running", "the session stays busy while the run works")
      assert.deepEqual(await childrenOf(sessionID), [])
      await host.permission.reply({ sessionID, requestID: approval.id, decision: "once" })

      const dev = await until("the first dev request", () => Promise.race([firstDev.promise, sleep(50).then(() => undefined)]), WAIT_TIMEOUT)
      const worktree = path.normalize(dev.location.directory)
      assert.equal(dev.parentID, sessionID)
      assert.notEqual(worktree, fx.project)
      assert.match(git(worktree, "branch", "--show-current"), /^dev-rover\//)
      assert.equal(effectiveDirectory(requestsOf(dev.id)[0]!), worktree)
      // A run's stage lines wait in the inbox while the open call works; the title is the in-run
      // surface, and the lines reach the transcript when the call closes.
      assert.equal((await host.session.get({ sessionID })).title, `⚙️ ${id} · development #1 · Say hello`)
      const pending = (await pendingNotices(sessionID))
        .filter((item) => item.type === "synthetic")
        .map((item) => item.payload.text ?? "")
      assert.ok(pending.some((line) => line.includes(`▶️ dev-rover▸ run ${id} - development, turn 1`)), pending.join("\n"))
      assert.ok(pending.some((line) => line.includes("▶️ dev-rover▸ dev turn #1 - worker started")), pending.join("\n"))
      holdDev.resolve()

      const merge = await gate("merge")
      assert.equal(await until("the merge beacon", async () => {
        const title = (await host.session.get({ sessionID })).title
        return title === `🟥 ${id} · merge approval · Say hello` ? title : undefined
      }, WAIT_TIMEOUT), `🟥 ${id} · merge approval · Say hello`)
      assert.equal(fx.remoteMain(), remoteBefore, "the automatic parent turn did not approve the merge")
      assert.equal(readFileSync(path.join(worktree, "greeting.txt"), "utf8"), "Hello from the worker!\n")
      assert.equal(existsSync(path.join(fx.project, "greeting.txt")), false)
      const children = await childrenOf(sessionID)
      assert.deepEqual(children.map((child) => child.title?.split(" · ").at(-1)).sort((a, b) => (a ?? "").localeCompare(b ?? "")), ["coordinator turn #1", "dev turn #1", "reviewer.code turn #1"])
      for (const child of children) {
        assert.equal(path.normalize(child.location.directory), worktree)
        assert.ok((await messages(child.id)).includes(REPORT), child.title ?? child.id)
      }
      await host.permission.reply({ sessionID, requestID: merge.id, decision: "once" })
    } finally {
      holdDev.resolve()
    }

    const texts = await until("the done message", async () => {
      const all = await messages(sessionID)
      return all.some((t) => t.includes(`${id} is done`)) ? all : undefined
    })
    assert.ok(texts.some((t) => t.includes(`🟥 dev-rover▸ approval - run ${id}\n\n`)))
    // The stage lines the run posted while its call was open are in the transcript by the time the
    // closing card is, with the turn's duration and the checks' pass total.
    const notices = await noticeLines(sessionID)
    assert.ok(notices.some((line) => line.includes(`▶️ dev-rover▸ run ${id} - development, turn 1`)), notices.join("\n"))
    assert.ok(notices.some((line) => line.includes(`✅ dev-rover▸ dev turn #1 - worker DONE`) && /· (?:<1s|\d)/.test(line)), notices.join("\n"))
    assert.ok(notices.some((line) => line.includes("running checks")), notices.join("\n"))
    assert.ok(notices.some((line) => line.includes("✓ dev-rover▸ checks -") && line.includes("total")), notices.join("\n"))
    assert.deepEqual((await tracker.markers(id)).map((m) => m.marker), ["Planned", "Started", "Reviews", "Review report", "Merge ready", "Merged", "Closed"])
    const dev = await firstDev.promise
    assert.ok(llm.requests.some((r) => r.headers["x-session-id"] === dev.id && JSON.stringify(r.body.messages).includes("RED-GREEN-MARKER")), "the dev worker has its skill in context")
    await host.session.wait({ sessionID })
    const mainRequests = requestsOf(sessionID)
    assert.deepEqual(mainRequests[0]!.body.tools?.map((t) => t.function?.name), ["dev_rover_run"], "the run request offers only the run tool")
    assert.ok(mainRequests.slice(1).every((r) => (r.body.tools?.length ?? 0) === 0))
    assert.match(await assistantSays(sessionID, new RegExp(`✅ dev-rover▸ DONE - ${id}`)), /is done/)
    assert.equal(path.normalize((await host.session.get({ sessionID })).location.directory), fx.project)
    assert.equal(git(fx.origin, "branch", "--list", "dev-rover/*"), "")
    assert.equal((await host.session.get({ sessionID })).title, `✅ ${id} · Say hello`)
    await host.session.command({ sessionID, name: "dev-rover", text: `status ${id}` })
    assert.match(await assistantSays(sessionID, new RegExp(`\\*\\*${id}\\*\\* Say hello — done`)), /done/)
    await host.session.prompt({ sessionID, text: "What tools are available now?" })
    await host.session.wait({ sessionID })
    assert.ok(requestsOf(sessionID).at(-1)?.body.tools?.length)
  })

  it("answers a check a worker runs again on unchanged content, without running it", async () => {
    const id = await planned("Say hello twice")
    const sessionID = await mainSession(fx.project, "main")
    const toolResults = (requester: string) => (requestsOf(requester).at(-1)?.body.messages ?? []).filter((m) => m.role === "tool").map((m) => String(m.content))
    let dev: string | undefined
    state.script = async (request) => {
      const requester = String(request.headers["x-session-id"])
      if (requester === sessionID) return commandReport(request) ?? { text: "Worker update received." }
      const session = await host.session.get({ sessionID: requester })
      const done = request.body.messages?.filter((m) => m.role === "tool").length ?? 0
      // The repository's instructions say "run the checks before finishing": the dev worker runs the check twice.
      if (session.title?.includes(" · dev turn #") && done < 2) {
        dev = requester
        return { tool: { name: "shell", input: { command: "node --version" } } }
      }
      return { text: REPORT }
    }

    await launch(sessionID, `run ${id} --reviewers=none`)
    await until("the done message", async () => (await messages(sessionID)).some((text) => text.includes(`${id} is done`)))

    assert.ok(dev, "the dev worker ran")
    const [first, second] = toolResults(dev)
    assert.match(first!, /v\d+\./, "the first run went through")
    assert.match(second!, /already passed on exactly the content of this worktree[\s\S]+v\d+\./, "the second one was answered")
  })

  it("shows the task title and effective flag values in chat before launch approval", async () => {
    const directory = mkdtempSync(path.join(root, "run-preview-"))
    mkdirSync(path.join(directory, ".dev-rover"))
    writeFileSync(path.join(directory, ".dev-rover", "release.txt"), "fake-release-credential")
    writeFileSync(path.join(directory, ".dev-rover", "config.jsonc"), JSON.stringify({
      tracker: { adapter: "local-md", options: { dir: "tasks" } },
      run: { max_dev_turns: 4, reviewers: [] },
      release: { params: { kind: "snapshot", token: "fake-inline-token", custom: "{file:release.txt}" } },
    }))
    writeFileSync(path.join(directory, ".dev-rover", "repo.jsonc"), JSON.stringify({ checks: [{ id: "node", run: "node --version" }] }))
    const localTracker = new LocalMdTracker({ dir: path.join(directory, "tasks"), prefix: "DR", templates })
    const { id } = await localTracker.create({ title: "Preview a greeting", description: WORK_ITEM })
    await localTracker.transition(id, "ready")
    const { id: sessionID } = await host.session.create({ title: "Run preview", location: { directory }, model: { providerID: "fake", id: "fast" } })
    state.script = commandReport

    await launch(sessionID, `run ${id} --max-dev-turns=2 --release.bump=minor`)
    const runCall = await until("the run's tool call", async () => (await host.session.context({ sessionID }) as ReadonlyArray<{ id: string; content?: Array<{ type: string; name?: string; id?: string }> }>)
      .flatMap((message) => (message.content ?? []).map((part) => ({ messageID: message.id, part })))
      .find(({ part }) => part.type === "tool" && part.name === "dev_rover_run"), WAIT_TIMEOUT)
    const permission = await until("the run approval", async () => (await host.permission.list({ sessionID }))[0], WAIT_TIMEOUT)
    assert.equal(permission.action, "dev-rover.run")
    assert.deepEqual(permission.resources, [id])
    assert.equal((permission as { source?: { type: string } }).source?.type, "tool", "the approval belongs to the run's tool call")
    assert.deepEqual(permission.source, { type: "tool", messageID: runCall.messageID, id: runCall.part.id }, "the approval belongs to the run's call")
    await host.permission.reply({ sessionID, requestID: permission.id, decision: "reject" })
    const preview = await until("the launch preview in the run log", async () => (await messages(sessionID)).find((text) => text.includes(`dev-rover▸ approval - run ${id}`)), WAIT_TIMEOUT)
    assert.ok(preview.startsWith(`🟥 dev-rover▸ approval - run ${id}\n\n`), preview)
    assert.ok(preview.includes(`**${id}** · Preview a greeting`), preview)
    assert.match(preview, /Effective run parameters/)
    assert.match(preview, /--max-dev-turns=2\s+flag --max-dev-turns/)
    assert.match(preview, /--review-gate=must-fix\s+default/)
    assert.match(preview, /--reviewers=none\s+\.dev-rover[/\\]config\.jsonc/)
    assert.match(preview, /--release\.kind=snapshot\s+\.dev-rover[/\\]config\.jsonc/)
    assert.match(preview, /--release\.bump=minor\s+flag --release\.bump/)
    assert.match(preview, /--release\.token=\[redacted\]/)
    assert.match(preview, /--release\.custom=\[redacted\]\s+\.dev-rover[/\\]config\.jsonc/)
    assert.doesNotMatch(`${preview}\n${JSON.stringify(permission.metadata)}`, /fake-(?:release-credential|inline-token)/)
    const refused = await assistantSays(sessionID, /NOT STARTED/)
    assert.match(refused, new RegExp(`^⏸️ dev-rover▸ NOT STARTED - ${id}$`, "m"))
    assert.match(refused, /launch was not confirmed/)
    assert.match(refused, /^\*\*What do I do now\?\*\*$/m)
    assert.match(refused, new RegExp(`^1\\. ▸ \\*\\*Run it again\\*\\* — \`/dev-rover run ${id}\` again, after you confirm the launch$`, "m"))
    assert.equal((await localTracker.fetch(id)).status, "ready")
  })

  it("shows BROKEN OFF when the engine throws after the run checkpoint became active", async () => {
    const other = gitFixture("broken-off")
    fixtureRoots.push(other.root)
    const localTracker = new LocalMdTracker({ dir: path.join(other.project, "tasks"), prefix: "DR", templates })
    const { id } = await localTracker.create({ title: "Break the workspace", description: WORK_ITEM })
    await localTracker.transition(id, "ready")
    await localTracker.comment(id, "Planned", "**[dev-rover] Planned**")
    mkdirSync(path.join(other.project, ".dev-rover"), { recursive: true })
    commitFile(other.project, ".dev-rover/config.jsonc", JSON.stringify({
      tracker: { adapter: "local-md", options: { dir: "tasks" } },
      run: { reviewers: [] },
    }))
    commitFile(other.project, ".dev-rover/repo.jsonc", JSON.stringify({ checks: [{ id: "node", run: "node --version" }], vcs: { main_branch: "main" } }))
    // A file where the default ../worktrees directory belongs makes workspace creation fail after the active checkpoint.
    writeFileSync(path.join(other.root, "worktrees"), "not a directory")
    git(other.project, "push", "--quiet", "origin", "HEAD:main")
    const sessionID = await mainSession(other.project)
    state.script = commandReport

    await launch(sessionID, `run ${id}`)

    const card = await reportSays(sessionID, new RegExp(`🟥 dev-rover▸ BROKEN OFF - ${id}`))
    assert.match(card, new RegExp(`^🟥 dev-rover▸ BROKEN OFF - ${id}$`, "m"))
    assert.match(card, /^\*\*What happened\*\* — .+/m)
    assert.match(card, /^\*\*What do I do now\?\*\*$/m)
    assert.match(card, new RegExp(`^1\\. ↻︎ \\*\\*Resume the run\\*\\* — \`/dev-rover resume ${id}\` goes on from the last checkpoint\\.$`, "m"))
    launched.delete(sessionID)
  })
})
