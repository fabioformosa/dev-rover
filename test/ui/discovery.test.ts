import assert from "node:assert/strict"
import { mkdirSync, readFileSync, writeFileSync } from "node:fs"
import path from "node:path"
import { describe, it } from "node:test"
import { DiscoverySnapshotSchema, ErrorEnvelopeSchema } from "../../src/ui/contracts/index.ts"
import { UiRuntime } from "../../src/ui/server/index.ts"
import { DISCOVERY_SECRET, makeProject } from "../support/discovery.ts"
import { exchangeToken, fakeHost, portOf, request, type FakeHostEnvironment, type ResponseResult } from "./helpers.ts"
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

function env(overrides: Partial<FakeHostEnvironment> = {}): FakeHostEnvironment {
  return {
    mcpServers: [
      { name: "tracker-mcp", title: "Tracker", status: "connected" },
      { name: "ci-mcp", status: "connected" },
      { name: "forge-mcp", status: "connected" },
      { name: "release-mcp", status: "connected" },
      { name: "signin-server", status: "auth_required", error: "401 token=host-secret-token" },
    ],
    mcpTools: {
      "tracker-mcp": ["get_issue", "move_issue", "comment_issue", "list_comments"],
      "ci-mcp": ["list_runs"],
      "forge-mcp": ["get_pull", "get_commits", "get_diff", "get_comments"],
      "release-mcp": ["publish_release"],
    },
    skills: [{ id: "test-driven-development", name: "TDD", description: "Red green refactor." }],
    providers: [{ providerID: "fake", name: "Fake", models: [{ id: "fast" }, { id: "alternate" }] }],
    ...overrides,
  }
}

function runtimeFor(host: ReturnType<typeof fakeHost>, registryPath: string, clock: () => number): UiRuntime {
  const ws = makeWorkspace()
  return new UiRuntime(host, {
    env: { XDG_CONFIG_HOME: ws.xdg, DEV_ROVER_DISCOVERY_SECRET: DISCOVERY_SECRET },
    home: ws.home,
    registryPath,
    now: clock,
  })
}

