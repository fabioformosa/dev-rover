import assert from "node:assert/strict"
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import path from "node:path"
import { describe, it } from "node:test"
import { parse } from "jsonc-parser"
import { BUILT_IN } from "../../src/adapters/registry.ts"
import { GITHUB_ISSUES_TOOLS } from "../../src/adapters/github-issues.ts"
import { ConfigEditService } from "../../src/application/config-edit-service.ts"
import { buildIntegrationCatalog } from "../../src/application/integrations/catalog.ts"
import { IntegrationService, type IntegrationServiceOptions } from "../../src/application/integrations/connection-test.ts"
import { BUNDLED_PRESET_METADATA, BUILT_IN_METADATA } from "../../src/application/integrations/metadata.ts"
import { IntegrationCatalogSchema, type ConnectionTestRequest, type ConnectionTestResult, type IntegrationPort } from "../../src/ui/contracts/index.ts"
import { tempDir } from "../support/temp.ts"
import { fakeHost, type FakeHostEnvironment } from "../ui/helpers.ts"
import { DISCOVERY_SECRET } from "../support/discovery.ts"

const ROOT = path.resolve(import.meta.dirname, "..", "..")

const BUILT_IN_OPTION_KEYS: Record<string, string[]> = {
  "tracker:local-md": ["dir", "prefix", "initial_status"],
  "tracker:mcp": ["server", "operations"],
  "tracker:command": ["operations"],
  "tracker:script": ["module"],
  "ci:none": [],
  "ci:mcp": ["server", "operations"],
  "ci:command": ["operations"],
  "ci:script": ["module"],
  "forge:none": [],
  "forge:mcp": ["server", "operations"],
  "forge:script": ["module"],
  "release:none": [],
  "release:command": ["publish", "check", "preview"],
  "release:skill": ["skill", "model", "timeout", "check", "preview"],
  "release:mcp": ["server", "operations"],
  "release:script": ["module"],
}

interface Ws {
  readonly root: string
  readonly dir: string
  readonly env: Record<string, string>
  readonly registryPath: string
  readonly userConfigPath: string
  write(relative: string, content: unknown): string
  service(options?: Partial<IntegrationServiceOptions>): IntegrationService
}

function workspace(config: Record<string, unknown>, kind: "single" | "hub" = "single"): Ws {
  const root = tempDir("dev-rover-integrations-")
  const dir = path.join(root, "project")
  const xdg = path.join(root, "xdg")
  mkdirSync(path.join(dir, ".git"), { recursive: true })
  mkdirSync(path.join(dir, ".dev-rover"), { recursive: true })
  if (kind === "single") writeFileSync(path.join(dir, ".dev-rover", "config.jsonc"), JSON.stringify(config, null, 2))
  const registryPath = path.join(xdg, "dev-rover", "projects.json")
  mkdirSync(path.dirname(registryPath), { recursive: true })
  writeFileSync(registryPath, JSON.stringify({
    version: 1,
    activeProjectId: "p_project",
    projects: [{ id: "p_project", name: "project", path: dir, kind }],
  }))
  const env = { XDG_CONFIG_HOME: xdg, CONNECT_SECRET: DISCOVERY_SECRET }
  const userConfigPath = path.join(root, "no-user-config.jsonc")
  const write = (relative: string, content: unknown) => {
    const file = path.join(dir, relative)
    mkdirSync(path.dirname(file), { recursive: true })
    writeFileSync(file, typeof content === "string" ? content : JSON.stringify(content, null, 2))
    return file
  }
  return {
    root, dir, env, registryPath, userConfigPath, write,
    service(options = {}) {
      return new IntegrationService({ registryPath, env, home: root, userConfigPath, ...options })
    },
  }
}

function draft(port: IntegrationPort, edits: ConnectionTestRequest["draft"]["edits"] = [], trackerWorkItemId?: string): ConnectionTestRequest {
  return {
    port,
    draft: { edits },
    ...(trackerWorkItemId ? { trackerWorkItemId } : {}),
  }
}

