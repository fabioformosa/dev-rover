import assert from "node:assert/strict"
import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { describe, it } from "node:test"
import type { Clock } from "../../src/adapters/ci-ops.ts"
import type { ToolCaller } from "../../src/adapters/invokers.ts"
import { createCi, createTracker, resolveAdapter, type AdapterContext } from "../../src/adapters/registry.ts"
import { loadTemplates } from "../../src/template/index.ts"
import { testConfig } from "../support/fakes.ts"

/**
 * The built-in presets against answers recorded from the real MCP servers (Atlassian Rovo MCP and
 * the Jenkins MCP, November 2026), trimmed to what the presets read.
 */

const CLOUD = "acme.atlassian.net"

const JIRA_ISSUE = {
  data: {
    appliedContentFormat: "markdown", id: "647562", key: "MOSS-2801",
    fields: {
      summary: "[rename] messages-extractor: adopt the new name in sample-order-ui",
      description: "## Summary\n\nRename.\n\n## Context\n\nC.\n\n## Acceptance criteria\n\n- no owned-message reference is left\n\n## Tasks\n\n- [ ] t\n\n## Testability\n\n**Steps**\n1. s",
      status: { name: "Ready for Development", statusCategory: { name: "To Do" } },
      issuetype: { id: "10005", name: "Task" },
      labels: ["agentic"],
      parent: { id: "647397", key: "MOSS-2789", fields: { summary: "Messages: naming, configuration and developer experience" } },
      issuelinks: [
        { id: "194784", type: { name: "Relates", inward: "relates to", outward: "relates to" }, inwardIssue: { key: "MOSS-2796" } },
        { id: "194827", type: { name: "Blocks", inward: "is blocked by", outward: "blocks" }, inwardIssue: { key: "MOSS-2790" } },
        { id: "194876", type: { name: "Blocks", inward: "is blocked by", outward: "blocks" }, outwardIssue: { key: "MOSS-2820" } },
      ],
    },
  },
}

const TRANSITIONS = {
  data: {
    transitions: [
      { id: "51", name: "In Progress", to: { name: "In Progress" } },
      { id: "131", name: "Done", to: { name: "Done" } },
      { id: "161", name: "In Review", to: { name: "Ready for Sign-off" } },
      { id: "171", name: "Ready for Development", to: { name: "Ready for Development" } },
    ],
  },
}

/** Newest first, as asked; markdown brackets escaped, as Jira gives them back. */
const COMMENTS = {
  data: {
    total: 3, isLast: true, appliedContentFormat: "markdown",
    comments: [
      { id: "3", body: "**\\[dev-rover\\] Started**\n\ndev-rover started on MOSS-2801\n\n```dev-rover-data\n{\"v\":1,\"seq\":1,\"status\":\"active\"}\n```" },
      { id: "2", body: "Looks good to me." },
      { id: "1", body: "**\\[dev-rover\\] Planned**\n\nReady." },
    ],
  },
}

function recorder(answers: Record<string, unknown | ((args: Record<string, unknown>) => unknown)>) {
  const calls: Array<{ server: string; tool: string; args: Record<string, unknown> }> = []
  const caller: ToolCaller = {
    call: async (server, tool, args) => {
      calls.push({ server, tool, args: args as Record<string, unknown> })
      const answer = answers[tool]
      if (answer === undefined) throw new Error(`no recording for ${tool}`)
      return JSON.stringify(typeof answer === "function" ? (answer as (a: Record<string, unknown>) => unknown)(args as Record<string, unknown>) : answer)
    },
    tools: async () => Object.keys(answers),
  }
  return { caller, calls }
}

function context(edit: Parameters<typeof testConfig>[0], tools: ToolCaller): AdapterContext {
  const dir = mkdtempSync(path.join(tmpdir(), "dev-rover-presets-"))
  const config = testConfig(edit)
  return { projectDir: dir, repoDir: () => dir, templates: loadTemplates(config.plan.templates, { projectDir: ".", requireAcceptanceCriteria: true }), config, tools }
}

