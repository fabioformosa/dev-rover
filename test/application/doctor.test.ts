import assert from "node:assert/strict"
import { mkdirSync, writeFileSync } from "node:fs"
import path from "node:path"
import { describe, it } from "node:test"
import { staticSchemaPaths } from "../../src/application/config-catalog.ts"
import * as applicationDoctor from "../../src/application/doctor.ts"
import * as pluginDoctor from "../../src/plugin/doctor.ts"
import { DiagnosticTargetSchema } from "../../src/ui/contracts/index.ts"
import { openProject } from "../../src/plugin/project.ts"
import { gitFixture } from "../support/git.ts"
import { tempDir } from "../support/temp.ts"

const SCHEMA_PATHS = new Set(staticSchemaPaths().filter((at) => !at.includes("[]")))

function project(policy: Record<string, unknown> = {}, extra: Record<string, unknown> = {}) {
  const fx = gitFixture("app")
  mkdirSync(path.join(fx.project, ".dev-rover"))
  writeFileSync(path.join(fx.project, ".dev-rover", "config.jsonc"), JSON.stringify({
    tracker: { adapter: "local-md" },
    run: policy,
    ...extra,
  }))
  writeFileSync(path.join(fx.project, ".dev-rover", "repo.jsonc"), JSON.stringify({ vcs: { main_branch: "main" }, checks: [] }))
  return openProject(fx.project, { userConfigPath: path.join(fx.root, "no-user-config.jsonc") })
}

function assertValidTargets(findings: readonly applicationDoctor.DoctorFinding[]) {
  for (const finding of findings) {
    if (!finding.target) continue
    const target = DiagnosticTargetSchema.parse(finding.target)
    assert.ok(target.property, "a derived target names a property")
    assert.ok(SCHEMA_PATHS.has(target.property!), `${target.property} is a real schema key`)
  }
}

