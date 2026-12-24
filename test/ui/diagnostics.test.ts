import assert from "node:assert/strict"
import { mkdirSync, writeFileSync } from "node:fs"
import path from "node:path"
import { describe, it } from "node:test"
import { doctor } from "../../src/application/doctor.ts"
import { doctorDiscoveryInputs } from "../../src/application/diagnostics.ts"
import { openProject } from "../../src/plugin/project.ts"
import { DiagnosticsReportSchema, ErrorEnvelopeSchema } from "../../src/ui/contracts/index.ts"
import { UiRuntime } from "../../src/ui/server/index.ts"
import { gitFixture } from "../support/git.ts"
import { exchangeToken, fakeHost, portOf, request, type FakeHostEnvironment, type FakeHostOptions, type ResponseResult } from "./helpers.ts"
import { makeWorkspace } from "./project-fixtures.ts"

interface Api {
  get(path: string, init?: { cookie?: string; method?: string; body?: string | Record<string, unknown>; origin?: string | null; host?: string }): Promise<ResponseResult>
  post(path: string, init?: { cookie?: string; body?: string | Record<string, unknown>; origin?: string | null }): Promise<ResponseResult>
}

async function connect(runtime: UiRuntime): Promise<{ api: Api; cookie: () => Promise<string> }> {
  const opened = await runtime.open()
  const port = portOf(opened.url)
  let cookie: string | undefined
  const exchange = async () => {
    cookie = (await exchangeToken(opened.url)).cookie
    return cookie
  }
  const call = (pathname: string, method: string, init: { cookie?: string; body?: string | Record<string, unknown>; origin?: string | null; host?: string } = {}) =>
    request({
      port,
      method,
      path: pathname,
      ...(init.host ? { host: init.host } : {}),
      ...(init.origin !== undefined ? { origin: init.origin } : {}),
      ...(init.body !== undefined ? { body: init.body } : {}),
      headers: (init.cookie ?? cookie) ? { Cookie: init.cookie ?? cookie! } : {},
    })
  return {
    api: {
      get: (pathname, init = {}) => call(pathname, init.method ?? "GET", init),
      post: (pathname, init = {}) => call(pathname, "POST", init),
    },
    cookie: exchange,
  }
}

function registryFor(registryPath: string, dir: string, id = "p_app"): void {
  mkdirSync(path.dirname(registryPath), { recursive: true })
  writeFileSync(registryPath, JSON.stringify({
    version: 1,
    activeProjectId: id,
    projects: [{ id, name: "app", path: dir, kind: "single" }],
  }))
}

function hostEnvironment(overrides: Partial<FakeHostEnvironment> = {}): FakeHostEnvironment {
  return {
    mcpServers: [
      { name: "tracker-mcp", title: "Tracker", status: "connected" },
    ],
    mcpTools: {
      "tracker-mcp": ["get_issue", "move_issue", "comment_issue", "list_comments"],
    },
    skills: [{ id: "test-driven-development", name: "TDD" }],
    providers: [{ providerID: "fake", name: "Fake", models: [{ id: "fast" }, { id: "alternate" }] }],
    ...overrides,
  }
}

function baseConfig(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    tracker: {
      adapter: "mcp",
      options: {
        server: "tracker-mcp",
        operations: {
          fetch: { tool: "get_issue" },
          transition: { tool: "move_issue" },
          comment: { tool: "comment_issue" },
          comments: { tool: "list_comments" },
        },
      },
    },
    run: { reviewers: [] },
    release: { adapter: "skill", options: { skill: "fixture-release" } },
    drive_mode: { default: "cruise", eco: "fake/fast", cruise: "fake/alternate" },
    router: { model: "fake/fast" },
    ...overrides,
  }
}