function environment(overrides: Partial<FakeHostEnvironment> = {}): FakeHostEnvironment {
  return {
    mcpServers: [
      { name: "github", status: "connected" },
      { name: "atlassian-jira", status: "connected" },
      { name: "auth-server", status: "auth_required", error: "401 token=host-secret-token" },
    ],
    mcpTools: {
      github: [...GITHUB_ISSUES_TOOLS, "get_jira"],
      "atlassian-jira": ["getJiraIssue", "searchJiraIssuesUsingJql", "createJiraIssue", "editJiraIssue", "addOrEditJiraIssueComment", "listJiraIssueComments", "executeRead", "executeWrite", "transitionJiraIssue"],
    },
    skills: [{ id: "publish-library", name: "Publish library", description: "Publish a library." }],
    providers: [{ providerID: "fake", name: "Fake", models: [{ id: "fast" }] }],
    ...overrides,
  }
}

async function testOf(service: IntegrationService, request: ConnectionTestRequest, host = fakeHost({ environment: environment() })): Promise<ConnectionTestResult> {
  const outcome = await service.testConnection("p_project", request, host)
  assert.equal(outcome.kind, "result")
  if (outcome.kind !== "result") throw new Error("unreachable")
  return outcome.result
}

const LOCAL_MD = {
  tracker: { adapter: "local-md", options: { dir: "tasks", prefix: "DR" } },
  run: { reviewers: ["code"] },
}

const WORK_ITEM = [
  "---",
  "id: DR-1",
  "title: Fix login",
  "status: ready",
  "---",
  "",
  "## Summary",
  "",
  "Fix the login flow.",
  "",
  "## Acceptance criteria",
  "",
  "- One",
  "- Two",
  "",
].join("\n")