const jira = (tools: ToolCaller) => createTracker(context((c) => {
  c.tracker.adapter = "jira"
  c.tracker.options = { cloudId: CLOUD, project: "MOSS", site: "acme.atlassian.net" }
}, tools))

describe("preset jira", () => {
  it("reads a work item: type, parent, the issues that block it, the criteria from its section", async () => {
    const { caller, calls } = recorder({ getJiraIssue: JIRA_ISSUE })

    const task = await jira(caller).fetch("MOSS-2801")

    assert.equal(calls[0]!.server, "atlassian-jira")
    assert.deepEqual(calls[0]!.args, { cloudId: CLOUD, issueIdOrKey: "MOSS-2801", view: "evidence", responseContentFormat: "markdown" })
    assert.equal(task.title, "[rename] messages-extractor: adopt the new name in sample-order-ui")
    assert.equal(task.type, "Task")
    assert.equal(task.status, "Ready for Development")
    assert.equal(task.parent, "MOSS-2789")
    assert.deepEqual(task.blockedBy, ["MOSS-2790"])
    assert.deepEqual(task.acceptanceCriteria, ["no owned-message reference is left"])
    assert.equal(task.url, "https://acme.atlassian.net/browse/MOSS-2801")
  })

  it("moves a work item through the transition that leads to the state", async () => {
    const { caller, calls } = recorder({ executeRead: TRANSITIONS, transitionJiraIssue: { data: { status: "Ready for Sign-off" } } })

    await jira(caller).transition("MOSS-2801", "Ready for Sign-off")

    assert.deepEqual(calls[0]!.args, { name: "listJiraIssueTransitions", cloudId: CLOUD, inputs: { issueIdOrKey: "MOSS-2801" } })
    assert.deepEqual(calls[1]!.args, { cloudId: CLOUD, issueIdOrKey: "MOSS-2801", transitionId: "161" })
  })

  it("reads its markers back oldest first, with the data, though Jira escapes the brackets", async () => {
    const { caller, calls } = recorder({ listJiraIssueComments: COMMENTS })

    const markers = await jira(caller).markers("MOSS-2801")

    assert.equal(calls[0]!.args.orderBy, "-created")
    assert.deepEqual(markers.map((m) => m.marker), ["Planned", "Started"])
    assert.deepEqual(markers[1]!.data, { v: 1, seq: 1, status: "active" })
    assert.match(markers[1]!.body, /^\*\*\[dev-rover\] Started\*\*/)
  })

  it("comments, creates, updates and links with the tools of the server", async () => {
    const { caller, calls } = recorder({
      addOrEditJiraIssueComment: { data: { commentId: "9" } },
      createJiraIssue: { data: { key: "MOSS-3000", fields: { status: { name: "Draft" } } } },
      editJiraIssue: { data: {} },
      executeWrite: { data: {} },
    })
    const tracker = jira(caller)

    await tracker.comment("MOSS-2801", "Merged", "**[dev-rover] Merged**\n\nOn main.", { seq: 2 })
    const created = await tracker.create({ title: "Export", description: "## Summary\n\nX.", parent: "MOSS-2789" })
    await tracker.create({ type: "Epic", title: "Billing", description: "## Summary\n\nY." })
    await tracker.update("MOSS-3000", { title: "Export CSV", description: "## Summary\n\nZ." })
    await tracker.link("MOSS-3000", "MOSS-2801", "blocks")

    assert.match(String(calls[0]!.args.commentBody), /```dev-rover-data\n\{"seq":2\}\n```$/)
    assert.deepEqual(created, { id: "MOSS-3000", status: "Draft" })
    assert.deepEqual(calls[1]!.args, { cloudId: CLOUD, projectKey: "MOSS", summary: "Export", issueType: "Story", description: "## Summary\n\nX.", parent: "MOSS-2789" })
    assert.equal(calls[2]!.args.issueType, "Epic")
    assert.equal(calls[2]!.args.parent, undefined)
    assert.deepEqual(calls[3]!.args.fields, { summary: "Export CSV", description: "## Summary\n\nZ." })
    assert.deepEqual(calls[4]!.args, { name: "createJiraIssueLink", cloudId: CLOUD, inputs: { linkType: "Blocks", inwardIssue: "MOSS-3000", outwardIssue: "MOSS-2801" } })
  })

  it("lists the children of a container with what a container run needs", async () => {
    const { caller, calls } = recorder({ searchJiraIssuesUsingJql: { data: { isLast: true, issues: [{ key: "MOSS-2801", fields: JIRA_ISSUE.data.fields }] } } })

    const children = await jira(caller).children("MOSS-2789")

    assert.equal(calls[0]!.args.jql, "parent = MOSS-2789 ORDER BY Rank ASC")
    assert.deepEqual(children.map((c) => [c.id, c.status, c.blockedBy]), [["MOSS-2801", "Ready for Development", ["MOSS-2790"]]])
  })

  it("needs the site and the project from the configuration", () => {
    assert.throws(() => resolveAdapter("tracker", { adapter: "jira", options: {} }, { projectDir: ".", packages: [] }), /needs options\.cloudId, options\.project/)
  })
})

