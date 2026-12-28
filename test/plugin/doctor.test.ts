import assert from "node:assert/strict"
import { cpSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import path from "node:path"
import { describe, it } from "node:test"
import { doctor, projectFailure, renderDoctorReport } from "../../src/plugin/doctor.ts"
import { openProject } from "../../src/plugin/project.ts"
import { gitFixture } from "../support/git.ts"
import { tempDir } from "../support/temp.ts"

function project(policy: Record<string, unknown>, extra: Record<string, unknown> = {}) {
  const fx = gitFixture("app")
  mkdirSync(path.join(fx.project, ".dev-rover"))
  writeFileSync(path.join(fx.project, ".dev-rover", "config.jsonc"), JSON.stringify({ tracker: { adapter: "local-md" }, run: policy, ...extra }))
  writeFileSync(path.join(fx.project, ".dev-rover", "repo.jsonc"), JSON.stringify({ vcs: { main_branch: "main" } }))
  return openProject(fx.project, { userConfigPath: path.join(fx.root, "no-user-config.jsonc") })
}

describe("doctor: closing block", { concurrency: true }, () => {
  it("puts one row per actionable finding with its severity icon", () => {
    const report = renderDoctorReport({
      lines: ["✗ config        bad", "⚠ skills        missing"],
      findings: [
        { severity: "error", area: "config", action: "Fix the configuration." },
        { severity: "warning", area: "skills", action: "Install the recommended skills." },
      ],
    })
    assert.match(report, /^\*\*What do I do now\?\*\*$/m)
    assert.match(report, /^1\. 🟥 \*\*Config\*\* — Fix the configuration\.$/m)
    assert.match(report, /^2\. ⚠️ \*\*Skills\*\* — Install the recommended skills\.$/m)
  })

  it("keeps the clean verdict and both commands, with no block", () => {
    const report = renderDoctorReport({ lines: ["✓ config        configuration valid"], findings: [] })
    assert.doesNotMatch(report, /What do I do now\?/)
    assert.match(report, /^\*\*No problems found by doctor\.\*\* Start with `\/dev-rover explore new <idea>`, or use `\/dev-rover plan <ID>` for an existing task\.$/m)
  })
})

describe("doctor: adapters", { concurrency: true }, () => {
  const operations = { fetch: { tool: "get" }, transition: { tool: "move" }, comment: { tool: "say" }, comments: { tool: "said" } }

  it("names the MCP tools an adapter needs and the server does not offer", async () => {
    const p = project({}, { tracker: { adapter: "mcp", options: { server: "issues", operations } } })
    const { lines } = await doctor({ project: p, models: [], skills: [], tools: async (server) => (server === "issues" ? ["get", "move", "say"] : []) })
    assert.ok(lines.includes(`✗ tracker       mcp · MCP server "issues" lacks: said`), lines.join("\n"))
    const none = await doctor({ project: p, models: [], skills: [], tools: async () => [] })
    assert.ok(none.lines.some((line) => /^✗ tracker +mcp · MCP server "issues" offers no tools/.test(line)))
    const markdown = renderDoctorReport(none)
    const summary = markdown.split("**What do I do now?**")[1]!
    assert.ok(markdown.startsWith("```text"))
    assert.match(summary, /server `issues` is unavailable[\s\S]+`\/mcps`/)
    assert.match(summary, /has no local checks\.\*\* No build file states them[\s\S]+repo\.jsonc/)
    assert.match(summary, /recommended skills are missing[\s\S]+npx skills add/i)
    assert.ok(summary.indexOf("server `issues`") < summary.indexOf("has no local checks"))
    assert.doesNotMatch(markdown, /X-MCP-Toolsets|X-MCP-Features/)
  })

  it("explains how to enable missing GitHub Issues dependency tools on the configured server", async () => {
    const p = project({}, {
      tracker: { adapter: "github-issues", options: { server: "github-tracker", owner: "acme", repo: "app" } },
    })
    const standard = ["issue_read", "issue_write", "add_issue_comment"]
    const check = (offered: string[]) => doctor({
      project: p, models: [], skills: [], tools: async (server) => server === "github-tracker" ? offered : [],
    })

    const missing = await check(standard)
    assert.match(missing.lines.find((line) => line.startsWith("✗ tracker "))!, /server "github-tracker" lacks: issue_dependency_read, issue_dependency_write/)
    const report = renderDoctorReport(missing)
    assert.match(report, /server `github-tracker` is missing tools\./)
    assert.match(report, /`"X-MCP-Features": "issue_dependencies"`.*`headers`.*`opencode\.json\(c\)`/)
    assert.match(report, /`GITHUB_FEATURES=issue_dependencies`/)
    assert.match(report, /`\/reload`/)

    const unavailable = renderDoctorReport(await check([]))
    assert.match(unavailable, /server `github-tracker` is unavailable.*`\/mcps`.*`issues` toolset.*X-MCP-Features/)
  })

  it("checks for read-only GitHub Issues servers without suggesting a feature already enabled", async () => {
    const p = project({}, { tracker: { adapter: "github-issues", options: { owner: "acme", repo: "app" } } })
    const read = ["issue_read", "issue_dependency_read"]
    const check = (offered: string[]) => doctor({ project: p, models: [], skills: [], tools: async () => offered })
    const readOnly = renderDoctorReport(await check(read))
    assert.match(readOnly, /lacks: .*issue_dependency_write/)
    assert.match(readOnly, /read-only/)
    assert.doesNotMatch(readOnly, /X-MCP-Features/)

    const ready = await check([...read, "issue_write", "add_issue_comment", "issue_dependency_write"])
    assert.match(ready.lines.find((line) => line.startsWith("✓ tracker "))!, /MCP server github: 5 tools found/)
    assert.doesNotMatch(renderDoctorReport(ready), /X-MCP-Features/)
  })

  it("explains how to enable missing GitHub Actions tools on the configured MCP server", async () => {
    const p = project({}, {
      ci: { adapter: "github-actions", options: { server: "github-ci", owner: "acme", repo: "app", pipelines: ["ci.yml"] } },
    })
    const report = await doctor({
      project: p, models: [], skills: [], tools: async (server) => server === "github-ci" ? ["issue_read"] : [],
    })
    assert.match(report.lines.find((line) => line.startsWith("✗ ci "))!, /lacks: actions_list, actions_get, get_job_logs/)
    const summary = renderDoctorReport(report).split("**What do I do now?**")[1]!
    assert.match(summary, /`mcp\.servers\.github-ci\.headers`/)
    assert.match(summary, /`"X-MCP-Toolsets": "context,issues,pull_requests,repos,users,actions"`/)
    assert.match(summary, /`opencode\.json\(c\)`.*project root.*`\.opencode\/`.*`~\/\.config\/opencode\/`/)

    const unavailable = await doctor({ project: p, models: [], skills: [], tools: async () => [] })
    assert.match(renderDoctorReport(unavailable), /server `github-ci` is unavailable.*`\/mcps`.*If Actions tools are still missing.*X-MCP-Toolsets/)

    const ready = await doctor({
      project: p, models: [], skills: [], tools: async () => ["actions_list", "actions_get", "get_job_logs"],
    })
    assert.match(ready.lines.find((line) => line.startsWith("✓ ci "))!, /MCP server github-ci: 3 tools found/)
    assert.doesNotMatch(renderDoctorReport(ready), /X-MCP-Toolsets/)
  })

  it("reports that local-only task branches cannot be monitored or used for pull requests", async () => {
    for (const [vcs, ci, message] of [
      [{ push_branch: false }, { adapter: "github-actions", options: { owner: "acme", repo: "app", pipelines: ["ci.yml"] } }, /branch CI requires vcs\.push_branch/],
      [{ push_branch: false, merge: { mode: "pull-request" } }, { adapter: "none" }, /pull requests require vcs\.push_branch/],
    ] as const) {
      const report = await doctor({ project: project({}, { vcs, ci }), models: [], skills: [] })
      assert.match(renderDoctorReport(report), message)
    }
  })
})

/** The operations of a `command` tracker preset: shell commands instead of MCP tools. */
function commandOperations(extra: Record<string, unknown>): Record<string, unknown> {
  return {
    create: { run: "tool create" },
    fetch: { run: "tool get" },
    transition: { run: "tool move" },
    comment: { run: "tool say" },
    comments: { run: "tool said" },
    ...extra,
  }
}

describe("doctor: capture fields", { concurrency: true }, () => {
  const captureLine = (lines: string[]) => lines.find((line) => line.includes("capture fields"))!

  it("says a tracker declares no capture field", async () => {
    const { lines } = await doctor({ project: project({}), models: [], skills: [] })
    assert.equal(captureLine(lines), "✓ capture fields: none")
  })

  it("lists the fields a preset declares, in declaration order", async () => {
    const p = project({}, { tracker: { adapter: "jira", options: { cloudId: "acme.atlassian.net", project: "APP" } } })
    const { lines, findings } = await doctor({ project: p, models: [], skills: [], tools: async () => ["getJiraIssue", "searchJiraIssuesUsingJql", "createJiraIssue", "editJiraIssue", "transitionJiraIssue", "addOrEditJiraIssueComment", "listJiraIssueComments", "executeRead", "executeWrite"] })
    assert.equal(captureLine(lines), "✓ capture fields (jira): parent, assignee, sprint, board")
    assert.equal(findings.some((finding) => finding.area === "tracker" && finding.action.includes("never writes them")), false)
  })

  it("warns when an operation adapter declares a key none of its create arguments writes", async () => {
    const p = project({}, { tracker: { adapter: "mcp", options: {
      server: "issues",
      capture: { fields: [{ key: "parent", prompt: "Parent" }, { key: "sprint", prompt: "Sprint" }] },
      operations: {
        create: { tool: "create_issue", args: { parent: "{parent}" } },
        fetch: { tool: "get" }, transition: { tool: "move" }, comment: { tool: "say" }, comments: { tool: "said" },
      },
    } } })
    const { lines, findings } = await doctor({ project: p, models: [], skills: [] })

    assert.match(captureLine(lines), /^⚠ capture fields \(mcp\): parent, sprint — no create argument cites: sprint$/)
    assert.ok(findings.some((finding) => finding.area === "tracker" && finding.severity === "warning" && finding.action.includes("`{sprint}`")))
  })

  it("accepts an expression argument that cites the declared key", async () => {
    const p = project({}, { tracker: { adapter: "mcp", options: {
      server: "issues",
      capture: { fields: [{ key: "sprint", prompt: "Sprint" }] },
      operations: {
        create: { tool: "create_issue", args: { sprint: "{= $sprint }" } },
        fetch: { tool: "get" }, transition: { tool: "move" }, comment: { tool: "say" }, comments: { tool: "said" },
      },
    } } })
    const { lines } = await doctor({ project: p, models: [], skills: [] })

    assert.equal(captureLine(lines), "✓ capture fields (mcp): sprint")
  })

  it("does not read an expression on another value as citing the key", async () => {
    const p = project({}, { tracker: { adapter: "mcp", options: {
      server: "issues",
      capture: { fields: [{ key: "sprint", prompt: "Sprint" }] },
      operations: {
        create: { tool: "create_issue", args: { sprint: "{= options.sprint }" } },
        fetch: { tool: "get" }, transition: { tool: "move" }, comment: { tool: "say" }, comments: { tool: "said" },
      },
    } } })
    const { lines } = await doctor({ project: p, models: [], skills: [] })

    assert.match(captureLine(lines), /no create argument cites: sprint$/)
  })

  it("accepts a command adapter that writes the field in its command line", async () => {
    const p = project({}, { tracker: { adapter: "command", options: {
      capture: { fields: [{ key: "assignee", prompt: "Assignee" }] },
      operations: commandOperations({ create: { run: "tool create --assignee {assignee}" } }),
    } } })
    const { lines } = await doctor({ project: p, models: [], skills: [] })

    assert.equal(captureLine(lines), "✓ capture fields (command): assignee")
  })

  it("accepts a command adapter that names no stdin, since the whole scope goes there", async () => {
    const p = project({}, { tracker: { adapter: "command", options: {
      capture: { fields: [{ key: "assignee", prompt: "Assignee" }] },
      operations: commandOperations({ create: { run: "tool create" } }),
    } } })
    const { lines } = await doctor({ project: p, models: [], skills: [] })

    assert.equal(captureLine(lines), "✓ capture fields (command): assignee")
  })

  it("warns a command adapter whose own stdin writes another key, and points at its run", async () => {
    const p = project({}, { tracker: { adapter: "command", options: {
      capture: { fields: [{ key: "assignee", prompt: "Assignee" }] },
      operations: commandOperations({ create: { run: "tool create", stdin: "{\"title\": \"{title}\"}" } }),
    } } })
    const { lines, findings } = await doctor({ project: p, models: [], skills: [] })

    assert.match(captureLine(lines), /no create argument cites: assignee$/)
    assert.ok(findings.some((finding) => finding.action.includes("create.run")))
  })
})

describe("doctor: work item templates", { concurrency: true }, () => {
  it("shows the fallback as any and keeps the type-specific mapping", async () => {
    const { lines } = await doctor({ project: project({}), models: [], skills: [] })
    assert.ok(lines.includes("✓ work item templates: any: builtin:work-item · bug: builtin:bug"))
  })

  it("names the file and the setting key when a template reference stops the project from loading", () => {
    const dir = tempDir("dev-rover-doctor-template-")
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

    const report = projectFailure(dir, failure, options)

    assert.match(report.lines.join("\n"), /^✗ config +\.dev-rover\/config\.jsonc · plan\.templates\.\*: no built-in template "does-not-exist"$/)
    const rendered = renderDoctorReport(report)
    assert.match(rendered, /Fix `plan\.templates\.\*` in `\.dev-rover\/config\.jsonc`/)
    assert.match(rendered, /no built-in template "does-not-exist"/)
  })
})

describe("doctor: the human gates", { concurrency: true }, () => {
  it("warns when neither the project nor the global opencode.json(c) declares a dev-rover permission", async () => {
    const p = project({})
    const xdg = tempDir("dev-rover-doctor-xdg-")

    const missing = await doctor({ project: p, models: [], skills: [], env: { XDG_CONFIG_HOME: xdg } })
    assert.ok(missing.lines.some((line) => /^⚠ permissions +no dev-rover\.\* permission/.test(line)), missing.lines.join("\n"))
    assert.ok(missing.findings.some((finding) => finding.severity === "warning" && finding.area === "permission"), "the finding is actionable")
    assert.match(renderDoctorReport(missing), /gates are not configured[\s\S]+`ask`/)

    // The project root: one declared gate is enough, in either file name.
    writeFileSync(path.join(p.dir, "opencode.json"), JSON.stringify({ permissions: [{ action: "dev-rover.merge", resource: "*", effect: "ask" }] }))
    const project_ = await doctor({ project: p, models: [], skills: [], env: { XDG_CONFIG_HOME: xdg } })
    assert.equal(project_.findings.some((finding) => finding.area === "permission"), false)
    assert.ok(project_.lines.some((line) => /^✓ permissions +gates declared in opencode\.json$/.test(line)), project_.lines.join("\n"))
  })

  it("reads the global opencode.jsonc too", async () => {
    const p = project({})
    const xdg = tempDir("dev-rover-doctor-xdg-")
    mkdirSync(path.join(xdg, "opencode"), { recursive: true })
    writeFileSync(path.join(xdg, "opencode", "opencode.jsonc"), `{
      // A gate the global configuration asks about.
      "permissions": [{ "action": "dev-rover.merge", "resource": "*", "effect": "ask" }]
    }`)

    const { findings, lines } = await doctor({ project: p, models: [], skills: [], env: { XDG_CONFIG_HOME: xdg } })
    assert.equal(findings.some((finding) => finding.area === "permission"), false)
    assert.ok(lines.some((line) => /^✓ permissions +gates declared in .+opencode\.jsonc$/.test(line)), lines.join("\n"))
  })

  it("does not count a permission that is not a dev-rover gate", async () => {
    const p = project({})
    const xdg = tempDir("dev-rover-doctor-xdg-")
    writeFileSync(path.join(p.dir, "opencode.jsonc"), JSON.stringify({ permissions: [{ action: "tool.use", resource: "*", effect: "ask" }] }))

    const { findings } = await doctor({ project: p, models: [], skills: [], env: { XDG_CONFIG_HOME: xdg } })
    assert.ok(findings.some((finding) => finding.area === "permission"), "a rule for another action is not a gate")
  })
})

describe("doctor: models and router", { concurrency: true }, () => {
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

describe("doctor: skills", { concurrency: true }, () => {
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
    assert.match(skillsLine(lines), /^✓ skills .*security-and-hardening/)
  })
})

describe("doctor: the repositories discovery found", { concurrency: true }, () => {
  const reposLine = (lines: string[]) => lines.find((line) => line.includes("repositories  "))!

  it("summarizes what discovery found, and checks only the repositories with a repo.jsonc", async () => {
    const h = repositoryHub()
    const { lines } = await doctor({ project: h.project, models: [], skills: [] })

    assert.match(reposLine(lines), /^✓ repositories +2 found under repos: 1 with their own settings, 1 with derived settings only/)
    assert.ok(lines.some((line) => line.includes("repo billing-service") && line.includes("checks: test (30m, default)")))
    assert.equal(lines.some((line) => line.includes("repo s-onboarding-service")), false)
  })

  it("warns that repos.catalog is ignored instead of failing the configuration", async () => {
    const h = repositoryHub({ repos: { catalog: { app: { path: "." } } } })
    const { lines, findings } = await doctor({ project: h.project, models: [], skills: [] })

    assert.ok(lines.some((line) => /^⚠ config +repos\.catalog \/ repos\.resolve are ignored/.test(line)))
    assert.ok(findings.some((finding) => finding.area === "config" && finding.action.includes("no longer used")))
  })

  it("says when no repository is under the roots", async () => {
    const empty = project({}, { repos: { discovery: { roots: ["nowhere"] } } })
    const { lines } = await doctor({ project: empty, models: [], skills: [] })

    assert.match(reposLine(lines), /no git repository under nowhere/)
  })

  it("keeps the project root in the report, and its missing origin is only a warning when it is not alone", async () => {
    const h = repositoryHub()
    const { lines, findings } = await doctor({ project: h.project, models: [], skills: [] })

    assert.ok(lines.some((line) => /^⚠ repository .*no remote "origin"/.test(line)))
    assert.equal(findings.some((finding) => finding.area === "repository" && finding.severity === "error" && finding.action.includes("project root")), false)
  })
})

/** A project that is not a repository, with two clones under repos/: one configured, one not. */
function repositoryHub(extra: Record<string, unknown> = {}) {
  const dir = tempDir("dev-rover-doctor-")
  const billing = gitFixture("billing-service")
  const onboarding = gitFixture("s-onboarding-service")
  mkdirSync(path.join(dir, "repos"), { recursive: true })
  cpSync(billing.project, path.join(dir, "repos", "billing-service"), { recursive: true })
  cpSync(onboarding.project, path.join(dir, "repos", "s-onboarding-service"), { recursive: true })
  mkdirSync(path.join(dir, "repos", "billing-service", ".dev-rover"), { recursive: true })
  writeFileSync(path.join(dir, "repos", "billing-service", ".dev-rover", "repo.jsonc"), JSON.stringify({ checks: [{ id: "test", run: "npm test" }] }))
  const config: Record<string, unknown> = {
    tracker: { adapter: "local-md" },
    run: {},
    repos: { discovery: { roots: ["repos"] }, ...(extra.repos as object ?? {}) },
  }
  mkdirSync(path.join(dir, ".dev-rover"))
  writeFileSync(path.join(dir, ".dev-rover", "config.jsonc"), JSON.stringify(config))
  return { dir, project: openProject(dir, { userConfigPath: path.join(dir, "no-user-config.jsonc") }) }
}

describe("doctor: pre-push hooks", { concurrency: true }, () => {
  it("reports a pre-push hook that repeats a check, and what only the hook covers", async () => {
    const first = project({})
    writeFileSync(path.join(first.dir, ".dev-rover", "repo.jsonc"), JSON.stringify({ vcs: { main_branch: "main" }, checks: [{ id: "test", run: "npm test" }] }))
    writeFileSync(path.join(first.dir, ".git", "hooks", "pre-push"), "#!/bin/sh\nnpm run test\ngitleaks protect\n")
    const p = openProject(first.dir, { userConfigPath: path.join(first.dir, "no-user-config.jsonc") })

    const report = await doctor({ project: p, models: [], skills: [], tools: async () => [] })

    assert.ok(report.lines.some((line) => /^⚠ repository +pre-push hook \.git\/hooks\/pre-push repeats test: they run twice before every push/.test(line)), report.lines.join("\n"))
    assert.match(renderDoctorReport(report), /repeats `npm run test` \(check test\)[\s\S]+never bypasses[\s\S]+`gitleaks protect`/)
  })
})

/** A project whose root origin is the given remote, with the given forge settings. */
function forgeProject(adapter: string, origin: string, options: Record<string, unknown> = {}) {
  const p = project({}, { forge: { adapter, options } })
  const config = path.join(p.dir, ".git", "config")
  writeFileSync(config, readFileSync(config, "utf8").replace(/^(\turl = ).*$/gm, `$1${origin}`))
  return openProject(p.dir, { userConfigPath: path.join(p.dir, "no-user-config.jsonc") })
}

describe("doctor: gitlab forge", { concurrency: true }, () => {
  const tools = [
    "get_merge_request", "full_patch", "save_merge_request_review", "save_note", "accept_merge_request",
    "save_merge_request", "get_user",
  ]

  it("reports the server, the GitLab.com origin and the actions its map declares", async () => {
    const report = await doctor({
      project: forgeProject("gitlab", "git@gitlab.com:acme/app.git"), models: [], skills: [], tools: async () => tools,
    })

    const line = report.lines.find((row) => row.startsWith("✓ forge "))!
    assert.match(line, /gitlab → mcp/)
    assert.match(line, /MCP server gitlab/)
    assert.match(line, /GitLab.com acme\/app/)
    assert.match(line, /actions approve, request-changes, comment, merge, close/)
    assert.match(line, /7 tools found/)
    assert.deepEqual(report.findings.filter((finding) => finding.area === "forge"), [])
  })

  it("reads a nested group from the origin", async () => {
    const report = await doctor({
      project: forgeProject("gitlab", "https://gitlab.com/group/sub/app.git"), models: [], skills: [], tools: async () => tools,
    })

    assert.match(report.lines.find((row) => row.startsWith("✓ forge "))!, /GitLab\.com group\/sub\/app/)
  })

  it("names the capability an unmapped operation leaves out of the menu", async () => {
    const report = await doctor({
      project: forgeProject("gitlab", "git@gitlab.com:acme/app.git", { operations: { merge: false } }),
      models: [], skills: [], tools: async () => tools,
    })

    const line = report.lines.find((row) => row.startsWith("✓ forge "))!
    assert.match(line, /actions approve, request-changes, comment, close/)
    assert.match(line, /not offered: merge \(options\.operations\.merge is not mapped\)/)
  })

  it("names the toolsets to enable and the capabilities a missing tool leaves without", async () => {
    const report = await doctor({
      project: forgeProject("gitlab", "git@gitlab.com:acme/app.git"), models: [], skills: [],
      tools: async () => tools.filter((tool) => tool !== "save_note" && tool !== "get_user"),
    })

    const line = report.lines.find((row) => row.startsWith("✗ forge "))!
    assert.match(line, /lacks: request-changes & comment \(save_note\), get_user/)
    const action = report.findings.find((finding) => finding.area === "forge")!.action
    assert.match(action, /`merge_requests` and `core` toolsets/)
    assert.match(action, /GITLAB_TOOLSETS=merge_requests,core/)
  })

  it("reports an unavailable GitLab server as the server to connect", async () => {
    const report = await doctor({
      project: forgeProject("gitlab", "git@gitlab.com:acme/app.git"), models: [], skills: [], tools: async () => [],
    })

    assert.match(report.lines.find((row) => row.startsWith("✗ forge "))!, /MCP server "gitlab" offers no tools/)
    assert.match(report.findings.find((finding) => finding.area === "forge")!.action, /`\/mcps`.*GitLab server/)
  })

  it("refuses a self-managed origin, naming the GitLab.com limit", async () => {
    const report = await doctor({
      project: forgeProject("gitlab", "git@gitlab.acme.com:billing/billing-service.git"), models: [], skills: [], tools: async () => tools,
    })

    const line = report.lines.find((row) => row.startsWith("✗ forge "))!
    assert.match(line, /supports only GitLab\.com \(gitlab\.com\): gitlab\.acme\.com is a self-managed origin/)
    assert.match(report.findings.find((finding) => finding.area === "forge")!.action, /Point `origin` at a GitLab\.com repository \(gitlab\.com\)/)
  })

  it("names a missing read operation before a run reaches it", async () => {
    const report = await doctor({
      project: forgeProject("gitlab", "git@gitlab.com:acme/app.git", { operations: { pull: false } }),
      models: [], skills: [], tools: async () => tools,
    })

    assert.match(report.lines.find((row) => row.startsWith("✗ forge "))!, /options\.operations\.pull is missing/)
  })
})

describe("doctor: bitbucket forge", { concurrency: true }, () => {
  const tools = [
    "get_pull_request", "get_pull_request_commits", "get_pull_request_diffstat", "get_pull_request_diff",
    "get_pull_request_comments", "list_pull_requests", "create_pull_request",
    "approve_pull_request", "unapprove_pull_request", "request_changes_pull_request",
    "remove_request_changes_pull_request", "merge_pull_request", "decline_pull_request",
    "add_pull_request_comment", "add_inline_comment",
  ]

  it("reports the server, the Cloud origin and the actions its map declares", async () => {
    const report = await doctor({
      project: forgeProject("bitbucket-community", "git@bitbucket.org:acme/app.git"), models: [], skills: [], tools: async () => tools,
    })

    const line = report.lines.find((row) => row.startsWith("✓ forge "))!
    assert.match(line, /bitbucket-community → mcp/)
    assert.match(line, /MCP server bitbucket/)
    assert.match(line, /Bitbucket Cloud acme\/app/)
    assert.match(line, /actions approve, request-changes, comment, merge, close/)
    assert.match(line, /15 tools found/)
    assert.deepEqual(report.findings.filter((finding) => finding.area === "forge"), [])
  })

  it("reports the Cloud origin of a repository migrated to ssh.bitbucket.org", async () => {
    const report = await doctor({
      project: forgeProject("bitbucket-community", "git@ssh.bitbucket.org:acme/widget-service.git"), models: [], skills: [], tools: async () => tools,
    })

    const line = report.lines.find((row) => row.startsWith("✓ forge "))!
    assert.match(line, /Bitbucket Cloud acme\/widget-service/)
    assert.deepEqual(report.findings.filter((finding) => finding.area === "forge"), [])
  })

  it("names the capability an unmapped operation leaves out of the menu", async () => {
    const p = forgeProject("bitbucket-community", "git@bitbucket.org:acme/app.git")
    const preset = path.join(p.dir, ".dev-rover", "adapters", "bitbucket-no-merge")
    mkdirSync(preset, { recursive: true })
    writeFileSync(path.join(preset, "preset.jsonc"), JSON.stringify({
      port: "forge", extends: "mcp",
      options: {
        server: "bitbucket",
        operations: {
          pull: { tool: "get_pull_request" }, commits: { tool: "get_pull_request_commits" },
          diffstat: { tool: "get_pull_request_diffstat" }, diff: { tool: "get_pull_request_diff" },
          comments: { tool: "get_pull_request_comments" },
          approve: { tool: "approve_pull_request" }, "request-changes": { tool: "request_changes_pull_request" },
          comment: { tool: "add_pull_request_comment" }, decline: { tool: "decline_pull_request" },
        },
      },
    }))
    writeFileSync(path.join(p.dir, ".dev-rover", "config.jsonc"), JSON.stringify({
      tracker: { adapter: "local-md" }, forge: { adapter: "bitbucket-no-merge", options: {} },
    }))
    const configured = openProject(p.dir, { userConfigPath: path.join(p.dir, "no-user-config.jsonc") })

    const report = await doctor({ project: configured, models: [], skills: [], tools: async () => tools })

    const line = report.lines.find((row) => row.startsWith("✓ forge "))!
    assert.match(line, /actions approve, request-changes, comment, close/)
    assert.match(line, /not offered: merge \(options\.operations\.merge is not mapped\)/)
  })

  it("treats a value that is not an operation object as an unmapped capability, not one the server provides", async () => {
    const report = await doctor({
      project: forgeProject("bitbucket-community", "git@bitbucket.org:acme/app.git", { operations: { merge: false } }),
      models: [], skills: [], tools: async () => tools,
    })

    const line = report.lines.find((row) => row.startsWith("✓ forge "))!
    assert.match(line, /actions approve, request-changes, comment, close/)
    assert.match(line, /not offered: merge \(options\.operations\.merge is not mapped\)/)
  })

  it("names the capability whose tool the configured server does not provide", async () => {
    const report = await doctor({
      project: forgeProject("bitbucket-community", "git@bitbucket.org:acme/app.git"), models: [], skills: [],
      tools: async () => tools.filter((tool) => tool !== "merge_pull_request"),
    })

    const line = report.lines.find((row) => row.startsWith("✗ forge "))!
    assert.match(line, /lacks: merge \(merge_pull_request\)/)
    assert.match(renderDoctorReport(report), /Enable the tools listed above[\s\S]+so that capability is not offered/)
  })

  it("refuses a Server or Data Center origin, naming the Cloud-only limit", async () => {
    const report = await doctor({
      project: forgeProject("bitbucket-community", "git@bitbucket.acme.com:billing/billing-service.git"), models: [], skills: [], tools: async () => tools,
    })

    const line = report.lines.find((row) => row.startsWith("✗ forge "))!
    assert.match(line, /supports only Bitbucket Cloud \(bitbucket\.org or ssh\.bitbucket\.org\): bitbucket\.acme\.com is a Server or Data Center origin/)
  })
})

describe("doctor: Atlassian's official Bitbucket server", { concurrency: true }, () => {
  const site = "11111111-2222-3333-4444-555555555555"
  const tools = ["executeRead", "executeWrite", "executeDestructive", "discover"]

  it("names the site, the meta-operations and the two capabilities the server does not offer", async () => {
    const report = await doctor({
      project: forgeProject("atlassian-bitbucket", "git@bitbucket.org:acme/app.git", { cloudId: site }),
      models: [], skills: [], tools: async () => tools,
    })

    const line = report.lines.find((row) => row.startsWith("✓ forge "))!
    assert.match(line, /atlassian-bitbucket → mcp/)
    assert.match(line, /MCP server atlassian-jira/)
    assert.match(line, new RegExp(`site ${site}`))
    assert.match(line, /meta-tools executeRead, executeWrite, executeDestructive/)
    assert.match(line, /actions approve, request-changes, comment, merge, close/)
    assert.match(line, /unapprove \(not offered by the server\)/)
    assert.match(line, /remove-request-changes \(not offered by the server\)/)
    assert.deepEqual(report.findings.filter((finding) => finding.area === "forge"), [])
  })

  it("needs cloudId when the forge is created, and names it in the error", async () => {
    const report = await doctor({
      project: forgeProject("atlassian-bitbucket", "git@bitbucket.org:acme/app.git"),
      models: [], skills: [], tools: async () => tools,
    })

    assert.match(report.lines.find((row) => row.startsWith("✗ forge "))!, /needs options\.cloudId/)
  })
})
