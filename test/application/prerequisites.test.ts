import assert from "node:assert/strict"
import { mkdirSync, writeFileSync } from "node:fs"
import path from "node:path"
import { describe, it } from "node:test"
import { evaluatePrerequisites, type PrerequisiteStatus, type ServerProbe } from "../../src/application/prerequisites.ts"
import { openPrerequisiteProject } from "../../src/application/environment-project.ts"
import { makeProject, discoveryConfig } from "../support/discovery.ts"
import { tempDir } from "../support/temp.ts"

const trackerOps = {
  fetch: { tool: "get_issue" }, transition: { tool: "move_issue" }, comment: { tool: "comment_issue" }, comments: { tool: "list_comments" },
}

function byId<T extends { id: string }>(items: T[], id: string): T {
  const item = items.find((candidate) => candidate.id === id)
  assert.ok(item, `item ${id} is present in ${items.map((candidate) => candidate.id).join(", ")}`)
  return item
}

describe("shared prerequisite evaluator", () => {
  it("covers adapter resolution and required-versus-offered MCP tools for tracker, CI, forge and release", async () => {
    const { project } = makeProject()
    const items = await evaluatePrerequisites(project, {
      models: ["fake/fast", "fake/alternate"],
      skills: [],
      toolsFor: (server) => {
        if (server === "tracker-mcp") return { status: "ok", tools: ["get_issue", "move_issue", "comment_issue"] }
        if (server === "ci-mcp") return { status: "ok", tools: ["list_runs"] }
        if (server === "forge-mcp") return { status: "ok", tools: ["get_pull", "get_commits", "get_diff"] }
        if (server === "release-mcp") return { status: "ok", tools: [] }
        return { status: "ok", tools: [] }
      },
    })

    const tracker = byId(items, "tracker.adapter")
    assert.equal(tracker.port, "tracker")
    assert.equal(tracker.status, "error")
    assert.equal(tracker.server, "tracker-mcp")
    assert.deepEqual(tracker.requiredTools, ["get_issue", "move_issue", "comment_issue", "list_comments"])
    assert.deepEqual(tracker.missingTools, ["list_comments"])
    assert.match(tracker.action ?? "", /missing tools/)
    assert.deepEqual(tracker.adapterChain, ["mcp"])

    const ci = byId(items, "ci.adapter")
    assert.equal(ci.status, "ok")
    assert.deepEqual(ci.server, "ci-mcp")

    const forge = byId(items, "forge.adapter")
    assert.equal(forge.status, "error")
    assert.deepEqual(forge.missingTools, ["get_comments"])
    assert.match(forge.action ?? "", /missing tools/)

    const release = byId(items, "release.adapter")
    assert.equal(release.port, "release")
    assert.equal(release.status, "error")
    assert.deepEqual(release.offeredTools, [])
    assert.match(release.message, /offers no tools/)
    assert.match(release.action ?? "", /\/mcps/)
  })

  it("reports resolver errors as structured prerequisite items instead of throwing", async () => {
    const { dir, root } = makeProject({ config: discoveryConfig({ tracker: { adapter: "does-not-exist" } }) })
    const project = openPrerequisiteProject(dir, { env: { DEV_ROVER_DISCOVERY_SECRET: "x" }, userConfigPath: path.join(root, "none.jsonc") })
    const items = await evaluatePrerequisites(project, { models: [], skills: [], toolsFor: () => ({ status: "ok", tools: [] }) })
    const tracker = byId(items, "tracker.adapter")
    assert.equal(tracker.status, "error")
    assert.match(tracker.message, /tracker adapter "does-not-exist" not found/)

    const badCi = makeProject({ config: discoveryConfig({ ci: { adapter: "missing-ci" } }) })
    const ciItems = await evaluatePrerequisites(badCi.project, { models: [], skills: [], toolsFor: () => ({ status: "ok", tools: [] }) })
    assert.equal(byId(ciItems, "ci.adapter").status, "error")
    assert.match(byId(ciItems, "ci.adapter").action ?? "", /ci isn't configured correctly/)

    const badRelease = makeProject({ config: discoveryConfig({ release: { adapter: "missing-release" } }) })
    const releaseItems = await evaluatePrerequisites(badRelease.project, { models: [], skills: [], toolsFor: () => ({ status: "ok", tools: [] }) })
    assert.equal(byId(releaseItems, "release.adapter").status, "error")
    assert.match(byId(releaseItems, "release.adapter").action ?? "", /Release settings need attention/)
  })

  it("covers GitHub Issues and GitHub Actions hints, read-only note and missing server", async () => {
    const github = makeProject({
      config: discoveryConfig({
        tracker: { adapter: "github-issues", options: { server: "github-tracker", owner: "acme", repo: "app" } },
        ci: { adapter: "github-actions", options: { server: "github-ci", owner: "acme", repo: "app", pipelines: ["ci.yml"] } },
      }),
    })
    const items = await evaluatePrerequisites(github.project, {
      models: [],
      skills: [],
      toolsFor: (server) => server === "github-tracker"
        ? { status: "ok", tools: ["issue_read", "issue_dependency_read"] }
        : { status: "ok", tools: ["issue_read"] },
    })
    const tracker = byId(items, "tracker.adapter")
    assert.equal(tracker.server, "github-tracker")
    assert.deepEqual(tracker.missingTools, ["issue_write", "add_issue_comment", "issue_dependency_write"])
    assert.match(tracker.action ?? "", /read-only/)
    assert.doesNotMatch(tracker.action ?? "", /X-MCP-Features/)

    const ci = byId(items, "ci.adapter")
    assert.equal(ci.server, "github-ci")
    assert.match(ci.action ?? "", /X-MCP-Toolsets/)
    assert.match(ci.action ?? "", /mcp\.servers\.github-ci\.headers/)
    assert.match(ci.action ?? "", /opencode\.json\(c\)/)

    const none = await evaluatePrerequisites(github.project, { models: [], skills: [], toolsFor: () => ({ status: "ok", tools: [] }) })
    const noTools = byId(none, "tracker.adapter")
    assert.match(noTools.action ?? "", /X-MCP-Features/)
    assert.match(noTools.action ?? "", /\/reload/)
  })

  it("covers GitLab and Bitbucket forge hints and origin checks", async () => {
    const gitlab = makeProject({
      origin: "git@gitlab.com:acme/app.git",
      config: discoveryConfig({ forge: { adapter: "gitlab", options: {} } }),
    })
    const tools = [
      "get_merge_request", "full_patch", "save_merge_request_review", "accept_merge_request", "save_merge_request",
    ]
    const items = await evaluatePrerequisites(gitlab.project, {
      models: [], skills: [], toolsFor: () => ({ status: "ok", tools }),
    })
    const forge = byId(items, "forge.adapter")
    assert.equal(forge.status, "error")
    assert.match(forge.message, /lacks: request-changes & comment \(save_note\), get_user/)
    assert.match(forge.action ?? "", /merge_requests` and `core` toolsets/)
    assert.match(forge.action ?? "", /GITLAB_TOOLSETS=merge_requests,core/)

    const bitbucket = makeProject({
      config: discoveryConfig({ forge: { adapter: "bitbucket-community", options: {} } }),
    })
    const bbItems = await evaluatePrerequisites(bitbucket.project, {
      models: [], skills: [], toolsFor: () => ({ status: "ok", tools: ["get_pull_request"] }),
    })
    const bbForge = byId(bbItems, "forge.adapter")
    assert.equal(bbForge.status, "error")
    assert.match(bbForge.message, /lacks: get_pull_request_commits/)
    assert.match(bbForge.action ?? "", /missing tools/)

    const wrongOrigin = makeProject({
      origin: "git@gitlab.acme.com:billing/app.git",
      config: discoveryConfig({ forge: { adapter: "gitlab", options: {} } }),
    })
    const refused = await evaluatePrerequisites(wrongOrigin.project, {
      models: [], skills: [], toolsFor: () => ({ status: "ok", tools: [] }),
    })
    const originItem = byId(refused, "forge.adapter")
    assert.equal(originItem.status, "error")
    assert.match(originItem.message, /supports only GitLab\.com/)
    assert.match(originItem.action ?? "", /The forge cannot serve this repository/)
  })

  it("covers required and release skills, drive-mode and router models, and substitution warnings", async () => {
    const { dir, root } = makeProject({
      config: discoveryConfig({
        release: { adapter: "skill", options: { skill: "fixture-release" } },
        drive_mode: { default: "cruise", eco: "fake/fast", cruise: "fake/missing" },
        router: { model: "fake/absent" },
      }),
      env: { DEV_ROVER_DISCOVERY_SECRET: undefined },
    })
    const project = openPrerequisiteProject(dir, { env: { ...process.env, DEV_ROVER_DISCOVERY_SECRET: undefined }, userConfigPath: path.join(root, "none.jsonc") })
    const items = await evaluatePrerequisites(project, {
      models: ["fake/fast"],
      skills: ["test-driven-development"],
      toolsFor: () => ({ status: "ok", tools: ["get_issue", "move_issue", "comment_issue", "list_comments", "list_runs", "get_pull", "get_commits", "get_diff", "get_comments"] }),
    })
    const required = byId(items, "skills.required")
    assert.equal(required.port, "skills")
    assert.equal(required.status, "warning")
    assert.match(required.message, /missing skills: /)
    assert.match(required.action ?? "", /npx skills add addyosmani\/agent-skills/)

    const releaseSkill = byId(items, "skills.release")
    assert.equal(releaseSkill.port, "skills")
    assert.equal(releaseSkill.doctorArea, "release")
    assert.equal(releaseSkill.status, "error")
    assert.match(releaseSkill.message, /fixture-release/)
    assert.match(releaseSkill.action ?? "", /isn't installed/)

    const models = byId(items, "models.drive-mode")
    assert.equal(models.status, "error")
    assert.deepEqual(models.missingModels, ["cruise fake/missing"])
    assert.match(models.action ?? "", /AI Models/)

    const router = byId(items, "models.router")
    assert.equal(router.status, "error")
    assert.match(router.message, /fake\/absent/)
    assert.match(router.action ?? "", /Router model/)

    const warning = byId(items, "config.warning.1")
    assert.equal(warning.port, "config")
    assert.equal(warning.status, "warning")
    assert.match(warning.message, /environment variable DEV_ROVER_DISCOVERY_SECRET is not set/)
    assert.match(warning.action ?? "", /missing environment variable/)

    const manual = makeProject({ config: discoveryConfig({ drive_mode: { default: "manual", eco: "fake/fast" } }) })
    const manualItems = await evaluatePrerequisites(manual.project, { models: ["fake/fast"], skills: [], toolsFor: () => ({ status: "ok", tools: [] }) })
    assert.equal(byId(manualItems, "models.drive-mode").status, "ok")
    assert.match(byId(manualItems, "models.drive-mode").message, /manual/)
    assert.match(byId(manualItems, "models.router").message, /router off|off:/)

    const oneLayer = makeProject({ config: discoveryConfig({ drive_mode: { default: "eco", eco: "fake/fast" } }) })
    const oneLayerItems = await evaluatePrerequisites(oneLayer.project, { models: ["fake/fast"], skills: [], toolsFor: () => ({ status: "ok", tools: [] }) })
    assert.equal(byId(oneLayerItems, "models.router").status, "ok")
    assert.match(byId(oneLayerItems, "models.router").message, /not needed/)
    assert.equal(byId(oneLayerItems, "models.drive-mode").status, "ok")
  })

  it("reports a missing {file:...} substitution as a config warning prerequisite with guidance", async () => {
    const base = discoveryConfig()
    const trackerOptions = (base.tracker as { options: Record<string, unknown> }).options
    const { project } = makeProject({
      config: {
        ...base,
        tracker: { adapter: "mcp", options: { ...trackerOptions, note: "{file:./missing-tracker-token.txt}" } },
      },
    })
    const items = await evaluatePrerequisites(project, {
      models: ["fake/fast", "fake/alternate"],
      skills: ["test-driven-development"],
      toolsFor: () => ({ status: "ok", tools: ["get_issue", "move_issue", "comment_issue", "list_comments", "list_runs", "get_pull", "get_commits", "get_diff", "get_comments", "publish_release"] }),
    })
    const warning = byId(items, "config.warning.1")
    assert.equal(warning.port, "config")
    assert.equal(warning.status, "warning")
    assert.match(warning.message, /file \.\/missing-tracker-token\.txt does not exist/)
    assert.match(warning.action ?? "", /restore the referenced file/)
  })

  it("presents every non-connected MCP server status for tracker, CI, forge and release", async () => {
    const { project } = makeProject()
    const cases: Array<{
      probe: Exclude<ServerProbe, { status: "connected" }>
      status: PrerequisiteStatus
      message: (server: string) => string
      action: (server: string) => string
    }> = [
      {
        probe: { status: "failed", error: "connection refused" },
        status: "error",
        message: (server) => `MCP server "${server}" failed: connection refused`,
        action: (server) => `**MCP server \`${server}\` failed.** Check the server in OpenCode (\`/mcps\`) and refresh discovery.`,
      },
      {
        probe: { status: "disabled" },
        status: "error",
        message: (server) => `MCP server "${server}" is disabled`,
        action: (server) => `**MCP server \`${server}\` is disabled.** Enable it in OpenCode and refresh discovery.`,
      },
      {
        probe: { status: "pending" },
        status: "warning",
        message: (server) => `MCP server "${server}" is still starting`,
        action: (server) => `**MCP server \`${server}\` is still starting.** Wait for it to connect in OpenCode, then refresh discovery.`,
      },
      {
        probe: { status: "unknown" },
        status: "unknown",
        message: (server) => `MCP server "${server}" status could not be inspected.`,
        action: (server) => `**MCP server \`${server}\` status is unavailable.** Check it in OpenCode (\`/mcps\`), then refresh discovery.`,
      },
      {
        probe: { status: "auth_required", error: "401 Unauthorized" },
        status: "error",
        message: (server) => `MCP server "${server}" requires sign-in: 401 Unauthorized`,
        action: (server) => `**MCP server \`${server}\` needs sign-in.** Open \`/mcps\` in OpenCode and sign in for this server, or check its name in \`/dev-rover setup\`.`,
      },
    ]
    const ports = [
      { id: "tracker.adapter", port: "tracker", server: "tracker-mcp" },
      { id: "ci.adapter", port: "ci", server: "ci-mcp" },
      { id: "forge.adapter", port: "forge", server: "forge-mcp" },
      { id: "release.adapter", port: "release", server: "release-mcp" },
    ] as const
    for (const entry of cases) {
      const items = await evaluatePrerequisites(project, {
        models: [],
        skills: [],
        serverFor: () => entry.probe,
      })
      for (const expected of ports) {
        const found = byId(items, expected.id)
        assert.equal(found.port, expected.port)
        assert.equal(found.server, expected.server)
        assert.equal(found.status, entry.status, `${expected.port} status for ${entry.probe.status}`)
        assert.equal(found.message, entry.message(expected.server), `${expected.port} message for ${entry.probe.status}`)
        assert.equal(found.action, entry.action(expected.server), `${expected.port} action for ${entry.probe.status}`)
      }
    }
  })

  it("covers missing default drive mode model and unavailable host capabilities as unknown items", async () => {
    const missingDefault = makeProject({ config: discoveryConfig({ drive_mode: { default: "eco" } }) })
    const missingItems = await evaluatePrerequisites(missingDefault.project, { models: [], skills: [], toolsFor: () => ({ status: "ok", tools: [] }) })
    const drive = byId(missingItems, "models.drive-mode")
    assert.equal(drive.status, "error")
    assert.match(drive.message, /default drive mode "eco" has no model/)

    const unavailable = makeProject()
    const unknownItems = await evaluatePrerequisites(unavailable.project, {
      modelsProbe: { status: "unavailable" },
      skillsProbe: { status: "failed", detail: "host failed token=abc123" },
      toolsFor: () => ({ status: "unavailable" }),
      serverFor: () => ({ status: "auth_required", error: "401 Unauthorized" }),
    })
    assert.equal(byId(unknownItems, "models.drive-mode").status, "unknown")
    assert.equal(byId(unknownItems, "skills.required").status, "unknown")
    const tracker = byId(unknownItems, "tracker.adapter")
    assert.equal(tracker.status, "error")
    assert.match(tracker.message, /requires sign-in/)
    assert.match(tracker.action ?? "", /\/mcps/)
  })

  it("checks every repository's CI, forge and release adapters with repository scopes", async () => {
    const root = tempDir("dev-rover-prerequisites-hub-")
    const hub = path.join(root, "hub")
    mkdirSync(path.join(hub, ".dev-rover"), { recursive: true })
    writeFileSync(path.join(hub, ".dev-rover", "config.jsonc"), JSON.stringify(discoveryConfig({
      repos: { discovery: { roots: ["repos"] } },
      tracker: { adapter: "local-md" },
      ci: { adapter: "mcp", options: { server: "ci-root", operations: { find: { tool: "find" } } } },
      forge: { adapter: "none" },
      release: { adapter: "none" },
    })))
    for (const name of ["alpha", "beta"]) {
      const repo = path.join(hub, "repos", name)
      mkdirSync(path.join(repo, ".git"), { recursive: true })
      writeFileSync(path.join(repo, ".git", "config"), `[remote "origin"]\n\turl = git@bitbucket.org:acme/${name}.git\n`)
      mkdirSync(path.join(repo, ".dev-rover"), { recursive: true })
      writeFileSync(path.join(repo, ".dev-rover", "repo.jsonc"), JSON.stringify({
        ci: { options: { server: `ci-${name}` } },
        release: { adapter: "skill", options: { skill: `release-${name}` } },
      }))
    }
    const project = openPrerequisiteProject(hub, { env: { ...process.env, DEV_ROVER_DISCOVERY_SECRET: "x" }, userConfigPath: path.join(root, "none.jsonc") })
    const items = await evaluatePrerequisites(project, {
      models: [],
      skills: [],
      toolsFor: (server) => ({ status: "ok", tools: server.startsWith("ci-") ? ["find"] : [] }),
    })
    const alphaCi = byId(items, "ci.adapter.alpha")
    assert.equal(alphaCi.port, "ci")
    assert.equal(alphaCi.scope, "alpha")
    assert.equal(byId(items, "ci.adapter.beta").scope, "beta")
    const alphaSkill = byId(items, "skills.release.alpha")
    assert.equal(alphaSkill.port, "skills")
    assert.equal(alphaSkill.scope, "alpha")
    assert.match(alphaSkill.message, /release-alpha/)
  })
})