describe("discovery endpoints", () => {
  it("requires the session cookie, enforces methods/Host/Origin and returns structured 400/404 errors", async () => {
    const built = makeProject()
    const registryPath = path.join(built.root, "xdg", "dev-rover", "projects.json")
    registryFor(registryPath, built.dir)
    const runtime = runtimeFor(fakeHost({ environment: env() }), registryPath, () => Date.parse("2026-12-24T10:00:00.000Z"))
    try {
      const { api, cookie } = await connect(runtime)
      assert.equal((await api.get("/api/projects/p_app/discovery")).status, 401)
      await cookie()

      const postBase = await api.get("/api/projects/p_app/discovery", { method: "POST" })
      assert.equal(postBase.status, 405)
      assert.equal(postBase.headers.allow, "GET")
      const getRefresh = await api.get("/api/projects/p_app/discovery/refresh")
      assert.equal(getRefresh.status, 405)
      assert.equal(getRefresh.headers.allow, "POST")

      const malformed = await api.get("/api/projects/bad%21id/discovery")
      assert.equal(malformed.status, 400)
      const malformedBody = ErrorEnvelopeSchema.parse(malformed.json())
      assert.equal(malformedBody.error.code, "VALIDATION_ERROR")
      assert.equal(malformedBody.error.details?.[0]?.path, "id")

      const query = await api.get("/api/projects/p_app/discovery?repo=alpha")
      assert.equal(query.status, 400)
      assert.equal(ErrorEnvelopeSchema.parse(query.json()).error.code, "VALIDATION_ERROR")

      const unknown = await api.get("/api/projects/p_missing/discovery")
      assert.equal(unknown.status, 404)
      const unknownBody = ErrorEnvelopeSchema.parse(unknown.json())
      assert.equal(unknownBody.error.code, "NOT_FOUND")
      assert.equal(unknown.body.includes(built.dir), false)
      assert.equal(unknown.body.includes("stack"), false)

      const unexpectedBody = await api.post("/api/projects/p_app/discovery/refresh", { body: { x: 1 } })
      assert.equal(unexpectedBody.status, 400)
      assert.equal(ErrorEnvelopeSchema.parse(unexpectedBody.json()).error.code, "VALIDATION_ERROR")
      const invalidJson = await api.post("/api/projects/p_app/discovery/refresh", { body: "not json" })
      assert.equal(invalidJson.status, 400)
      const noOrigin = await api.post("/api/projects/p_app/discovery/refresh", { origin: null })
      assert.equal(noOrigin.status, 403)
      const foreignOrigin = await api.post("/api/projects/p_app/discovery/refresh", { origin: "http://evil.test" })
      assert.equal(foreignOrigin.status, 403)
      const foreignHost = await api.get("/api/projects/p_app/discovery", { host: "evil.test" })
      assert.equal(foreignHost.status, 403)
    } finally {
      await runtime.dispose()
    }
  })

  it("returns the full snapshot and a fresh snapshot on POST refresh without restarting the runtime", async () => {
    const built = makeProject()
    const registryPath = path.join(built.root, "xdg", "dev-rover", "projects.json")
    registryFor(registryPath, built.dir)
    let clock = Date.parse("2026-12-24T10:00:00.000Z")
    const host = fakeHost({ environment: env() })
    const runtime = runtimeFor(host, registryPath, () => clock)
    try {
      const { api, cookie } = await connect(runtime)
      const session = await cookie()
      const first = await api.get("/api/projects/p_app/discovery", { cookie: session })
      assert.equal(first.status, 200)
      const snapshot = DiscoverySnapshotSchema.parse(first.json())
      assert.equal(snapshot.generatedAt, "2026-12-24T10:00:00.000Z")
      assert.equal(snapshot.sections.mcp.status, "ok")
      assert.deepEqual(snapshot.sections.mcp.items.find((server) => server.name === "tracker-mcp")!.requiredBy, [{ port: "tracker", server: "tracker-mcp" }])
      assert.equal(snapshot.sections.mcp.items.find((server) => server.name === "signin-server")!.status, "auth_required")
      assert.ok(snapshot.sections.skills.items.some((skill) => skill.id === "test-driven-development" && skill.required === true))
      assert.ok(snapshot.sections.skills.items.some((skill) => skill.id === "interview-me" && skill.installed === false && skill.required === true))
      assert.deepEqual(snapshot.sections.models.configured?.find((entry) => entry.layer === "cruise"), { layer: "cruise", ref: "fake/alternate", offered: true })
      assert.ok(snapshot.sections.prerequisites.items.some((item) => item.port === "skills" && item.status === "warning" && item.action))
      assert.ok(snapshot.sections.prerequisites.items.some((item) => item.port === "tracker" && item.status === "ok" && item.action === undefined))
      assert.equal(first.body.includes(DISCOVERY_SECRET), false)
      assert.equal(first.body.includes("host-secret-token"), false)
      assert.equal(first.headers["cache-control"], "no-store")

      host.environment!.mcpTools!["tracker-mcp"]!.push("extra_tool")
      host.environment!.skills!.push({ id: "interview-me", name: "Interview me" })
      host.environment!.providers![0] = { providerID: "fake", name: "Fake", models: [{ id: "fast", name: "Fake fast" }] }
      clock += 5000
      const refreshed = await api.post("/api/projects/p_app/discovery/refresh", { cookie: session })
      assert.equal(refreshed.status, 200)
      const updated = DiscoverySnapshotSchema.parse(refreshed.json())
      assert.equal(updated.generatedAt, "2026-12-24T10:00:05.000Z")
      assert.ok(updated.sections.mcp.items.find((server) => server.name === "tracker-mcp")!.tools.includes("extra_tool"))
      assert.equal(updated.sections.skills.items.find((skill) => skill.id === "interview-me")!.installed, true)
      assert.equal(updated.sections.models.configured?.find((entry) => entry.layer === "cruise")?.offered, false)

      host.environment!.mcpServers!.push({ name: "new-server", status: "connected" })
      clock += 5000
      const getAgain = await api.get("/api/projects/p_app/discovery", { cookie: session })
      assert.equal(getAgain.status, 200)
      const third = DiscoverySnapshotSchema.parse(getAgain.json())
      assert.equal(third.generatedAt, "2026-12-24T10:00:10.000Z")
      assert.ok(third.sections.mcp.items.some((server) => server.name === "new-server"))
    } finally {
      await runtime.dispose()
    }
  })

  it("coalesces concurrent GET and refresh calls into one host query run, then starts a new run", async () => {
    const built = makeProject()
    const registryPath = path.join(built.root, "xdg", "dev-rover", "projects.json")
    registryFor(registryPath, built.dir)
    const base = fakeHost({ environment: env() })
    const calls = { servers: 0, tools: 0, skills: 0, providers: 0 }
    const host = base
    const original = {
      servers: base.listMcpServers!.bind(base),
      tools: base.listMcpTools!.bind(base),
      skills: base.listSkills!.bind(base),
      providers: base.listProviders!.bind(base),
    }
    host.listMcpServers = async () => { calls.servers++; await new Promise((resolve) => setTimeout(resolve, 25)); return original.servers() }
    host.listMcpTools = async () => { calls.tools++; await new Promise((resolve) => setTimeout(resolve, 25)); return original.tools() }
    host.listSkills = async () => { calls.skills++; await new Promise((resolve) => setTimeout(resolve, 25)); return original.skills() }
    host.listProviders = async () => { calls.providers++; await new Promise((resolve) => setTimeout(resolve, 25)); return original.providers() }
    const clock = Date.parse("2026-12-24T10:00:00.000Z")
    const runtime = runtimeFor(host, registryPath, () => clock)
    try {
      const { api, cookie } = await connect(runtime)
      const session = await cookie()
      const [getResponse, refreshResponse] = await Promise.all([
        api.get("/api/projects/p_app/discovery", { cookie: session }),
        api.post("/api/projects/p_app/discovery/refresh", { cookie: session }),
      ])
      assert.equal(getResponse.status, 200)
      assert.equal(refreshResponse.status, 200)
      const fromGet = DiscoverySnapshotSchema.parse(getResponse.json())
      const fromRefresh = DiscoverySnapshotSchema.parse(refreshResponse.json())
      assert.deepEqual(fromGet, fromRefresh)
      assert.deepEqual(calls, { servers: 1, tools: 1, skills: 1, providers: 1 })

      const next = await api.get("/api/projects/p_app/discovery", { cookie: session })
      assert.equal(next.status, 200)
      assert.deepEqual(calls, { servers: 2, tools: 2, skills: 2, providers: 2 })
    } finally {
      await runtime.dispose()
    }
  })

  it("isolates a throwing capability and a configuration failure with redacted section details", async () => {
    const built = makeProject()
    const registryPath = path.join(built.root, "xdg", "dev-rover", "projects.json")
    registryFor(registryPath, built.dir)
    const host = fakeHost({
      environment: env({ fail: { mcpTools: new Error(`list failed Authorization: Bearer ${DISCOVERY_SECRET} https://user:pass@internal.example/tools`) } }),
    })
    const runtime = runtimeFor(host, registryPath, () => Date.parse("2026-12-24T10:00:00.000Z"))
    try {
      const { api, cookie } = await connect(runtime)
      const session = await cookie()
      const response = await api.get("/api/projects/p_app/discovery", { cookie: session })
      assert.equal(response.status, 200)
      const snapshot = DiscoverySnapshotSchema.parse(response.json())
      assert.equal(snapshot.sections.mcp.status, "failed")
      assert.ok(snapshot.sections.mcp.detail)
      assert.ok(snapshot.sections.mcp.guidance)
      assert.equal(snapshot.sections.skills.status, "ok")
      assert.equal(snapshot.sections.models.status, "ok")
      assert.equal(snapshot.sections.prerequisites.status, "failed")
      assert.equal(snapshot.sections.prerequisites.items.find((item) => item.id === "tracker.adapter")?.status, "unknown")
      assert.equal(response.body.includes(DISCOVERY_SECRET), false)
      assert.equal(response.body.includes("internal.example"), false)
      assert.equal(response.body.includes("Bearer"), false)
    } finally {
      await runtime.dispose()
    }

    const broken = makeProject()
    writeFileSync(path.join(broken.dir, ".dev-rover", "config.jsonc"), JSON.stringify({
      tracker: { adapter: "local-md", options: { note: "{env:DEV_ROVER_DISCOVERY_SECRET}" } },
      run: { review_gate: "bogus" },
    }))
    const brokenRegistry = path.join(broken.root, "xdg", "dev-rover", "projects.json")
    registryFor(brokenRegistry, broken.dir)
    const brokenRuntime = runtimeFor(fakeHost({ environment: env() }), brokenRegistry, () => Date.parse("2026-12-24T10:00:00.000Z"))
    try {
      const { api, cookie } = await connect(brokenRuntime)
      const session = await cookie()
      const response = await api.get("/api/projects/p_app/discovery", { cookie: session })
      assert.equal(response.status, 200)
      const snapshot = DiscoverySnapshotSchema.parse(response.json())
      assert.equal(snapshot.sections.mcp.status, "ok")
      assert.ok(snapshot.sections.mcp.items.every((server) => server.requiredBy === undefined))
      assert.equal(snapshot.sections.skills.status, "ok")
      assert.ok(snapshot.sections.skills.items.every((skill) => skill.required === undefined))
      assert.equal(snapshot.sections.models.status, "ok")
      assert.equal(snapshot.sections.models.configured, undefined)
      assert.equal(snapshot.sections.prerequisites.status, "failed")
      assert.match(snapshot.sections.prerequisites.detail ?? "", /run\.review_gate/)
      assert.ok(snapshot.sections.prerequisites.guidance)
      assert.equal(response.body.includes(DISCOVERY_SECRET), false)
    } finally {
      await brokenRuntime.dispose()
    }
  })

  it("keeps OpenCode SDK imports and types out of contracts, application services and frontend sources", () => {
    const root = path.resolve(import.meta.dirname, "..", "..")
    const files = [
      "src/ui/contracts/discovery.ts",
      "src/ui/contracts/index.ts",
      "src/application/discovery.ts",
      "src/application/prerequisites.ts",
      "src/application/environment-project.ts",
      "src/application/skill-requirements.ts",
    ]
    for (const relative of files) {
      const text = readFileSync(path.join(root, relative), "utf8")
      assert.equal(text.includes("@opencode"), false, `${relative} must not import the OpenCode SDK namespace`)
      assert.equal(text.includes("Plugin.Context"), false, `${relative} must not use OpenCode host types`)
      for (const line of text.split(/\r?\n/)) {
        if (!line.startsWith("import")) continue
        assert.equal(line.toLowerCase().includes("opencode"), false, `${relative} must not import OpenCode: ${line}`)
      }
    }
  })
})
