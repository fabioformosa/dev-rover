import assert from "node:assert/strict"
import { mkdirSync, writeFileSync } from "node:fs"
import path from "node:path"
import { describe, it } from "node:test"
import { commitFile, git, gitFixture } from "../support/git.ts"
import {
  RELEASE_ITEM,
  REPORT,
  WAIT_TIMEOUT,
  WORK_ITEM,
  chatReply,
  childrenOf,
  commandReport,
  effectiveDirectory,
  fixtureRoots,
  fx,
  host,
  issues,
  launch,
  mainSession,
  messages,
  planned,
  requestsOf,
  state,
  tracker,
  until,
} from "../support/plugin-host.ts"

describe("plugin in OpenCode - release and MCP tracker", { timeout: 1_500_000 }, () => {
  it("places release check, preview and publish children in their assigned directories", async () => {
    const id = await planned("Fixture release", RELEASE_ITEM)
    const sessionID = await mainSession()
    state.script = (request) => {
      const reply = commandReport(request)
      if (reply) return reply
      const text = JSON.stringify(request.body.messages)
      if (text.includes(`dev-rover ${id} · release check`)) return { text: '{"ok":true}' }
      if (text.includes(`dev-rover ${id} · release preview`)) return { text: '{"preview":"fixture snapshot v0.0.1"}' }
      if (text.includes(`dev-rover ${id} · release publish`)) return { text: '{"status":"published","summary":"fixture snapshot","artifacts":[{"name":"fixture","version":"0.0.1"}]}' }
      return { text: REPORT }
    }
    await launch(sessionID, `run ${id}`)
    // A run posts its stage lines while its tool call is open; they reach the session when the call
    // closes, so the release line is read once the run is done.
    const texts = await until("the released run to finish", async () => {
      const all = await messages(sessionID)
      return all.some((text) => text.includes(`${id} is done`)) ? all : undefined
    }, WAIT_TIMEOUT)
    assert.ok(texts.some((text) => text.includes("dev-rover▸ release - of app: published — fixture snapshot")), texts.join("\n"))
    assert.ok(texts.some((text) => text.includes(`🟥 dev-rover▸ approval - merge ${id}`) && text.includes("fixture snapshot v0.0.1")))
    const children = await childrenOf(sessionID)
    const worker = children.find((child) => child.title?.endsWith(" · dev turn #1"))
    assert.ok(worker)
    const releases = children.filter((child) => child.title?.includes(" · release "))
    assert.deepEqual(releases.map((child) => child.title?.split(" · ").at(-1)).sort((a, b) => (a ?? "").localeCompare(b ?? "")), ["release check app", "release preview app", "release publish app"])
    for (const child of releases) {
      const expected: string = child.title?.includes("release check") ? fx.project : path.normalize(worker.location.directory)
      assert.equal(path.normalize(child.location.directory), expected)
      assert.equal(effectiveDirectory(requestsOf(child.id)[0]!), expected)
    }
    const closed = (await tracker.markers(id)).find((marker) => marker.marker === "Closed")
    assert.match(JSON.stringify(closed?.data ?? {}), /"version":"0\.0\.1"/)
  })
  it("records a release check placement failure and retries the check only on resume", async () => {
    const id = await planned("Resume release preflight", RELEASE_ITEM)
    const sessionID = await mainSession()
    const remoteBefore = fx.remoteMain()
    state.script = (request) => commandReport(request) ?? { text: REPORT }
    state.placementFault = (session) => session.title === `dev-rover · ${id} · release check app` ? { ...session, parentID: undefined } : session
    try {
      await launch(sessionID, `run ${id}`)
      await until("the release check placement stop", async () => (await messages(sessionID))
        .find((text) => text.includes(`${id} stopped: could not place releaser check`)), WAIT_TIMEOUT)
      await until("the stopped checkpoint", async () => (await tracker.markers(id)).find((marker) => marker.marker === "Stopped"), WAIT_TIMEOUT)
      const children = await childrenOf(sessionID)
      assert.deepEqual(children.map((child) => child.title), [`dev-rover · ${id} · release check app`])
      assert.deepEqual(requestsOf(children[0]!.id), [])
    } finally {
      state.placementFault = undefined
    }

    const resumedID = await mainSession()
    state.script = (request) => commandReport(request) ?? { text: '{"ok":false,"reason":"fixture release not permitted"}' }
    await launch(resumedID, `resume ${id}`)
    await until("the retried preflight refusal", async () => (await messages(resumedID))
      .find((text) => text.includes(`${id} stopped:`) && text.includes("fixture release not permitted")), WAIT_TIMEOUT)
    const children = await childrenOf(resumedID)
    assert.deepEqual(children.map((child) => child.title), [`dev-rover · ${id} · release check app`])
    assert.equal(effectiveDirectory(requestsOf(children[0]!.id)[0]!), fx.project)
    assert.equal(fx.remoteMain(), remoteBefore)
  })
  it("runs a work item of a tracker reached through MCP tools, with an adapter that is only configuration", async () => {
    const other = gitFixture("mcp-app")
    fixtureRoots.push(other.root)
    mkdirSync(path.join(other.project, ".dev-rover", "adapters", "fake-issues"), { recursive: true })
    writeFileSync(path.join(other.project, ".dev-rover", "adapters", "fake-issues", "preset.jsonc"), JSON.stringify({
      port: "tracker",
      extends: "mcp",
      options: {
        server: "fake-tracker",
        operations: {
          fetch: { tool: "get_issue", args: { key: "{id}" }, map: { id: "key", title: "title", status: "status", description: "description" } },
          transition: { tool: "set_status", args: { key: "{id}", status: "{state}" } },
          comment: { tool: "add_comment", args: { key: "{id}", body: "{body}" } },
          comments: { tool: "list_comments", args: { key: "{id}" }, select: "comments" },
        },
      },
    }))
    commitFile(other.project, ".dev-rover/config.jsonc", JSON.stringify({
      tracker: { adapter: "fake-issues", states: { ready: "Ready", in_progress: "In Progress", in_review: "In Review", done: "Done", blocked: "Blocked" } },
      run: { reviewers: [] },
    }))
    commitFile(other.project, ".dev-rover/repo.jsonc", JSON.stringify({ checks: [{ id: "node", run: "node --version" }], vcs: { main_branch: "main" } }))
    git(other.project, "push", "--quiet", "origin", "HEAD:main")
    issues.set("FT-1", { title: "Say hello", status: "Ready", description: WORK_ITEM, comments: ["**[dev-rover] Planned**"] })
    state.script = (request) => commandReport(request) ?? { text: REPORT }
    const sessionID = await mainSession(other.project)

    await launch(sessionID, "run FT-1")

    await until("the run to finish", async () => ((await host.session.get({ sessionID })).title === "✅ FT-1 · Say hello" ? true : undefined))
    assert.equal(issues.get("FT-1")!.status, "Done")
    const markers = issues.get("FT-1")!.comments.map((c) => /\*\*\[dev-rover\] ([^*]+)\*\*/.exec(c)?.[1])
    assert.deepEqual(markers, ["Planned", "Started", "Review report", "Merge ready", "Merged", "Closed"], "no independent reviewer, so no Reviews marker")
    assert.match(issues.get("FT-1")!.comments[1]!, /```dev-rover-data\n\{/)

    state.script = commandReport
    await host.session.command({ sessionID, name: "dev-rover", text: "doctor" })
    const report = await chatReply(sessionID, "/dev-rover doctor")
    assert.match(report, /✓ tracker +fake-issues → mcp \(preset .*\) · MCP server fake-tracker: 4 tools found/)
  })
})