describe("integration catalog", () => {
  it("declares metadata for every built-in adapter and every bundled preset option key", () => {
    for (const port of ["tracker", "forge", "ci", "release"] as const) {
      for (const name of BUILT_IN[port]) {
        const key = `${port}:${name}`
        const metadata = BUILT_IN_METADATA[key]
        assert.ok(metadata, `missing metadata for built-in ${key}`)
        assert.ok(metadata.label.trim().length > 0, `${key} has a label`)
        assert.ok(metadata.description.trim().length > 0, `${key} has a description`)
        const keys = new Set(metadata.fields.map((field) => field.key))
        for (const expected of BUILT_IN_OPTION_KEYS[key] ?? []) {
          assert.ok(keys.has(expected), `${key} lacks metadata for option ${expected}`)
        }
        for (const field of metadata.fields) {
          assert.ok(field.label.trim().length > 0, `${key}.${field.key} has a label`)
          assert.ok(field.help.trim().length > 0, `${key}.${field.key} has help`)
          assert.ok(field.control.length > 0, `${key}.${field.key} has a control`)
          assert.ok(field.type.length > 0, `${key}.${field.key} has a type`)
        }
      }
    }
    for (const dir of ["atlassian-bitbucket", "bitbucket-community", "github", "github-actions", "github-issues", "gitlab", "jenkins", "jira"]) {
      const file = path.join(ROOT, "presets", dir, "preset.jsonc")
      const raw = readFileSync(file, "utf8")
      const parsed = parse(raw) as { port: string; options?: Record<string, unknown> }
      const key = `${parsed.port}:${dir}`
      const metadata = BUNDLED_PRESET_METADATA[key]
      assert.ok(metadata, `missing metadata for bundled preset ${key}`)
      const keys = new Set(metadata.fields.map((field) => field.key))
      for (const option of Object.keys(parsed.options ?? {})) {
        assert.ok(keys.has(option), `${key} lacks metadata for bundled option ${option}`)
      }
    }
  })

  it("discovers custom presets from project, configured locations and npm packages, infers fields and reports unusable locations", () => {
    const root = tempDir("dev-rover-catalog-")
    const dir = path.join(root, "project")
    const writePreset = (presetRoot: string, name: string, content: unknown) => {
      const folder = path.join(presetRoot, name)
      mkdirSync(folder, { recursive: true })
      writeFileSync(path.join(folder, "preset.jsonc"), JSON.stringify(content, null, 2))
    }
    writePreset(path.join(dir, ".dev-rover", "adapters"), "youtrack", {
      port: "tracker",
      extends: "mcp",
      description: "YouTrack via MCP",
      options: {
        server: "youtrack",
        project: null,
        token: "literal-preset-secret",
        poll: 5,
        enabled: true,
        tags: ["a", "b"],
        operations: { fetch: { tool: "get_issue" } },
      },
    })
    writePreset(path.join(dir, "shared-presets"), "acme-ci", {
      port: "ci",
      extends: "command",
      options: { operations: { find: { run: "echo builds" } } },
    })
    const pkgDir = path.join(dir, "node_modules", "acme-presets")
    mkdirSync(pkgDir, { recursive: true })
    writeFileSync(path.join(pkgDir, "package.json"), JSON.stringify({ name: "acme-presets", version: "1.0.0" }))
    writePreset(path.join(pkgDir, "presets"), "npm-release", {
      port: "release",
      extends: "command",
      options: { publish: "npm publish" },
    })
    const broken = path.join(dir, ".dev-rover", "adapters", "broken")
    mkdirSync(broken, { recursive: true })
    writeFileSync(path.join(broken, "preset.jsonc"), "{ not json")

    const catalog = buildIntegrationCatalog(dir, ["./shared-presets", "acme-presets", "./missing-presets", "missing-package"])
    assert.doesNotThrow(() => IntegrationCatalogSchema.parse(catalog))
    assert.deepEqual(catalog.ports.map((port) => port.port), ["tracker", "forge", "ci", "release"])
    for (const port of ["tracker", "forge", "ci", "release"] as const) {
      const names = catalog.ports.find((entry) => entry.port === port)!.adapters.map((adapter) => adapter.name)
      for (const builtIn of BUILT_IN[port]) assert.ok(names.includes(builtIn), `${port} includes built-in ${builtIn}`)
    }
    const tracker = catalog.ports.find((entry) => entry.port === "tracker")!
    assert.ok(tracker.adapters.some((adapter) => adapter.name === "jira" && adapter.source === "bundled" && adapter.fields.some((field) => field.key === "cloudId" && field.required && !field.hasDefault)))
    const youtrack = tracker.adapters.find((adapter) => adapter.name === "youtrack")!
    assert.equal(youtrack.kind, "preset")
    assert.equal(youtrack.base, "mcp")
    assert.equal(youtrack.source, "custom")
    assert.equal(youtrack.sourceLabel, ".dev-rover/adapters/youtrack/preset.jsonc")
    assert.equal(youtrack.description, "YouTrack via MCP")
    assert.deepEqual(youtrack.mcp?.requiredTools, ["get_issue"])
    assert.equal(youtrack.test.kind, "mcp")
    assert.equal(youtrack.test.supportsWorkItemId, false)
    const fields = new Map(youtrack.fields.map((field) => [field.key, field]))
    assert.equal(fields.get("project")?.required, true)
    assert.equal(fields.get("project")?.hasDefault, false)
    assert.equal(fields.get("server")?.defaultValue, "youtrack")
    assert.equal(fields.get("poll")?.control, "number")
    assert.deepEqual(fields.get("poll")?.constraints, { min: 1 })
    assert.equal(fields.get("enabled")?.control, "boolean")
    assert.equal(fields.get("tags")?.control, "list")
    assert.equal(fields.get("operations")?.control, "json")
    assert.equal(fields.get("token")?.credential, true)
    assert.equal(fields.get("token")?.defaultValue, "[redacted]")
    assert.equal(fields.get("operations")?.sensitive, true)
    assert.equal(JSON.stringify(catalog).includes("literal-preset-secret"), false)
    const ci = catalog.ports.find((entry) => entry.port === "ci")!
    assert.ok(ci.adapters.some((adapter) => adapter.name === "acme-ci" && adapter.sourceLabel === "shared-presets/acme-ci/preset.jsonc"))
    const release = catalog.ports.find((entry) => entry.port === "release")!
    const npmRelease = release.adapters.find((adapter) => adapter.name === "npm-release")!
    assert.equal(npmRelease.sourceLabel, "acme-presets/presets/npm-release/preset.jsonc")
    assert.equal(npmRelease.fields.find((field) => field.key === "publish")?.required, false)
    assert.equal(npmRelease.fields.find((field) => field.key === "publish")?.defaultValue, "npm publish")
    assert.equal(npmRelease.test.kind, "none")
    const problems = catalog.problems.map((problem) => `${problem.location}:${problem.message}`).join("\n")
    assert.match(problems, /\.\/missing-presets/)
    assert.match(problems, /missing-package/)
    assert.match(problems, /broken/)
    assert.equal(catalog.problems.some((problem) => problem.message.includes(dir)), false, "problems never expose absolute project paths")
  })

  it("marks conditional fields and preset defaults in the server catalog", () => {
    const project = tempDir("dev-rover-catalog-flags-")
    const catalog = buildIntegrationCatalog(project, [])
    const jenkins = catalog.ports.find((entry) => entry.port === "ci")!.adapters.find((adapter) => adapter.name === "jenkins")!
    const search = jenkins.fields.find((field) => field.key === "search_if_no_match")!
    assert.equal(search.conditional?.key, "pipelines")
    assert.equal(search.conditional?.operator, "present")
    const issues = catalog.ports.find((entry) => entry.port === "tracker")!.adapters.find((adapter) => adapter.name === "github-issues")!
    assert.ok(issues.fields.some((field) => field.key === "milestones" && field.conditional?.key === "capture"))
    assert.equal(issues.mcp?.requiredTools.length, GITHUB_ISSUES_TOOLS.length)
    assert.equal(issues.test.supportsWorkItemId, true)
    const jira = catalog.ports.find((entry) => entry.port === "tracker")!.adapters.find((adapter) => adapter.name === "jira")!
    assert.equal(jira.fields.find((field) => field.key === "server")?.defaultValue, "atlassian-jira")
    assert.equal(jira.fields.find((field) => field.key === "description_format")?.control, "select")
  })

  it("serves the project-scoped catalog from the service and refuses unknown projects", async () => {
    const ws = workspace({ ...LOCAL_MD, adapters: ["./missing-presets"] })
    const outcome = await ws.service().catalog("p_project")
    assert.equal(outcome.kind, "catalog")
    if (outcome.kind !== "catalog") return
    assert.ok(outcome.catalog.problems.some((problem) => problem.location === "./missing-presets"))
    assert.equal((await ws.service().catalog("p_missing")).kind, "unknown-project")
  })
})

