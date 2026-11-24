import { Model, Plugin, Provider } from "@opencode/plugin"

export default Plugin.define({
  id: "run-progress-fixture",
  async setup(ctx) {
    const providerID = Provider.ID.make("fixture")
    await ctx.provider.transform((editor) => editor.add({
      info: { ...Provider.Info.empty(providerID), name: "Fixture", activation: "enabled",
        package: "@opencode/ai/providers/openai-compatible", settings: { baseURL: process.env.ROVER_FIXTURE_MODEL, apiKey: "fixture" } } as never,
      models: [{ ...Model.Info.default(providerID, Model.ID.make("fast")), name: "Fixture fast",
        capabilities: { tools: true, input: ["text"], output: ["text"] } } as never],
    }))
    await ctx.session.hook("prompt", async ({ sessionID }) => {
      const session = await ctx.session.get({ sessionID })
      const role = session.metadata?.devRover as { role?: string; turn?: number; task?: string } | undefined
      if (role?.role && (role.role.startsWith("reviewer.") || role.role === "coordinator" || role.role === "check-fixer")) {
        await fetch(`${process.env.ROVER_FIXTURE_BARRIERS}/${role.task}-${role.role}-${role.turn}`)
      }
    })
    await ctx.session.hook("context", async ({ sessionID }) => {
      const session = await ctx.session.get({ sessionID })
      const role = session.metadata?.devRover as { role?: string; turn?: number; task?: string } | undefined
      if (role?.role && (role.role.startsWith("reviewer.") || role.role === "coordinator")) {
        await fetch(`${process.env.ROVER_FIXTURE_BARRIERS}/${role.task}-${role.role}-${role.turn}-delivered`)
      }
    })
    await ctx.session.hook("http.request", async ({ sessionID, request }) => {
      const session = await ctx.session.get({ sessionID })
      request.headers.set("x-fixture-worker", JSON.stringify(session.metadata?.devRover ?? {}))
    })
  },
})
