import assert from "node:assert/strict"
import { mkdirSync, writeFileSync } from "node:fs"
import path from "node:path"
import { describe, it } from "node:test"
import { staticSchemaPaths } from "../../src/application/config-catalog.ts"
import { ConfigResponseSchema } from "../../src/ui/contracts/index.ts"
import { UiRuntime } from "../../src/ui/server/index.ts"
import { exchangeToken, fakeHost, portOf, request, type ResponseResult } from "./helpers.ts"
import { makeWorkspace, type WorkspaceFixture } from "./project-fixtures.ts"

interface Api {
  get(path: string, cookie?: string, method?: string): Promise<ResponseResult>
}

async function connect(runtime: UiRuntime): Promise<{ api: Api; exchange: () => Promise<string> }> {
  const opened = await runtime.open()
  const port = portOf(opened.url)
  let cookie: string | undefined
  const exchange = async () => {
    const exchanged = await exchangeToken(opened.url)
    cookie = exchanged.cookie
    return cookie
  }
  const api = {
    get(pathname: string, overrideCookie?: string, method = "GET") {
      const activeCookie = overrideCookie ?? cookie
      return request({
        port,
        method,
        path: pathname,
        headers: activeCookie ? { Cookie: activeCookie } : {},
      })
    },
  }
  return { api, exchange }
}

function runtimeFor(workspace: WorkspaceFixture): UiRuntime {
  return new UiRuntime(fakeHost(), {
    env: workspace.env,
    home: workspace.home,
    browseRoots: [{ label: "Home", kind: "home", path: workspace.home }],
    registryPath: workspace.registryPath,
  })
}

function writeRegistry(workspace: WorkspaceFixture, projects: Array<{ id: string; name: string; path: string; kind: "single" | "hub" }>): void {
  mkdirSync(path.dirname(workspace.registryPath), { recursive: true })
  writeFileSync(workspace.registryPath, JSON.stringify({ version: 1, activeProjectId: projects[0]?.id ?? null, projects }))
}

function writeConfig(dir: string, relative: string, content: unknown): void {
  const file = path.join(dir, relative)
  mkdirSync(path.dirname(file), { recursive: true })
  writeFileSync(file, typeof content === "string" ? content : JSON.stringify(content))
}

