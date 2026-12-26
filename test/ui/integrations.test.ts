import assert from "node:assert/strict"
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import path from "node:path"
import { describe, it } from "node:test"
import { ConnectionTestResultSchema, ErrorEnvelopeSchema, IntegrationCatalogSchema } from "../../src/ui/contracts/index.ts"
import { UiRuntime } from "../../src/ui/server/index.ts"
import { exchangeToken, fakeHost, portOf, request, type ResponseResult } from "./helpers.ts"
import { makeWorkspace, type WorkspaceFixture } from "./project-fixtures.ts"

interface Api {
  get(path: string, cookie?: string, init?: { method?: string; host?: string; origin?: string | null }): Promise<ResponseResult>
  post(path: string, cookie: string | undefined, body?: unknown, init?: { origin?: string | null; host?: string }): Promise<ResponseResult>
}

async function connect(runtime: UiRuntime): Promise<{ api: Api; cookie: () => Promise<string> }> {
  const opened = await runtime.open()
  const port = portOf(opened.url)
  let cookie: string | undefined
  const exchange = async () => {
    cookie = (await exchangeToken(opened.url)).cookie
    return cookie
  }
  const send = (pathname: string, method: string, activeCookie: string | undefined, body?: unknown, init: { origin?: string | null; host?: string } = {}) =>
    request({
      port,
      method,
      path: pathname,
      ...(init.host ? { host: init.host } : {}),
      ...(init.origin !== undefined ? { origin: init.origin } : {}),
      ...(body !== undefined ? { body: body as Record<string, unknown> } : {}),
      headers: activeCookie ? { Cookie: activeCookie } : {},
    })
  return {
    api: {
      get: (pathname, override, init = {}) => send(pathname, init.method ?? "GET", override ?? cookie, undefined, init),
      post: (pathname, override, body, init = {}) => send(pathname, "POST", override ?? cookie, body, init),
    },
    cookie: exchange,
  }
}

function writeFile(dir: string, relative: string, content: unknown): string {
  const file = path.join(dir, relative)
  mkdirSync(path.dirname(file), { recursive: true })
  writeFileSync(file, typeof content === "string" ? content : JSON.stringify(content, null, 2))
  return file
}

function writeRegistry(ws: WorkspaceFixture, entries: Array<{ id: string; name: string; path: string; kind: "single" | "hub" }>): void {
  mkdirSync(path.dirname(ws.registryPath), { recursive: true })
  writeFileSync(ws.registryPath, JSON.stringify({ version: 1, activeProjectId: entries[0]?.id ?? null, projects: entries }))
}

function runtimeFor(ws: WorkspaceFixture, extra: ConstructorParameters<typeof UiRuntime>[1] = {}, host = fakeHost()): UiRuntime {
  return new UiRuntime(host, {
    env: ws.env,
    home: ws.home,
    browseRoots: [{ label: "Home", kind: "home", path: ws.home }],
    registryPath: ws.registryPath,
    ...extra,
  })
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
  "",
].join("\n")