function makeConfiguredProject(config: Record<string, unknown> = baseConfig()): { dir: string; root: string; xdg: string; home: string; registryPath: string } {
  const fx = gitFixture("app")
  const xdg = path.join(fx.root, "xdg")
  const home = path.join(fx.root, "home")
  mkdirSync(path.join(fx.project, ".dev-rover"), { recursive: true })
  writeFileSync(path.join(fx.project, ".dev-rover", "config.jsonc"), JSON.stringify(config))
  writeFileSync(path.join(fx.project, ".dev-rover", "repo.jsonc"), JSON.stringify({ vcs: { main_branch: "main" }, checks: [] }))
  const registryPath = path.join(xdg, "dev-rover", "projects.json")
  registryFor(registryPath, fx.project)
  return { dir: fx.project, root: fx.root, xdg, home, registryPath }
}

function runtimeFor(host: FakeHostOptions & { environment?: FakeHostEnvironment }, fixture: { xdg: string; home: string; registryPath: string }, env: Record<string, string | undefined> = {}, clock: () => number = () => Date.parse("2026-12-24T10:00:00.000Z")): UiRuntime {
  const options = { ...host, environment: host.environment }
  return new UiRuntime(fakeHost(options), {
    env: { XDG_CONFIG_HOME: fixture.xdg, ...env },
    home: fixture.home,
    registryPath: fixture.registryPath,
    now: clock,
  })
}

function cliFindings(dir: string, environment: FakeHostEnvironment, env: Record<string, string | undefined>, home: string) {
  const project = openProject(dir, { env, userConfigPath: path.join(home, ".config", "dev-rover", "config.jsonc") })
  const models = (environment.providers ?? []).flatMap((provider) => provider.models.map((model) => `${provider.providerID}/${model.id}`))
  const skills = (environment.skills ?? []).map((skill) => skill.id)
  const tools = environment.mcpTools ?? {}
  return doctor({
    project,
    models,
    skills,
    tools: async (server) => [...(tools[server] ?? [])],
    env,
  })
}

