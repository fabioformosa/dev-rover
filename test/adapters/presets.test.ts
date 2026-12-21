import assert from "node:assert/strict"
import { mkdirSync, readFileSync, writeFileSync } from "node:fs"
import path from "node:path"
import { describe, it } from "node:test"
import { Ajv } from "ajv"
import { parse } from "jsonc-parser"
import type { Clock, OperationCi } from "../../src/adapters/ci-ops.ts"
import type { ToolCaller } from "../../src/adapters/invokers.ts"
import { createCi, createTracker, resolveAdapter, type AdapterContext } from "../../src/adapters/registry.ts"
import { captureFields } from "../../src/config/capture-fields.ts"
import { capture } from "../../src/engine/capture.ts"
import { acceptanceCriteria, loadTemplate, loadTemplates, routeOf, splitSections } from "../../src/template/index.ts"
import { testConfig } from "../support/fakes.ts"
import { tempDir } from "../support/temp.ts"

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

/** The same issue read with `responseContentFormat: "html"`: a panel, a task list and a numbered `<ol>` route. */
const HTML_ISSUE = JSON.parse(readFileSync(new URL("../fixtures/jira-issue-html.json", import.meta.url), "utf8")) as unknown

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

/** The ids the Jira statuses of the fixtures have: the same for every account, unlike their names. */
const STATUS_IDS: Record<string, string> = {
  Draft: "10018", Ready: "10026", "In Progress": "3", "In Review": "10095", Done: "10004",
  "Ready for Sign-off": "10019", "Ready for Development": "10094",
}

/** What `listJiraStatuses` answers for one configured state name. */
const statusOf = (args: Record<string, unknown>) => {
  const name = String((args.inputs as Record<string, unknown>).statusIdOrName)
  return { data: { mode: "status", statuses: [{ id: STATUS_IDS[name] ?? "", name, category: "new", scope: "GLOBAL" }] } }
}

/** `executeRead` answers both the status lookup and the transition list. */
const executeRead = (transitions: unknown) => (args: Record<string, unknown>) =>
  args.name === "listJiraStatuses" ? statusOf(args) : transitions

/** The answer of a Jira issue whose status the account shows translated, as `getJiraIssue` gives it: no id. */
const localizedIssue = () => {
  const issue = structuredClone(JIRA_ISSUE) as { data: { fields: Record<string, unknown> } }
  issue.data.fields.status = { name: "Bozza", statusCategory: { name: "Da fare" } }
  return issue
}

/** What the JQL search by key answers for an issue in Draft: the status id `getJiraIssue` omits. */
const JIRA_STATUS = { data: { issues: [{ key: "MOSS-2801", fields: { status: { name: "Bozza", id: "10018" } } }] } }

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
  const dir = tempDir("dev-rover-presets-")
  const config = testConfig(edit)
  return { projectDir: dir, repoDir: () => dir, templates: loadTemplates(config.plan.templates, { projectDir: ".", requireAcceptanceCriteria: true }), config, tools }
}

const jira = (tools: ToolCaller, edit: Parameters<typeof testConfig>[0] = () => {}) => createTracker(context((c) => {
  c.tracker.adapter = "jira"
  c.tracker.options = { cloudId: CLOUD, project: "MOSS", site: "acme.atlassian.net" }
  edit(c)
}, tools))

/** The Jira reads the sprint resolution needs, recorded as the Atlassian MCP shapes them. */
function jiraRead(options: { boards?: unknown[]; sprints?: Record<string, unknown[]>; transitions?: unknown }) {
  return (args: Record<string, unknown>): unknown => {
    if (args.name === "listJiraStatuses") return statusOf(args)
    if (args.name === "listJiraBoards") return { data: { boards: options.boards ?? [] } }
    if (args.name === "listJiraBoardSprints") {
      const boardId = String((args.inputs as Record<string, unknown>).boardId)
      return { data: { sprints: options.sprints?.[boardId] ?? [] } }
    }
    return options.transitions
  }
}

/** Paginated Jira board and sprint reads, returning pages for the requested startAt. */
function paginatedJiraRead(options: {
  boards?: unknown[]
  sprints?: Record<string, unknown[]>
  pageSize?: number
  sprintPageSize?: number
  transitions?: unknown
}) {
  const page = (items: unknown[], startAt: number, size: number) => {
    const values = items.slice(startAt, startAt + size)
    return { data: { startAt, maxResults: size, total: items.length, isLast: startAt + values.length >= items.length, values } }
  }
  return (args: Record<string, unknown>): unknown => {
    if (args.name === "listJiraStatuses") return statusOf(args)
    const inputs = (args.inputs ?? {}) as Record<string, unknown>
    const startAt = typeof inputs.startAt === "number" ? inputs.startAt : 0
    if (args.name === "listJiraBoards") return page(options.boards ?? [], startAt, options.pageSize ?? 50)
    if (args.name === "listJiraBoardSprints") {
      const boardId = String(inputs.boardId)
      return page(options.sprints?.[boardId] ?? [], startAt, options.sprintPageSize ?? 50)
    }
    return options.transitions
  }
}

const BOARDS = [
  { id: 10, name: "Alpha Board", type: "scrum" },
  { id: 20, name: "Beta Board", type: "scrum" },
  { id: 30, name: "Kanban Board", type: "kanban" },
]

const ACTIVE_BOTH = {
  "10": [{ id: 101, name: "Sprint 1", state: "active" }, { id: 102, name: "Shared Sprint", state: "future" }],
  "20": [{ id: 201, name: "Shared Sprint", state: "active" }, { id: 202, name: "Sprint 2", state: "future" }],
  "30": [{ id: 301, name: "Kanban Sprint", state: "active" }],
}

const CREATED_ISSUE = { data: { key: "MOSS-3000", fields: { status: { name: "Draft" } } } }

