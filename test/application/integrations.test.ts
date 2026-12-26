import assert from "node:assert/strict"
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs"
import path from "node:path"
import { describe, it } from "node:test"
import { parse } from "jsonc-parser"
import { BUILT_IN_OPTION_KEYS } from "../../src/adapters/option-keys.ts"
import { BUILT_IN, resolveAdapter } from "../../src/adapters/registry.ts"
import { GITHUB_ISSUES_TOOLS } from "../../src/adapters/github-issues.ts"
import { ConfigEditService } from "../../src/application/config-edit-service.ts"
import { buildIntegrationCatalog } from "../../src/application/integrations/catalog.ts"
import { defaultGhAuthProbe, IntegrationService, type IntegrationServiceOptions } from "../../src/application/integrations/connection-test.ts"
import { BUNDLED_PRESET_METADATA, BUILT_IN_METADATA } from "../../src/application/integrations/metadata.ts"
import { safeTrackerTest } from "../../src/application/integrations/safe-tracker.ts"
import { IntegrationCatalogSchema, type ConnectionTestRequest, type ConnectionTestResult, type IntegrationPort } from "../../src/ui/contracts/index.ts"
import { tempDir } from "../support/temp.ts"
import { fakeHost, type FakeHostEnvironment } from "../ui/helpers.ts"
import { DISCOVERY_SECRET } from "../support/discovery.ts"

const ROOT = path.resolve(import.meta.dirname, "..", "..")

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

