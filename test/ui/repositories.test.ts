import assert from "node:assert/strict"
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import path from "node:path"
import { describe, it } from "node:test"
import {
  ConfigPreviewResponseSchema,
  ConfigSaveResponseSchema,
  ErrorEnvelopeSchema,
  RepositoriesResponseSchema,
} from "../../src/ui/contracts/index.ts"
import { UiRuntime } from "../../src/ui/server/index.ts"
import { exchangeToken, fakeHost, portOf, request, type ResponseResult } from "./helpers.ts"
import { makeWorkspace, type WorkspaceFixture } from "./project-fixtures.ts"

interface Api {
  get(path: string, cookie?: string, method?: string, extraHeaders?: Record<string, string>): Promise<ResponseResult>
  post(path: string, cookie: string | undefined, body?: unknown, method?: string, extraHeaders?: Record<string, string>): Promise<ResponseResult>
}

async function connect(runtime: UiRuntime): Promise<{ api: Api; cookie: string; port: number; origin: string }> {
  const opened = await runtime.open()
  const port = portOf(opened.url)
  const { cookie } = await exchangeToken(opened.url)
  const origin = `http://127.0.0.1:${port}`
  const api: Api = {
    get(pathname, activeCookie, method = "GET", extraHeaders = {}) {
      return request({ port, method, path: pathname, headers: { ...(activeCookie ? { Cookie: activeCookie } : {}), ...extraHeaders } })
    },
    post(pathname, activeCookie, body, method = "POST", extraHeaders = {}) {
      return request({
        port,
        method,
        path: pathname,
        headers: { ...(activeCookie ? { Cookie: activeCookie } : {}), ...extraHeaders },
        ...(body !== undefined ? { body: body as Record<string, unknown> } : {}),
      })
    },
  }
  return { api, cookie, port, origin }
}

function runtimeFor(workspace: WorkspaceFixture): UiRuntime {
  return new UiRuntime(fakeHost(), {
    env: workspace.env,
    home: workspace.home,
    browseRoots: [{ label: "Home", kind: "home", path: workspace.home }],
    registryPath: workspace.registryPath,
  })
}

function writeFile(dir: string, relative: string, content: unknown): void {
  const file = path.join(dir, relative)
  mkdirSync(path.dirname(file), { recursive: true })
  writeFileSync(file, typeof content === "string" ? content : JSON.stringify(content, null, 2))
}

function writeRegistry(ws: WorkspaceFixture, projects: Array<{ id: string; name: string; path: string; kind: "single" | "hub" }>): void {
  writeFile(path.dirname(ws.registryPath), path.basename(ws.registryPath), JSON.stringify({
    version: 1,
    activeProjectId: projects[0]?.id ?? null,
    projects,
  }))
}

function errorOf(response: ResponseResult) {
  return ErrorEnvelopeSchema.parse(response.json()).error
}

function hubFixture(ws: WorkspaceFixture) {
  const dir = path.join(ws.work, "hub")
  writeFile(dir, ".dev-rover/config.jsonc", "// keep project comment\n{\n  \"tracker\": { \"adapter\": \"local-md\" },\n  \"repos\": { \"discovery\": { \"roots\": [\"repos\"] } }\n}\n")
  for (const [name, branch] of [["web", "develop"], ["api", "main"]] as const) {
    writeFile(dir, `repos/${name}/.git/HEAD`, `ref: refs/heads/${branch}\n`)
  }
  writeFile(dir, "repos/web/package.json", { scripts: { lint: "eslint .", test: "node --test" } })
  writeFile(dir, "repos/web/.dev-rover/repo.jsonc", "// web repo comment\n{\n  \"checks\": [{ \"id\": \"test\", \"run\": \"vitest\" }]\n}\n")
  writeFile(dir, "repos/api/pom.xml", "<project/>")
  writeRegistry(ws, [{ id: "p_hub", name: "hub", path: dir, kind: "hub" }])
  return dir
}

