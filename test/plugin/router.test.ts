import assert from "node:assert/strict"
import { describe, it } from "node:test"
import { defaults } from "../../src/config/defaults.ts"
import type { DevRoverConfig } from "../../src/config/index.ts"
import type { RouteRequest } from "../../src/engine/types.ts"
import { ModelRouter, routerModel, routerPrompt } from "../../src/plugin/router.ts"

const request: RouteRequest = {
  role: "dev",
  layers: [{ layer: "eco", model: { providerID: "p", id: "cheap" } }, { layer: "cruise", model: { providerID: "p", id: "strong", variant: "high" } }],
  diffLines: 12,
  brief: {
    role: "dev", turn: 2, phase: "pre-merge",
    task: { id: "ABC-1", title: "Export invoices as CSV", description: "x".repeat(5000), acceptanceCriteria: ["one row per invoice"] },
    changeRequest: [{ severity: "MUST-FIX", title: "Missing header row", detail: "long detail", source: "reviewer.code" }],
    repos: [{ repo: ".", path: "/w", branch: "b", baseSha: "s" }],
  },
}

/** Sessions that answer `answer` to every prompt, and remember how they were created. */
function fakeCtx(answer: string) {
  const created: Array<Record<string, unknown>> = []
  const prompts: string[] = []
  let location = { directory: "/parent" }
  const ctx = {
    session: {
      create: async (input: Record<string, unknown>) => (created.push(input), { id: `ses_${created.length}`, parentID: input.parentID, location }),
      move: async (input: { directory: string }) => { location = { directory: input.directory } },
      get: async () => ({ id: "ses_1", parentID: created[0]?.parentID, location }),
      prompt: async (input: { text: string }) => { prompts.push(input.text) },
      wait: async () => {},
      interrupt: async () => {},
      context: async () => [{ type: "assistant", content: [{ type: "text", text: answer }] }],
    },
  }
  return { ctx: ctx as never, created, prompts }
}

describe("model router", () => {
  it("asks its model in a session of its own, with the facts of the assignment and the models it may pick", async () => {
    const { ctx, created, prompts } = fakeCtx('```json\n{ "layer": "eco", "reason": "two precise findings" }\n```')
    const router = new ModelRouter(ctx, { providerID: "p", id: "router", variant: "low" }, { parentID: "ses_parent", directory: "/project" })

    const decision = await router.route(request)

    assert.deepEqual(decision, { layer: "eco", reason: "two precise findings", session: "ses_1" })
    assert.deepEqual(created[0]!.model, { providerID: "p", id: "router", variant: "low" })
    assert.equal(created[0]!.title, "dev-rover · ABC-1 · router · dev turn #2")
    assert.equal(created[0]!.parentID, "ses_parent")
    assert.deepEqual(created[0]!.permissions, [{ action: "*", resource: "*", effect: "deny" }])
    const prompt = prompts[0]!
    assert.match(prompt, /lowest one adequate/)
    assert.match(prompt, /"model": "p\/strong",\s*"effort": "high"/)
    assert.match(prompt, /"title": "Missing header row"/)
    assert.doesNotMatch(prompt, /long detail/)
    assert.match(prompt, /"diffLines": 12/)
  })

  it("fails when the answer has no layer: the engine then keeps the drive mode's own", async () => {
    const { ctx } = fakeCtx("eco, I think")
    await assert.rejects(new ModelRouter(ctx, undefined, { parentID: "ses_parent", directory: "/project" }).route(request), /did not answer.*ses_1/)
  })

  it("sends a bounded part of a long work item", () => {
    const prompt = routerPrompt(request)
    assert.ok(prompt.length < 9000, String(prompt.length))
    assert.match(prompt, /\[…\]/)
  })

  it("uses router.model, else the model of the lowest layer mapped", () => {
    const config = defaults() as unknown as DevRoverConfig
    config.drive_mode = { default: "expedition", cruise: "p/strong#medium", expedition: "p/best#high" }
    assert.deepEqual(routerModel(config), { providerID: "p", id: "strong", variant: "medium" })
    config.drive_mode.eco = "p/cheap#low"
    assert.deepEqual(routerModel(config), { providerID: "p", id: "cheap", variant: "low" })
    config.router.model = "p/router#low"
    assert.deepEqual(routerModel(config), { providerID: "p", id: "router", variant: "low" })
    config.drive_mode = { default: "manual" }
    delete config.router.model
    assert.equal(routerModel(config), "inherit")
  })
})