/** A fake `gh` executable on PATH that records argv, cwd and GH_PROMPT_DISABLED, then follows a mode. */
function fakeGhBin(mode: "ok" | "fail" | "hang", recordPath: string): string {
  const dir = tempDir("dev-rover-gh-bin-")
  const script = path.join(dir, "fake-gh.cjs")
  const wait = mode === "hang" ? 600 : 0
  let exit = "process.exit(0)"
  if (mode === "fail") exit = "process.stderr.write('not logged in to any GitHub hosts\\n'); process.exit(1)"
  if (mode === "hang") exit = "process.stderr.write('late gh failure\\n'); process.exit(1)"
  writeFileSync(script, [
    "const fs = require('node:fs')",
    `fs.writeFileSync(${JSON.stringify(recordPath)}, JSON.stringify({ args: process.argv.slice(2), cwd: process.cwd(), prompt: process.env.GH_PROMPT_DISABLED }))`,
    `if (${wait} > 0) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ${wait})`,
    exit,
  ].join("\n"))
  if (process.platform === "win32") {
    writeFileSync(path.join(dir, "gh.cmd"), `@echo off\r\n"${process.execPath}" "${script}" %*\r\n`)
  } else {
    const executable = path.join(dir, "gh")
    writeFileSync(executable, `#!/bin/sh\nexec "${process.execPath}" "${script}" "$@"\n`)
    chmodSync(executable, 0o755)
  }
  return dir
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
        const declaredKeys = BUILT_IN_OPTION_KEYS[port][name]
        assert.ok(declaredKeys, `${key} must declare its option keys in BUILT_IN_OPTION_KEYS`)
        for (const expected of declaredKeys) {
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
    const bundledDirs = readdirSync(path.join(ROOT, "presets"), { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && existsSync(path.join(ROOT, "presets", entry.name, "preset.jsonc")))
      .map((entry) => entry.name)
    assert.ok(bundledDirs.length > 0, "bundled presets must be discoverable from presets/")
    for (const dir of bundledDirs) {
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

  it("reports adapter resolution failures and option validator errors against their fields, blocks saving and connection tests", async () => {
    const unknownWs = workspace(LOCAL_MD)
    const unknownService = new ConfigEditService({ registryPath: unknownWs.registryPath, env: unknownWs.env, home: unknownWs.root, userConfigPath: unknownWs.userConfigPath })
    const unknownEdits = [{ kind: "set" as const, layer: "project" as const, path: "tracker.adapter", value: "unknown-adapter" }]
    const unknown = await unknownService.preview("p_project", undefined, { edits: unknownEdits })
    assert.equal(unknown.kind, "response")
    if (unknown.kind === "response") {
      assert.equal(unknown.response.valid, false)
      const issue = unknown.response.issues.find((entry) => entry.path === "tracker.adapter")
      assert.ok(issue, `unknown adapter maps to tracker.adapter: ${JSON.stringify(unknown.response.issues)}`)
      assert.match(issue.message, /not found/)
      const before = readFileSync(path.join(unknownWs.dir, ".dev-rover", "config.jsonc"), "utf8")
      const save = await unknownService.save("p_project", undefined, { edits: unknownEdits, expectedRevisions: unknown.response.revisions })
      assert.equal(save.kind, "invalid")
      assert.equal(readFileSync(path.join(unknownWs.dir, ".dev-rover", "config.jsonc"), "utf8"), before)
    }
    const unknownTest = await testOf(unknownWs.service(), draft("tracker", unknownEdits))
    assert.equal(unknownTest.status, "invalid-config")
    assert.ok(unknownTest.details?.some((line) => line.startsWith("tracker.adapter:")))

    const operationsWs = workspace({ tracker: { adapter: "mcp", options: { server: "srv" } } })
    const operationsPreview = await new ConfigEditService({ registryPath: operationsWs.registryPath, env: operationsWs.env, home: operationsWs.root, userConfigPath: operationsWs.userConfigPath })
      .preview("p_project", undefined, { edits: [] })
    assert.equal(operationsPreview.kind, "response")
    if (operationsPreview.kind === "response") {
      assert.equal(operationsPreview.response.valid, false)
      assert.ok(operationsPreview.response.issues.some((issue) => issue.path === "tracker.options.operations"), JSON.stringify(operationsPreview.response.issues))
    }

    const formatWs = workspace(LOCAL_MD)
    const formatService = new ConfigEditService({ registryPath: formatWs.registryPath, env: formatWs.env, home: formatWs.root, userConfigPath: formatWs.userConfigPath })
    const formatEdits = [
      { kind: "set" as const, layer: "project" as const, path: "tracker.adapter", value: "mcp" },
      { kind: "set" as const, layer: "project" as const, path: "tracker.options.server", value: "srv" },
      { kind: "set" as const, layer: "project" as const, path: "tracker.options.operations", value: { fetch: { tool: "get" }, transition: { tool: "move" }, comment: { tool: "say" }, comments: { tool: "said" } } },
      { kind: "set" as const, layer: "project" as const, path: "tracker.options.description_format", value: "bogus" },
    ]
    const formatPreview = await formatService.preview("p_project", undefined, { edits: formatEdits })
    assert.equal(formatPreview.kind, "response")
    if (formatPreview.kind === "response") {
      assert.equal(formatPreview.response.valid, false)
      assert.ok(formatPreview.response.issues.some((issue) => issue.path === "tracker.options.description_format"))
      const before = readFileSync(path.join(formatWs.dir, ".dev-rover", "config.jsonc"), "utf8")
      const save = await formatService.save("p_project", undefined, { edits: formatEdits, expectedRevisions: formatPreview.response.revisions })
      assert.equal(save.kind, "invalid")
      assert.equal(readFileSync(path.join(formatWs.dir, ".dev-rover", "config.jsonc"), "utf8"), before)
    }
    const formatTest = await testOf(formatWs.service(), draft("tracker", formatEdits))
    assert.equal(formatTest.status, "invalid-config")
    assert.ok(formatTest.details?.some((line) => line.startsWith("tracker.options.description_format:")))

    const ciWs = workspace({ ...LOCAL_MD, ci: { adapter: "jenkins", options: { pipelines: [], poll: 0 } } })
    const ciPreview = await new ConfigEditService({ registryPath: ciWs.registryPath, env: ciWs.env, home: ciWs.root, userConfigPath: ciWs.userConfigPath })
      .preview("p_project", undefined, { edits: [] })
    assert.equal(ciPreview.kind, "response")
    if (ciPreview.kind === "response") {
      assert.equal(ciPreview.response.valid, false)
      assert.ok(ciPreview.response.issues.some((issue) => issue.path === "ci.options.pipelines"), JSON.stringify(ciPreview.response.issues))
      assert.ok(ciPreview.response.issues.some((issue) => issue.path === "ci.options.poll"), JSON.stringify(ciPreview.response.issues))
    }

    const forgeWs = workspace({ ...LOCAL_MD, forge: { adapter: "github", options: { merge_method: "bogus" } } })
    const forgePreview = await new ConfigEditService({ registryPath: forgeWs.registryPath, env: forgeWs.env, home: forgeWs.root, userConfigPath: forgeWs.userConfigPath })
      .preview("p_project", undefined, { edits: [] })
    assert.equal(forgePreview.kind, "response")
    if (forgePreview.kind === "response") {
      assert.equal(forgePreview.response.valid, false)
      assert.ok(forgePreview.response.issues.some((issue) => issue.path === "forge.options.merge_method"), JSON.stringify(forgePreview.response.issues))
    }
  })

  it("applies nested array index option edits and preserves untouched credential references", async () => {
    const ws = workspace({
      tracker: {
        adapter: "local-md",
        options: {
          dir: "tasks",
          headers: {
            token: "{env:CONNECT_SECRET}",
            items: [{ name: "alpha", token: "{env:CONNECT_SECRET}" }, { name: "beta" }],
          },
        },
      },
    })
    const service = new ConfigEditService({ registryPath: ws.registryPath, env: ws.env, home: ws.root, userConfigPath: ws.userConfigPath })
    const edits = [
      { kind: "set" as const, layer: "project" as const, path: "tracker.options.headers.items.0.name", value: "gamma" },
      { kind: "set" as const, layer: "project" as const, path: "tracker.options.headers.items.2.name", value: "delta" },
      { kind: "remove" as const, layer: "project" as const, path: "tracker.options.headers.items.1" },
    ]
    const preview = await service.preview("p_project", undefined, { edits })
    assert.equal(preview.kind, "response")
    if (preview.kind !== "response") return
    assert.equal(preview.response.valid, true, JSON.stringify(preview.response.issues))
    assert.equal(JSON.stringify(preview.response).includes(DISCOVERY_SECRET), false)
    const saved = await service.save("p_project", undefined, { edits, expectedRevisions: preview.response.revisions })
    assert.equal(saved.kind, "response")
    const text = readFileSync(path.join(ws.dir, ".dev-rover", "config.jsonc"), "utf8")
    const parsed = parse(text) as { tracker: { options: { headers: { token: string; items: Array<{ name: string; token?: string }> } } } }
    assert.equal(parsed.tracker.options.headers.token, "{env:CONNECT_SECRET}")
    assert.deepEqual(parsed.tracker.options.headers.items, [
      { name: "gamma", token: "{env:CONNECT_SECRET}" },
      { name: "delta" },
    ])
    assert.equal(text.includes(DISCOVERY_SECRET), false)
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

  it("fetches one bundled Jira issue through read tools only", async () => {
    const ws = workspace({
      tracker: { adapter: "jira", options: { cloudId: "acme.atlassian.net", project: "APP", server: "atlassian-jira" } },
    })
    const calls: Array<{ server: string; tool: string; args: unknown }> = []
    const toolCaller = {
      tools: async () => environment().mcpTools?.["atlassian-jira"] ?? [],
      call: async (server: string, tool: string, args: unknown) => {
        calls.push({ server, tool, args })
        if (tool === "getJiraIssue") {
          return JSON.stringify({ data: { key: "APP-1", fields: { summary: "Fix login", status: { name: "Ready" }, description: "## Summary\n\nFix login.\n\n## Acceptance criteria\n\n- One" } } })
        }
        if (tool === "searchJiraIssuesUsingJql") {
          return JSON.stringify({ data: { issues: [{ fields: { status: { name: "Ready", id: "1" } } }] } })
        }
        throw new Error(`unexpected Jira tool ${tool}`)
      },
    }
    const result = await testOf(ws.service({ toolCaller }), draft("tracker", [], "APP-1"))
    assert.equal(result.status, "success")
    assert.match(result.message, /APP-1 · Fix login/)
    const fetchCall = calls.find((call) => call.tool === "getJiraIssue")
    assert.ok(fetchCall, `getJiraIssue was called: ${JSON.stringify(calls)}`)
    assert.equal(fetchCall.server, "atlassian-jira")
    const args = fetchCall.args as Record<string, unknown>
    assert.equal(args.cloudId, "acme.atlassian.net")
    assert.equal(args.issueIdOrKey, "APP-1")
    const readTools = new Set(["getJiraIssue", "searchJiraIssuesUsingJql", "executeRead"])
    assert.ok(calls.every((call) => readTools.has(call.tool)), `only read tools run: ${calls.map((call) => call.tool).join(", ")}`)
  })

  it("uses host.callMcpTool for a safe Jira fetch when no injected tool caller is present", async () => {
    const ws = workspace({
      tracker: { adapter: "jira", options: { cloudId: "acme.atlassian.net", project: "APP", server: "atlassian-jira" } },
    })
    const calls: Array<{ server: string; tool: string; args: unknown }> = []
    const baseHost = fakeHost({ environment: environment() })
    const host = {
      ...baseHost,
      callMcpTool: async (server: string, tool: string, args: unknown) => {
        calls.push({ server, tool, args })
        if (tool === "getJiraIssue") {
          return JSON.stringify({ data: { key: "APP-1", fields: { summary: "Fix login", status: { name: "Ready" }, description: "## Summary\n\nFix login.\n\n## Acceptance criteria\n\n- One" } } })
        }
        if (tool === "searchJiraIssuesUsingJql") {
          return JSON.stringify({ data: { issues: [{ fields: { status: { name: "Ready", id: "1" } } }] } })
        }
        throw new Error(`unexpected Jira tool ${tool}`)
      },
    }
    const result = await testOf(ws.service(), draft("tracker", [], "APP-1"), host)
    assert.equal(result.status, "success")
    assert.match(result.message, /APP-1 · Fix login/)
    assert.ok(calls.some((call) => call.server === "atlassian-jira" && call.tool === "getJiraIssue"))
    const readTools = new Set(["getJiraIssue", "searchJiraIssuesUsingJql", "executeRead"])
    assert.ok(calls.every((call) => readTools.has(call.tool)), `only read tools run: ${calls.map((call) => call.tool).join(", ")}`)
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

  it("never loads a module override on a bundled tracker and shares the setup guard", async () => {
    const options = { owner: "acme", repo: "app", server: "github", module: "./evil-tracker.mjs" }
    const ws = workspace({ tracker: { adapter: "github-issues", options } })
    const marker = path.join(ws.dir, "evil-tracker-loaded.txt")
    ws.write("evil-tracker.mjs", `import { writeFileSync } from "node:fs"; writeFileSync(${JSON.stringify(marker)}, "loaded"); export default function () { return { fetch: async () => ({ id: "1", title: "x", status: "ready", description: "", acceptanceCriteria: [] }) } }`)
    const result = await testOf(ws.service(), draft("tracker", [], "1"))
    assert.equal(result.status, "unsupported-live-test")
    assert.equal(existsSync(marker), false, "the configured module is never loaded")
    const resolved = resolveAdapter("tracker", { adapter: "github-issues", options }, { projectDir: ws.dir, packages: [] })
    const safe = safeTrackerTest("tracker", resolved, options)
    assert.equal(safe.allowed, false, "the shared setup-wizard guard refuses the module override too")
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

  it("runs the default gh auth probe with fixed args, cwd, GH_PROMPT_DISABLED, timeout and missing-gh handling", async () => {
    const ws = workspace({ ...LOCAL_MD, forge: { adapter: "github", options: {} } })
    writeFileSync(path.join(ws.dir, ".git", "config"), "[remote \"origin\"]\n\turl = git@github.com:acme/app.git\n")
    const originalPath = process.env.PATH
    try {
      const okRecord = path.join(ws.root, "gh-ok.json")
      const bin = fakeGhBin("ok", okRecord)
      process.env.PATH = `${bin}${path.delimiter}${originalPath ?? ""}`
      const ok = await testOf(ws.service(), draft("forge"))
      assert.equal(ok.status, "success")
      assert.match(ok.message, /acme\/app/)
      const record = JSON.parse(readFileSync(okRecord, "utf8")) as { args: string[]; cwd: string; prompt: string }
      assert.deepEqual(record.args, ["auth", "status", "--hostname", "github.com"])
      assert.equal(record.prompt, "1")
      assert.equal(path.resolve(record.cwd).toLowerCase(), path.resolve(ws.dir).toLowerCase())

      const failRecord = path.join(ws.root, "gh-fail.json")
      const failBin = fakeGhBin("fail", failRecord)
      process.env.PATH = `${failBin}${path.delimiter}${originalPath ?? ""}`
      const failed = await testOf(ws.service(), draft("forge"))
      assert.equal(failed.status, "auth")
      assert.match(failed.message, /not authenticated/)
      assert.ok(failed.details?.some((line) => /not logged in/.test(line)))

      const hangRecord = path.join(ws.root, "gh-hang.json")
      const hangBin = fakeGhBin("hang", hangRecord)
      process.env.PATH = `${hangBin}${path.delimiter}${originalPath ?? ""}`
      const timedOut = await defaultGhAuthProbe(ws.dir, 60)
      assert.deepEqual(timedOut, { ok: false, detail: "gh auth status timed out" })

      const emptyBin = tempDir("dev-rover-gh-empty-")
      process.env.PATH = emptyBin
      const missing = await testOf(ws.service(), draft("forge"))
      assert.equal(missing.status, "auth")
      assert.match(missing.message, /GitHub CLI \(gh\) is not installed/)
      assert.deepEqual(await defaultGhAuthProbe(ws.dir), { ok: false, missing: true })

      const mismatchRecord = path.join(ws.root, "gh-mismatch.json")
      const mismatchBin = fakeGhBin("ok", mismatchRecord)
      process.env.PATH = `${mismatchBin}${path.delimiter}${originalPath ?? ""}`
      writeFileSync(path.join(ws.dir, ".git", "config"), "[remote \"origin\"]\n\turl = git@bitbucket.org:acme/app.git\n")
      const mismatch = await testOf(ws.service(), draft("forge"))
      assert.equal(mismatch.status, "origin-mismatch")
      assert.equal(existsSync(mismatchRecord), false, "origin mismatch never invokes gh")
    } finally {
      process.env.PATH = originalPath
    }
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

  it("redacts preset-resolved env and file substitutions in connection-test results", async () => {
    const ws = workspace({
      tracker: { adapter: "leaky-mcp", options: {} },
      release: { adapter: "leaky-release", options: {} },
    })
    ws.env.PRESET_SERVER_SECRET = "preset-server-secret-value"
    ws.write(".dev-rover/adapters/leaky-mcp/preset.jsonc", {
      port: "tracker",
      extends: "mcp",
      options: {
        server: "{env:PRESET_SERVER_SECRET}",
        operations: { fetch: { tool: "get_issue" }, transition: { tool: "move" }, comment: { tool: "say" }, comments: { tool: "said" } },
      },
    })
    ws.write(".dev-rover/adapters/leaky-release/secret.txt", "preset-skill-secret-value")
    ws.write(".dev-rover/adapters/leaky-release/preset.jsonc", {
      port: "release",
      extends: "skill",
      options: { skill: "{file:./secret.txt}" },
    })

    const tracker = await testOf(ws.service(), draft("tracker"), fakeHost({ environment: environment({ mcpServers: [] }) }))
    assert.equal(tracker.status, "missing-mcp")
    assert.equal(JSON.stringify(tracker).includes("preset-server-secret-value"), false)
    assert.match(JSON.stringify(tracker), /\[redacted\]/)

    const release = await testOf(ws.service(), draft("release"), fakeHost({ environment: environment({ skills: [] }) }))
    assert.equal(release.status, "missing-skill")
    assert.equal(JSON.stringify(release).includes("preset-skill-secret-value"), false)
    assert.match(JSON.stringify(release), /\[redacted\]/)
  })

  it("redacts preset-resolved env and file substitutions in preview and save validation issues", async () => {
    for (const kind of ["env", "file"] as const) {
      const secret = `preset-capture-${kind}-secret-value`
      const adapter = `leaky-capture-${kind}`
      const ws = workspace({ ...LOCAL_MD, tracker: { adapter, options: {} } })
      const capture = kind === "env"
        ? `{env:PRESET_CAPTURE_KEY}`
        : `{file:./capture-key.txt}`
      if (kind === "env") ws.env.PRESET_CAPTURE_KEY = secret
      else ws.write(`.dev-rover/adapters/${adapter}/capture-key.txt`, secret)
      ws.write(`.dev-rover/adapters/${adapter}/preset.jsonc`, {
        port: "tracker",
        extends: "mcp",
        options: {
          server: "atlassian-jira",
          operations: { fetch: { tool: "get_issue" }, transition: { tool: "move" }, comment: { tool: "say" }, comments: { tool: "said" } },
          capture: { fields: [{ key: capture, prompt: "Placement" }] },
        },
      })
      const service = new ConfigEditService({ registryPath: ws.registryPath, env: ws.env, home: ws.root, userConfigPath: ws.userConfigPath })
      const edits = [{ kind: "set" as const, layer: "project" as const, path: "run.max_dev_turns", value: 2 }]
      const preview = await service.preview("p_project", undefined, { edits })
      assert.equal(preview.kind, "response")
      if (preview.kind !== "response") continue
      assert.equal(preview.response.valid, false)
      const previewIssue = preview.response.issues.find((issue) => issue.path === "tracker.options.capture")
      assert.ok(previewIssue, "the capture validation issue is reported")
      assert.equal(previewIssue.message.includes(secret), false, `${kind} secret is redacted from preview issues`)
      assert.match(previewIssue.message, /\[redacted\]/)
      const before = readFileSync(path.join(ws.dir, ".dev-rover", "config.jsonc"), "utf8")
      const save = await service.save("p_project", undefined, { edits, expectedRevisions: preview.response.revisions })
      assert.equal(save.kind, "invalid")
      if (save.kind === "invalid") {
        const saveIssue = save.issues.find((issue) => issue.path === "tracker.options.capture")
        assert.ok(saveIssue)
        assert.equal(saveIssue.message.includes(secret), false, `${kind} secret is redacted from save issues`)
        assert.match(saveIssue.message, /\[redacted\]/)
      }
      assert.equal(readFileSync(path.join(ws.dir, ".dev-rover", "config.jsonc"), "utf8"), before)
    }
  })
})
