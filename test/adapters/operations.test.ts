import assert from "node:assert/strict"
import { writeFileSync } from "node:fs"
import path from "node:path"
import { describe, it } from "node:test"
import { OperationCi, type Clock } from "../../src/adapters/ci-ops.ts"
import { CommandInvoker, McpInvoker, type ToolCaller } from "../../src/adapters/invokers.ts"
import { expand, runOperation, type Invoker, type Step } from "../../src/adapters/operations.ts"
import { OperationTracker, parseMarker, withData } from "../../src/adapters/tracker-ops.ts"
import { startRun } from "../../src/engine/engine.ts"
import type { Task } from "../../src/engine/types.ts"
import { loadTemplates } from "../../src/template/index.ts"
import { harness, testTask } from "../support/fakes.ts"
import { tempDir } from "../support/temp.ts"

const templates = loadTemplates({ "*": "builtin:work-item" }, { projectDir: ".", requireAcceptanceCriteria: true })

/** An invoker that answers each tool from a function and records the calls. */
function invoker(answer: (tool: string, args: Record<string, unknown>) => unknown) {
  const calls: Array<{ tool: string; args: Record<string, unknown> }> = []
  const value: Invoker & { calls: typeof calls } = {
    calls,
    invoke: async (step: Step, call: { args: unknown }) => {
      const args = call.args as Record<string, unknown>
      calls.push({ tool: step.tool!, args })
      return answer(step.tool!, args)
    },
  }
  return value
}