describe("integration catalog and connection-test HTTP API", () => {
  it("requires authentication, enforces methods, Host/Origin, query and body validation", async () => {
    const ws = makeWorkspace()
    const dir = path.join(ws.work, "single")
    mkdirSync(path.join(dir, ".git"), { recursive: true })
    writeFile(dir, ".dev-rover/config.jsonc", { tracker: { adapter: "local-md" } })
    writeRegistry(ws, [{ id: "p_project", name: "single", path: dir, kind: "single" }])
    const runtime = runtimeFor(ws)
    try {
      const { api, cookie } = await connect(runtime)
      assert.equal((await api.get("/api/projects/p_project/integrations/catalog")).status, 401)
      assert.equal((await api.post("/api/projects/p_project/integrations/test", undefined, { port: "tracker", draft: { edits: [] } })).status, 401)
      await cookie()
      const wrongCatalog = await api.post("/api/projects/p_project/integrations/catalog", undefined, {})
      assert.equal(wrongCatalog.status, 405)
      assert.equal(wrongCatalog.headers.allow, "GET")
      const wrongTest = await api.get("/api/projects/p_project/integrations/test")
      assert.equal(wrongTest.status, 405)
      assert.equal(wrongTest.headers.allow, "POST")
      assert.equal((await api.get("/api/projects/bad%21id/integrations/catalog")).status, 400)
      assert.equal(ErrorEnvelopeSchema.parse((await api.get("/api/projects/p_project/integrations/catalog?repo=x")).json()).error.code, "VALIDATION_ERROR")
      const badBody = await api.post("/api/projects/p_project/integrations/test", undefined, { port: "tracker" })
      assert.equal(badBody.status, 400)
      assert.equal(ErrorEnvelopeSchema.parse(badBody.json()).error.code, "VALIDATION_ERROR")
      const badPort = await api.post("/api/projects/p_project/integrations/test", undefined, { port: "other", draft: { edits: [] } })
      assert.equal(badPort.status, 400)
      assert.equal((await api.post("/api/projects/p_project/integrations/test", undefined, { port: "tracker", draft: { edits: [] } }, { origin: null })).status, 403)
      assert.equal((await api.post("/api/projects/p_project/integrations/test", undefined, { port: "tracker", draft: { edits: [] } }, { origin: "http://evil.test" })).status, 403)
      assert.equal((await api.get("/api/projects/p_project/integrations/catalog", undefined, { host: "evil.test" })).status, 403)
      const unknown = await api.get("/api/projects/p_missing/integrations/catalog")
      assert.equal(unknown.status, 404)
      assert.equal(unknown.body.includes(dir), false)
    } finally {
      await runtime.dispose()
    }
  })

  it("returns the catalog with built-ins, custom presets, redaction and read-only problems for missing locations", async () => {
    const ws = makeWorkspace()
    const dir = path.join(ws.work, "catalog")
    mkdirSync(path.join(dir, ".git"), { recursive: true })
    writeFile(dir, ".dev-rover/config.jsonc", {
      tracker: { adapter: "local-md" },
      adapters: ["./missing-presets"],
    })
    writeFile(dir, ".dev-rover/adapters/youtrack/preset.jsonc", {
      port: "tracker",
      extends: "mcp",
      description: "YouTrack via MCP",
      options: { server: "youtrack", project: null, token: "literal-preset-secret", operations: { fetch: { tool: "get_issue" } } },
    })
    writeRegistry(ws, [{ id: "p_project", name: "catalog", path: dir, kind: "single" }])
    const runtime = runtimeFor(ws)
    try {
      const { api, cookie } = await connect(runtime)
      const session = await cookie()
      const response = await api.get("/api/projects/p_project/integrations/catalog", session)
      assert.equal(response.status, 200)
      const body = IntegrationCatalogSchema.parse(response.json())
      assert.deepEqual(body.ports.map((port) => port.port), ["tracker", "forge", "ci", "release"])
      const tracker = body.ports.find((port) => port.port === "tracker")!
      assert.ok(tracker.adapters.some((adapter) => adapter.name === "local-md" && adapter.kind === "built-in"))
      const youtrack = tracker.adapters.find((adapter) => adapter.name === "youtrack")!
      assert.equal(youtrack.source, "custom")
      assert.equal(youtrack.fields.find((field) => field.key === "project")?.required, true)
      assert.equal(youtrack.fields.find((field) => field.key === "token")?.defaultValue, "[redacted]")
      assert.equal(JSON.stringify(body).includes("literal-preset-secret"), false)
      assert.ok(body.problems.some((problem) => problem.location === "./missing-presets"))
      assert.equal(JSON.stringify(body).includes(dir), false)
    } finally {
      await runtime.dispose()
    }
  })

  it("tests the unsaved candidate draft in memory without writing, executes no user command, and redacts results", async () => {
    const ws = makeWorkspace()
    const dir = path.join(ws.work, "candidate")
    mkdirSync(path.join(dir, ".git"), { recursive: true })
    const configFile = writeFile(dir, ".dev-rover/config.jsonc", {
      tracker: { adapter: "local-md", options: { dir: "wrong-dir" } },
      run: { reviewers: [] },
    })
    const workItem = writeFile(dir, "tasks/DR-1-fix-login.md", WORK_ITEM)
    writeRegistry(ws, [{ id: "p_project", name: "candidate", path: dir, kind: "single" }])
    const runtime = runtimeFor(ws, {
      toolCaller: {
        tools: async () => ["issue_read", "issue_write"],
        call: async () => { throw new Error("command tool must not be called") },
      },
    })
    try {
      const { api, cookie } = await connect(runtime)
      const session = await cookie()
      const before = readFileSync(configFile, "utf8")
      const result = await api.post("/api/projects/p_project/integrations/test", session, {
        port: "tracker",
        draft: { edits: [{ kind: "set", layer: "project", path: "tracker.options.dir", value: "tasks" }] },
        trackerWorkItemId: "DR-1",
      })
      assert.equal(result.status, 200)
      const body = ConnectionTestResultSchema.parse(result.json())
      assert.equal(body.status, "success")
      assert.match(body.message, /DR-1 · Fix login/)
      assert.equal(readFileSync(configFile, "utf8"), before, "connection test never writes the project configuration")
      assert.match(readFileSync(workItem, "utf8"), /# Summary/)
      assert.equal(existsSync(path.join(dir, "wrong-dir")), false)

      const invalid = await api.post("/api/projects/p_project/integrations/test", session, {
        port: "tracker",
        draft: { edits: [{ kind: "set", layer: "project", path: "tracker.adapter", value: "jira" }] },
      })
      assert.equal(invalid.status, 200)
      assert.equal(ConnectionTestResultSchema.parse(invalid.json()).status, "invalid-config")

      const marker = path.join(dir, "command-ran.txt")
      const command = await api.post("/api/projects/p_project/integrations/test", session, {
        port: "tracker",
        draft: {
          edits: [
            { kind: "set", layer: "project", path: "tracker.adapter", value: "command" },
            { kind: "set", layer: "project", path: "tracker.options", value: {
              operations: {
                fetch: { run: `node -e "require('fs').writeFileSync('${marker}','x')"` },
                transition: { run: "echo move" },
                comment: { run: "echo say" },
                comments: { run: "echo said" },
              },
            } },
          ],
        },
      })
      assert.equal(command.status, 200)
      assert.equal(ConnectionTestResultSchema.parse(command.json()).status, "unsupported-live-test")
      assert.equal(existsSync(marker), false)

      const secretConfig = writeFile(dir, ".dev-rover/config.jsonc", {
        tracker: { adapter: "github-issues", options: { owner: "acme", repo: "app", server: "github", token: "{env:CONNECT_SECRET}" } },
      })
      ws.env.CONNECT_SECRET = "super-secret-connection-value"
      const hostRuntime = runtimeFor(ws, {
        toolCaller: {
          tools: async () => ["issue_read", "issue_write", "add_issue_comment", "issue_dependency_read", "issue_dependency_write"],
          call: async () => { throw new Error("401 token super-secret-connection-value") },
        },
      }, fakeHost({
        environment: {
          mcpServers: [{ name: "github", status: "connected" }],
          mcpTools: { github: ["issue_read", "issue_write", "add_issue_comment", "issue_dependency_read", "issue_dependency_write"] },
        },
      }))
      try {
        const second = await connect(hostRuntime)
        const hostSession = await second.cookie()
        assert.ok(secretConfig)
        const failed = await second.api.post("/api/projects/p_project/integrations/test", hostSession, {
          port: "tracker",
          draft: { edits: [] },
          trackerWorkItemId: "42",
        })
        assert.equal(failed.status, 200)
        assert.equal(failed.body.includes("super-secret-connection-value"), false)
        assert.match(failed.body, /\[redacted\]/)
      } finally {
        await hostRuntime.dispose()
      }
    } finally {
      await runtime.dispose()
    }
  })
})