describe("GET /api/projects/{projectId}/config", () => {
  it("requires the session cookie and rejects non-GET with 405 and Allow GET", async () => {
    const ws = makeWorkspace()
    const dir = path.join(ws.work, "single")
    mkdirSync(path.join(dir, ".git"), { recursive: true })
    writeRegistry(ws, [{ id: "p_single", name: "single", path: dir, kind: "single" }])
    const runtime = runtimeFor(ws)
    try {
      const { api, exchange } = await connect(runtime)
      const unauthenticated = await api.get("/api/projects/p_single/config")
      assert.equal(unauthenticated.status, 401)
      const cookie = await exchange()
      for (const method of ["POST", "PUT", "PATCH", "DELETE"]) {
        const response = await api.get("/api/projects/p_single/config", cookie, method)
        assert.equal(response.status, 405)
        assert.equal(response.headers.allow, "GET")
      }
    } finally {
      await runtime.dispose()
    }
  })

  it("returns 200 ok with every static schema property, provenance, explicit-default distinction and redaction", async () => {
    const ws = makeWorkspace()
    const dir = path.join(ws.work, "configured")
    mkdirSync(path.join(dir, ".git"), { recursive: true })
    writeConfig(dir, ".dev-rover/config.jsonc", {
      tracker: { adapter: "local-md", options: { dir: "tasks", token: "plain-secret-token", note: "{env:DEV_ROVER_SECRET}" } },
      run: { max_dev_turns: 3, review_gate: "all" },
    })
    writeConfig(dir, ".dev-rover/config.local.jsonc", { run: { review_gate: "none" } })
    writeConfig(dir, ".dev-rover/repo.jsonc", { checks: [{ id: "leaky", run: "echo {env:DEV_ROVER_SECRET}" }] })
    writeConfig(ws.xdg, "dev-rover/config.jsonc", { run: { max_dev_turns: 5 } })
    writeRegistry(ws, [{ id: "p_single", name: "configured", path: dir, kind: "single" }])
    ws.env.DEV_ROVER_SECRET = "super-secret-value"
    const runtime = runtimeFor(ws)
    try {
      const { api, exchange } = await connect(runtime)
      const cookie = await exchange()
      const response = await api.get("/api/projects/p_single/config", cookie)
      assert.equal(response.status, 200)
      const body = ConfigResponseSchema.parse(response.json())
      assert.equal(body.status, "ok")
      assert.equal(body.context.kind, "single")
      assert.equal(body.context.repository?.name, "configured")
      assert.equal(body.context.repositoryPending, false)
      assert.deepEqual(body.tabs.map((tab) => [tab.id, tab.label, tab.layers]), [
        ["global", "Global", ["user"]],
        ["project", "Project", ["project"]],
        ["local", "Local", ["local"]],
        ["repo", "Repo", ["detected", "hub", "repo"]],
      ])
      const layers = new Map(body.layers.map((layer) => [layer.id, layer]))
      assert.equal(layers.get("user")?.present, true)
      assert.equal(layers.get("project")?.present, true)
      assert.equal(layers.get("local")?.present, true)
      const paths = new Set(body.properties.map((row) => row.path))
      for (const staticPath of staticSchemaPaths().filter((at) => !at.includes("[]"))) {
        assert.ok(paths.has(staticPath), `the API returns ${staticPath}`)
      }
      const gate = body.properties.find((row) => row.path === "run.review_gate")!
      assert.equal(gate.value, "none")
      assert.equal(gate.source, ".dev-rover/config.local.jsonc")
      assert.equal(gate.explicitlyConfigured, true)
      assert.equal(gate.explicitlySetToDefault, false)
      assert.deepEqual(gate.provenance.map((entry) => [entry.layer, entry.value, entry.isEffective]), [
        ["project", "all", false],
        ["local", "none", true],
      ])
      assert.equal(gate.overridden, true)
      const turns = body.properties.find((row) => row.path === "run.max_dev_turns")!
      assert.equal(turns.value, 3)
      assert.equal(turns.explicitlyConfigured, true)
      assert.equal(turns.explicitlySetToDefault, true)
      assert.deepEqual(turns.provenance.map((entry) => [entry.layer, entry.value, entry.isEffective]), [
        ["user", 5, false],
        ["project", 3, true],
      ])
      const inherited = body.properties.find((row) => row.path === "run.turn_idle_timeout")!
      assert.equal(inherited.explicitlyConfigured, false)
      assert.equal(inherited.explicitlySetToDefault, false)
      assert.equal(inherited.source, "default")
      const token = body.properties.find((row) => row.path === "tracker.options.token")!
      assert.equal(token.redacted, true)
      assert.equal(token.value, "[redacted]")
      assert.equal(token.provenance[0]?.value, "[redacted]")
      assert.equal(response.body.includes("plain-secret-token"), false, "credential never appears in the response")
      assert.equal(response.body.includes("super-secret-value"), false, "substituted secret never appears in the response")
      assert.equal(body.properties.find((row) => row.path === "tracker.options.note")?.value, "[redacted]")
      const check = body.properties.find((row) => row.path === "checks.leaky")!
      assert.match(check.description, /\[redacted\]/)
      assert.equal(check.description.includes("super-secret-value"), false, "substituted secret never appears in a dynamic check description")
      assert.equal(body.properties.find((row) => row.path === "tracker.options.dir")?.value, "tasks")
      assert.equal(body.properties.find((row) => row.path === "tracker.options.dir")?.adapter?.known, true)
    } finally {
      await runtime.dispose()
    }
  })

  it("reads the Global layer from the configured home when XDG_CONFIG_HOME is unset", async () => {
    const ws = makeWorkspace()
    const dir = path.join(ws.work, "home-config")
    mkdirSync(path.join(dir, ".git"), { recursive: true })
    writeConfig(dir, ".dev-rover/config.jsonc", { tracker: { adapter: "local-md" } })
    const userConfig = path.join(ws.home, ".config", "dev-rover", "config.jsonc")
    writeConfig(ws.home, ".config/dev-rover/config.jsonc", { run: { max_dev_turns: 7, review_gate: "all" } })
    writeRegistry(ws, [{ id: "p_home", name: "home-config", path: dir, kind: "single" }])
    const runtime = new UiRuntime(fakeHost(), {
      env: {},
      home: ws.home,
      browseRoots: [{ label: "Home", kind: "home", path: ws.home }],
      registryPath: ws.registryPath,
    })
    try {
      const { api, exchange } = await connect(runtime)
      const cookie = await exchange()
      const response = await api.get("/api/projects/p_home/config", cookie)
      assert.equal(response.status, 200)
      const body = ConfigResponseSchema.parse(response.json())
      const userLayer = body.layers.find((layer) => layer.id === "user")!
      assert.equal(userLayer.present, true)
      assert.equal(userLayer.source, userConfig)
      const turns = body.properties.find((row) => row.path === "run.max_dev_turns")!
      assert.equal(turns.value, 7)
      assert.equal(turns.source, userConfig)
      assert.equal(turns.explicitlyConfigured, true)
      assert.deepEqual(turns.provenance.map((entry) => [entry.layer, entry.source, entry.value, entry.isEffective]), [
        ["user", userConfig, 7, true],
      ])
      assert.equal(body.properties.find((row) => row.path === "run.review_gate")?.value, "all")
    } finally {
      await runtime.dispose()
    }
  })

  it("returns unconfigured with defaults inventory and guidance, and configured hubs pending until a repo is selected", async () => {
    const ws = makeWorkspace()
    const plain = path.join(ws.work, "plain")
    mkdirSync(path.join(plain, ".git"), { recursive: true })
    const hub = path.join(ws.work, "hub")
    for (const repo of ["alpha", "beta"]) mkdirSync(path.join(hub, "repos", repo, ".git"), { recursive: true })
    writeConfig(hub, ".dev-rover/config.jsonc", { tracker: { adapter: "local-md" } })
    writeConfig(hub, ".dev-rover/repos/alpha.jsonc", { vcs: { push_branch: false } })
    writeConfig(path.join(hub, "repos", "alpha"), ".dev-rover/repo.jsonc", { vcs: { main_branch: "trunk" }, checks: [{ id: "unit", run: "npm test" }] })
    writeRegistry(ws, [
      { id: "p_plain", name: "plain", path: plain, kind: "single" },
      { id: "p_hub", name: "hub", path: hub, kind: "hub" },
    ])
    const runtime = runtimeFor(ws)
    try {
      const { api, exchange } = await connect(runtime)
      const cookie = await exchange()
      const unconfigured = await api.get("/api/projects/p_plain/config", cookie)
      assert.equal(unconfigured.status, 200)
      const unconfiguredBody = ConfigResponseSchema.parse(unconfigured.json())
      assert.equal(unconfiguredBody.status, "unconfigured")
      assert.match(unconfiguredBody.guidance ?? "", /no \.dev-rover\/config\.jsonc/)
      assert.equal(unconfiguredBody.properties.find((row) => row.path === "run.review_gate")?.value, "must-fix")
      assert.equal(unconfiguredBody.properties.find((row) => row.path === "run.review_gate")?.source, "default")

      const pending = await api.get("/api/projects/p_hub/config", cookie)
      assert.equal(pending.status, 200)
      const pendingBody = ConfigResponseSchema.parse(pending.json())
      assert.equal(pendingBody.status, "repository-pending")
      assert.equal(pendingBody.context.repository, null)
      assert.equal(pendingBody.context.repositoryPending, true)
      assert.deepEqual(pendingBody.context.repositories.map((repo) => repo.name), ["alpha", "beta"])
      assert.equal(pendingBody.properties.find((row) => row.path === "vcs.main_branch")?.source, "default")

      const selected = await api.get("/api/projects/p_hub/config?repo=alpha", cookie)
      assert.equal(selected.status, 200)
      const selectedBody = ConfigResponseSchema.parse(selected.json())
      assert.equal(selectedBody.status, "ok")
      assert.equal(selectedBody.context.repository?.name, "alpha")
      assert.equal(selectedBody.properties.find((row) => row.path === "vcs.main_branch")?.value, "trunk")
      assert.equal(selectedBody.properties.find((row) => row.path === "vcs.push_branch")?.value, false)
      assert.equal(selectedBody.properties.find((row) => row.path === "vcs.push_branch")?.source, ".dev-rover/repos/alpha.jsonc")
      assert.equal(selectedBody.properties.find((row) => row.path === "checks")?.source, "repos/alpha/.dev-rover/repo.jsonc")
      assert.equal(selectedBody.properties.find((row) => row.path === "checks_mode")?.value, "replace")
      assert.equal(selectedBody.properties.find((row) => row.path === "checks_mode")?.source, "default")
    } finally {
      await runtime.dispose()
    }
  })

  it("returns 422 with redacted property-level issues for invalid configuration files", async () => {
    const ws = makeWorkspace()
    const dir = path.join(ws.work, "broken")
    mkdirSync(path.join(dir, ".git"), { recursive: true })
    writeConfig(dir, ".dev-rover/config.jsonc", `{ "tracker": { "adapter": "local-md", "options": { "token": "{env:DEV_ROVER_SECRET}" } }, "run": { "review_gate": "bogus" } }`)
    writeRegistry(ws, [{ id: "p_broken", name: "broken", path: dir, kind: "single" }])
    ws.env.DEV_ROVER_SECRET = "super-secret-value"
    const runtime = runtimeFor(ws)
    try {
      const { api, exchange } = await connect(runtime)
      const cookie = await exchange()
      const response = await api.get("/api/projects/p_broken/config", cookie)
      assert.equal(response.status, 422)
      const body = response.json<{ error: { code: string; message: string; details: Array<{ path: string; message: string }> } }>()
      assert.equal(body.error.code, "CONFIG_INVALID")
      assert.ok(body.error.details.some((detail) => detail.path === "run.review_gate" && /must be one of/.test(detail.message)))
      assert.equal(response.body.includes("super-secret-value"), false, "secret values never appear in error text")
      assert.equal(response.body.includes("stack"), false)
    } finally {
      await runtime.dispose()
    }
  })

  it("returns 404 for unknown project or repository and 400 for unsafe or malformed selectors and query parameters", async () => {
    const ws = makeWorkspace()
    const hub = path.join(ws.work, "hub")
    mkdirSync(path.join(hub, "repos", "alpha", ".git"), { recursive: true })
    writeConfig(hub, ".dev-rover/config.jsonc", { tracker: { adapter: "local-md" } })
    writeRegistry(ws, [{ id: "p_hub", name: "hub", path: hub, kind: "hub" }])
    const runtime = runtimeFor(ws)
    try {
      const { api, exchange } = await connect(runtime)
      const cookie = await exchange()
      assert.equal((await api.get("/api/projects/p_unknown/config", cookie)).status, 404)
      assert.equal((await api.get("/api/projects/p_hub/config?repo=gamma", cookie)).status, 404)
      const unsafe = ["..%2Fsecret", "a%2Fb", "a%5Cb", "..", ".hidden", "C%3A%5Csecret", ""]
      for (const selector of unsafe) {
        const response = await api.get(`/api/projects/p_hub/config?repo=${selector}`, cookie)
        assert.equal(response.status, 400, `selector ${JSON.stringify(selector)} is rejected`, )
        assert.equal(response.json<{ error: { code: string } }>().error.code, "VALIDATION_ERROR")
      }
      assert.equal((await api.get("/api/projects/p_hub/config?repo=alpha&repo=beta", cookie)).status, 400)
      assert.equal((await api.get("/api/projects/p_hub/config?path=/etc/passwd", cookie)).status, 400)
      assert.equal((await api.get("/api/projects/p_hub/config?repo=alpha&path=x", cookie)).status, 400)
      assert.equal((await api.get("/api/projects/bad!id/config", cookie)).status, 400)
    } finally {
      await runtime.dispose()
    }
  })
})