describe("operations", () => {
  it("fills templates: plain values keep their type, text is interpolated, {= } is JSONata", async () => {
    const scope = { id: "ABC-1", n: 3, options: { project: "ABC" }, t: { transitions: [{ id: "11", to: { name: "Done" } }, { id: "21", to: { name: "In Progress" } }] }, state: "In Progress" }
    assert.deepEqual(await expand({
      key: "{id}", count: "{n}", jql: "project = {options.project} AND key = {id}",
      transition: { id: "{= t.transitions[to.name = $state].id }" }, missing: "{nothing}",
    }, scope), { key: "ABC-1", count: 3, jql: "project = ABC AND key = ABC-1", transition: { id: "21" } })
  })

  it("chains steps through `as`, then selects and maps the last result", async () => {
    const calls = invoker((tool) => (tool === "search" ? '{"issues":[{"key":"A-1","fields":{"summary":"One"}},{"key":"A-2","fields":{"summary":"Two"}}]}' : { ok: true }))
    const result = await runOperation("children", {
      steps: [{ tool: "whoami", as: "me" }, { tool: "search", args: { parent: "{id}", user: "{me.ok}" } }],
      select: "issues",
      map: { id: "key", title: "fields.summary" },
    }, { id: "EPIC-1" }, calls)
    assert.deepEqual(result, [{ id: "A-1", title: "One" }, { id: "A-2", title: "Two" }])
    assert.deepEqual(calls.calls[1]!.args, { parent: "EPIC-1", user: true })
  })

  it("paginates an operation, requesting each next page with an advancing startAt and flattening before select and map", async () => {
    const pages: Record<number, unknown> = {
      0: { data: { startAt: 0, maxResults: 2, total: 5, isLast: false, values: [{ id: 1 }, { id: 2 }] } },
      2: { data: { startAt: 2, maxResults: 2, total: 5, isLast: false, values: [{ id: 3 }, { id: 4 }] } },
      4: { data: { startAt: 4, maxResults: 2, total: 5, isLast: true, values: [{ id: 5 }] } },
    }
    const calls = invoker((_tool, args) => pages[Number(((args.inputs ?? {}) as Record<string, unknown>).startAt ?? 0)])

    const result = await runOperation("list", {
      tool: "list_items",
      args: { inputs: { filter: "open" } },
      pagination: { items: "data.values", offset: "data.startAt", total: "data.total", last: "data.isLast", arg: "inputs.startAt" },
      select: "$",
      map: { id: "id" },
    }, {}, calls)

    assert.deepEqual(result, [{ id: 1 }, { id: 2 }, { id: 3 }, { id: 4 }, { id: 5 }])
    assert.deepEqual(calls.calls.map((call) => call.args), [
      { inputs: { filter: "open" } },
      { inputs: { filter: "open", startAt: 2 } },
      { inputs: { filter: "open", startAt: 4 } },
    ])
  })

  it("stops paginating on isLast true, on startAt + values.length >= total, and on an empty page", async () => {
    const pagination = { items: "data.values", offset: "data.startAt", total: "data.total", last: "data.isLast", arg: "inputs.startAt" }

    const lastFlag = invoker(() => ({ data: { startAt: 0, total: 10, isLast: true, values: [{ id: 1 }] } }))
    assert.deepEqual(await runOperation("list", { tool: "list", pagination }, {}, lastFlag), [{ id: 1 }])
    assert.equal(lastFlag.calls.length, 1, "isLast true stops after the first page")

    const total = invoker((_tool, args) => {
      const startAt = Number(((args.inputs ?? {}) as Record<string, unknown>).startAt ?? 0)
      return { data: { startAt, total: 2, isLast: false, values: startAt === 0 ? [{ id: 1 }, { id: 2 }] : [{ id: 3 }] } }
    })
    assert.deepEqual(await runOperation("list", { tool: "list", pagination }, {}, total), [{ id: 1 }, { id: 2 }])
    assert.equal(total.calls.length, 1, "startAt + values.length >= total stops without another call")

    const empty = invoker((_tool, args) => {
      const startAt = Number(((args.inputs ?? {}) as Record<string, unknown>).startAt ?? 0)
      return { data: { startAt, total: 10, isLast: false, values: startAt === 0 ? [{ id: 1 }] : [] } }
    })
    assert.deepEqual(await runOperation("list", { tool: "list", pagination }, {}, empty), [{ id: 1 }])
    assert.equal(empty.calls.length, 2, "an empty page stops the walk")
  })

  it("rejects a non-array paginated values list instead of returning an empty or partial list", async () => {
    const calls = invoker(() => ({ data: { startAt: 0, total: 1, isLast: true, values: "not-a-list" } }))

    await assert.rejects(
      runOperation("list", {
        tool: "list",
        pagination: { items: "data.values", offset: "data.startAt", total: "data.total", last: "data.isLast", arg: "inputs.startAt" },
      }, {}, calls),
      /operation "list": .*pagination items at "data\.values" must be a list/,
    )
    assert.equal(calls.calls.length, 1)
  })

  it("rejects repeated or non-advancing startAt values while paginating", async () => {
    const pagination = { items: "data.values", offset: "data.startAt", total: "data.total", last: "data.isLast", arg: "inputs.startAt" }

    for (const [label, secondOffset] of [["repeated", 0], ["non-advancing", -1]] as const) {
      const calls = invoker((_tool, args) => {
        const requested = Number(((args.inputs ?? {}) as Record<string, unknown>).startAt ?? 0)
        return { data: { startAt: requested === 0 ? 0 : secondOffset, total: 10, isLast: false, values: [{ id: 1 }] } }
      })
      await assert.rejects(
        runOperation("list", { tool: "list", pagination }, {}, calls),
        /operation "list": .*pagination startAt did not advance/,
        label,
      )
      assert.equal(calls.calls.length, 2, label)
    }
  })

  it("leaves operations without pagination single-call and passes legacy answers through paginated operations", async () => {
    const envelope = { data: { startAt: 0, maxResults: 50, total: 1, isLast: true, values: [{ id: 1 }] } }
    const plain = invoker(() => envelope)
    assert.deepEqual(await runOperation("plain", { tool: "list", select: "$" }, {}, plain), envelope)
    assert.equal(plain.calls.length, 1, "no pagination declaration keeps the single call")

    const legacy = invoker(() => ({ data: { boards: [{ id: 10 }] } }))
    const result = await runOperation("legacy", {
      tool: "list",
      pagination: { items: "data.values", offset: "data.startAt", total: "data.total", last: "data.isLast", arg: "inputs.startAt" },
      select: "($exists(data) ? data : $).boards",
    }, {}, legacy)
    assert.deepEqual(result, [{ id: 10 }])
    assert.deepEqual(legacy.calls.map((call) => call.args), [{}], "a legacy answer is not followed by another page")
  })

  it("names the operation and the step when a call fails", async () => {
    const failing = invoker(() => {
      throw new Error("401 unauthorized")
    })
    await assert.rejects(runOperation("fetch", { steps: [{ tool: "a" }, { tool: "b" }] }, {}, failing), /operation "fetch" \(step 1\): 401 unauthorized/)
  })

  it("calls the tools of the configured MCP server", async () => {
    const seen: string[] = []
    const caller: ToolCaller = { call: async (server, tool, args) => (seen.push(`${server}/${tool}:${JSON.stringify(args)}`), "{}"), tools: async () => [] }
    await new McpInvoker(caller, "atlassian-jira").invoke({ tool: "getJiraIssue" }, { args: { issueIdOrKey: "A-1" } })
    assert.deepEqual(seen, ['atlassian-jira/getJiraIssue:{"issueIdOrKey":"A-1"}'])
    await assert.rejects(new McpInvoker(undefined, "x").invoke({ tool: "t" }, { args: {} }), /cannot call MCP tools/)
  })

  it("runs commands with plain words only on the command line, everything on stdin", async () => {
    const dir = tempDir("dev-rover-cmd-")
    writeFileSync(path.join(dir, "echo.mjs"), `let raw = ""; for await (const c of process.stdin) raw += c; console.log(JSON.stringify({ argv: process.argv[2], input: JSON.parse(raw) }))`)
    const command = new CommandInvoker(dir)
    const answer = await command.invoke({ run: "node echo.mjs {id}" }, { scope: { id: "ABC-1", title: "a; rm -rf /" } })
    assert.deepEqual(JSON.parse(answer as string), { argv: "ABC-1", input: { id: "ABC-1", title: "a; rm -rf /" } })
    await assert.rejects(command.invoke({ run: "node echo.mjs {title}" }, { scope: { title: "a; rm -rf /" } }), /cannot go into a command line/)
    await assert.rejects(command.invoke({ run: "node echo.mjs {id}" }, { scope: { id: ["ABC-1", "ABC-2"] } }), /cannot go into a command line/)
  })
})