describe("diagnostics endpoints", () => {
  it("requires the session cookie and enforces methods, Host/Origin, query and body", async () => {
    const fixture = makeConfiguredProject()
    const runtime = runtimeFor({ environment: hostEnvironment() }, fixture)
    try {
      const { api, cookie } = await connect(runtime)
      assert.equal((await api.get("/api/projects/p_app/diagnostics")).status, 401)
      await cookie()

      const postBase = await api.get("/api/projects/p_app/diagnostics", { method: "POST" })
      assert.equal(postBase.status, 405)
      assert.equal(postBase.headers.allow, "GET")
      const getRefresh = await api.get("/api/projects/p_app/diagnostics/refresh")
      assert.equal(getRefresh.status, 405)
      assert.equal(getRefresh.headers.allow, "POST")

      const malformed = await api.get("/api/projects/bad%21id/diagnostics")
      assert.equal(malformed.status, 400)
      assert.equal(ErrorEnvelopeSchema.parse(malformed.json()).error.code, "VALIDATION_ERROR")

      const query = await api.get("/api/projects/p_app/diagnostics?repo=alpha")
      assert.equal(query.status, 400)
      assert.equal(ErrorEnvelopeSchema.parse(query.json()).error.code, "VALIDATION_ERROR")

      const unknown = await api.get("/api/projects/p_missing/diagnostics")
      assert.equal(unknown.status, 404)
      assert.equal(ErrorEnvelopeSchema.parse(unknown.json()).error.code, "NOT_FOUND")
      assert.equal(unknown.body.includes(fixture.dir), false)

      const unexpectedBody = await api.post("/api/projects/p_app/diagnostics/refresh", { body: { x: 1 } })
      assert.equal(unexpectedBody.status, 400)
      const invalidJson = await api.post("/api/projects/p_app/diagnostics/refresh", { body: "not json" })
      assert.equal(invalidJson.status, 400)
      const noOrigin = await api.post("/api/projects/p_app/diagnostics/refresh", { origin: null })
      assert.equal(noOrigin.status, 403)
      const foreignOrigin = await api.post("/api/projects/p_app/diagnostics/refresh", { origin: "http://evil.test" })
      assert.equal(foreignOrigin.status, 403)
      const foreignHost = await api.get("/api/projects/p_app/diagnostics", { host: "evil.test" })
      assert.equal(foreignHost.status, 403)
    } finally {
      await runtime.dispose()
    }
  })

  it("returns the same findings as /dev-rover doctor with the same discovery inputs and counts them", async () => {
    const environment = hostEnvironment()
    const fixture = makeConfiguredProject(baseConfig({ repos: { catalog: {} } }))
    const runtime = runtimeFor({ environment }, fixture)
    const runtimeEnv = { XDG_CONFIG_HOME: fixture.xdg }
    try {
      const { api, cookie } = await connect(runtime)
      const session = await cookie()
      const response = await api.get("/api/projects/p_app/diagnostics", { cookie: session })
      assert.equal(response.status, 200)
      assert.equal(response.headers["cache-control"], "no-store")
      const report = DiagnosticsReportSchema.parse(response.json())
      assert.equal(report.generatedAt, "2026-12-24T10:00:00.000Z")

      const shared = await cliFindings(fixture.dir, environment, runtimeEnv, fixture.home)
      assert.deepEqual(
        report.findings.map(({ severity, area, message, action, target }) => ({ severity, area, message, action, ...(target ? { target } : {}) })),
        shared.findings.map(({ severity, area, message, action, target }) => ({ severity, area, message, action, ...(target ? { target } : {}) })),
      )
      assert.deepEqual(report.counts, {
        errors: report.findings.filter((finding) => finding.severity === "error").length,
        warnings: report.findings.filter((finding) => finding.severity === "warning").length,
      })
      assert.ok(report.findings.length > 0)
      assert.equal(report.discovery.sections.mcp.status, "ok")
      const deprecated = report.findings.find((finding) => finding.message.includes("repos.catalog"))
      assert.ok(deprecated, "the fixture includes a targeted finding")
      assert.deepEqual(deprecated.target, { screen: "settings", section: "repos", property: "repos.catalog" })
      const sharedDeprecated = shared.findings.find((finding) => finding.message.includes("repos.catalog"))
      assert.deepEqual(sharedDeprecated?.target, deprecated.target)
      const skillsFinding = report.findings.find((finding) => finding.area === "skills")
      assert.ok(skillsFinding?.message)
      assert.equal(skillsFinding.target, undefined)
    } finally {
      await runtime.dispose()
    }
  })

  it("feeds MCP, skill and model checks from discovery and refreshes discovery before doctor on Re-run", async () => {
    const environment = hostEnvironment({ mcpTools: { "tracker-mcp": ["get_issue", "move_issue", "comment_issue"] } })
    const fixture = makeConfiguredProject()
    let clock = Date.parse("2026-12-24T10:00:00.000Z")
    const runtime = runtimeFor({ environment }, fixture, {}, () => clock)
    try {
      const { api, cookie } = await connect(runtime)
      const session = await cookie()
      const first = DiagnosticsReportSchema.parse((await api.get("/api/projects/p_app/diagnostics", { cookie: session })).json())
      assert.ok(first.findings.some((finding) => finding.area === "tracker" && finding.message.includes("lacks")))
      assert.ok(first.findings.some((finding) => finding.area === "release" && finding.message.includes("fixture-release")))
      assert.ok(!first.findings.some((finding) => finding.area === "models"))

      environment.mcpTools!["tracker-mcp"]!.push("list_comments")
      environment.skills!.push({ id: "fixture-release", name: "Release" })
      environment.providers![0] = { providerID: "fake", name: "Fake", models: [{ id: "fast" }] }
      clock += 5000
      const refreshed = await api.post("/api/projects/p_app/diagnostics/refresh", { cookie: session })
      assert.equal(refreshed.status, 200)
      const second = DiagnosticsReportSchema.parse(refreshed.json())
      assert.equal(second.generatedAt, "2026-12-24T10:00:05.000Z")
      assert.ok(!second.findings.some((finding) => finding.area === "tracker" && finding.message.includes("lacks")))
      assert.ok(!second.findings.some((finding) => finding.area === "release"))
      const models = second.findings.find((finding) => finding.area === "models")
      assert.ok(models)
      assert.ok(models.message.includes("not offered"))
      assert.equal(models.target?.screen, "settings")
      assert.equal(models.target?.property, "drive_mode")
      assert.ok(second.discovery.sections.mcp.items.find((server) => server.name === "tracker-mcp")!.tools.includes("list_comments"))
      assert.ok(second.discovery.sections.skills.items.some((skill) => skill.id === "fixture-release" && skill.installed))
      assert.equal(second.discovery.sections.models.configured?.find((entry) => entry.layer === "cruise")?.offered, false)
    } finally {
      await runtime.dispose()
    }
  })

  it("keeps discovery statuses separate from doctor findings and badge counts", async () => {
    const environment = hostEnvironment()
    const fixture = makeConfiguredProject()
    const runtime = runtimeFor({ environment }, fixture)
    try {
      const { api, cookie } = await connect(runtime)
      const session = await cookie()
      const baseline = DiagnosticsReportSchema.parse((await api.get("/api/projects/p_app/diagnostics", { cookie: session })).json())

      environment.mcpServers!.push({ name: "unrelated-broken", status: "failed", error: "connection refused" })
      environment.skills!.push({ id: "unused-extra", name: "Unused extra" })
      const report = DiagnosticsReportSchema.parse((await api.get("/api/projects/p_app/diagnostics", { cookie: session })).json())
      assert.deepEqual(report.findings, baseline.findings)
      assert.deepEqual(report.counts, baseline.counts)
      assert.ok(report.discovery.sections.mcp.items.some((server) => server.name === "unrelated-broken" && server.status === "failed"))
    } finally {
      await runtime.dispose()
    }
  })

  it("returns actionable reports with 200 for unconfigured and broken configurations", async () => {
    const ws = makeWorkspace()
    const unconfigured = path.join(ws.work, "empty")
    mkdirSync(path.join(unconfigured, ".git"), { recursive: true })
    const broken = path.join(ws.work, "broken")
    mkdirSync(path.join(broken, ".git"), { recursive: true })
    mkdirSync(path.join(broken, ".dev-rover"), { recursive: true })
    writeFileSync(path.join(broken, ".dev-rover", "config.jsonc"), JSON.stringify({
      tracker: { adapter: "local-md" },
      plan: { templates: { "*": "builtin:does-not-exist" } },
    }))
    mkdirSync(path.dirname(ws.registryPath), { recursive: true })
    writeFileSync(ws.registryPath, JSON.stringify({
      version: 1,
      activeProjectId: "p_empty",
      projects: [
        { id: "p_empty", name: "empty", path: unconfigured, kind: "single" },
        { id: "p_broken", name: "broken", path: broken, kind: "single" },
      ],
    }))
    const runtime = new UiRuntime(fakeHost({ environment: hostEnvironment() }), {
      env: ws.env,
      home: ws.home,
      registryPath: ws.registryPath,
      now: () => Date.parse("2026-12-24T10:00:00.000Z"),
    })
    try {
      const { api, cookie } = await connect(runtime)
      const session = await cookie()

      const unconfiguredResponse = await api.get("/api/projects/p_empty/diagnostics", { cookie: session })
      assert.equal(unconfiguredResponse.status, 200)
      const emptyReport = DiagnosticsReportSchema.parse(unconfiguredResponse.json())
      assert.equal(emptyReport.counts.errors, 1)
      assert.equal(emptyReport.findings[0]?.area, "config")
      assert.match(emptyReport.findings[0]!.action, /\/dev-rover setup/)
      assert.equal(emptyReport.findings[0]?.target, undefined)
      assert.equal(emptyReport.discovery.sections.prerequisites.status, "failed")

      const brokenResponse = await api.get("/api/projects/p_broken/diagnostics", { cookie: session })
      assert.equal(brokenResponse.status, 200)
      const brokenReport = DiagnosticsReportSchema.parse(brokenResponse.json())
      assert.ok(brokenReport.counts.errors >= 1)
      const template = brokenReport.findings.find((finding) => finding.target?.property === "plan.templates")
      assert.ok(template, "the template problem names its target")
      assert.equal(template.target?.screen, "work-items")
      assert.match(template.action, /plan\.templates/)
    } finally {
      await runtime.dispose()
    }
  })

  it("redacts resolved secrets and environment values from findings and messages", async () => {
    const secret = "super-secret-doctor-value"
    const fixture = makeConfiguredProject({
      tracker: { adapter: "local-md", options: { dir: "tasks" } },
      run: { reviewers: [] },
      repos: { discovery: { roots: ["{env:DEV_ROVER_DOCTOR_SECRET}"] } },
    })
    const runtime = runtimeFor({ environment: hostEnvironment() }, fixture, { DEV_ROVER_DOCTOR_SECRET: secret })
    try {
      const { api, cookie } = await connect(runtime)
      const session = await cookie()
      const response = await api.get("/api/projects/p_app/diagnostics", { cookie: session })
      assert.equal(response.status, 200)
      const report = DiagnosticsReportSchema.parse(response.json())
      assert.ok(report.findings.some((finding) => finding.message.includes("no git repository under")))
      assert.equal(response.body.includes(secret), false)
      assert.ok(response.body.includes("[redacted]"), response.body)
    } finally {
      await runtime.dispose()
    }
  })
})