describe("integration candidate validation", () => {
  it("reports missing required preset options against their fields and blocks saving invalid adapters", async () => {
    const ws = workspace(LOCAL_MD)
    const service = new ConfigEditService({ registryPath: ws.registryPath, env: ws.env, home: ws.root, userConfigPath: ws.userConfigPath })
    const edits = [{ kind: "set" as const, layer: "project" as const, path: "tracker.adapter", value: "jira" }]
    const preview = await service.preview("p_project", undefined, { edits })
    assert.equal(preview.kind, "response")
    if (preview.kind !== "response") return
    assert.equal(preview.response.valid, false)
    assert.ok(preview.response.issues.some((issue) => issue.path === "tracker.options.cloudId"))
    assert.ok(preview.response.issues.some((issue) => issue.path === "tracker.options.project"))
    const before = readFileSync(path.join(ws.dir, ".dev-rover", "config.jsonc"), "utf8")
    const save = await service.save("p_project", undefined, { edits, expectedRevisions: preview.response.revisions })
    assert.equal(save.kind, "invalid")
    assert.equal(readFileSync(path.join(ws.dir, ".dev-rover", "config.jsonc"), "utf8"), before)

    const switched = await service.preview("p_project", undefined, {
      edits: [
        { kind: "remove", layer: "project", path: "tracker.options" },
        { kind: "set", layer: "project", path: "tracker.adapter", value: "jira" },
        { kind: "set", layer: "project", path: "tracker.options.cloudId", value: "acme.atlassian.net" },
        { kind: "set", layer: "project", path: "tracker.options.project", value: "APP" },
      ],
    })
    assert.equal(switched.kind, "response")
    if (switched.kind !== "response") return
    assert.equal(switched.response.valid, true)
    assert.deepEqual(switched.response.affectedFiles.map((file) => file.source), [".dev-rover/config.jsonc"])
  })
})