/** A tiny issue tracker behind MCP-like tools, to run the generic tracker for real. */
function fakeTrackerTools(tasks: Task[]) {
  const issues = new Map(tasks.map((task) => [task.id, { ...task }]))
  const comments = new Map<string, string[]>()
  return invoker((tool, args) => {
    const key = String(args.key)
    switch (tool) {
      case "get_issue": {
        const issue = issues.get(key)!
        return { key, fields: { summary: issue.title, status: { name: issue.status }, description: issue.description, issuetype: { name: issue.type ?? "Story" } } }
      }
      case "set_state":
        issues.get(key)!.status = String(args.state)
        return {}
      case "add_comment":
        comments.set(key, [...(comments.get(key) ?? []), String(args.text)])
        return { self: `https://tracker.test/${key}#${comments.get(key)!.length}` }
      case "list_comments":
        return { comments: (comments.get(key) ?? []).map((text) => ({ body: text })) }
      default:
        throw new Error(`no tool ${tool}`)
    }
  })
}

const OPERATIONS = {
  fetch: { tool: "get_issue", args: { key: "{id}" }, map: { id: "key", title: "fields.summary", status: "fields.status.name", description: "fields.description", type: "fields.issuetype.name" } },
  transition: { tool: "set_state", args: { key: "{id}", state: "{state}" } },
  comment: { tool: "add_comment", args: { key: "{id}", text: "{body}" }, map: { url: "self" } },
  comments: { tool: "list_comments", args: { key: "{id}" }, select: "comments" },
}

