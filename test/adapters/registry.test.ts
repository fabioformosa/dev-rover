import assert from "node:assert/strict"
import { mkdirSync, writeFileSync } from "node:fs"
import path from "node:path"
import { describe, it } from "node:test"
import { OperationCi } from "../../src/adapters/ci-ops.ts"
import { CommandRelease, OperationRelease, SkillRelease } from "../../src/adapters/release.ts"
import { createCi, createRelease, createTracker, resolveAdapter, toolsOf, type AdapterContext } from "../../src/adapters/registry.ts"
import { OperationTracker } from "../../src/adapters/tracker-ops.ts"
import { loadTemplates } from "../../src/template/index.ts"
import { testConfig } from "../support/fakes.ts"
import { tempDir } from "../support/temp.ts"

function project() {
  const dir = tempDir("dev-rover-adapters-")
  const preset = (root: string, name: string, content: unknown) => {
    mkdirSync(path.join(root, name), { recursive: true })
    writeFileSync(path.join(root, name, "preset.jsonc"), `// a preset\n${JSON.stringify(content, null, 2)}`)
  }
  return { dir, preset, local: path.join(dir, ".dev-rover", "adapters") }
}

const OPERATIONS = { fetch: { tool: "get" }, transition: { tool: "move" }, comment: { tool: "say" }, comments: { tool: "said" } }

function context(dir: string, edit: Parameters<typeof testConfig>[0] = () => {}): AdapterContext {
  const config = testConfig(edit)
  return { projectDir: dir, repoDir: () => dir, templates: loadTemplates(config.plan.templates, { projectDir: ".", requireAcceptanceCriteria: true }), config }
}

describe("adapter resolution", () => {
  it("takes a built-in adapter by its name", () => {
    const { dir } = project()
    assert.deepEqual(resolveAdapter("tracker", { adapter: "local-md", options: { dir: "t" } }, { projectDir: dir, packages: [] }), { name: "local-md", base: "local-md", options: { dir: "t" }, source: "built-in" })
  })

  it("finds a preset of the project and puts the configuration's options over the preset's", () => {
    const { dir, preset, local } = project()
    preset(local, "youtrack", { port: "tracker", extends: "mcp", description: "YouTrack via MCP", options: { server: "youtrack", project: "DEF", operations: OPERATIONS } })

    const resolved = resolveAdapter("tracker", { adapter: "youtrack", options: { project: "ABC", operations: { fetch: { tool: "get_issue" } } } }, { projectDir: dir, packages: [] })

    assert.equal(resolved.base, "mcp")
    assert.equal(resolved.source, path.join(local, "youtrack", "preset.jsonc"))
    assert.equal(resolved.options.project, "ABC")
    assert.equal(resolved.options.server, "youtrack")
    assert.deepEqual((resolved.options.operations as Record<string, unknown>).fetch, { tool: "get_issue" })
    assert.deepEqual((resolved.options.operations as Record<string, unknown>).comment, { tool: "say" })
    assert.deepEqual(toolsOf(resolved).sort((a, b) => a.localeCompare(b)), ["get_issue", "move", "said", "say"])
  })

  it("looks in the project first, then in the locations of `adapters`, in order", () => {
    const { dir, preset, local } = project()
    const shared = path.join(dir, "shared-presets")
    preset(shared, "jenkins", { port: "ci", extends: "mcp", options: { server: "shared" } })
    assert.equal(resolveAdapter("ci", { adapter: "jenkins", options: {} }, { projectDir: dir, packages: ["./shared-presets"] }).options.server, "shared")
    preset(local, "jenkins", { port: "ci", extends: "mcp", options: { server: "local" } })
    assert.equal(resolveAdapter("ci", { adapter: "jenkins", options: {} }, { projectDir: dir, packages: ["./shared-presets"] }).options.server, "local")
  })

  it("says where it looked when nothing has the name, and refuses a preset of another port", () => {
    const { dir, preset, local } = project()
    assert.throws(() => resolveAdapter("tracker", { adapter: "linear", options: {} }, { projectDir: dir, packages: [] }), /tracker adapter "linear" not found: .*local-md, mcp, command, script.*adapters/)
    preset(local, "jenkins", { port: "ci", extends: "mcp" })
    assert.throws(() => resolveAdapter("tracker", { adapter: "jenkins", options: {} }, { projectDir: dir, packages: [] }), /"port" is "ci", but "jenkins" is configured as a tracker adapter/)
    preset(local, "odd", { port: "tracker", extends: "local-md", extra: 1 })
    assert.throws(() => resolveAdapter("tracker", { adapter: "odd", options: {} }, { projectDir: dir, packages: [] }), /"extends" must be one of: mcp, command, script; unknown keys: extra/)
    assert.throws(() => resolveAdapter("tracker", { adapter: "x", options: {} }, { projectDir: dir, packages: ["not-installed-package"] }), /npm package "not-installed-package" is not installed/)
  })
})