describe("safe connection tests", () => {
  it("reads one local work item without changing it, and asks for an ID otherwise", async () => {
    const ws = workspace(LOCAL_MD)
    const file = ws.write("tasks/DR-1-fix-login.md", WORK_ITEM)
    const before = readFileSync(file, "utf8")
    const service = ws.service()
    const success = await testOf(service, draft("tracker", [], "DR-1"))
    assert.equal(success.status, "success")
    assert.match(success.message, /DR-1 · Fix login/)
    assert.ok(success.details?.some((line) => /Acceptance criteria found: 2/.test(line)))
    assert.equal(readFileSync(file, "utf8"), before)

    const missingId = await testOf(service, draft("tracker"))
    assert.equal(missingId.status, "unsupported-live-test")
    assert.match(missingId.guidance ?? "", /work-item ID/i)
    const unknown = await testOf(service, draft("tracker", [], "DR-404"))
    assert.equal(unknown.status, "invalid-config")
    assert.match(unknown.message, /Could not read work item "DR-404"/)
    assert.equal(unknown.message.includes(ws.dir), false)
  })

  it("checks MCP server status and required tools through discovery, and fetches GitHub Issues with injected tools", async () => {
    const ws = workspace({
      tracker: { adapter: "jira", options: { cloudId: "acme.atlassian.net", project: "APP", server: "atlassian-jira" } },
    })
    const missing = await testOf(ws.service(), draft("tracker"), fakeHost({ environment: environment({ mcpServers: [] }) }))
    assert.equal(missing.status, "missing-mcp")
    assert.match(missing.guidance ?? "", /atlassian-jira/)
    const auth = await testOf(ws.service(), draft("tracker"), fakeHost({ environment: environment({ mcpServers: [{ name: "atlassian-jira", status: "auth_required" }] }) }))
    assert.equal(auth.status, "auth")
    const missingTools = await testOf(ws.service(), draft("tracker"), fakeHost({ environment: environment({ mcpTools: { "atlassian-jira": ["getJiraIssue"] } }) }))
    assert.equal(missingTools.status, "missing-tools")

    const issues = workspace({
      tracker: { adapter: "github-issues", options: { owner: "acme", repo: "app", server: "github" } },
    })
    issues.write("tasks/keep.md", "keep")
    const calls: Array<{ server: string; tool: string; args: unknown }> = []
    const toolCaller = {
      tools: async () => [...GITHUB_ISSUES_TOOLS],
      call: async (server: string, tool: string, args: unknown) => {
        calls.push({ server, tool, args })
        if (tool === "issue_read") {
          const record = args as { method?: string }
          if (record.method === "get") return { issue: { number: 42, title: "Fix login", body: "## Summary\n\nX.\n\n## Acceptance criteria\n\n- One", state: "open", labels: [], html_url: "https://github.com/acme/app/issues/42" } }
          return { parent: null }
        }
        return { issues: [] }
      },
    }
    const fetched = await testOf(issues.service({ toolCaller }), draft("tracker", [], "42"))
    assert.equal(fetched.status, "success")
    assert.match(fetched.message, /42 · Fix login/)
    assert.ok(calls.some((call) => call.server === "github" && call.tool === "issue_read"))
    assert.equal(existsSync(path.join(issues.dir, "tasks", "keep.md")), true)
  })

  it("never fetches a tracker with operations overrides even when bundled", async () => {
    const ws = workspace({
      tracker: {
        adapter: "jira",
        options: {
          cloudId: "acme.atlassian.net",
          project: "APP",
          server: "atlassian-jira",
          operations: { fetch: { tool: "getJiraIssue" }, transition: { tool: "transitionJiraIssue" }, comment: { tool: "addOrEditJiraIssueComment" }, comments: { tool: "listJiraIssueComments" } },
        },
      },
    })
    const result = await testOf(ws.service(), draft("tracker", [], "APP-1"))
    assert.equal(result.status, "success")
    assert.match(result.message, /connected and offers all/)
    assert.equal(result.message.includes("Read APP-1"), false)
  })

  it("preserves untouched credential references through preview and save of another option", async () => {
    const ws = workspace({
      tracker: { adapter: "local-md", options: { dir: "tasks", token: "{env:CONNECT_SECRET}" } },
    })
    const service = new ConfigEditService({ registryPath: ws.registryPath, env: ws.env, home: ws.root, userConfigPath: ws.userConfigPath })
    const edits = [{ kind: "set" as const, layer: "project" as const, path: "tracker.options.dir", value: "docs" }]
    const preview = await service.preview("p_project", undefined, { edits })
    assert.equal(preview.kind, "response")
    if (preview.kind !== "response") return
    assert.equal(preview.response.valid, true)
    assert.equal(JSON.stringify(preview.response).includes(DISCOVERY_SECRET), false)
    const saved = await service.save("p_project", undefined, { edits, expectedRevisions: preview.response.revisions })
    assert.equal(saved.kind, "response")
    const text = readFileSync(path.join(ws.dir, ".dev-rover", "config.jsonc"), "utf8")
    assert.match(text, /"token": "\{env:CONNECT_SECRET\}"/)
    assert.match(text, /"dir": "docs"/)
    assert.equal(text.includes(DISCOVERY_SECRET), false)
  })

  it("never fetches custom tracker implementations and maps missing preset fields to invalid config", async () => {
    const ws = workspace({
      tracker: {
        adapter: "command",
        options: {
          operations: {
            fetch: { run: `node -e "require('fs').writeFileSync('executed.txt','x')"` },
            transition: { run: "echo transition" },
            comment: { run: "echo comment" },
            comments: { run: "echo comments" },
          },
        },
      },
    })
    const result = await testOf(ws.service(), draft("tracker", [], "1"))
    assert.equal(result.status, "unsupported-live-test")
    assert.equal(existsSync(path.join(ws.dir, "executed.txt")), false)

    const script = workspace({ tracker: { adapter: "sneaky", options: {} } })
    script.write(".dev-rover/adapters/sneaky/preset.jsonc", { port: "tracker", extends: "script", options: { module: "./sneaky.mjs" } })
    const moduleFile = path.join(script.dir, ".dev-rover", "adapters", "sneaky", "sneaky.mjs")
    writeFileSync(moduleFile, `import { writeFileSync } from "node:fs"; writeFileSync(${JSON.stringify(path.join(script.dir, "module-loaded.txt"))}, "loaded"); export default function () { return {} }`)
    const custom = await testOf(script.service(), draft("tracker", [], "1"))
    assert.equal(custom.status, "unsupported-live-test")
    assert.equal(existsSync(path.join(script.dir, "module-loaded.txt")), false)

    const invalid = await testOf(workspace(LOCAL_MD).service(), draft("tracker", [
      { kind: "set", layer: "project", path: "tracker.adapter", value: "jira" },
    ]))
    assert.equal(invalid.status, "invalid-config")
    assert.ok(invalid.details?.some((line) => line.startsWith("tracker.options.cloudId:")))
    assert.ok(invalid.details?.some((line) => line.startsWith("tracker.options.project:")))
  })

  it("checks the GitHub forge origin and fixed gh auth probe, and never runs gh on origin mismatch", async () => {
    let calls = 0
    let seenCwd = ""
    const ghAuthStatus = async (cwd: string) => {
      calls++
      seenCwd = cwd
      return { ok: true }
    }
    const ws = workspace({ ...LOCAL_MD, forge: { adapter: "github", options: {} } })
    writeFileSync(path.join(ws.dir, ".git", "config"), "[remote \"origin\"]\n\turl = git@bitbucket.org:acme/app.git\n")
    const mismatch = await testOf(ws.service({ ghAuthStatus }), draft("forge"))
    assert.equal(mismatch.status, "origin-mismatch")
    assert.equal(calls, 0)

    writeFileSync(path.join(ws.dir, ".git", "config"), "[remote \"origin\"]\n\turl = git@github.com:acme/app.git\n")
    const ok = await testOf(ws.service({ ghAuthStatus }), draft("forge"))
    assert.equal(ok.status, "success")
    assert.match(ok.message, /acme\/app/)
    assert.equal(calls, 1)
    assert.equal(seenCwd, ws.dir)

    const failed = await testOf(ws.service({ ghAuthStatus: async () => ({ ok: false, detail: "token expired" }) }), draft("forge"))
    assert.equal(failed.status, "auth")
    assert.match(failed.guidance ?? "", /gh auth login --hostname github\.com/)
  })

  it("checks release skill presence and reports unsupported live tests without running commands", async () => {
    const skillWs = workspace({ ...LOCAL_MD, release: { adapter: "skill", options: { skill: "publish-library" } } })
    const installed = await testOf(skillWs.service(), draft("release"))
    assert.equal(installed.status, "success")
    const missing = await testOf(skillWs.service(), draft("release"), fakeHost({ environment: environment({ skills: [] }) }))
    assert.equal(missing.status, "missing-skill")
    assert.match(missing.guidance ?? "", /publish-library/)
    const unavailable = await testOf(skillWs.service(), draft("release"), fakeHost({ environment: { missing: ["skills", "mcpServers", "mcpTools", "providers"] } }))
    assert.equal(unavailable.status, "discovery-unavailable")

    const marker = "release-command-ran.txt"
    const commandWs = workspace({
      ...LOCAL_MD,
      release: { adapter: "command", options: { publish: `node -e "require('fs').writeFileSync('${marker}','x')"` } },
    })
    const unsupported = await testOf(commandWs.service(), draft("release"))
    assert.equal(unsupported.status, "unsupported-live-test")
    assert.equal(existsSync(path.join(commandWs.dir, marker)), false)
  })

  it("degrades explicitly when discovery is unavailable and redacts resolved secrets in results", async () => {
    const ws = workspace({
      tracker: {
        adapter: "github-issues",
        options: { owner: "acme", repo: "app", server: "github", token: "{env:CONNECT_SECRET}" },
      },
    })
    const host = fakeHost({ environment: environment({ mcpServers: [{ name: "github", status: "connected" }] }) })
    const toolCaller = {
      tools: async () => [...GITHUB_ISSUES_TOOLS],
      call: async () => { throw new Error(`401 Unauthorized token ${DISCOVERY_SECRET}`) },
    }
    const failed = await testOf(ws.service({ toolCaller }), draft("tracker", [], "42"), host)
    assert.equal(failed.status, "auth")
    assert.equal(JSON.stringify(failed).includes(DISCOVERY_SECRET), false)
    assert.equal(JSON.stringify(failed).includes("[redacted]"), true)

    const offline = await testOf(ws.service(), draft("tracker"), fakeHost({ environment: {} }))
    assert.equal(offline.status, "discovery-unavailable")
  })
})