describe("generic tracker", () => {
  const description = "## Summary\n\nX.\n\n## Context\n\nY.\n\n## Acceptance criteria\n\n- one row per invoice\n\n## Tasks\n\n- [ ] t\n\n## Testability\n\n**Steps**\n1. s"

  it("rejects object identifiers instead of turning them into a misleading work item ID", async () => {
    const tools = invoker(() => ({ id: { key: "ABC-1" }, title: "Test", status: "Ready" }))
    const tracker = new OperationTracker({ adapter: "fake", options: { operations: { ...OPERATIONS, fetch: { tool: "get_issue" } } }, invoker: tools, templates })
    await assert.rejects(tracker.fetch("ABC-1"), /invalid work item id/)
  })

  it("ignores non-scalar tracker status IDs rather than matching object stringification", async () => {
    const tools = invoker((tool) => tool === "get_issue" ? { id: "ABC-1", title: "Test", status: "Localized", status_id: {} } : { id: {} })
    const tracker = new OperationTracker({ adapter: "fake", options: { operations: { ...OPERATIONS, fetch: { tool: "get_issue" }, state: { tool: "state" } } }, invoker: tools, templates, states: { ready: "Ready" } })
    assert.equal((await tracker.fetch("ABC-1")).status, "Localized")
  })

  it("does not expose object-valued tracker fields as object string representations", async () => {
    const tools = invoker(() => ({ id: "ABC-1", title: {}, status: {}, parent: {} }))
    const tracker = new OperationTracker({ adapter: "fake", options: { operations: { ...OPERATIONS, fetch: { tool: "get_issue" } } }, invoker: tools, templates })
    const task = await tracker.fetch("ABC-1")
    assert.equal(task.title, "")
    assert.equal(task.status, "")
    assert.equal(task.parent, undefined)
  })

  it("normalizes a work item, reading the acceptance criteria from the template's section", async () => {
    const tools = fakeTrackerTools([testTask({ description, acceptanceCriteria: [] })])
    const tracker = new OperationTracker({ adapter: "fake", options: { operations: OPERATIONS }, invoker: tools, templates })
    const task = await tracker.fetch("ABC-1")
    assert.equal(task.title, "Export invoices as CSV")
    assert.equal(task.type, "Story")
    assert.deepEqual(task.acceptanceCriteria, ["one row per invoice"])
  })

  it("keeps the marker data in the comment and reads it back; other comments are ignored", async () => {
    const tools = fakeTrackerTools([testTask()])
    const tracker = new OperationTracker({ adapter: "fake", options: { operations: OPERATIONS }, invoker: tools, templates })
    await tracker.comment("ABC-1", "Planned", "**[dev-rover] Planned**\n\nReady.")
    tools.calls.length = 0
    await tracker.comment("ABC-1", "Started", "**[dev-rover] Started**\n\nGo.", { seq: 1, step: "dev" })
    assert.match(String(tools.calls[0]!.args.text), /```dev-rover-data\n\{"seq":1,"step":"dev","dev-rover-marker":"Started"\}\n```$/)
    const markers = await tracker.markers("ABC-1")
    assert.deepEqual(markers.map((m) => m.marker), ["Planned", "Started"])
    assert.deepEqual(markers[1]!.data, { seq: 1, step: "dev" })
    assert.equal(markers[1]!.body, "**[dev-rover] Started**\n\nGo.")
    assert.equal(parseMarker("LGTM, ship it"), undefined)
    assert.equal(withData("x"), "x")
  })

  it("carries the capture answers into create under their own key and omits the ones with no answer", async () => {
    const tools = invoker(() => ({ id: "NEW-1", status: "Draft" }))
    const tracker = new OperationTracker({
      adapter: "fake",
      options: { operations: { ...OPERATIONS, create: { tool: "create_issue", args: { title: "{title}", description: "{description}", assignee: "{assignee}", parent: "{parent}" } } } },
      invoker: tools,
      templates,
    })

    const created = await tracker.create({ title: "A", description: "B", parent: "ABC-1" })

    assert.deepEqual(created, { id: "NEW-1", status: "Draft" })
    assert.deepEqual(tools.calls[0]!.args, { title: "A", description: "B", parent: "ABC-1" })
    assert.equal("assignee" in tools.calls[0]!.args, false, "an unanswered key is absent, not empty")
  })

  it("returns the warnings of a creation that already happened", async () => {
    const tools = invoker(() => ({ id: "NEW-1", status: "Draft", warnings: ["sprint not assigned"] }))
    const tracker = new OperationTracker({
      adapter: "fake",
      options: { operations: { ...OPERATIONS, create: { tool: "create_issue" } } },
      invoker: tools,
      templates,
    })

    assert.deepEqual(await tracker.create({ title: "A", description: "B" }), {
      id: "NEW-1", status: "Draft", warnings: ["sprint not assigned"],
    })
  })

  it("carries a run from ready to done with the engine, and needs the operations it uses", async () => {
    const tools = fakeTrackerTools([testTask({ status: "Ready", description })])
    const tracker = new OperationTracker({ adapter: "fake", options: { operations: OPERATIONS }, invoker: tools, templates })
    await tracker.comment("ABC-1", "Planned", "**[dev-rover] Planned**")
    const h = harness()

    const state = await startRun({ ...h.deps, tracker }, "ABC-1")

    assert.equal(state.status, "done")
    assert.equal((await tracker.fetch("ABC-1")).status, "Done")
    assert.deepEqual((await tracker.markers("ABC-1")).map((m) => m.marker), ["Planned", "Started", "Reviews", "Review report", "Merge ready", "Merged", "Closed"])
    await assert.rejects(tracker.children("ABC-1"), /has no "children" operation/)
    assert.throws(() => new OperationTracker({ adapter: "fake", options: { operations: { fetch: OPERATIONS.fetch } }, invoker: tools, templates }), /operations\.transition is missing/)
  })
})