describe("shared doctor findings", () => {
  it("uses one shared implementation for the plugin command, setup and the web service", () => {
    assert.equal(pluginDoctor.doctor, applicationDoctor.doctor)
    assert.equal(pluginDoctor.projectFailure, applicationDoctor.projectFailure)
    assert.equal(pluginDoctor.doctorFailure, applicationDoctor.doctorFailure)
  })

  it("gives every finding a structured message without icon or label padding", async () => {
    const p = project({}, {
      tracker: { adapter: "local-md", options: { dir: "missing-tasks" } },
      drive_mode: { default: "cruise", cruise: "fake/missing" },
    })
    const report = await applicationDoctor.doctor({ project: p, models: [], skills: [] })
    assert.ok(report.findings.length >= 3)
    for (const finding of report.findings) {
      assert.ok(finding.message.length > 0)
      assert.doesNotMatch(finding.message, /^[✓✗⚠]\s/)
      assert.doesNotMatch(finding.message, /\s{2,}/, `no padding in: ${finding.message}`)
    }
    const folder = report.findings.find((finding) => finding.message.includes("missing-tasks"))
    assert.ok(folder, "the missing task folder finding is structured")
    assert.match(folder.message, /^tracker local-md in missing-tasks: the folder does not exist yet/)
  })

  it("attaches typed navigation targets to findings that map to a config property", async () => {
    const p = project({}, {
      tracker: { adapter: "local-md", options: { dir: "missing-tasks" } },
      repos: { catalog: {} },
      drive_mode: { default: "cruise", cruise: "fake/missing" },
      vcs: { push_branch: false },
      ci: { adapter: "github-actions", options: { owner: "acme", repo: "app", pipelines: ["ci.yml"] } },
    })
    const report = await applicationDoctor.doctor({ project: p, models: ["fake/fast"], skills: [], tools: async () => [] })
    assertValidTargets(report.findings)

    const folder = report.findings.find((finding) => finding.message.includes("missing-tasks"))!
    assert.deepEqual(folder.target, { screen: "connect", section: "tracker", property: "tracker.options" })

    const deprecated = report.findings.find((finding) => finding.message.includes("repos.catalog"))!
    assert.deepEqual(deprecated.target, { screen: "settings", section: "repos", property: "repos.catalog" })

    const model = report.findings.find((finding) => finding.message.includes("not offered by OpenCode"))!
    assert.equal(model.target?.screen, "settings")
    assert.equal(model.target?.property, "drive_mode")

    const workflow = report.findings.find((finding) => finding.message.includes("branch CI requires vcs.push_branch"))!
    assert.equal(workflow.target?.screen, "workflow")
    assert.equal(workflow.target?.property, "vcs.push_branch")
  })

  it("omits targets when the fix is not a dev-rover configuration property", async () => {
    const p = project({ reviewers: [] }, {
      tracker: {
        adapter: "mcp",
        options: { server: "issues", operations: { fetch: { tool: "get" }, transition: { tool: "move" }, comment: { tool: "say" }, comments: { tool: "said" } } },
      },
    })
    const report = await applicationDoctor.doctor({ project: p, models: [], skills: [], tools: async () => ["get"] })
    const mcp = report.findings.find((finding) => finding.message.includes('MCP server "issues" lacks'))
    assert.ok(mcp, "the missing MCP tools finding exists")
    assert.equal(mcp.target, undefined)
    const permission = report.findings.find((finding) => finding.area === "permission")
    assert.equal(permission?.target, undefined)
    const skill = report.findings.find((finding) => finding.area === "skills")
    assert.equal(skill?.target, undefined)
    assertValidTargets(report.findings)
  })

  it("attaches the template target to a projectFailure report and no target to an unconfigured one", () => {
    const dir = tempDir("dev-rover-doctor-targets-")
    mkdirSync(path.join(dir, ".dev-rover"))
    writeFileSync(path.join(dir, ".dev-rover", "config.jsonc"), JSON.stringify({
      tracker: { adapter: "local-md" },
      plan: { templates: { "*": "builtin:does-not-exist" } },
    }))
    const options = { userConfigPath: path.join(dir, "no-user-config.jsonc") }
    let failure: unknown
    try {
      openProject(dir, options)
    } catch (error) {
      failure = error
    }
    const templateReport = applicationDoctor.projectFailure(dir, failure, options)
    assert.equal(templateReport.findings[0]?.target?.screen, "work-items")
    assert.equal(templateReport.findings[0]?.target?.property, "plan.templates")
    assertValidTargets(templateReport.findings)

    const empty = tempDir("dev-rover-doctor-unconfigured-")
    mkdirSync(path.join(empty, ".git"))
    let missing: unknown
    try {
      openProject(empty, options)
    } catch (error) {
      missing = error
    }
    const report = applicationDoctor.projectFailure(empty, missing, options)
    assert.equal(report.findings.length, 1)
    assert.equal(report.findings[0]?.target, undefined)
    assert.match(report.findings[0]!.action, /\/dev-rover setup/)
  })

  it("derives each unresolved template target from its own setting", () => {
    const dir = tempDir("dev-rover-doctor-explore-templates-")
    mkdirSync(path.join(dir, ".dev-rover"))
    writeFileSync(path.join(dir, ".dev-rover", "config.jsonc"), JSON.stringify({
      tracker: { adapter: "local-md" },
      plan: { templates: { "*": "builtin:work-item" } },
      explore: { templates: { container: "builtin:no-container", item: "templates/missing.md" } },
    }))
    const options = { userConfigPath: path.join(dir, "no-user-config.jsonc") }
    let failure: unknown
    try {
      openProject(dir, options)
    } catch (error) {
      failure = error
    }
    const report = applicationDoctor.projectFailure(dir, failure, options)
    assert.equal(report.findings.length, 2)
    const container = report.findings.find((finding) => finding.message.includes("explore.templates.container"))
    assert.deepEqual(container?.target, {
      screen: "work-items",
      section: "plan-explore",
      property: "explore.templates.container",
    })
    const item = report.findings.find((finding) => finding.message.includes("explore.templates.item"))
    assert.deepEqual(item?.target, {
      screen: "work-items",
      section: "plan-explore",
      property: "explore.templates.item",
    })
    assertValidTargets(report.findings)
  })

  it("omits the target for a template whose content lacks the required acceptance criteria", () => {
    const dir = tempDir("dev-rover-doctor-template-content-")
    mkdirSync(path.join(dir, ".dev-rover", "templates"), { recursive: true })
    writeFileSync(path.join(dir, ".dev-rover", "config.jsonc"), JSON.stringify({
      tracker: { adapter: "local-md" },
      plan: { templates: { "*": "templates/story.md" } },
    }))
    writeFileSync(path.join(dir, ".dev-rover", "templates", "story.md"), "## Goal\n\n## Notes\n")
    const options = { userConfigPath: path.join(dir, "no-user-config.jsonc") }
    let failure: unknown
    try {
      openProject(dir, options)
    } catch (error) {
      failure = error
    }
    const report = applicationDoctor.projectFailure(dir, failure, options)
    assert.equal(report.findings.length, 1)
    assert.match(report.findings[0]!.message, /acceptance-criteria/)
    assert.equal(report.findings[0]!.target, undefined)
    assert.match(report.findings[0]!.action, /Fix `plan\.templates\.\*`/)
    assertValidTargets(report.findings)
  })

  it("omits the target for a Markdown template with a parse error", () => {
    const dir = tempDir("dev-rover-doctor-template-parse-")
    mkdirSync(path.join(dir, ".dev-rover", "templates"), { recursive: true })
    writeFileSync(path.join(dir, ".dev-rover", "config.jsonc"), JSON.stringify({
      tracker: { adapter: "local-md" },
      plan: { templates: { "*": "templates/broken.md" } },
    }))
    writeFileSync(path.join(dir, ".dev-rover", "templates", "broken.md"), "## Goal\n\n## Goal\n")
    const options = { userConfigPath: path.join(dir, "no-user-config.jsonc") }
    let failure: unknown
    try {
      openProject(dir, options)
    } catch (error) {
      failure = error
    }
    const report = applicationDoctor.projectFailure(dir, failure, options)
    assert.equal(report.findings.length, 1)
    assert.match(report.findings[0]!.message, /appears twice/)
    assert.equal(report.findings[0]!.target, undefined)
    assert.match(report.findings[0]!.action, /Fix `plan\.templates\.\*`/)
    assertValidTargets(report.findings)
  })

  it("omits the workflow target when a non-GitHub origin fails in a pull-request project", async () => {
    const p = project({ reviewers: [] }, {
      vcs: { merge: { mode: "pull-request" } },
      forge: { adapter: "github" },
    })
    const report = await applicationDoctor.doctor({ project: p, models: [], skills: [], tools: async () => [] })
    const workflow = report.findings.find((finding) => finding.area === "repository" && finding.message.includes("GitHub.com origin"))
    assert.ok(workflow, "the non-GitHub origin workflow finding exists")
    assert.equal(workflow.target, undefined)
    assertValidTargets(report.findings)
  })

  it("keeps the forge.adapter target when the forge adapter itself fails to resolve", async () => {
    const p = project({ reviewers: [] }, {
      vcs: { merge: { mode: "pull-request" } },
      forge: { adapter: "missing-preset" },
    })
    const report = await applicationDoctor.doctor({ project: p, models: [], skills: [], tools: async () => [] })
    const workflow = report.findings.find((finding) => finding.area === "repository" && finding.message.includes('forge adapter "missing-preset" not found'))
    assert.ok(workflow, "the forge resolution workflow finding exists")
    assert.equal(workflow.target?.screen, "workflow")
    assert.equal(workflow.target?.section, "forge")
    assert.equal(workflow.target?.property, "forge.adapter")
    assertValidTargets(report.findings)
  })
})