describe("preset jira", () => {
  it("reads a work item: type, parent, the issues that block it, the criteria from its section", async () => {
    const { caller, calls } = recorder({
      getJiraIssue: JIRA_ISSUE,
      // The status id the JQL search adds: no configured state has it, so the name stays as reported.
      searchJiraIssuesUsingJql: { data: { issues: [{ fields: { status: { name: "Ready for Development", id: "10094" } } }] } },
    })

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
    assert.equal(jira(caller).descriptionFormat, "markdown")
  })

  it("reads and writes descriptions as HTML when description_format is html", async () => {
    const { caller, calls } = recorder({
      getJiraIssue: HTML_ISSUE,
      createJiraIssue: { data: { key: "MOSS-3000", fields: { status: { name: "Draft", id: "10018" } } } },
      editJiraIssue: { data: {} },
    })
    const tracker = jira(caller, (c) => { c.tracker.options.description_format = "html" })

    const task = await tracker.fetch("MOSS-2801")
    await tracker.create({ title: "Export", description: "<h2>Summary</h2>\n\n<p>X.</p>" })
    await tracker.update("MOSS-3000", { title: "Export", description: "<h2>Summary</h2>\n\n<p>Y.</p>" })

    assert.equal(tracker.descriptionFormat, "html")
    assert.equal(calls[0]!.args.responseContentFormat, "html")
    assert.equal(calls.find((call) => call.tool === "createJiraIssue")!.args.contentFormat, "html")
    assert.equal(calls.find((call) => call.tool === "editJiraIssue")!.args.contentFormat, "html")
    assert.deepEqual(task.acceptanceCriteria, ["no owned-message reference is left", "the build is green"])
  })

  it("reads the recorded HTML payload back to sections, criteria and route", async () => {
    const { caller } = recorder({ getJiraIssue: HTML_ISSUE })
    const tracker = jira(caller, (c) => { c.tracker.options.description_format = "html" })
    const template = loadTemplate("builtin:work-item-html", ".")

    const task = await tracker.fetch("MOSS-2801")

    assert.deepEqual(splitSections(task.description).sections.map((section) => section.title), ["Summary", "Context", "Acceptance criteria", "Route", "Tasks"])
    assert.deepEqual(acceptanceCriteria(template, task.description), ["no owned-message reference is left", "the build is green"])
    assert.deepEqual(routeOf(template, task.description)?.legs.map((leg) => [leg.repos, leg.release, leg.summary]), [
      [["billing-model"], true, "adds the currency"],
      [["billing-service", "web-portal"], false, "show the currency"],
    ])
  })

  it("rejects a description_format it does not know when the adapter is created", () => {
    assert.throws(
      () => jira(recorder({}).caller, (c) => { c.tracker.options.description_format = "bogus" }),
      /options\.description_format must be "markdown" or "html"/,
    )
  })

  it("keeps the description format through capture defaults", () => {
    const port = jira(recorder({}).caller, (c) => {
      c.tracker.options.description_format = "html"
      c.tracker.options.capture = { fields: [{ key: "sprint", prompt: "Sprint", default: "active" }] }
    })

    assert.equal(port.descriptionFormat, "html")
  })

  it("moves a work item through the transition that leads to the state", async () => {
    const { caller, calls } = recorder({ executeRead: executeRead(TRANSITIONS), transitionJiraIssue: { data: { status: "Ready for Sign-off" } } })

    await jira(caller).transition("MOSS-2801", "Ready for Sign-off")

    const listed = calls.find((call) => call.tool === "executeRead" && call.args.name === "listJiraIssueTransitions")
    assert.deepEqual(listed!.args, {
      name: "listJiraIssueTransitions", cloudId: CLOUD, inputs: { issueIdOrKey: "MOSS-2801" },
      responseFields: ["transitions.id", "transitions.to.id", "transitions.to.name"],
    })
    const moved = calls.find((call) => call.tool === "transitionJiraIssue")
    assert.deepEqual(moved!.args, { cloudId: CLOUD, issueIdOrKey: "MOSS-2801", transitionId: "161" })
  })

  it("reports a translated status under the configured name", async () => {
    const { caller } = recorder({ getJiraIssue: localizedIssue(), searchJiraIssuesUsingJql: JIRA_STATUS, executeRead: executeRead(undefined) })

    const task = await jira(caller).fetch("MOSS-2801")

    assert.equal(task.status, "Draft")
  })

  it("fills a declared capture default on a creation that names no placement, such as an explore container", async () => {
    const { caller, calls } = recorder({
      createJiraIssue: { data: { key: "MOSS-3000", fields: { status: { name: "Bozza", id: "10018" } } } },
      executeRead: jiraRead({
        boards: [{ id: 10, name: "Alpha Board", type: "scrum" }],
        sprints: { "10": [{ id: 101, name: "Sprint 1", state: "active" }] },
      }),
    })
    const port = jira(caller, (c) => {
      c.tracker.options.capture = { fields: [{ key: "sprint", prompt: "Sprint", default: "active" }] }
    })

    await port.create({ title: "Epic", description: "Container" })

    const created = calls.find((call) => call.tool === "createJiraIssue")
    assert.equal(created!.args.assignToSprint, "101")
  })

  it("keeps a value the creation gives over the declared default", async () => {
    const { caller, calls } = recorder({
      createJiraIssue: { data: { key: "MOSS-3000", fields: { status: { name: "Bozza", id: "10018" } } } },
      executeRead: executeRead(undefined),
    })
    const port = jira(caller, (c) => {
      c.tracker.options.capture = { fields: [{ key: "sprint", prompt: "Sprint", default: "active" }] }
    })

    await port.create({ title: "Export", description: "X", sprint: "Sprint 12" })

    const created = calls.find((call) => call.tool === "createJiraIssue")
    assert.equal(created!.args.assignToSprint, "Sprint 12")
  })

  it("reads a created item's translated status as the configured name", async () => {
    const { caller } = recorder({
      createJiraIssue: { data: { key: "MOSS-3000", fields: { status: { name: "Bozza", id: "10018" } } } },
      executeRead: executeRead(undefined),
    })

    assert.deepEqual(await jira(caller).create({ title: "Export", description: "X" }), { id: "MOSS-3000", status: "Draft" })
  })

  it("picks the transition by destination id when the account shows translated names", async () => {
    const translated = { data: { transitions: [{ id: "42", name: "Avvia", to: { id: "10094", name: "Pronto per lo sviluppo" } }] } }
    const { caller, calls } = recorder({ executeRead: executeRead(translated), transitionJiraIssue: { data: {} } })

    await jira(caller, (c) => { c.tracker.states.ready = "Ready for Development" }).transition("MOSS-2801", "Ready for Development")

    assert.ok(calls.some((call) => call.tool === "executeRead" && call.args.name === "listJiraStatuses"
      && (call.args.inputs as Record<string, unknown>).statusIdOrName === "Ready for Development"))
    assert.equal(calls.find((call) => call.tool === "transitionJiraIssue")!.args.transitionId, "42")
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
      searchJiraIssuesUsingJql: JIRA_STATUS,
      editJiraIssue: { data: {} },
      executeWrite: { data: {} },
    })
    const tracker = jira(caller)

    await tracker.comment("MOSS-2801", "Merged", "**[dev-rover] Merged**\n\nOn main.", { seq: 2 })
    const created = await tracker.create({ title: "Export", description: "## Summary\n\nX.", parent: "MOSS-2789" })
    await tracker.create({ type: "Epic", title: "Billing", description: "## Summary\n\nY." })
    await tracker.update("MOSS-3000", { title: "Export CSV", description: "## Summary\n\nZ." })
    await tracker.link("MOSS-3000", "MOSS-2801", "blocks")

    const creates = calls.filter((call) => call.tool === "createJiraIssue")
    assert.match(String(calls[0]!.args.commentBody), /```dev-rover-data\n\{"seq":2,"dev-rover-marker":"Merged"\}\n```$/)
    assert.deepEqual(created, { id: "MOSS-3000", status: "Draft" })
    assert.deepEqual(creates[0]!.args, { cloudId: CLOUD, projectKey: "MOSS", summary: "Export", issueType: "Story", description: "## Summary\n\nX.", parent: "MOSS-2789" })
    assert.equal(creates[1]!.args.issueType, "Epic")
    assert.equal(creates[1]!.args.parent, undefined)
    assert.deepEqual(calls.find((call) => call.tool === "editJiraIssue")!.args, {
      cloudId: CLOUD, issueIdOrKey: "MOSS-3000", fields: { summary: "Export CSV", description: "## Summary\n\nZ." },
    })
    assert.deepEqual(calls.find((call) => call.tool === "executeWrite")!.args, { name: "createJiraIssueLink", cloudId: CLOUD, inputs: { linkType: "Blocks", inwardIssue: "MOSS-3000", outwardIssue: "MOSS-2801" } })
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

  it("declares parent, assignee, sprint and board for capture, and the project config replaces the list", () => {
    const resolve = (capture?: unknown) => resolveAdapter("tracker", {
      adapter: "jira",
      options: { cloudId: CLOUD, project: "MOSS", ...(capture === undefined ? {} : { capture }) },
    }, { projectDir: ".", packages: [] })

    const fields = captureFields(resolve().options, "jira")
    assert.deepEqual(fields.map((field) => field.key), ["parent", "assignee", "sprint", "board"])
    assert.equal(fields[3]!.required, false)
    assert.equal(fields[3]!.values, undefined)
    assert.deepEqual(captureFields(resolve({ fields: [{ key: "sprint", prompt: "Sprint" }] }).options, "jira").map((field) => field.key), ["sprint"])
  })

  it("places a created issue with parent, assignee and the sprint by name, and reports a failed assignment", async () => {
    const { caller, calls } = recorder({
      createJiraIssue: { data: { key: "MOSS-3000", fields: { status: { name: "Draft" } }, sprintAssignment: { assigned: false } } },
    })

    const created = await jira(caller).create({
      title: "Export", description: "## Summary\n\nX.", parent: "MOSS-2789", assignee: "joe@acme.test", sprint: "Sprint 7",
    })

    assert.deepEqual(created, { id: "MOSS-3000", status: "Draft", warnings: ["sprint not assigned"] })
    assert.deepEqual(calls[0]!.args, {
      cloudId: CLOUD, projectKey: "MOSS", summary: "Export", issueType: "Story", description: "## Summary\n\nX.",
      parent: "MOSS-2789", assignee: "joe@acme.test", assignToSprint: "Sprint 7",
    })
  })

  it("does not warn when the sprint was assigned, and omits the answers nobody gave", async () => {
    const { caller, calls } = recorder({
      createJiraIssue: { data: { key: "MOSS-3001", fields: { status: { name: "Draft" } }, sprintAssignment: { assigned: true } } },
    })

    assert.deepEqual(await jira(caller).create({ title: "Export", description: "X" }), { id: "MOSS-3001", status: "Draft" })
    assert.equal("parent" in calls[0]!.args, false)
    assert.equal("assignee" in calls[0]!.args, false)
    assert.equal("assignToSprint" in calls[0]!.args, false)
  })

  it("reports a failed sprint assignment that the response places beside the issue data", async () => {
    const { caller } = recorder({
      createJiraIssue: { data: { key: "MOSS-3002", fields: { status: { name: "Draft" } } }, sprintAssignment: { assigned: false } },
    })

    assert.deepEqual(await jira(caller).create({ title: "Export", description: "X", sprint: "Sprint 7" }),
      { id: "MOSS-3002", status: "Draft", warnings: ["sprint not assigned"] })
  })

  it("resolves sprint active automatically on the only Scrum board with an active sprint", async () => {
    const { caller, calls } = recorder({
      createJiraIssue: CREATED_ISSUE,
      executeRead: jiraRead({
        boards: [{ id: 10, name: "Alpha Board", type: "scrum" }, { id: 30, name: "Kanban Board", type: "kanban" }],
        sprints: {
          "10": [{ id: 101, name: "Sprint 1", state: "active" }],
          "30": [{ id: 301, name: "Kanban Sprint", state: "active" }],
        },
      }),
    })

    await jira(caller).create({ title: "Export", description: "X", sprint: "active" })

    const created = calls.find((call) => call.tool === "createJiraIssue")
    assert.equal(created!.args.assignToSprint, "101")
    assert.deepEqual(calls.filter((call) => call.tool === "executeRead").map((call) => call.args.name),
      ["listJiraBoards", "listJiraBoardSprints"])
  })

  it("uses the only board with an active sprint when several Scrum boards match the project", async () => {
    const { caller, calls } = recorder({
      createJiraIssue: CREATED_ISSUE,
      executeRead: jiraRead({
        boards: BOARDS,
        sprints: {
          "10": [{ id: 101, name: "Sprint 1", state: "future" }],
          "20": [{ id: 201, name: "Sprint 2", state: "active" }],
          "30": [{ id: 301, name: "Kanban Sprint", state: "active" }],
        },
      }),
    })

    await jira(caller).create({ title: "Export", description: "X", sprint: "active" })

    assert.equal(calls.find((call) => call.tool === "createJiraIssue")!.args.assignToSprint, "201")
  })

  it("resolves sprint active on an explicit board by name or numeric ID to its active sprint ID", async () => {
    const { caller, calls } = recorder({
      createJiraIssue: CREATED_ISSUE,
      executeRead: jiraRead({ boards: BOARDS, sprints: ACTIVE_BOTH }),
    })
    const tracker = jira(caller)

    await tracker.create({ title: "By name", description: "X", board: "Alpha Board", sprint: "active" })
    await tracker.create({ title: "By ID", description: "X", board: "20", sprint: "active" })

    const creates = calls.filter((call) => call.tool === "createJiraIssue")
    assert.deepEqual(creates.map((call) => call.args.assignToSprint), ["101", "201"])
    assert.ok(creates.every((call) => call.args.assignToSprint !== "active"))
  })

  it("applies tracker.options.board when a creation names no board, and an explicit board answer wins", async () => {
    const { caller, calls } = recorder({
      createJiraIssue: CREATED_ISSUE,
      executeRead: jiraRead({ boards: BOARDS, sprints: ACTIVE_BOTH }),
    })
    const port = jira(caller, (c) => {
      c.tracker.options.board = "Alpha Board"
      c.tracker.options.capture = { fields: [{ key: "sprint", prompt: "Sprint", default: "active" }] }
    })

    await port.create({ title: "Container", description: "X" })
    await port.create({ title: "Explicit", description: "X", board: "Beta Board" })

    const creates = calls.filter((call) => call.tool === "createJiraIssue")
    assert.deepEqual(creates.map((call) => call.args.assignToSprint), ["101", "201"])
  })

  it("resolves the board through tracker.options.board for a captured answer, and a captured board wins", async () => {
    const { caller, calls } = recorder({ createJiraIssue: CREATED_ISSUE, executeRead: jiraRead({ boards: BOARDS, sprints: ACTIVE_BOTH }) })
    const ctx = context((c) => {
      c.tracker.adapter = "jira"
      c.tracker.options = { cloudId: CLOUD, project: "MOSS", board: "Alpha Board" }
      c.tracker.options.capture = {
        fields: [{ key: "sprint", prompt: "Sprint", default: "active" }, { key: "board", prompt: "Board" }],
      }
    }, caller)
    const tracker = createTracker(ctx)
    const deps = {
      config: ctx.config, tracker, trackerOptions: ctx.config.tracker.options, adapter: "jira",
      gate: { approve: async () => true },
    }

    const fromDefault = await capture({ ...deps, ask: async () => ({ sprint: "active", board: "" }) }, "Export", { title: "Export" })
    const fromAnswer = await capture({ ...deps, ask: async () => ({ sprint: "active", board: "Beta Board" }) }, "Export", { title: "Export" })

    assert.equal(fromDefault.status, "written")
    assert.equal(fromAnswer.status, "written")
    assert.deepEqual(calls.filter((call) => call.tool === "createJiraIssue").map((call) => call.args.assignToSprint), ["101", "201"])
  })

  it("resolves a captured board and active sprint from live paginated data.values envelopes and creates once", async () => {
    const { caller, calls } = recorder({
      createJiraIssue: CREATED_ISSUE,
      executeRead: paginatedJiraRead({
        boards: [{ id: 831, name: "Scrum Board - P&B", type: "scrum" }],
        sprints: {
          "831": [
            { id: 1011, name: "Sprint 1", state: "closed" },
            { id: 1012, name: "Sprint 2", state: "active" },
          ],
        },
      }),
    })
    const ctx = context((c) => {
      c.tracker.adapter = "jira"
      c.tracker.options = { cloudId: CLOUD, project: "MOSS", board: "Scrum Board - P&B" }
      c.tracker.options.capture = {
        fields: [{ key: "sprint", prompt: "Sprint" }, { key: "board", prompt: "Board" }],
      }
    }, caller)
    const tracker = createTracker(ctx)
    const deps = {
      config: ctx.config, tracker, trackerOptions: ctx.config.tracker.options, adapter: "jira",
      gate: { approve: async () => true },
    }

    const result = await capture({ ...deps, ask: async () => ({ sprint: "active", board: "" }) }, "Export", { title: "Export" })

    assert.equal(result.status, "written")
    const creates = calls.filter((call) => call.tool === "createJiraIssue")
    assert.equal(creates.length, 1)
    assert.equal(creates[0]!.args.assignToSprint, "1012")
  })

  it("collects every board page with an advancing startAt and finds a board by name or numeric ID on a later page", async () => {
    const boards = [
      { id: 10, name: "Board 1", type: "scrum" },
      { id: 20, name: "Board 2", type: "scrum" },
      { id: 30, name: "Board 3", type: "scrum" },
      { id: 40, name: "Late Board", type: "scrum" },
      { id: 50, name: "Last Board", type: "scrum" },
    ]
    const { caller, calls } = recorder({
      createJiraIssue: CREATED_ISSUE,
      executeRead: paginatedJiraRead({
        boards, pageSize: 2,
        sprints: {
          "40": [{ id: 401, name: "Late Active", state: "active" }],
          "50": [{ id: 501, name: "Last Active", state: "active" }],
        },
      }),
    })
    const tracker = jira(caller)

    await tracker.create({ title: "By name", description: "X", board: "Late Board", sprint: "active" })
    await tracker.create({ title: "By ID", description: "X", board: "50", sprint: "active" })

    const creates = calls.filter((call) => call.tool === "createJiraIssue")
    assert.deepEqual(creates.map((call) => call.args.assignToSprint), ["401", "501"])
    const boardCalls = calls.filter((call) => call.tool === "executeRead" && call.args.name === "listJiraBoards")
    assert.deepEqual(
      boardCalls.map((call) => ((call.args.inputs ?? {}) as Record<string, unknown>).startAt),
      [undefined, 2, 4, undefined, 2, 4],
    )
  })

  it("detects duplicate board names across pages before create", async () => {
    const boards = [
      { id: 10, name: "Shared Board", type: "scrum" },
      { id: 20, name: "Other", type: "scrum" },
      { id: 30, name: "Shared Board", type: "scrum" },
    ]
    const { caller, calls } = recorder({
      createJiraIssue: CREATED_ISSUE,
      executeRead: paginatedJiraRead({ boards, pageSize: 2, sprints: ACTIVE_BOTH }),
    })

    await assert.rejects(
      jira(caller).create({ title: "Export", description: "X", board: "Shared Board", sprint: "active" }),
      (error: Error) => {
        assert.match(error.message, /Shared Board \(ID 10\)/)
        assert.match(error.message, /Shared Board \(ID 30\)/)
        return true
      },
    )
    assert.equal(calls.some((call) => call.tool === "createJiraIssue"), false)
  })

  it("collects all 84 sprints across pages with state all, matching active and exact name or ID on later pages", async () => {
    const sprints = Array.from({ length: 84 }, (_, index) => ({
      id: 1000 + index,
      name: `Sprint ${index + 1}`,
      state: index === 60 ? "active" : "future",
    }))
    const { caller, calls } = recorder({
      createJiraIssue: CREATED_ISSUE,
      executeRead: paginatedJiraRead({
        boards: [{ id: 831, name: "Scrum Board - P&B", type: "scrum" }],
        sprints: { "831": sprints },
      }),
    })
    const tracker = jira(caller)

    await tracker.create({ title: "Active", description: "X", board: "831", sprint: "active" })
    await tracker.create({ title: "Name", description: "X", board: "831", sprint: "Sprint 75" })
    await tracker.create({ title: "Id", description: "X", board: "831", sprint: "1083" })

    const creates = calls.filter((call) => call.tool === "createJiraIssue")
    assert.deepEqual(creates.map((call) => call.args.assignToSprint), ["1060", "1074", "1083"])
    const sprintCalls = calls.filter((call) => call.tool === "executeRead" && call.args.name === "listJiraBoardSprints")
    assert.equal(sprintCalls.length, 6, "three creations, two pages each")
    assert.ok(sprintCalls.every((call) => (call.args.inputs as Record<string, unknown>).state === "all"))
    assert.deepEqual(
      sprintCalls.slice(0, 2).map((call) => (call.args.inputs as Record<string, unknown>).startAt),
      [undefined, 50],
    )
  })

  it("detects duplicate sprint names across pages before create", async () => {
    const sprints = Array.from({ length: 84 }, (_, index) => ({
      id: 1000 + index,
      name: index === 0 || index === 60 ? "Shared Sprint" : `Sprint ${index + 1}`,
      state: index === 0 ? "active" : "future",
    }))
    const { caller, calls } = recorder({
      createJiraIssue: CREATED_ISSUE,
      executeRead: paginatedJiraRead({
        boards: [{ id: 831, name: "Scrum Board - P&B", type: "scrum" }],
        sprints: { "831": sprints },
      }),
    })

    await assert.rejects(
      jira(caller).create({ title: "Export", description: "X", board: "831", sprint: "Shared Sprint" }),
      (error: Error) => {
        assert.match(error.message, /Shared Sprint \(ID 1000\)/)
        assert.match(error.message, /Shared Sprint \(ID 1060\)/)
        return true
      },
    )
    assert.equal(calls.some((call) => call.tool === "createJiraIssue"), false)
  })

  it("rejects malformed or stalled paginated board and sprint lookups before create", async () => {
    const scenarios: Array<[string, (args: Record<string, unknown>) => unknown, string]> = [
      ["board values not a list", (args) => args.name === "listJiraBoards"
        ? { data: { startAt: 0, total: 1, isLast: true, values: "not-a-list" } }
        : paginatedJiraRead({ sprints: ACTIVE_BOTH })(args), "listJiraBoards"],
      ["sprint values not a list", (args) => args.name === "listJiraBoardSprints"
        ? { data: { startAt: 0, total: 1, isLast: true, values: { id: 1 } } }
        : paginatedJiraRead({ boards: BOARDS })(args), "listJiraBoardSprints"],
      ["board startAt stalled", (args) => args.name === "listJiraBoards"
        ? { data: { startAt: 0, total: 2, isLast: false, values: [{ id: 10, name: "Alpha Board", type: "scrum" }] } }
        : paginatedJiraRead({ sprints: ACTIVE_BOTH })(args), "listJiraBoards"],
      ["sprint startAt stalled", (args) => args.name === "listJiraBoardSprints"
        ? { data: { startAt: 0, total: 2, isLast: false, values: [{ id: 101, name: "Sprint 1", state: "active" }] } }
        : paginatedJiraRead({ boards: BOARDS })(args), "listJiraBoardSprints"],
    ]
    for (const [label, executeRead, name] of scenarios) {
      const { caller, calls } = recorder({ createJiraIssue: CREATED_ISSUE, executeRead })
      await assert.rejects(
        jira(caller).create({ title: "Export", description: "X", board: "Alpha Board", sprint: "active" }),
        (error: Error) => {
          assert.match(error.message, new RegExp(`operation "${label.startsWith("board") ? "boards" : "sprints"}"`), label)
          assert.match(error.message, label.endsWith("stalled")
            ? /pagination startAt did not advance/
            : /pagination items at "data\.values" must be a list/, label)
          return true
        },
        label,
      )
      assert.equal(calls.some((call) => call.tool === "createJiraIssue"), false, `${label}: no issue created`)
      assert.ok(calls.some((call) => call.tool === "executeRead" && call.args.name === name), `${label}: ${name} was called`)
    }
  })

  it("accepts its pagination declarations in the preset schema", () => {
    const schema = JSON.parse(readFileSync(new URL("../../schema/preset.schema.json", import.meta.url), "utf8")) as object
    const preset = parse(readFileSync(new URL("../../presets/jira/preset.jsonc", import.meta.url), "utf8")) as unknown
    const validate = new Ajv({ allErrors: true, strict: false }).compile(schema)

    assert.equal(validate(preset), true, JSON.stringify(validate.errors))
  })

  it("resolves the sprint through every known board response shape and rejects malformed ones", async () => {
    const accepted: Array<[string, unknown]> = [
      ["a bare array", BOARDS],
      ["data.boards array", { data: { boards: BOARDS } }],
      ["data.boards.values array", { data: { boards: { values: BOARDS } } }],
      ["top-level values array", { values: BOARDS }],
      ["live data.values envelope", { data: { startAt: 0, maxResults: 50, total: BOARDS.length, isLast: true, values: BOARDS } }],
    ]
    const malformed: Array<[string, unknown]> = [
      ["data.boards string", { data: { boards: "not-a-list" } }],
      ["data.boards object without values", { data: { boards: {} } }],
      ["data.boards.values string", { data: { boards: { values: "not-a-list" } } }],
    ]
    const reads = (answer: unknown) => (args: Record<string, unknown>) =>
      args.name === "listJiraBoards" ? answer : jiraRead({ boards: [], sprints: ACTIVE_BOTH })(args)

    for (const [label, response] of accepted) {
      const { caller, calls } = recorder({ createJiraIssue: CREATED_ISSUE, executeRead: reads(response) })
      const tracker = jira(caller, (c) => { c.tracker.options.board = "Alpha Board" })

      await tracker.create({ title: "Export", description: "X", sprint: "active" })

      const created = calls.find((call) => call.tool === "createJiraIssue")
      assert.ok(created, `creation proceeds with ${label}`)
      assert.equal(created.args.assignToSprint, "101", `sprint resolved from ${label}`)
    }

    for (const [label, response] of malformed) {
      const { caller, calls } = recorder({ createJiraIssue: CREATED_ISSUE, executeRead: reads(response) })
      const tracker = jira(caller, (c) => { c.tracker.options.board = "Alpha Board" })

      await assert.rejects(tracker.create({ title: "Export", description: "X", sprint: "active" }),
        /^Error: Jira board lookup must answer a list$/, `malformed ${label} rejected`)
      assert.equal(calls.some((call) => call.tool === "createJiraIssue"), false, `no issue created for ${label}`)
    }
  })

  it("aborts before create when two Scrum boards have active sprints and no board is given", async () => {
    const { caller, calls } = recorder({
      createJiraIssue: CREATED_ISSUE,
      executeRead: jiraRead({ boards: BOARDS, sprints: ACTIVE_BOTH }),
    })

    await assert.rejects(jira(caller).create({ title: "Export", description: "X", sprint: "active" }), (error: Error) => {
      assert.match(error.message, /Alpha Board \(ID 10\)/)
      assert.match(error.message, /Beta Board \(ID 20\)/)
      assert.match(error.message, /board must be provided/i)
      return true
    })
    assert.equal(calls.some((call) => call.tool === "createJiraIssue"), false)
  })

  it("aborts before create when two Scrum boards have active sprints even if one has two active sprints", async () => {
    const { caller, calls } = recorder({
      createJiraIssue: CREATED_ISSUE,
      executeRead: jiraRead({
        boards: BOARDS,
        sprints: {
          "10": [
            { id: 101, name: "Sprint 1", state: "active" },
            { id: 103, name: "Sprint 2", state: "active" },
          ],
          "20": [{ id: 201, name: "Sprint 3", state: "active" }],
        },
      }),
    })

    await assert.rejects(jira(caller).create({ title: "Export", description: "X", sprint: "active" }), (error: Error) => {
      assert.match(error.message, /Alpha Board \(ID 10\)/)
      assert.match(error.message, /Beta Board \(ID 20\)/)
      assert.match(error.message, /board must be provided/i)
      return true
    })
    assert.equal(calls.some((call) => call.tool === "createJiraIssue"), false)
  })

  it("aborts before create when the only board with active sprints has more than one and no board is given", async () => {
    const { caller, calls } = recorder({
      createJiraIssue: CREATED_ISSUE,
      executeRead: jiraRead({
        boards: BOARDS,
        sprints: {
          "10": [
            { id: 101, name: "Sprint 1", state: "active" },
            { id: 103, name: "Sprint 2", state: "active" },
          ],
          "20": [{ id: 201, name: "Sprint 3", state: "future" }],
        },
      }),
    })

    await assert.rejects(jira(caller).create({ title: "Export", description: "X", sprint: "active" }), (error: Error) => {
      assert.match(error.message, /Alpha Board/)
      assert.match(error.message, /ID 10/)
      assert.match(error.message, /Sprint 1 \(ID 101\)/)
      assert.match(error.message, /Sprint 2 \(ID 103\)/)
      return true
    })
    assert.equal(calls.some((call) => call.tool === "createJiraIssue"), false)
  })

  it("aborts before create on an unknown or ambiguous board, naming the value or candidates", async () => {
    const unknown = recorder({
      createJiraIssue: CREATED_ISSUE,
      executeRead: jiraRead({ boards: BOARDS, sprints: ACTIVE_BOTH }),
    })
    await assert.rejects(jira(unknown.caller).create({ title: "Export", description: "X", board: "Missing Board", sprint: "active" }),
      /Missing Board/)
    assert.equal(unknown.calls.some((call) => call.tool === "createJiraIssue"), false)

    const unknownId = recorder({
      createJiraIssue: CREATED_ISSUE,
      executeRead: jiraRead({ boards: BOARDS, sprints: ACTIVE_BOTH }),
    })
    await assert.rejects(jira(unknownId.caller).create({ title: "Export", description: "X", board: "99", sprint: "active" }),
      /99/)
    assert.equal(unknownId.calls.some((call) => call.tool === "createJiraIssue"), false)

    const duplicate = recorder({
      createJiraIssue: CREATED_ISSUE,
      executeRead: jiraRead({
        boards: [{ id: 10, name: "Shared", type: "scrum" }, { id: 20, name: "Shared", type: "scrum" }],
        sprints: ACTIVE_BOTH,
      }),
    })
    await assert.rejects(jira(duplicate.caller).create({ title: "Export", description: "X", board: "Shared", sprint: "active" }), (error: Error) => {
      assert.match(error.message, /Shared \(ID 10\)/)
      assert.match(error.message, /Shared \(ID 20\)/)
      return true
    })
    assert.equal(duplicate.calls.some((call) => call.tool === "createJiraIssue"), false)
  })

  it("aborts before create when the selected board has no active sprint or more than one", async () => {
    const none = recorder({
      createJiraIssue: CREATED_ISSUE,
      executeRead: jiraRead({
        boards: BOARDS,
        sprints: { "10": [{ id: 101, name: "Sprint 1", state: "future" }] },
      }),
    })
    await assert.rejects(jira(none.caller).create({ title: "Export", description: "X", board: "Alpha Board", sprint: "active" }), (error: Error) => {
      assert.match(error.message, /Alpha Board/)
      assert.match(error.message, /ID 10/)
      assert.match(error.message, /no active sprint/i)
      return true
    })
    assert.equal(none.calls.some((call) => call.tool === "createJiraIssue"), false)

    const several = recorder({
      createJiraIssue: CREATED_ISSUE,
      executeRead: jiraRead({
        boards: BOARDS,
        sprints: {
          "10": [
            { id: 101, name: "Sprint 1", state: "active" },
            { id: 103, name: "Sprint 2", state: "active" },
          ],
        },
      }),
    })
    await assert.rejects(jira(several.caller).create({ title: "Export", description: "X", board: "Alpha Board", sprint: "active" }), (error: Error) => {
      assert.match(error.message, /Alpha Board/)
      assert.match(error.message, /Sprint 1 \(ID 101\)/)
      assert.match(error.message, /Sprint 2 \(ID 103\)/)
      return true
    })
    assert.equal(several.calls.some((call) => call.tool === "createJiraIssue"), false)
  })

  it("aborts before create when active matches no active sprint on any Scrum board", async () => {
    const { caller, calls } = recorder({
      createJiraIssue: CREATED_ISSUE,
      executeRead: jiraRead({
        boards: BOARDS,
        sprints: { "10": [{ id: 101, name: "Sprint 1", state: "future" }], "20": [] },
      }),
    })

    await assert.rejects(jira(caller).create({ title: "Export", description: "X", sprint: "active" }), /no active sprint[\s\S]*MOSS/i)
    assert.equal(calls.some((call) => call.tool === "createJiraIssue"), false)
  })

  it("passes an exact sprint name or numeric ID unchanged without a board, with no board or sprint lookup", async () => {
    const { caller, calls } = recorder({
      createJiraIssue: CREATED_ISSUE,
      executeRead: jiraRead({ boards: BOARDS, sprints: ACTIVE_BOTH }),
    })
    const tracker = jira(caller)

    await tracker.create({ title: "By name", description: "X", sprint: "Sprint 1" })
    await tracker.create({ title: "By ID", description: "X", sprint: "202" })

    const creates = calls.filter((call) => call.tool === "createJiraIssue")
    assert.deepEqual(creates.map((call) => call.args.assignToSprint), ["Sprint 1", "202"])
    assert.equal(calls.some((call) => call.tool === "executeRead"), false)
  })

  it("resolves an exact sprint name or numeric ID only on the explicit board", async () => {
    const sprints = {
      "10": [
        { id: 101, name: "Shared Sprint", state: "future" },
        { id: 102, name: "Sprint A", state: "active" },
      ],
      "20": [
        { id: 201, name: "Shared Sprint", state: "active" },
        { id: 202, name: "Sprint B", state: "future" },
      ],
    }
    const { caller, calls } = recorder({
      createJiraIssue: CREATED_ISSUE,
      executeRead: jiraRead({ boards: BOARDS, sprints }),
    })
    const tracker = jira(caller)

    await tracker.create({ title: "Collision", description: "X", board: "Alpha Board", sprint: "Shared Sprint" })
    await tracker.create({ title: "By ID", description: "X", board: "Alpha Board", sprint: "102" })

    const creates = calls.filter((call) => call.tool === "createJiraIssue")
    assert.deepEqual(creates.map((call) => call.args.assignToSprint), ["101", "102"])

    const otherBoard = recorder({
      createJiraIssue: CREATED_ISSUE,
      executeRead: jiraRead({ boards: BOARDS, sprints }),
    })
    await assert.rejects(jira(otherBoard.caller).create({ title: "Other", description: "X", board: "Alpha Board", sprint: "Sprint B" }),
      (error: Error) => {
        assert.match(error.message, /Sprint B/)
        assert.match(error.message, /Alpha Board/)
        assert.match(error.message, /ID 10/)
        return true
      })
    await assert.rejects(jira(otherBoard.caller).create({ title: "Other ID", description: "X", board: "Alpha Board", sprint: "202" }),
      (error: Error) => {
        assert.match(error.message, /202/)
        assert.match(error.message, /Alpha Board/)
        return true
      })
    assert.equal(otherBoard.calls.some((call) => call.tool === "createJiraIssue"), false)
  })

  it("does no lookup and keeps creation unchanged when a board is supplied without a sprint", async () => {
    const { caller, calls } = recorder({
      createJiraIssue: CREATED_ISSUE,
      executeRead: jiraRead({ boards: BOARDS, sprints: ACTIVE_BOTH }),
    })

    await jira(caller).create({ title: "Export", description: "X", board: "Alpha Board" })

    const creates = calls.filter((call) => call.tool === "createJiraIssue")
    assert.equal(creates.length, 1)
    assert.equal("assignToSprint" in creates[0]!.args, false)
    assert.equal("board" in creates[0]!.args, false)
    assert.equal(calls.some((call) => call.tool === "executeRead"), false)
  })

  it("keeps the post-create sprint not assigned warning without retrying", async () => {
    const { caller, calls } = recorder({
      createJiraIssue: { data: { key: "MOSS-3003", fields: { status: { name: "Draft" } } }, sprintAssignment: { assigned: false } },
      executeRead: jiraRead({ boards: BOARDS, sprints: ACTIVE_BOTH }),
    })

    const created = await jira(caller).create({ title: "Export", description: "X", board: "Alpha Board", sprint: "active" })

    assert.deepEqual(created, { id: "MOSS-3003", status: "Draft", warnings: ["sprint not assigned"] })
    assert.equal(calls.filter((call) => call.tool === "createJiraIssue").length, 1)
  })
})