describe("adapter creation", () => {
  it("builds each port from the resolved adapter", () => {
    const { dir } = project()
    const ctx = context(dir, (c) => {
      c.tracker.adapter = "mcp"
      c.tracker.options = { server: "tracker", operations: OPERATIONS }
      c.ci.adapter = "mcp"
      c.ci.options = { server: "jenkins", operations: { find: { tool: "builds" } } }
    })
    assert.ok(createTracker(ctx) instanceof OperationTracker)
    assert.ok(createCi(ctx, ctx.config, dir) instanceof OperationCi)
    assert.equal(createCi(context(dir, (c) => { c.ci.adapter = "none" }), testConfig((c) => { c.ci.adapter = "none" }), dir), undefined)
    const release = (adapter: string, options: Record<string, unknown>) => createRelease(ctx, testConfig((c) => { c.release = { adapter, options, params: {} } }))
    assert.equal(release("none", {}), undefined)
    assert.ok(release("command", { publish: "x" }) instanceof CommandRelease)
    assert.ok(release("skill", { skill: "pnb-library-release" }) instanceof SkillRelease)
    assert.ok(release("mcp", { server: "jenkins", operations: { publish: { tool: "release" } } }) instanceof OperationRelease)
    assert.throws(() => release("mcp", { operations: { publish: { tool: "release" } } }), /options\.server must name the MCP server/)
  })

  it("forwards the optional description normalization of a script tracker, and leaves it absent otherwise", async () => {
    const { dir, preset, local } = project()
    preset(local, "normalizing", { port: "tracker", extends: "script", options: { module: "./tracker.mjs" } })
    writeFileSync(path.join(local, "normalizing", "tracker.mjs"), `
      export default () => ({
        normalizeDescription: async (description) => description.trim() + "\\nnormalized",
      })`)
    preset(local, "plain", { port: "tracker", extends: "script", options: { module: "./tracker.mjs" } })
    writeFileSync(path.join(local, "plain", "tracker.mjs"), `export default () => ({ fetch: async (id) => ({ id }) })`)

    const normalizing = createTracker(context(dir, (c) => { c.tracker.adapter = "normalizing" }))
    const plain = createTracker(context(dir, (c) => { c.tracker.adapter = "plain" }))

    assert.equal(await normalizing.normalizeDescription?.(" body "), "body\nnormalized")
    assert.equal(await plain.normalizeDescription?.("body"), undefined)
  })

  it("loads a script adapter on first use, with its options and the tools of OpenCode", async () => {
    const { dir, preset, local } = project()
    preset(local, "in-house", { port: "tracker", extends: "script", options: { module: "./tracker.mjs", prefix: "IH" } })
    writeFileSync(path.join(local, "in-house", "tracker.mjs"), `
      export default (options, context) => ({
        fetch: async (id) => ({ id, title: options.prefix + " " + (await context.callTool("srv", "get", { id })).title, status: "Ready", description: "", acceptanceCriteria: [] }),
      })`)
    const ctx = { ...context(dir, (c) => { c.tracker.adapter = "in-house" }), tools: { call: async () => ({ title: "from the tool" }), tools: async () => [] } }

    const tracker = createTracker(ctx)

    assert.equal((await tracker.fetch("IH-1")).title, "IH from the tool")
    await assert.rejects(tracker.markers("IH-1"), /does not implement markers/)
  })
})