describe("generic CI", () => {
  function clock(): Clock & { elapsed: number; sleeps: number[] } {
    const value = { elapsed: 0, sleeps: [] as number[], now: () => value.elapsed, sleep: async (ms: number) => { value.sleeps.push(ms); value.elapsed += ms } }
    return value
  }

  function failingCi(error: string, time: Clock, config: { options?: Record<string, unknown>; queueTimeout?: string; runTimeout?: string; signal?: AbortSignal } = {}) {
    const tools = invoker(() => {
      throw new Error(error)
    })
    const ci = new OperationCi({
      adapter: "fake", invoker: tools, queueTimeout: config.queueTimeout ?? "10m", runTimeout: config.runTimeout ?? "60m", clock: time,
      ...(config.signal ? { signal: config.signal } : {}),
      options: { poll: 5, operations: { find: { tool: "builds" } }, ...config.options },
    })
    return { ci, tools }
  }

  it("waits for the run of exactly the pushed commit, without a model, and reads the log of a failure", async () => {
    const answers = [
      { builds: [{ number: 7, commit: "old", building: false, result: "SUCCESS" }] },
      { builds: [{ number: 8, commit: "abc", building: true }] },
      { builds: [{ number: 8, commit: "abc", building: false, result: "FAILURE", url: "https://ci.test/8" }] },
    ]
    const tools = invoker((tool) => (tool === "builds" ? answers.shift() ?? answers.at(-1) : "line 1\nexpected 3, got 2"))
    const ci = new OperationCi({
      adapter: "fake", invoker: tools, queueTimeout: "10m", runTimeout: "60m", clock: clock(),
      options: {
        poll: 5,
        operations: {
          find: { tool: "builds", args: { job: "{options.job}", branch: "{branch}" }, select: "builds", map: { id: "number", sha: "commit", status: "building ? 'running' : 'completed'", result: "result", url: "url" } },
          logs: { tool: "log", args: { build: "{run.id}" } },
        },
        job: "Team/app",
      },
    })

    const result = await ci.waitFor({ repo: ".", sha: "abc", branch: "main" })

    assert.deepEqual(result, { result: "failure", url: "https://ci.test/8", logTail: "line 1\nexpected 3, got 2" })
    assert.deepEqual(tools.calls[0]!.args, { job: "Team/app", branch: "main" })
  })

  it("gives up when no run of the commit shows up within the queue timeout", async () => {
    const tools = invoker(() => [])
    const time = clock()
    const ci = new OperationCi({ adapter: "fake", invoker: tools, queueTimeout: "1m", runTimeout: "60m", clock: time, options: { poll: 10, operations: { find: { tool: "builds" } } } })

    assert.deepEqual(await ci.waitFor({ repo: ".", sha: "abc", branch: "main" }), { result: "timeout" })
    assert.ok(time.elapsed > 60_000 && time.elapsed <= 70_000)
  })

  it("does not match an object-valued commit to its default string representation", async () => {
    const tools = invoker(() => [{ sha: {}, status: "completed", result: "success" }])
    const ci = new OperationCi({ adapter: "fake", invoker: tools, queueTimeout: "1m", runTimeout: "60m", clock: clock(), options: { poll: 10, operations: { find: { tool: "builds" } } } })

    assert.deepEqual(await ci.waitFor({ repo: ".", sha: "[object Object]", branch: "main" }), { result: "timeout" })
  })

  it("announces distinct CI links even when their run IDs are malformed objects", async () => {
    const tools = invoker(() => [
      { id: {}, sha: "abc", status: "completed", result: "success", url: "https://ci.test/1" },
      { id: {}, sha: "abc", status: "completed", result: "success", url: "https://ci.test/2" },
    ])
    const ci = new OperationCi({ adapter: "fake", invoker: tools, queueTimeout: "1m", runTimeout: "60m", clock: clock(), options: { poll: 1, pipelines: "triggered", operations: { find: { tool: "builds" } } } })
    const runs: unknown[] = []
    assert.equal((await ci.waitFor({ repo: ".", sha: "abc", branch: "main", onRun: (run) => runs.push(run) })).result, "success")
    assert.deepEqual(runs, [{ url: "https://ci.test/1" }, { url: "https://ci.test/2" }])
  })

  it("uses a readable fallback for a failed CI run with an object-valued ID", async () => {
    const tools = invoker(() => [
      { id: {}, sha: "abc", status: "completed", result: "failure" },
      { id: 2, sha: "abc", status: "completed", result: "success" },
    ])
    const ci = new OperationCi({ adapter: "fake", invoker: tools, queueTimeout: "1m", runTimeout: "60m", clock: clock(), options: { poll: 1, pipelines: "triggered", operations: { find: { tool: "builds" } } } })
    assert.deepEqual(await ci.waitFor({ repo: ".", sha: "abc", branch: "main" }), { result: "failure", logTail: "run 1 failed" })
  })

  it("tells the run as soon as it finds the pipeline run, and again once a queued run gets its link", async () => {
    const answers = [
      { builds: [{ number: 8, commit: "abc", building: true }] },
      { builds: [{ number: 8, commit: "abc", building: true, url: "https://ci.test/8" }] },
      { builds: [{ number: 8, commit: "abc", building: true, url: "https://ci.test/8" }] },
      { builds: [{ number: 8, commit: "abc", building: false, result: "SUCCESS", url: "https://ci.test/8" }] },
    ]
    const tools = invoker(() => answers.shift() ?? answers.at(-1))
    const ci = new OperationCi({
      adapter: "fake", invoker: tools, queueTimeout: "10m", runTimeout: "60m", clock: clock(),
      options: {
        poll: 5, pipelines: ["Team/app"],
        operations: { find: { tool: "builds", select: "builds", map: { id: "number", sha: "commit", status: "building ? 'running' : 'completed'", result: "result", url: "url" } } },
      },
    })
    const runs: unknown[] = []

    const result = await ci.waitFor({ repo: ".", sha: "abc", branch: "main", onRun: (run) => runs.push(run) })

    assert.equal(result.result, "success")
    assert.deepEqual(runs, [{ name: "Team/app" }, { name: "Team/app", url: "https://ci.test/8" }])
    assert.ok(tools.calls.every((call) => !("onRun" in call.args)), "the callback is not part of the operations' scope")
  })

  it("retries a transient find error after one poll and returns the normal result", async () => {
    let calls = 0
    const tools = invoker(() => {
      calls++
      if (calls === 1) throw new Error("request timed out")
      return [{ sha: "abc", status: "completed", result: "success" }]
    })
    const time = clock()
    const ci = new OperationCi({ adapter: "fake", invoker: tools, queueTimeout: "10m", runTimeout: "60m", clock: time, options: { poll: 5, operations: { find: { tool: "builds" } } } })

    assert.deepEqual(await ci.waitFor({ repo: ".", sha: "abc", branch: "main" }), { result: "success" })
    assert.equal(tools.calls.length, 2)
    assert.deepEqual(time.sleeps, [5000])
  })

  it("retries a transient status error and then reads the completed run", async () => {
    let statusCalls = 0
    const tools = invoker((tool) => {
      if (tool === "builds") return { id: 8, sha: "abc", status: "running" }
      statusCalls++
      if (statusCalls === 1) throw new Error("ECONNRESET")
      return { status: "completed", result: "success" }
    })
    const time = clock()
    const ci = new OperationCi({
      adapter: "fake", invoker: tools, queueTimeout: "10m", runTimeout: "60m", clock: time,
      options: { poll: 5, operations: { find: { tool: "builds" }, status: { tool: "item" } } },
    })

    assert.deepEqual(await ci.waitFor({ repo: ".", sha: "abc", branch: "main" }), { result: "success" })
    assert.equal(statusCalls, 2)
    assert.deepEqual(time.sleeps, [5000, 5000], "one normal poll, then the retry backoff")
  })

  it("retries a transient find_all error while waiting for triggered runs", async () => {
    let calls = 0
    const tools = invoker(() => {
      calls++
      if (calls === 1) throw new Error("socket hang up")
      return [{ id: 1, sha: "abc", status: "completed", result: "success" }]
    })
    const time = clock()
    const ci = new OperationCi({
      adapter: "fake", invoker: tools, queueTimeout: "10m", runTimeout: "60m", clock: time,
      options: { poll: 5, pipelines: "triggered", operations: { find: { tool: "builds" }, find_all: { tool: "builds" } } },
    })

    assert.equal((await ci.waitFor({ repo: ".", sha: "abc", branch: "main" })).result, "success")
    assert.equal(calls, 3, "the retried look, then the confirmation look")
    assert.deepEqual(time.sleeps, [5000, 5000])
  })

  it("rethrows the original error after three attempts with poll then twice poll backoff", async () => {
    const time = clock()
    const { ci, tools } = failingCi("ECONNRESET while reading the build", time)

    await assert.rejects(
      ci.waitFor({ repo: ".", sha: "abc", branch: "main" }),
      (error: Error) => error.message === 'operation "find": ECONNRESET while reading the build',
    )
    assert.equal(tools.calls.length, 3)
    assert.deepEqual(time.sleeps, [5000, 10000])
  })

  it("retries HTTP 5xx status errors", async () => {
    for (const message of ["HTTP 500 Internal Server Error", "HTTP 502 Bad Gateway", "503 Service Unavailable", "HTTP 504 Gateway Timeout", "HTTP 5xx status"]) {
      let calls = 0
      const tools = invoker(() => {
        calls++
        if (calls === 1) throw new Error(message)
        return [{ sha: "abc", status: "completed", result: "success" }]
      })
      const time = clock()
      const ci = new OperationCi({ adapter: "fake", invoker: tools, queueTimeout: "10m", runTimeout: "60m", clock: time, options: { poll: 5, operations: { find: { tool: "builds" } } } })

      assert.deepEqual(await ci.waitFor({ repo: ".", sha: "abc", branch: "main" }), { result: "success" }, message)
      assert.equal(calls, 2, message)
      assert.deepEqual(time.sleeps, [5000], message)
    }
  })

  it("does not retry permanent or unrecognized errors", async () => {
    for (const message of ["401 Unauthorized", "403 Forbidden", "404 Not Found", "400 Bad Request", "invalid job name", "configuration error", "EACCES: permission denied", "401 Unauthorized: request timed out", "invalid job: HTTP 503 Service Unavailable", "configuration error: timeout must be positive", "404 Not Found: connection reset"]) {
      const time = clock()
      const { ci, tools } = failingCi(message, time)

      await assert.rejects(ci.waitFor({ repo: ".", sha: "abc", branch: "main" }), (error: Error) => error.message === `operation "find": ${message}`, message)
      assert.equal(tools.calls.length, 1, message)
      assert.deepEqual(time.sleeps, [], message)
    }
  })

  it("fails immediately when the queue timeout budget cannot fit the next backoff", async () => {
    const time = clock()
    const { ci, tools } = failingCi("ETIMEDOUT", time, { options: { poll: 30 }, queueTimeout: "1m" })

    await assert.rejects(ci.waitFor({ repo: ".", sha: "abc", branch: "main" }), /ETIMEDOUT/)
    assert.equal(tools.calls.length, 2)
    assert.deepEqual(time.sleeps, [30000])
    assert.equal(time.elapsed, 30000)
  })

  it("fails immediately when the run timeout budget cannot fit the next backoff", async () => {
    let statusCalls = 0
    const tools = invoker((tool) => {
      if (tool === "builds") return { id: 8, sha: "abc", status: "running" }
      statusCalls++
      throw new Error("timeout")
    })
    const time = clock()
    const ci = new OperationCi({
      adapter: "fake", invoker: tools, queueTimeout: "10m", runTimeout: "100s", clock: time,
      options: { poll: 30, operations: { find: { tool: "builds" }, status: { tool: "item" } } },
    })

    await assert.rejects(ci.waitFor({ repo: ".", sha: "abc", branch: "main" }), /timeout/)
    assert.equal(statusCalls, 2)
    assert.deepEqual(time.sleeps, [30000, 30000], "one normal poll, then the retry backoff")
    assert.equal(time.elapsed, 60000)
  })

  it("stops retrying and rethrows when aborted during backoff", async () => {
    const controller = new AbortController()
    let calls = 0
    const tools = invoker(() => {
      calls++
      throw new Error("ENOTFOUND")
    })
    const sleeps: number[] = []
    const time: Clock = {
      now: () => 0,
      sleep: async (ms, signal) => {
        sleeps.push(ms)
        assert.equal(signal, controller.signal)
        controller.abort()
      },
    }
    const ci = new OperationCi({
      adapter: "fake", invoker: tools, queueTimeout: "10m", runTimeout: "60m", clock: time, signal: controller.signal,
      options: { poll: 5, operations: { find: { tool: "builds" } } },
    })

    await assert.rejects(ci.waitFor({ repo: ".", sha: "abc", branch: "main" }), /operation "find": ENOTFOUND/)
    assert.equal(calls, 1)
    assert.deepEqual(sleeps, [5000])
  })
})