describe("preset jenkins", () => {
  const JOB = "Platform And Billing/admin-ui"
  const SHA = "27c95cf84a3991eea16c940287c72d70b985ecd0"
  /** The console of build n: the pipeline library is checked out first, then the repository. */
  const console = (sha: string, jenkinsfile = "Jenkinsfile") => ({ result: `Obtained ${jenkinsfile} from ${sha}\nChecking out Revision 1ba848789ca97f96377cb04e2b83957e647a55db (master)\nChecking out Revision ${sha} (master)` })
  const clock = (): Clock => {
    let now = 0
    return { now: () => now, sleep: async (ms) => { now += ms } }
  }

  function ci(builds: Array<{ number: number; building: boolean; result: string | null; sha: string }>, log = "", jenkinsfile = "Jenkinsfile") {
    let look = 0
    const { caller, calls } = recorder({
      // Each look at the build gives the next state of the list: the build list is the timeline.
      get_build: () => {
        const build = builds[Math.min(look++, builds.length - 1)]!
        return { number: build.number, building: build.building, result: build.result, url: `https://ci.test/job/admin-ui/job/master/${build.number}/` }
      },
      get_build_console_output: (args: Record<string, unknown>) => (args.pattern === "Obtained .*Jenkinsfile from" ? console(builds.find((b) => b.number === args.number)!.sha, jenkinsfile) : { result: log }),
      get_item: { name: "admin-ui" },
    })
    const ctx = context((c) => {
      c.ci.adapter = "jenkins"
      c.ci.options = { pipelines: [JOB] }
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
    assert.deepEqual(calls[0]!, { server: "jenkins", tool: "get_item", args: { fullname: JOB } }, "the job is looked up first")
    assert.deepEqual(calls[1]!.args, { fullname: `${JOB}/master` })
    assert.ok(calls.some((call) => call.tool === "get_build" && call.args.number === 137), "then it follows that build by number")
  })

  it("matches root, subfolder and deeply nested Jenkinsfile paths and asks for the optional-path log pattern", async () => {
    for (const jenkinsfile of ["Jenkinsfile", "pnb-mcp-server/Jenkinsfile", "platform/payments/services/api/Jenkinsfile"]) {
      const { port, calls } = ci([{ number: 137, building: false, result: "SUCCESS", sha: SHA }], "", jenkinsfile)

      const result = await port.waitFor({ repo: ".", sha: SHA, branch: "master" })

      assert.deepEqual(result, { result: "success", url: "https://ci.test/job/admin-ui/job/master/137/" }, jenkinsfile)
      const logCall = calls.find((call) => call.tool === "get_build_console_output")!
      assert.equal(logCall.args.pattern, "Obtained .*Jenkinsfile from", `${jenkinsfile}: console output asks for the optional-path pattern`)
    }
  })

  it("does not match a subfolder Jenkinsfile build that names a different commit", async () => {
    const other = "0000000000000000000000000000000000000000"
    const { port } = ci([{ number: 138, building: false, result: "SUCCESS", sha: other }], "", "pnb-mcp-server/Jenkinsfile")

    assert.deepEqual(await port.waitFor({ repo: ".", sha: SHA, branch: "master" }), { result: "timeout" })
  })

  it("reports a red build with the relevant lines of its log", async () => {
    const { port, calls } = ci([{ number: 140, building: false, result: "FAILURE", sha: SHA }], "ERROR: 2 tests failed\nFinished: FAILURE")

    const result = await port.waitFor({ repo: ".", sha: SHA, branch: "release/1.0" })

    assert.equal(result.result, "failure")
    assert.equal(result.logTail, "ERROR: 2 tests failed\nFinished: FAILURE")
    assert.equal(calls[1]!.args.fullname, `${JOB}/release%2F1.0`)
  })

  it("needs the jobs from the configuration", () => {
    assert.throws(() => resolveAdapter("ci", { adapter: "jenkins", options: {} }, { projectDir: ".", packages: [] }), /needs options\.pipelines/)
  })

  it("waits for every job of the repository, and names the red one", async () => {
    const { caller, calls } = recorder({
      get_build: (args: Record<string, unknown>) => ({ number: 7, building: false, result: String(args.fullname).startsWith("Sonar/") ? "FAILURE" : "SUCCESS", url: `https://ci.test/${String(args.fullname)}/7/` }),
      get_build_console_output: (args: Record<string, unknown>) => (args.pattern === "Obtained .*Jenkinsfile from" ? console(SHA) : { result: "Quality gate failed" }),
    })
    const repoDir = tempDir("dev-rover-origin-")
    mkdirSync(path.join(repoDir, ".git"))
    writeFileSync(path.join(repoDir, ".git", "config"), `[remote "origin"]\n\turl = git@bitbucket.acme.com:billing/billing-service.git\n`)
    const ctx = context((c) => {
      c.ci.adapter = "jenkins"
      c.ci.options = { pipelines: ["Platform/{repo}", "Sonar/{owner}-{repo}"] }
    }, caller)

    const result = await createCi(ctx, ctx.config, repoDir, clock())!.waitFor({ repo: "billing-service", sha: SHA, branch: "main" })

    assert.equal(result.result, "failure")
    assert.equal(result.url, "https://ci.test/Sonar/billing-billing-service/main/7/")
    assert.equal(result.logTail, "Sonar/billing-billing-service: Quality gate failed")
    assert.deepEqual([...new Set(calls.filter((c) => c.tool === "get_build").map((c) => c.args.fullname))].sort((a, b) => String(a).localeCompare(String(b))), ["Platform/billing-service/main", "Sonar/billing-billing-service/main"])
  })

  function originDir(url: string) {
    const repoDir = tempDir("dev-rover-origin-")
    mkdirSync(path.join(repoDir, ".git"))
    writeFileSync(path.join(repoDir, ".git", "config"), `[remote "origin"]\n\turl = ${url}\n`)
    return repoDir
  }

  function searching(search: boolean) {
    const { caller, calls } = recorder({
      get_item: (args: Record<string, unknown>) => {
        if (args.fullname === "Platform/billing-service") throw new Error("item not found")
        return { name: args.fullname }
      },
      query_items: { result: [{ fullName: "Billing Team/billing-service" }, { fullName: "Billing Team/billing-service-tools" }, { fullName: "Other/web" }] },
      get_item_config: (args: Record<string, unknown>) => ({
        result: `<scm><remote>git@bitbucket.acme.com:billing/${args.fullname === "Billing Team/billing-service" ? "billing-service" : "billing-service-tools"}.git</remote></scm>`,
      }),
    })
    const ctx = context((c) => {
      c.ci.adapter = "jenkins"
      c.ci.options = { pipelines: ["Platform/{repo}", "Sonar/{repo}"], search_if_no_match: search }
    }, caller)
    return { ci: createCi(ctx, ctx.config, originDir("git@bitbucket.acme.com:billing/billing-service.git"), clock()) as OperationCi, calls }
  }

  it("finds the job of a repository off the rule: the one whose configuration builds its origin", async () => {
    const { ci, calls } = searching(true)

    assert.deepEqual(await ci.resolve(), { pipelines: ["Billing Team/billing-service", "Sonar/billing-service"], searched: ["Billing Team/billing-service"], missing: [] })
    assert.deepEqual(calls.filter((c) => c.tool === "get_item_config").map((c) => c.args.fullname), ["Billing Team/billing-service", "Billing Team/billing-service-tools"])
  })

  it("leaves a rule nothing matches as missing, without searching unless asked", async () => {
    const { ci, calls } = searching(false)

    assert.deepEqual(await ci.resolve(), { pipelines: ["Sonar/billing-service"], searched: [], missing: ["Platform/billing-service"] })
    assert.equal(calls.some((c) => c.tool === "query_items"), false)
  })

  it("is green only when every job is", async () => {
    const { caller } = recorder({
      get_build: () => ({ number: 7, building: false, result: "SUCCESS", url: "https://ci.test/7/" }),
      get_build_console_output: () => console(SHA),
    })
    const ctx = context((c) => {
      c.ci.adapter = "jenkins"
      c.ci.options = { pipelines: ["A/app", "B/app"] }
    }, caller)

    assert.deepEqual(await createCi(ctx, ctx.config, ctx.projectDir, clock())!.waitFor({ repo: ".", sha: SHA, branch: "main" }), { result: "success", url: "https://ci.test/7/" })
  })
})

describe("preset github-actions", () => {
  const sha = "27c95cf84a3991eea16c940287c72d70b985ecd0"
  const clock: Clock = { now: () => 0, sleep: async () => {} }

  it("follows a listed workflow's push run for the exact commit", async () => {
    const { caller, calls } = recorder({
      actions_list: { workflow_runs: [
        { id: 4, head_sha: "other", status: "completed", conclusion: "success" },
        { id: 5, head_sha: sha, status: "in_progress", html_url: "https://github.com/acme/app/actions/runs/5" },
      ] },
      actions_get: { id: 5, status: "completed", conclusion: "success", html_url: "https://github.com/acme/app/actions/runs/5" },
    })
    const ctx = context((c) => {
      c.ci.adapter = "github-actions"
      c.ci.options = { owner: "acme", repo: "app", pipelines: ["ci.yml"] }
    }, caller)
    const result = await createCi(ctx, ctx.config, ctx.projectDir, clock)!.waitFor({ repo: ".", sha, branch: "main" })
    assert.deepEqual(result, { result: "success", url: "https://github.com/acme/app/actions/runs/5" })
    assert.deepEqual(calls[0]!.args, {
      method: "list_workflow_runs", owner: "acme", repo: "app", resource_id: "ci.yml",
      workflow_runs_filter: { branch: "main", event: "push" }, perPage: 100,
    })
    assert.equal(calls[1]!.args.resource_id, "5")
  })

  it("reports the log of a failed workflow", async () => {
    const { caller } = recorder({
      actions_list: { workflow_runs: [{ id: 5, head_sha: sha, status: "completed", conclusion: "failure" }] },
      get_job_logs: { logs: [{ logs_content: "tests failed" }] },
    })
    const ctx = context((c) => {
      c.ci.adapter = "github-actions"
      c.ci.options = { owner: "acme", repo: "app", pipelines: ["ci.yml"] }
    }, caller)
    assert.deepEqual(await createCi(ctx, ctx.config, ctx.projectDir, clock)!.waitFor({ repo: ".", sha, branch: "main" }), {
      result: "failure", logTail: "tests failed",
    })
  })

  it("waits for every run the push started for the commit, by default, once no new one appears", async () => {
    let look = 0
    const { caller, calls } = recorder({
      actions_list: () => {
        look++
        const runs = [
          { id: 5, name: "CI", head_sha: sha, status: look < 2 ? "in_progress" : "completed", conclusion: look < 2 ? null : "success", html_url: "https://github.com/acme/app/actions/runs/5" },
          { id: 3, name: "Old", head_sha: "other", status: "completed", conclusion: "failure" },
        ]
        // A second workflow appears late: the set is not complete until a look finds nothing new.
        if (look >= 2) runs.push({ id: 6, name: "CodeQL", head_sha: sha, status: "completed", conclusion: "failure", html_url: "https://github.com/acme/app/actions/runs/6" })
        return { workflow_runs: runs }
      },
      get_job_logs: { logs: [{ logs_content: "1 alert" }] },
    })
    const ctx = context((c) => {
      c.ci.adapter = "github-actions"
      c.ci.options = { owner: "acme", repo: "app" }
    }, caller)

    const result = await createCi(ctx, ctx.config, ctx.projectDir, clock)!.waitFor({ repo: ".", sha, branch: "main" })

    assert.deepEqual(result, { result: "failure", url: "https://github.com/acme/app/actions/runs/6", logTail: "CodeQL: 1 alert" })
    assert.equal(calls[0]!.args.resource_id, undefined)
    assert.equal(calls.filter((c) => c.tool === "actions_list").length, 3)
  })

  it("takes the owner and the repository from origin", async () => {
    const { caller, calls } = recorder({ actions_list: { workflow_runs: [{ id: 5, head_sha: sha, status: "completed", conclusion: "success" }] } })
    const repoDir = tempDir("dev-rover-origin-")
    mkdirSync(path.join(repoDir, ".git"))
    writeFileSync(path.join(repoDir, ".git", "config"), `[remote "origin"]\n\turl = https://github.com/acme/web-app.git\n`)
    const ctx = context((c) => { c.ci.adapter = "github-actions" }, caller)

    await createCi(ctx, ctx.config, repoDir, clock)!.waitFor({ repo: ".", sha, branch: "main" })

    assert.equal(calls[0]!.args.owner, "acme")
    assert.equal(calls[0]!.args.repo, "web-app")
  })
})

describe("preset github-issues", () => {
  /**
   * The GitHub MCP server can wrap issue_read payloads in an object that also carries the method
   * name (`{ issue }`, `{ comments }`, `{ sub_issues }`, `{ parent }`), or send the bare payload for
   * get, get_comments and get_sub_issues; get_parent stays wrapped. The fakes cover both shapes.
   */
  function wrapRead(method: unknown, value: unknown) {
    if (method === "get") return { method, issue: value }
    if (method === "get_comments") return { method, comments: value }
    if (method === "get_sub_issues") return { method, sub_issues: value }
    if (method === "get_parent") return { method, parent: value ?? null }
    return { method, payload: value }
  }
  function tracker(
    answers: Record<string, unknown | ((args: Record<string, unknown>) => unknown)>,
    options: Record<string, unknown> = {},
    wire: "wrapped" | "bare" = "wrapped",
  ) {
    const read = answers.issue_read
    const readAnswer = (args: Record<string, unknown>) => {
      if (args.method === "get_parent") return wrapRead("get_parent", null)
      const value = typeof read === "function" ? read(args) : read
      if (wire === "bare" && (args.method === "get" || args.method === "get_comments" || args.method === "get_sub_issues")) return value
      return wrapRead(args.method, value)
    }
    const recorded = recorder({ ...answers, ...(read ? { issue_read: readAnswer } : {}) })
    const ctx = context((c) => {
      c.tracker.adapter = "github-issues"
      c.tracker.options = { owner: "acme", repo: "app", ...options }
    }, recorded.caller)
    return { port: createTracker(ctx), calls: recorded.calls }
  }
  const issue = { number: 12, title: "Export", body: "## Acceptance criteria\n\n- exports", state: "open", labels: ["bug", "status:ready"], html_url: "https://github.com/acme/app/issues/12" }
  const dependencies = { issues: [], pageInfo: { hasNextPage: false } }

  it("reads the issue and its blockers", async () => {
    const { port, calls } = tracker({
      issue_read: issue,
      issue_dependency_read: { issues: [{ number: 7, repository: "acme/app" }], pageInfo: { hasNextPage: false } },
    })
    const result = await port.fetch("12")
    assert.equal(result.status, "ready")
    assert.equal(result.title, "Export")
    assert.deepEqual(result.blockedBy, ["7"])
    assert.deepEqual(result.acceptanceCriteria, ["exports"])
    assert.equal(calls[2]!.args.issue_number, 12)
  })

  it("reads unwrapped get, get_comments and get_sub_issues payloads", async () => {
    const { port } = tracker({
      issue_read: (args: Record<string, unknown>): unknown => {
        if (args.method === "get_sub_issues") return [{ number: 13 }]
        if (args.method === "get_comments") return [{ body: "**[dev-rover] Planned**\n\nReady." }]
        if (args.method === "get") return args.issue_number === 12 ? issue : { ...issue, number: 13, title: "Child", issue_type: "Feature" }
        return issue
      },
      issue_dependency_read: dependencies,
    }, {}, "bare")

    const read = await port.fetch("12")
    assert.equal(read.status, "ready")
    assert.equal(read.title, "Export")
    const child = (await port.children("1"))[0]!
    assert.equal(child.id, "13")
    assert.equal(child.type, "Feature")
    assert.deepEqual((await port.markers("12")).map((m) => m.marker), ["Planned"])
  })

  it("reads the type from issue_type first, then from type as a string or an object, and keeps none when neither is sent", async () => {
    assert.equal((await tracker({ issue_read: { ...issue, issue_type: "Feature" }, issue_dependency_read: dependencies }).port.fetch("12")).type, "Feature")
    assert.equal((await tracker({ issue_read: { ...issue, type: "Bug" }, issue_dependency_read: dependencies }).port.fetch("12")).type, "Bug")
    assert.equal((await tracker({ issue_read: { ...issue, type: { name: "Bug" } }, issue_dependency_read: dependencies }).port.fetch("12")).type, "Bug")
    assert.equal((await tracker({ issue_read: { ...issue, issue_type: { name: "Feature" } }, issue_dependency_read: dependencies }).port.fetch("12")).type, "Feature")
    assert.equal((await tracker({ issue_read: { ...issue, issue_type: "", type: "Bug" }, issue_dependency_read: dependencies }).port.fetch("12")).type, "Bug")
    assert.equal((await tracker({ issue_read: issue, issue_dependency_read: dependencies }).port.fetch("12")).type, undefined)
  })

  it("prefers issue_type over the legacy type field", async () => {
    const { port } = tracker({
      issue_read: { ...issue, issue_type: "Feature", type: "Bug" },
      issue_dependency_read: { issues: [], pageInfo: { hasNextPage: false } },
    })

    assert.equal((await port.fetch("12")).type, "Feature")
  })

  it("yields the type of a child read one by one", async () => {
    const { port } = tracker({
      issue_read: (args: Record<string, unknown>) => args.method === "get_sub_issues" ? [{ number: 12 }] : { ...issue, issue_type: "Feature" },
      issue_dependency_read: dependencies,
    })

    assert.equal((await port.children("1"))[0]!.type, "Feature")
  })

  it("keeps unrelated labels and supports custom state labels and closing", async () => {
    const { port, calls } = tracker({ issue_read: issue, issue_write: {} }, { state_labels: { in_progress: "working" } })
    await port.transition("12", "in_progress")
    assert.deepEqual(calls[2]!.args.labels, ["bug", "working"])
    await port.transition("12", "done")
    assert.deepEqual(calls[5]!.args.labels, ["bug"])
    assert.equal(calls[5]!.args.state_reason, "completed")
  })

  it("reads each child's dependencies and paginated comments", async () => {
    const { port } = tracker({
      issue_read: (args: Record<string, unknown>): unknown => {
        if (args.method === "get_sub_issues") return [{ number: 12 }]
        if (args.method !== "get_comments") return issue
        return args.page === 1 ? Array.from({ length: 100 }, () => ({ body: "ordinary" })) : [{ body: "**[dev-rover] Planned**\n\nReady." }]
      },
      issue_dependency_read: dependencies,
    })
    assert.equal((await port.children("1"))[0]!.status, "ready")
    assert.deepEqual((await port.markers("12")).map((m) => m.marker), ["Planned"])
  })

  it("names the operation when a payload drifts from the MCP contract", async () => {
    const { port } = tracker({ issue_read: (args: Record<string, unknown>) => args.method === "get" ? issue : { comments: [] } })
    await assert.rejects(port.markers("12"), /issue_read#get_comments did not return a list in "comments"/)
  })

  it("keeps drift errors for unexpected bare payloads", async () => {
    const { port } = tracker({
      issue_read: (args: Record<string, unknown>): unknown => {
        if (args.method === "get_sub_issues") return { sub_issues: {} }
        if (args.method === "get_comments") return { comments: {} }
        return { title: "missing number" }
      },
      issue_dependency_read: dependencies,
    }, {}, "bare")
    await assert.rejects(port.fetch("12"), /could not read issue #12/)
    await assert.rejects(port.children("1"), /issue_read#get_sub_issues did not return a list in "sub_issues"/)
    await assert.rejects(port.markers("12"), /issue_read#get_comments did not return a list in "comments"/)
  })

  it("carries the stable machine marker in comments and reads custom-signature comments back with data unchanged", async () => {
    const posted: string[] = []
    const { port, calls } = tracker({
      issue_read: (args: Record<string, unknown>) => args.method === "get_comments" ? posted.map((body) => ({ body })) : issue,

      add_issue_comment: (args: Record<string, unknown>) => {
        posted.push(String(args.body))
        return { html_url: "https://github.com/acme/app/issues/12#issuecomment-1" }
      },
      issue_dependency_read: dependencies,
    })

    await port.comment("12", "Started", "**[Acme Bot] Started**\n\nGo.", { seq: 1, step: "dev" })

    assert.match(posted[0]!, /^\*\*\[Acme Bot\] Started\*\*\n\nGo\.\n\n```dev-rover-data\n/)
    assert.equal((JSON.parse(/```dev-rover-data\n(.*)\n```$/s.exec(posted[0]!)![1]!) as Record<string, unknown>)["dev-rover-marker"], "Started")
    const markers = await port.markers("12")
    assert.equal(calls.some((call) => call.tool === "add_issue_comment"), true)
    assert.deepEqual(markers, [{ marker: "Started", body: "**[Acme Bot] Started**\n\nGo.", data: { seq: 1, step: "dev" } }])
  })

  it("creates, comments and links issues using numeric IDs", async () => {
    const { port, calls } = tracker({ issue_write: { method: "create", issue: { id: "1234567", url: "https://github.com/acme/app/issues/20" } }, add_issue_comment: {}, issue_dependency_write: {} })
    assert.deepEqual(await port.create({ title: "A", description: "B", parent: "12" }), { id: "20", status: "draft", url: "https://github.com/acme/app/issues/20" })
    await port.comment("20", "Planned", "**[dev-rover] Planned**", { seq: 1 })
    await port.link("12", "20", "blocks")
    assert.equal(calls[0]!.args.parent_issue_number, 12)
    assert.match(String(calls[1]!.args.body), /dev-rover-data/)
    assert.deepEqual(calls[2]!.args, { owner: "acme", repo: "app", method: "add", type: "blocking", issue_number: 12, related_issue_number: 20 })
  })

  it("declares assignee for capture and sends it as assignees", async () => {
    const resolved = resolveAdapter("tracker", { adapter: "github-issues", options: { owner: "acme", repo: "app" } }, { projectDir: ".", packages: [] })
    assert.deepEqual(captureFields(resolved.options, "github-issues").map((field) => field.key), ["assignee"])
    const { port, calls } = tracker({ issue_write: { id: "1234567", url: "https://github.com/acme/app/issues/20" } })

    await port.create({ title: "A", description: "B", assignee: "octocat" })

    assert.deepEqual(calls[0]!.args.assignees, ["octocat"])
    assert.equal("assignees" in calls[0]!.args, true)
  })

  it("accepts a declared milestone beside the preset's assignee", () => {
    const fields = [{ key: "assignee", prompt: "Assignee" }, { key: "milestone", prompt: "Milestone", default: "Release 1.0.0" }]
    assert.doesNotThrow(() => tracker({}, { capture: { fields } }))
  })

  it("fills a declared capture default on a creation that names no placement", async () => {
    const fields = [{ key: "assignee", prompt: "Assignee" }, { key: "milestone", prompt: "Milestone", default: "Release 1.0.0" }]
    const { port, calls } = tracker(
      { issue_write: { id: "1234567", url: "https://github.com/acme/app/issues/20" } },
      { milestones: { "Release 1.0.0": 2 }, capture: { fields } },
    )

    await port.create({ title: "A", description: "B" })

    assert.equal(calls[0]!.args.milestone, 2)
  })

  it("resolves a milestone title to the number issue_write wants", async () => {
    const { port, calls } = tracker(
      { issue_write: { id: "1234567", url: "https://github.com/acme/app/issues/20" } },
      { milestones: { "Release 1.0.0": 2 } },
    )

    await port.create({ title: "A", description: "B", milestone: "Release 1.0.0" })

    assert.equal(calls[0]!.args.milestone, 2)
  })

  it("accepts a numeric milestone and rejects a title the map does not know", async () => {
    const { port, calls } = tracker({ issue_write: { id: "1234567", url: "https://github.com/acme/app/issues/20" } })

    await port.create({ title: "A", description: "B", milestone: "2" })
    assert.equal(calls[0]!.args.milestone, 2)

    await assert.rejects(port.create({ title: "A", description: "B", milestone: "Release 1.0.0" }), /unknown milestone "Release 1\.0\.0"/)
  })

  it("rejects at load a capture field it does not consume, and local-md rejects any capture field", () => {
    assert.throws(
      () => tracker({}, { capture: { fields: [{ key: "sprint", prompt: "Sprint" }] } }),
      /tracker adapter "github-issues": capture field "sprint" is not supported: GitHub Issues consumes only assignee, milestone/,
    )
    const local = context((c) => {
      c.tracker.adapter = "local-md"
      c.tracker.options = { capture: { fields: [{ key: "assignee", prompt: "Assignee" }] } }
    }, recorder({}).caller)
    assert.throws(() => createTracker(local), /tracker adapter "local-md": options\.capture\.fields is not supported/)
  })

  it("refuses cross-repository dependencies instead of using the wrong issue number", async () => {
    const { port } = tracker({ issue_read: issue, issue_dependency_read: { issues: [{ number: 7, repository: "other/app" }], pageInfo: { hasNextPage: false } } })
    await assert.rejects(port.fetch("12"), /cross-repository dependency/)
  })
})
