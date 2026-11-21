import assert from "node:assert/strict"
import { mkdirSync, writeFileSync } from "node:fs"
import path from "node:path"
import { describe, it } from "node:test"
import { doctor, renderDoctorReport } from "../../src/plugin/doctor.ts"
import { openProject } from "../../src/plugin/project.ts"
import { gitFixture } from "../support/git.ts"

function project(policy: Record<string, unknown>, extra: Record<string, unknown> = {}) {
  const fx = gitFixture("app")
  mkdirSync(path.join(fx.project, ".dev-rover"))
  writeFileSync(path.join(fx.project, ".dev-rover", "config.jsonc"), JSON.stringify({ tracker: { adapter: "local-md" }, vcs: { main_branch: "main" }, policy, ...extra }))
  return openProject(fx.project, { userConfigPath: path.join(fx.root, "no-user-config.jsonc") })
}

describe("doctor: adapters", () => {
  const operations = { fetch: { tool: "get" }, transition: { tool: "move" }, comment: { tool: "say" }, comments: { tool: "said" } }

  it("names the MCP tools an adapter needs and the server does not offer", async () => {
    const p = project({}, { tracker: { adapter: "mcp", options: { server: "issues", operations } } })
    const { lines } = await doctor({ project: p, models: [], skills: [], tools: async (server) => (server === "issues" ? ["get", "move", "say"] : []) })
    assert.ok(lines.includes(`✗ tracker       mcp · MCP server "issues" lacks: said`), lines.join("\n"))
    const none = await doctor({ project: p, models: [], skills: [], tools: async () => [] })
    assert.ok(none.lines.some((line) => /^✗ tracker +mcp · MCP server "issues" offers no tools/.test(line)))
    const markdown = renderDoctorReport(none)
    const summary = markdown.split("**What to fix**")[1]!
    assert.ok(markdown.startsWith("```text"))
    assert.match(summary, /server `issues` is unavailable[\s\S]+`\/mcps`/)
    assert.match(summary, /has no local checks[\s\S]+Setup|has no local checks[\s\S]+setup/)
    assert.match(summary, /recommended skills are missing[\s\S]+npx skills add/i)
    assert.ok(summary.indexOf("server `issues`") < summary.indexOf("has no local checks"))
  })
})

describe("doctor: work item templates", () => {
  it("shows the fallback as any and keeps the type-specific mapping", async () => {
    const { lines } = await doctor({ project: project({}), models: [], skills: [] })
    assert.ok(lines.includes("✓ work item templates: any: builtin:work-item · bug: builtin:bug"))
  })
})

describe("doctor: models and router", () => {
  const modes = { drive_mode: { default: "cruise", eco: "p/cheap#low", cruise: "p/strong#medium" } }
  const routerLine = (lines: string[]) => lines.find((line) => line.includes(" router "))!
  const modelsLine = (lines: string[]) => lines.find((line) => line.includes(" models "))!

  it("names the router and the layers it picks from, and checks every layer's model", async () => {
    const { lines } = await doctor({ project: project({}, modes), models: ["p/cheap", "p/strong"], skills: [] })
    assert.match(routerLine(lines), /^✓ router +p\/cheap#low picks among eco, cruise/)
    assert.match(modelsLine(lines), /^✓ models +default drive mode "cruise": at most eco p\/cheap#low, cruise p\/strong#medium/)
    const { lines: gone } = await doctor({ project: project({}, modes), models: ["p/cheap"], skills: [] })
    assert.match(modelsLine(gone), /^✗ models +not offered by OpenCode: cruise p\/strong/)
  })

  it("refuses a router model OpenCode does not offer, and says the router is off in manual mode", async () => {
    const { lines: missing } = await doctor({ project: project({}, { ...modes, router: { model: "p/gone" } }), models: ["p/cheap", "p/strong"], skills: [] })
    const { lines: manual } = await doctor({ project: project({}, { drive_mode: { default: "manual" } }), models: [], skills: [] })
    assert.match(routerLine(missing), /^✗ router +p\/gone is not offered/)
    assert.match(routerLine(manual), /^✓ router +off/)
  })

  it("says when the default drive mode maps no model", async () => {
    const { lines } = await doctor({ project: project({}), models: [], skills: [] })
    assert.match(modelsLine(lines), /^✗ models +default drive mode "eco" has no model: .*\/dev-rover setup/)
  })
})

const skillsLine = (lines: string[]) => lines.find((line) => line.startsWith("✓ skills") || line.startsWith("⚠ skills"))!

describe("doctor: skills", () => {
  it("checks the skills of the phases and of the roles the run uses: the reviewers of the policy only", async () => {
    const { lines } = await doctor({ project: project({ reviewers: ["code"] }), models: [], skills: [] })
    const line = skillsLine(lines)
    assert.match(line, /^⚠ skills +missing: /)
    for (const id of ["interview-me", "spec-driven-development", "planning-and-task-breakdown", "test-driven-development", "incremental-implementation", "code-simplification", "api-and-interface-design", "frontend-ui-engineering", "debugging-and-error-recovery", "shipping-and-launch", "code-review-and-quality"]) assert.ok(line.includes(id), id)
    assert.ok(!line.includes("security-and-hardening"), "no security reviewer in the policy")
    assert.ok(!line.includes("ci-cd-and-automation"), "no CI: no ci-fixer")
  })

  it("confirms them when OpenCode can load them all", async () => {
    const all = ["idea-refine", "interview-me", "spec-driven-development", "planning-and-task-breakdown", "test-driven-development", "incremental-implementation", "code-simplification", "api-and-interface-design", "frontend-ui-engineering", "debugging-and-error-recovery", "shipping-and-launch", "code-review-and-quality", "security-and-hardening"]
    const { lines } = await doctor({ project: project({ reviewers: ["code", "security", "test"] }), models: [], skills: all })
    assert.match(skillsLine(lines), /^✓ skills +.*security-and-hardening/)
  })
})