describe("preset jenkins", () => {
  const JOB = "Platform And Billing/admin-ui"
  const SHA = "27c95cf84a3991eea16c940287c72d70b985ecd0"
  /** The console of build n: the pipeline library is checked out first, then the repository. */
  const console = (sha: string) => ({ result: `Obtained Jenkinsfile from ${sha}\nChecking out Revision 1ba848789ca97f96377cb04e2b83957e647a55db (master)\nChecking out Revision ${sha} (master)` })
  const clock = (): Clock => {
    let now = 0
    return { now: () => now, sleep: async (ms) => void (now += ms) }
  }

  function ci(builds: Array<{ number: number; building: boolean; result: string | null; sha: string }>, log = "") {
    let look = 0
    const { caller, calls } = recorder({
      // Each look at the build gives the next state of the list: the build list is the timeline.
      get_build: () => {
        const build = builds[Math.min(look++, builds.length - 1)]!
        return { number: build.number, building: build.building, result: build.result, url: `https://ci.test/job/admin-ui/job/master/${build.number}/` }
      },
      get_build_console_output: (args: Record<string, unknown>) => (args.pattern === "Obtained Jenkinsfile from" ? console(builds.find((b) => b.number === args.number)!.sha) : { result: log }),
    })
    const ctx = context((c) => {
      c.ci.adapter = "jenkins"
      c.ci.options = { job: JOB }
    }, caller)
    return { port: createCi({ ...ctx }, ctx.config, ctx.projectDir, clock())!, calls }
  }

  it("waits for the build of exactly the pushed commit, on the branch job", async () => {
    const { port, calls } = ci([
      { number: 136, building: false, result: "SUCCESS", sha: "0000000000000000000000000000000000000000" },
      { number: 137, building: true, result: null, sha: SHA },
      { number: 137, building: false, result: "SUCCESS", sha: SHA },
    ])

    const result = await port.waitFor({ repo: ".", sha: SHA, branch: "master" })

    assert.deepEqual(result, { result: "success", url: "https://ci.test/job/admin-ui/job/master/137/" })
    assert.deepEqual(calls[0]!.args, { fullname: `${JOB}/master` })
    assert.ok(calls.some((call) => call.tool === "get_build" && call.args.number === 137), "then it follows that build by number")
  })

  it("reports a red build with the relevant lines of its log", async () => {
    const { port, calls } = ci([{ number: 140, building: false, result: "FAILURE", sha: SHA }], "ERROR: 2 tests failed\nFinished: FAILURE")

    const result = await port.waitFor({ repo: ".", sha: SHA, branch: "release/1.0" })

    assert.equal(result.result, "failure")
    assert.equal(result.logTail, "ERROR: 2 tests failed\nFinished: FAILURE")
    assert.equal(calls[0]!.args.fullname, `${JOB}/release%2F1.0`)
  })

  it("needs the job from the configuration", () => {
    assert.throws(() => resolveAdapter("ci", { adapter: "jenkins", options: {} }, { projectDir: ".", packages: [] }), /needs options\.job/)
  })
})