describe("doctor discovery inputs", () => {
  it("maps snapshot sections to models, installed skills, tools and probes", () => {
    const snapshot = {
      generatedAt: "2026-12-24T10:00:00.000Z",
      sections: {
        mcp: { status: "ok" as const, items: [{ name: "srv", status: "connected" as const, tools: ["a", "b"] }] },
        skills: { status: "ok" as const, items: [
          { id: "installed", name: "Installed", installed: true },
          { id: "missing", name: "Missing", installed: false },
        ] },
        models: { status: "ok" as const, items: [{ providerID: "p", models: [{ id: "m1" }, { id: "m2" }] }] },
        prerequisites: { status: "ok" as const, items: [] },
      },
    }
    const inputs = doctorDiscoveryInputs(snapshot)
    assert.deepEqual(inputs.models, ["p/m1", "p/m2"])
    assert.deepEqual(inputs.skills, ["installed"])
    assert.deepEqual(inputs.modelsProbe, { status: "ok" })
    assert.deepEqual(inputs.skillsProbe, { status: "ok" })
    assert.deepEqual(inputs.toolsProbe, { status: "ok" })
    assert.ok(inputs.tools)
    return inputs.tools("srv").then((tools) => assert.deepEqual(tools, ["a", "b"]))
  })

  it("passes a failed host section as a failed probe instead of pretending the list is empty", async () => {
    const snapshot = {
      generatedAt: "2026-12-24T10:00:00.000Z",
      sections: {
        mcp: { status: "failed" as const, detail: "host failed", items: [] },
        skills: { status: "unavailable" as const, items: [] },
        models: { status: "failed" as const, detail: "providers failed", items: [] },
        prerequisites: { status: "ok" as const, items: [] },
      },
    }
    const inputs = doctorDiscoveryInputs(snapshot)
    assert.equal(inputs.tools, undefined)
    assert.deepEqual(inputs.toolsProbe, { status: "failed", detail: "host failed" })
    assert.deepEqual(inputs.skillsProbe, { status: "unavailable" })
    assert.deepEqual(inputs.modelsProbe, { status: "failed", detail: "providers failed" })
    assert.deepEqual(inputs.skills, [])
    assert.deepEqual(inputs.models, [])
  })
})