describe("Repositories HTTP API", () => {
  it("requires authentication, exact Host/Origin, session and allows only GET read and POST preview", async () => {
    const ws = makeWorkspace()
    hubFixture(ws)
    const runtime = runtimeFor(ws)
    try {
      const { api, cookie, port, origin } = await connect(runtime)
      assert.equal((await api.get("/api/projects/p_hub/repositories")).status, 401)
      assert.equal((await api.post("/api/projects/p_hub/repositories/preview", undefined, { edits: [] })).status, 401)
      assert.equal((await request({ port, path: "/api/projects/p_hub/repositories", host: "evil.example", headers: { Cookie: cookie } })).status, 403)
      assert.equal((await request({ port, method: "POST", path: "/api/projects/p_hub/repositories/preview", origin: "http://evil.example", headers: { Cookie: cookie }, body: { edits: [] } })).status, 403)
      const wrongRead = await api.post("/api/projects/p_hub/repositories", cookie, {})
      assert.equal(wrongRead.status, 405)
      assert.equal(wrongRead.headers.allow, "GET")
      const wrongPreview = await api.get("/api/projects/p_hub/repositories/preview", cookie)
      assert.equal(wrongPreview.status, 405)
      assert.equal(wrongPreview.headers.allow, "POST")
      assert.equal((await request({ port, method: "GET", path: "/api/projects/p_hub/repositories", headers: { Cookie: cookie }, origin })).status, 200)
      assert.ok(origin.startsWith("http://127.0.0.1:"))
    } finally {
      await runtime.dispose()
    }
  })

  it("returns the repository read model and rejects unsafe selectors, unknown repositories and unsupported parameters", async () => {
    const ws = makeWorkspace()
    hubFixture(ws)
    const runtime = runtimeFor(ws)
    try {
      const { api, cookie } = await connect(runtime)
      const read = await api.get("/api/projects/p_hub/repositories", cookie)
      assert.equal(read.status, 200)
      const body = RepositoriesResponseSchema.parse(read.json())
      assert.deepEqual(body.repositories.map((repo) => [repo.id, repo.kind, repo.path]), [
        ["hub", "root", "."],
        ["api", "child", "repos/api"],
        ["web", "child", "repos/web"],
      ])
      const selected = await api.get("/api/projects/p_hub/repositories?repo=web", cookie)
      assert.equal(selected.status, 200)
      const selectedBody = RepositoriesResponseSchema.parse(selected.json())
      assert.equal(selectedBody.selectedRepository, "web")
      assert.equal(selectedBody.repositories.find((repo) => repo.id === "web")?.targetBranch.effective, "develop")
      assert.equal(selectedBody.repositories.find((repo) => repo.id === "web")?.checks.find((check) => check.id === "test")?.source, "repos/web/.dev-rover/repo.jsonc")

      const unsafe = await api.get("/api/projects/p_hub/repositories?repo=..%2Fweb", cookie)
      assert.equal(unsafe.status, 400)
      assert.equal(errorOf(unsafe).code, "VALIDATION_ERROR")
      const unsafeName = await api.get("/api/projects/p_hub/repositories?repo=repos%2Fweb", cookie)
      assert.equal(unsafeName.status, 400)
      const unknown = await api.get("/api/projects/p_hub/repositories?repo=gamma", cookie)
      assert.equal(unknown.status, 404)
      assert.equal(errorOf(unknown).code, "NOT_FOUND")
      const missing = await api.get("/api/projects/p_missing/repositories", cookie)
      assert.equal(missing.status, 404)
      const extra = await api.get("/api/projects/p_hub/repositories?path=repos", cookie)
      assert.equal(extra.status, 400)
      const badId = await api.get("/api/projects/bad%2Fid/repositories", cookie)
      assert.equal(badId.status, 400)
    } finally {
      await runtime.dispose()
    }
  })

  it("rescans draft discovery edits in memory and rejects escaping roots with 422 and no writes", async () => {
    const ws = makeWorkspace()
    const dir = hubFixture(ws)
    writeFile(dir, "services/alpha/.git/HEAD", "ref: refs/heads/main\n")
    const projectFile = path.join(dir, ".dev-rover", "config.jsonc")
    const original = readFileSync(projectFile, "utf8")
    const runtime = runtimeFor(ws)
    try {
      const { api, cookie } = await connect(runtime)
      const preview = await api.post("/api/projects/p_hub/repositories/preview", cookie, {
        edits: [{ kind: "set", layer: "project", path: "repos.discovery.roots", value: ["repos", "services"] }],
      })
      assert.equal(preview.status, 200)
      const body = RepositoriesResponseSchema.parse(preview.json())
      assert.ok(body.repositories.some((repo) => repo.id === "alpha"))
      assert.equal(readFileSync(projectFile, "utf8"), original, "preview never writes")

      const escape = await api.post("/api/projects/p_hub/repositories/preview", cookie, {
        edits: [{ kind: "set", layer: "project", path: "repos.discovery.roots", value: ["../outside"] }],
      })
      assert.equal(escape.status, 422)
      const error = errorOf(escape)
      assert.equal(error.code, "CONFIG_INVALID")
      assert.ok(error.details?.some((detail) => detail.path === "repos.discovery.roots"))
      assert.equal(readFileSync(projectFile, "utf8"), original, "rejected candidate never touches files")

      const invalidBody = await api.post("/api/projects/p_hub/repositories/preview", cookie, { edits: [{ kind: "set", layer: "local", path: "run.review_gate", value: "all" }] })
      assert.equal(invalidBody.status, 400)
      const invalidSchema = await api.post("/api/projects/p_hub/repositories/preview", cookie, { edits: "nope" })
      assert.equal(invalidSchema.status, 400)
    } finally {
      await runtime.dispose()
    }
  })

  it("previews and saves multi-file repository edits preserving JSONC and reloads effective values", async () => {
    const ws = makeWorkspace()
    const dir = hubFixture(ws)
    const runtime = runtimeFor(ws)
    try {
      const { api, cookie } = await connect(runtime)
      const edits = [
        { kind: "set" as const, layer: "project" as const, path: "repos.discovery.aliases", value: { portal: "web" } },
        { kind: "set" as const, layer: "repo" as const, path: "vcs.main_branch", value: "trunk" },
        { kind: "set" as const, layer: "repo" as const, path: "worktree.run", value: "npm ci" },
        { kind: "set" as const, layer: "repo" as const, path: "checks", value: [{ id: "test", run: "vitest --run" }, { id: "e2e", run: "playwright test" }] },
      ]
      const preview = await api.post("/api/projects/p_hub/config/preview?repo=web", cookie, { edits })
      assert.equal(preview.status, 200)
      const previewBody = ConfigPreviewResponseSchema.parse(preview.json())
      assert.equal(previewBody.valid, true)
      assert.deepEqual(previewBody.affectedFiles.map((file) => [file.layer, file.operation, file.source]), [
        ["project", "update", ".dev-rover/config.jsonc"],
        ["repo", "update", "repos/web/.dev-rover/repo.jsonc"],
      ])
      assert.match(previewBody.affectedFiles[0]!.diff, /portal/)
      assert.match(previewBody.affectedFiles[1]!.diff, /"main_branch": "trunk"/)
      assert.match(previewBody.affectedFiles[1]!.diff, /"e2e"/)
      assert.equal(existsSync(path.join(dir, "repos/web/.dev-rover/repo.jsonc")), true)

      const saved = await api.post("/api/projects/p_hub/config/save?repo=web", cookie, { edits, expectedRevisions: previewBody.revisions })
      assert.equal(saved.status, 200, saved.body)
      const savedBody = ConfigSaveResponseSchema.parse(saved.json())
      assert.equal(savedBody.status, "saved")
      if (savedBody.status !== "saved") return
      assert.deepEqual(savedBody.files.map((file) => [file.layer, file.status]), [["project", "replaced"], ["repo", "replaced"]])
      const projectText = readFileSync(path.join(dir, ".dev-rover/config.jsonc"), "utf8")
      assert.match(projectText, /^\/\/ keep project comment/m)
      assert.match(projectText, /"portal": "web"/)
      const repoText = readFileSync(path.join(dir, "repos/web/.dev-rover/repo.jsonc"), "utf8")
      assert.match(repoText, /^\/\/ web repo comment/m)
      assert.match(repoText, /"trunk"/)
      assert.match(repoText, /"run": "npm ci"/)

      const reloaded = RepositoriesResponseSchema.parse((await api.get("/api/projects/p_hub/repositories?repo=web", cookie)).json())
      const web = reloaded.repositories.find((repo) => repo.id === "web")!
      assert.equal(web.targetBranch.effective, "trunk")
      assert.equal(web.targetBranch.source, "repos/web/.dev-rover/repo.jsonc")
      assert.equal(web.worktree.effective.run, "npm ci")
      assert.deepEqual(web.checks.map((check) => [check.id, check.run, check.source]), [
        ["lint", "npm run lint", "detected: package.json"],
        ["test", "vitest --run", "repos/web/.dev-rover/repo.jsonc"],
        ["e2e", "playwright test", "repos/web/.dev-rover/repo.jsonc"],
      ])
      assert.deepEqual(reloaded.discovery.values.aliases, { portal: "web" })
    } finally {
      await runtime.dispose()
    }
  })

  it("rejects symlinked write targets and traversal hub names without touching outside files", async () => {
    const ws = makeWorkspace()
    const dir = path.join(ws.work, "hub")
    writeFile(dir, ".dev-rover/config.jsonc", JSON.stringify({ tracker: { adapter: "local-md" }, repos: { discovery: { roots: ["repos"] } } }))
    writeFile(dir, "repos/alpha/.git/HEAD", "ref: refs/heads/main\n")
    const outside = path.join(ws.root, "outside")
    writeFile(outside, "alpha.jsonc", JSON.stringify({ vcs: { push_branch: false } }))
    const { makeDirLink } = await import("./project-fixtures.ts")
    makeDirLink(outside, path.join(dir, ".dev-rover/repos"))
    writeRegistry(ws, [{ id: "p_hub", name: "hub", path: dir, kind: "hub" }])
    const runtime = runtimeFor(ws)
    try {
      const { api, cookie } = await connect(runtime)
      const preview = await api.post("/api/projects/p_hub/config/preview?repo=alpha", cookie, {
        edits: [{ kind: "set", layer: "hub", path: "vcs.push_branch", value: true }],
      })
      assert.equal(preview.status, 400)
      assert.equal(errorOf(preview).code, "VALIDATION_ERROR")
      assert.equal(readFileSync(path.join(outside, "alpha.jsonc"), "utf8"), JSON.stringify({ vcs: { push_branch: false } }))
      for (const selector of ["..%2Falpha", "alpha%2F..%2F..%2Foutside", "alpha%5Cbeta", "alpha.jsonc"]) {
        const response = await api.get(`/api/projects/p_hub/repositories?repo=${selector}`, cookie)
        assert.ok([400, 404].includes(response.status), `${selector}: ${response.status}`)
      }
    } finally {
      await runtime.dispose()
    }
  })
})
