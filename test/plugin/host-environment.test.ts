import assert from "node:assert/strict"
import { describe, it } from "node:test"
import { createDevRoverUi, createOpenCodeUiHost } from "../../src/plugin/ui.ts"
import { fx, host, mainSession, state, until } from "../support/plugin-host.ts"

describe("OpenCode host environment capabilities", () => {
  it("maps MCP statuses, tools by namespace, skills and providers/models without passing configuration, content or settings", async () => {
    const directory = "/work/app"
    const ctx = {
      location: { project: { directory } },
      mcp: {
        list: async (input: { location?: { directory?: string } }) => {
          assert.deepEqual(input, { location: { directory } })
          return {
            data: [
              { name: "connected", status: { status: "connected" }, integrationID: "int_1", config: { command: ["secret-command"] } },
              { name: "pending", status: { status: "pending" } },
              { name: "disabled", status: { status: "disabled" } },
              { name: "failed", title: "Broken", status: { status: "failed", error: "boom token=raw-secret" } },
              { name: "needs", title: "Needs auth", status: { status: "needs_auth", error: "401 Unauthorized" } },
            ],
          }
        },
      },
      tool: {
        list: async () => [
          { name: "get_issue", options: { namespace: "issues" } },
          { name: "move_issue", options: { namespace: "issues" } },
          { name: "plain", options: {} },
          { name: "other_tool", options: { namespace: "other" } },
        ],
      },
      skill: {
        list: async (input: { location?: { directory?: string } }) => {
          assert.deepEqual(input, { location: { directory } })
          return {
            data: [
              { id: "tdd", name: "Test Driven Development", description: "Red green refactor.", path: "/secret/skills/tdd", content: "SECRET-CONTENT" },
            ],
          }
        },
      },
      model: {
        list: async (input: { location?: { directory?: string } }) => {
          assert.deepEqual(input, { location: { directory } })
          return {
            data: [
              { providerID: "fake", id: "fast", name: "Fake fast", cost: [{ input: 1, output: 2 }], settings: { apiKey: "secret-key" } },
              { providerID: "fake", id: "alternate", name: "Fake alternate" },
              { providerID: "other", id: "x" },
            ],
          }
        },
      },
      provider: {
        list: async (input: { location?: { directory?: string } }) => {
          assert.deepEqual(input, { location: { directory } })
          return {
            data: [
              { id: "fake", name: "Fake Provider", settings: { token: "provider-secret" } },
              { id: "other", name: "Other Provider" },
            ],
          }
        },
      },
    }
    const uiHost = createOpenCodeUiHost(ctx as never)

    assert.deepEqual(await uiHost.listMcpServers!(), [
      { name: "connected", status: "connected" },
      { name: "pending", status: "pending" },
      { name: "disabled", status: "disabled" },
      { name: "failed", title: "Broken", status: "failed", error: "boom token=raw-secret" },
      { name: "needs", title: "Needs auth", status: "auth_required", error: "401 Unauthorized" },
    ])
    assert.deepEqual(await uiHost.listMcpTools!(), { issues: ["get_issue", "move_issue"], other: ["other_tool"] })
    assert.deepEqual(await uiHost.listSkills!(), [
      { id: "tdd", name: "Test Driven Development", description: "Red green refactor." },
    ])
    assert.deepEqual(await uiHost.listProviders!(), [
      { providerID: "fake", name: "Fake Provider", models: [{ id: "fast", name: "Fake fast" }, { id: "alternate", name: "Fake alternate" }] },
      { providerID: "other", name: "Other Provider", models: [{ id: "x" }] },
    ])
    const serialized = JSON.stringify({
      servers: await uiHost.listMcpServers!(),
      tools: await uiHost.listMcpTools!(),
      skills: await uiHost.listSkills!(),
      providers: await uiHost.listProviders!(),
    })
    for (const forbidden of ["secret-command", "secret-key", "provider-secret", "SECRET-CONTENT", "/secret/skills", "apiKey", "cost", "integrationID", "settings"]) {
      assert.equal(serialized.includes(forbidden), false, `${forbidden} must not be exposed`)
    }
  })

  it("exposes read-only MCP tool calling through the host for the command session", async () => {
    const calls: Array<{ args: unknown; sessionID: string; signal: AbortSignal }> = []
    const ctx = {
      location: { project: { directory: "/work/app" } },
      tool: {
        list: async () => [
          {
            id: "github_issue_read",
            name: "issue_read",
            options: { namespace: "github" },
            execute: async (args: unknown, context: { sessionID: string; signal: AbortSignal }) => {
              calls.push({ args, sessionID: context.sessionID, signal: context.signal })
              return { content: JSON.stringify({ number: 42, title: "Fix login" }) }
            },
          },
          {
            id: "github_issue_write",
            name: "issue_write",
            options: { namespace: "github" },
            execute: async () => {
              throw new Error("write tool must not be called by a safe connection test")
            },
          },
        ],
      },
    }
    const uiHost = createOpenCodeUiHost(ctx as never, { sessionID: () => "ses_ui" })
    assert.equal(typeof uiHost.callMcpTool, "function")
    const answer = await uiHost.callMcpTool!("github", "issue_read", { method: "get", owner: "acme", repo: "app", issue_number: 42 })
    assert.equal(answer, JSON.stringify({ number: 42, title: "Fix login" }))
    assert.equal(calls.length, 1)
    assert.deepEqual(calls[0]!.args, { method: "get", owner: "acme", repo: "app", issue_number: 42 })
    assert.equal(calls[0]!.sessionID, "ses_ui")
    assert.ok(calls[0]!.signal instanceof AbortSignal)
  })

  it("binds the /dev-rover-ui command session to safe host.callMcpTool calls", async () => {
    const calls: Array<{ args: unknown; sessionID: string; signal: AbortSignal }> = []
    const writeCalls: string[] = []
    const replies: Array<{ sessionID: string; text: string }> = []
    const ctx = {
      location: { project: { directory: "/work/app" } },
      session: {
        synthetic: async (input: { sessionID: string; text: string }) => {
          replies.push({ sessionID: input.sessionID, text: input.text })
        },
      },
      tool: {
        list: async () => [
          {
            id: "github_issue_read",
            name: "issue_read",
            options: { namespace: "github" },
            execute: async (args: unknown, context: { sessionID: string; signal: AbortSignal }) => {
              calls.push({ args, sessionID: context.sessionID, signal: context.signal })
              return { content: JSON.stringify({ number: 42, title: "Fix login" }) }
            },
          },
          {
            id: "github_issue_write",
            name: "issue_write",
            options: { namespace: "github" },
            execute: async (_args: unknown, context: { sessionID: string }) => {
              writeCalls.push(context.sessionID)
              throw new Error("write tool must not be called by a safe connection test")
            },
          },
        ],
      },
    }
    const ui = createDevRoverUi(ctx as never)
    await ui.command.execute({ sessionID: "ses_ui", prompt: { text: "--usage" } })
    assert.equal(replies.length, 1)
    assert.equal(replies[0]!.sessionID, "ses_ui")
    assert.match(replies[0]!.text, /Usage: \/dev-rover-ui/)
    assert.equal(typeof ui.host.callMcpTool, "function")
    const answer = await ui.host.callMcpTool!("github", "issue_read", { method: "get", owner: "acme", repo: "app", issue_number: 42 })
    assert.equal(answer, JSON.stringify({ number: 42, title: "Fix login" }))
    assert.equal(calls.length, 1)
    assert.deepEqual(calls[0]!.args, { method: "get", owner: "acme", repo: "app", issue_number: 42 })
    assert.equal(calls[0]!.sessionID, "ses_ui")
    assert.ok(calls[0]!.signal instanceof AbortSignal)
    assert.deepEqual(writeCalls, [])
    await ui.dispose()
  })

  it("omits environment capabilities the host context does not expose", () => {
    const uiHost = createOpenCodeUiHost({ location: { project: { directory: "/work/app" } } } as never)
    assert.equal(uiHost.listMcpServers, undefined)
    assert.equal(uiHost.listMcpTools, undefined)
    assert.equal(uiHost.callMcpTool, undefined)
    assert.equal(uiHost.listSkills, undefined)
    assert.equal(uiHost.listProviders, undefined)
  })

  it("reads the real OpenCode context: fake provider models, fake-tracker namespaced tools and the project skill", { timeout: 600_000 }, async () => {
    const sessionID = await mainSession(fx.project, "host environment")
    await host.session.command({ sessionID, name: "dev-rover-ui", text: "--usage" })
    await until("the OpenCode plugin to load", () => state.pluginContext)
    const ctx = state.pluginContext
    assert.ok(ctx, "the OpenCode host loaded the plugin")
    const uiHost = createOpenCodeUiHost(ctx, { sessionID: () => sessionID })
    assert.equal(typeof uiHost.listMcpServers, "function")
    assert.equal(typeof uiHost.listMcpTools, "function")
    assert.equal(typeof uiHost.callMcpTool, "function")
    assert.equal(typeof uiHost.listSkills, "function")
    assert.equal(typeof uiHost.listProviders, "function")

    const providers = await uiHost.listProviders!()
    const fake = providers.find((provider) => provider.providerID === "fake")
    assert.ok(fake, `fake provider is offered: ${JSON.stringify(providers)}`)
    assert.equal(fake.name, "Fake")
    assert.deepEqual(
      fake.models.map((model) => [model.id, model.name]).sort(([a], [b]) => String(a).localeCompare(String(b))),
      [["alternate", "Fake alternate"], ["fast", "Fake fast"]],
    )

    const tools = await uiHost.listMcpTools!()
    assert.ok(tools["fake-tracker"]?.includes("get_issue"), `fake-tracker tools: ${JSON.stringify(tools)}`)
    assert.ok(tools["fake-tracker"]?.includes("create_issue"))
    assert.equal(tools["fake-tracker"]?.includes("fixture_edit") ?? false, false)

    const skills = await uiHost.listSkills!()
    const tdd = skills.find((skill) => skill.id === "test-driven-development")
    assert.ok(tdd, `project skill is offered: ${JSON.stringify(skills)}`)
    assert.equal(tdd.name, "test-driven-development")
    assert.equal(tdd.description, "Red, green, refactor.")
    assert.equal("content" in tdd, false)
    assert.equal("path" in tdd, false)

    const servers = await uiHost.listMcpServers!()
    assert.ok(Array.isArray(servers))
    const serialized = JSON.stringify({ servers, tools, skills, providers })
    assert.equal(serialized.includes("RED-GREEN-MARKER"), false)
    assert.equal(serialized.includes(".opencode/skills"), false)
    assert.ok(fx.project)
  })
})
