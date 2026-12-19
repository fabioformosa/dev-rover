import assert from "node:assert/strict"
import { describe, it } from "node:test"
import { OpenCodeTools } from "../../src/plugin/tools.ts"

/** OpenCode with one MCP tool, `jenkins/get_item`, answered by `execute`. */
function host(execute: (args: unknown, context: { signal?: AbortSignal; tool?: { call?: unknown } }) => Promise<unknown>, options: { signal?: AbortSignal; timeout?: number } = {}): OpenCodeTools {
  const ctx = {
    tool: {
      list: async () => [{ id: "jenkins_get_item", name: "get_item", options: { namespace: "jenkins" }, execute }],
    },
  }
  return new OpenCodeTools(ctx as never, "ses_test" as never, options)
}

const never = () => new Promise<never>(() => {})

describe("MCP calls of the adapters", () => {
  it("gives up on a tool that does not answer, so a launch cannot wait on it", async () => {
    const tools = host(never, { timeout: 20 })

    await assert.rejects(tools.call("jenkins", "get_item", {}), /did not answer tool "get_item" within 20 ms/)
  })

  it("stops a call when the run is stopped, instead of waiting for the server", async () => {
    const controller = new AbortController()
    const tools = host(never, { signal: controller.signal })

    const call = tools.call("jenkins", "get_item", {})
    controller.abort()

    await assert.rejects(call, /the run was stopped/)
  })

  it("reads the text an MCP tool answered", async () => {
    const tools = host(async () => ({ content: [{ type: "text", text: "answered" }] }))

    assert.equal(await tools.call("jenkins", "get_item", {}), "answered")
  })

  it("gives a direct MCP tool call the nested tool-call handle its 2.6 context requires", async () => {
    let seen: { tool?: { call?: unknown } } | undefined
    const tools = host(async (_args, context) => {
      seen = context
      return { content: "answered" }
    })

    await tools.call("jenkins", "get_item", {})
    assert.equal(typeof seen?.tool?.call, "function")
  })
})
