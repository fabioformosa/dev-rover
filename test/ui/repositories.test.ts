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
import { makeDirLink, makeWorkspace, type WorkspaceFixture } from "./project-fixtures.ts"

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

      const excluded = await api.post("/api/projects/p_hub/repositories/preview", cookie, {
        edits: [{ kind: "set", layer: "project", path: "repos.discovery.exclude", value: ["repos/api"] }],
      })
      assert.equal(excluded.status, 200)
      assert.deepEqual(RepositoriesResponseSchema.parse(excluded.json()).repositories.map((repo) => repo.id), ["hub", "web"])

      const skipped = await api.post("/api/projects/p_hub/repositories/preview", cookie, {
        edits: [{ kind: "set", layer: "project", path: "repos.discovery.skip", value: ["api"] }],
      })
      assert.equal(skipped.status, 200)
      assert.deepEqual(RepositoriesResponseSchema.parse(skipped.json()).repositories.map((repo) => repo.id), ["hub", "web"])

      const shallow = await api.post("/api/projects/p_hub/repositories/preview", cookie, {
        edits: [
          { kind: "set", layer: "project", path: "repos.discovery.roots", value: ["."] },
          { kind: "set", layer: "project", path: "repos.discovery.depth", value: 1 },
        ],
      })
      assert.equal(shallow.status, 200)
      assert.deepEqual(RepositoriesResponseSchema.parse(shallow.json()).repositories.map((repo) => repo.id), ["hub"])
      assert.equal(readFileSync(projectFile, "utf8"), original, "candidate previews never write")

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

  it("redacts resolved substitution secrets in repositories reads and previews while preserving editable check placeholders on save", async () => {
    const ws = makeWorkspace()
    ws.env.DEV_ROVER_SECRET = "super-secret-value"
    ws.env.DEV_ROVER_DISCOVERY_SECRET = "discovery-secret-value"
    const dir = path.join(ws.work, "app")
    mkdirSync(path.join(dir, ".git"), { recursive: true })
    writeFile(dir, ".dev-rover/config.jsonc", JSON.stringify({
      tracker: { adapter: "local-md" },
      repos: {
        discovery: {
          roots: ["."],
          exclude: ["{env:DEV_ROVER_DISCOVERY_SECRET}"],
          aliases: { hidden: "{env:DEV_ROVER_DISCOVERY_SECRET}" },
        },
      },
    }))
    const literalSecrets = ["literal-forge-token-value", "literal-release-token-value"]
    writeFile(dir, ".dev-rover/repo.jsonc", JSON.stringify({
      checks: [{ id: "leaky", run: "echo {env:DEV_ROVER_SECRET}" }],
      worktree: { run: "install {env:DEV_ROVER_SECRET}", watch: ["{env:DEV_ROVER_SECRET}"] },
      forge: { adapter: "github", options: { token: literalSecrets[0] } },
      release: { adapter: "command", options: { publish: "echo publish" }, params: { token: literalSecrets[1] } },
    }))
    writeRegistry(ws, [{ id: "p_app", name: "app", path: dir, kind: "single" }])
    const runtime = runtimeFor(ws)
    try {
      const { api, cookie } = await connect(runtime)
      const read = await api.get("/api/projects/p_app/repositories", cookie)
      assert.equal(read.status, 200)
      const readText = JSON.stringify(read.json())
      assert.equal(readText.includes("super-secret-value"), false)
      assert.equal(readText.includes("discovery-secret-value"), false)
      for (const secret of literalSecrets) assert.equal(readText.includes(secret), false, secret)
      assert.match(readText, /\[redacted\]/)
      const body = RepositoriesResponseSchema.parse(read.json())
      assert.deepEqual(body.discovery.values.exclude, ["[redacted]"])
      assert.equal(body.discovery.values.aliases.hidden, "[redacted]")
      const repo = body.repositories[0]!
      assert.equal(repo.checks[0]?.run, "echo [redacted]")
      assert.equal(repo.worktree.effective.run, "install [redacted]")
      assert.equal(JSON.stringify(repo.overrides).includes("super-secret-value"), false)
      assert.deepEqual(repo.overrides.find((entry) => entry.path === "checks")?.value, [
        { id: "leaky", run: "echo {env:DEV_ROVER_SECRET}" },
      ])
      assert.equal(repo.overrides.find((entry) => entry.path === "forge.options.token")?.value, "[redacted]")
      assert.equal(repo.overrides.find((entry) => entry.path === "release.params.token")?.value, "[redacted]")

      const preview = await api.post("/api/projects/p_app/repositories/preview", cookie, {
        edits: [{ kind: "set", layer: "repo", path: "vcs.main_branch", value: "trunk" }],
      })
      assert.equal(preview.status, 200)
      const previewText = JSON.stringify(preview.json())
      assert.equal(previewText.includes("super-secret-value"), false)
      assert.equal(previewText.includes("discovery-secret-value"), false)
      for (const secret of literalSecrets) assert.equal(previewText.includes(secret), false, secret)
      assert.match(previewText, /\[redacted\]/)
      const previewBody = RepositoriesResponseSchema.parse(preview.json())
      assert.deepEqual(previewBody.repositories[0]!.overrides.find((entry) => entry.path === "checks")?.value, [
        { id: "leaky", run: "echo {env:DEV_ROVER_SECRET}" },
      ])
      assert.equal(previewBody.repositories[0]!.overrides.find((entry) => entry.path === "forge.options.token")?.value, "[redacted]")
      assert.equal(previewBody.repositories[0]!.overrides.find((entry) => entry.path === "release.params.token")?.value, "[redacted]")

      const edits = [{
        kind: "set" as const,
        layer: "repo" as const,
        path: "checks",
        value: [{ id: "leaky", run: "echo {env:DEV_ROVER_SECRET}" }, { id: "extra", run: "true" }],
      }]
      const configPreview = await api.post("/api/projects/p_app/config/preview", cookie, { edits })
      assert.equal(configPreview.status, 200, configPreview.body)
      const configPreviewBody = ConfigPreviewResponseSchema.parse(configPreview.json())
      assert.equal(configPreviewBody.valid, true)
      const saved = await api.post("/api/projects/p_app/config/save", cookie, {
        edits,
        expectedRevisions: configPreviewBody.revisions,
      })
      assert.equal(saved.status, 200, saved.body)
      assert.equal(ConfigSaveResponseSchema.parse(saved.json()).status, "saved")
      const repoText = readFileSync(path.join(dir, ".dev-rover/repo.jsonc"), "utf8")
      assert.match(repoText, /\{env:DEV_ROVER_SECRET\}/)
      assert.match(repoText, /"extra"/)
      assert.equal(repoText.includes("[redacted]"), false)

      const reloaded = await api.get("/api/projects/p_app/repositories", cookie)
      assert.equal(reloaded.status, 200)
      const reloadedText = JSON.stringify(reloaded.json())
      assert.equal(reloadedText.includes("super-secret-value"), false)
      assert.equal(reloadedText.includes("discovery-secret-value"), false)
      for (const secret of literalSecrets) assert.equal(reloadedText.includes(secret), false, secret)
      const reloadedRepo = RepositoriesResponseSchema.parse(reloaded.json()).repositories[0]!
      assert.equal(reloadedRepo.checks.find((check) => check.id === "leaky")?.run, "echo [redacted]")
      assert.deepEqual(reloadedRepo.overrides.find((entry) => entry.path === "checks")?.value, [
        { id: "leaky", run: "echo {env:DEV_ROVER_SECRET}" },
        { id: "extra", run: "true" },
      ])
      assert.equal(reloadedRepo.overrides.find((entry) => entry.path === "forge.options.token")?.value, "[redacted]")
      assert.equal(reloadedRepo.overrides.find((entry) => entry.path === "release.params.token")?.value, "[redacted]")
    } finally {
      await runtime.dispose()
    }
  })

  it("keeps raw hub check placeholders in reads, previews and saved hub files while redacting effective commands", async () => {
    const ws = makeWorkspace()
    ws.env.DEV_ROVER_SECRET = "super-secret-value"
    const dir = path.join(ws.work, "hub")
    writeFile(dir, ".dev-rover/config.jsonc", JSON.stringify({
      tracker: { adapter: "local-md" },
      repos: { discovery: { roots: ["repos"] } },
    }))
    writeFile(dir, "repos/web/.git/HEAD", "ref: refs/heads/main\n")
    writeFile(dir, "repos/web/package.json", { scripts: { lint: "eslint ." } })
    const rawRun = "echo {env:DEV_ROVER_SECRET}"
    writeFile(dir, ".dev-rover/repos/web.jsonc", JSON.stringify({ checks: [{ id: "hub-secret", run: rawRun }] }))
    writeRegistry(ws, [{ id: "p_hub", name: "hub", path: dir, kind: "hub" }])
    const runtime = runtimeFor(ws)
    try {
      const { api, cookie } = await connect(runtime)
      const read = await api.get("/api/projects/p_hub/repositories?repo=web", cookie)
      assert.equal(read.status, 200, read.body)
      const readText = JSON.stringify(read.json())
      assert.equal(readText.includes("super-secret-value"), false)
      const readWeb = RepositoriesResponseSchema.parse(read.json()).repositories.find((repo) => repo.id === "web")!
      assert.deepEqual(readWeb.overrides.find((entry) => entry.layer === "hub" && entry.path === "checks")?.value, [
        { id: "hub-secret", run: rawRun },
      ])
      assert.equal(readWeb.checks.find((check) => check.id === "hub-secret")?.run, "echo [redacted]")

      const edits = [{
        kind: "set" as const,
        layer: "hub" as const,
        path: "checks",
        value: [{ id: "hub-secret", run: rawRun }, { id: "extra", run: "true" }],
      }]
      const candidate = await api.post("/api/projects/p_hub/repositories/preview?repo=web", cookie, { edits })
      assert.equal(candidate.status, 200, candidate.body)
      assert.equal(JSON.stringify(candidate.json()).includes("super-secret-value"), false)
      const candidateWeb = RepositoriesResponseSchema.parse(candidate.json()).repositories.find((repo) => repo.id === "web")!
      const candidateHub = candidateWeb.overrides.find((entry) => entry.layer === "hub" && entry.path === "checks")
      assert.deepEqual(candidateHub?.value, [{ id: "hub-secret", run: rawRun }, { id: "extra", run: "true" }])
      assert.equal(JSON.stringify(candidateHub).includes("[redacted]"), false)

      const configPreview = await api.post("/api/projects/p_hub/config/preview?repo=web", cookie, { edits })
      assert.equal(configPreview.status, 200, configPreview.body)
      const configPreviewBody = ConfigPreviewResponseSchema.parse(configPreview.json())
      assert.equal(configPreviewBody.valid, true)
      const saved = await api.post("/api/projects/p_hub/config/save?repo=web", cookie, {
        edits,
        expectedRevisions: configPreviewBody.revisions,
      })
      assert.equal(saved.status, 200, saved.body)
      assert.equal(ConfigSaveResponseSchema.parse(saved.json()).status, "saved")
      const hubText = readFileSync(path.join(dir, ".dev-rover/repos/web.jsonc"), "utf8")
      assert.match(hubText, /\{env:DEV_ROVER_SECRET\}/)
      assert.match(hubText, /"extra"/)
      assert.equal(hubText.includes("[redacted]"), false)

      const reloaded = await api.get("/api/projects/p_hub/repositories?repo=web", cookie)
      assert.equal(reloaded.status, 200)
      assert.equal(JSON.stringify(reloaded.json()).includes("super-secret-value"), false)
      const reloadedWeb = RepositoriesResponseSchema.parse(reloaded.json()).repositories.find((repo) => repo.id === "web")!
      assert.deepEqual(reloadedWeb.overrides.find((entry) => entry.layer === "hub" && entry.path === "checks")?.value, [
        { id: "hub-secret", run: rawRun },
        { id: "extra", run: "true" },
      ])
    } finally {
      await runtime.dispose()
    }
  })

  it("keeps previewing and saving when a discovery edit removes the selected child repository", async () => {
    const ws = makeWorkspace()
    const dir = hubFixture(ws)
    const projectFile = path.join(dir, ".dev-rover", "config.jsonc")
    const runtime = runtimeFor(ws)
    try {
      const { api, cookie } = await connect(runtime)
      const edits = [{ kind: "set" as const, layer: "project" as const, path: "repos.discovery.exclude", value: ["repos/web"] }]
      const candidate = await api.post("/api/projects/p_hub/repositories/preview?repo=web", cookie, { edits })
      assert.equal(candidate.status, 200, candidate.body)
      const candidateBody = RepositoriesResponseSchema.parse(candidate.json())
      assert.deepEqual(candidateBody.repositories.map((repo) => repo.id), ["hub", "api"])
      assert.equal(candidateBody.selectedRepository, null)

      const preview = await api.post("/api/projects/p_hub/config/preview?repo=web", cookie, { edits })
      assert.equal(preview.status, 200, preview.body)
      const previewBody = ConfigPreviewResponseSchema.parse(preview.json())
      assert.equal(previewBody.valid, true)
      assert.equal(previewBody.affectedFiles.some((file) => file.layer === "project"), true)
      const saved = await api.post("/api/projects/p_hub/config/save?repo=web", cookie, { edits, expectedRevisions: previewBody.revisions })
      assert.equal(saved.status, 200, saved.body)
      assert.equal(ConfigSaveResponseSchema.parse(saved.json()).status, "saved")
      assert.match(readFileSync(projectFile, "utf8"), /^\/\/ keep project comment/m)
      const reloaded = RepositoriesResponseSchema.parse((await api.get("/api/projects/p_hub/repositories", cookie)).json())
      assert.deepEqual(reloaded.repositories.map((repo) => repo.id), ["hub", "api"])
    } finally {
      await runtime.dispose()
    }
  })

  it("rejects invalid-config escaping roots and directory-link children without writing outside the project", async () => {
    const ws = makeWorkspace()
    const dir = path.join(ws.work, "hub")
    writeFile(dir, ".dev-rover/config.jsonc", JSON.stringify({
      tracker: { adapter: "local-md" },
      repos: { discovery: { roots: ["../sibling"] } },
    }))
    const siblingRepo = path.join(ws.work, "sibling", "alpha")
    writeFile(siblingRepo, ".git/HEAD", "ref: refs/heads/main\n")
    writeFile(siblingRepo, ".git/config", '[remote "origin"]\n\turl = https://github.com/acme/alpha.git\n')
    writeFile(siblingRepo, ".dev-rover/repo.jsonc", JSON.stringify({ vcs: { main_branch: "outside" } }))
    writeRegistry(ws, [{ id: "p_hub", name: "hub", path: dir, kind: "hub" }])
    const runtime = runtimeFor(ws)
    try {
      const { api, cookie } = await connect(runtime)
      const edits = [{ kind: "set" as const, layer: "project" as const, path: "repos.discovery.roots", value: ["."] }]
      const list = await api.get("/api/projects/p_hub/repositories?repo=alpha", cookie)
      assert.ok(list.status >= 400 && list.status < 500, `list status ${list.status}`)
      assert.ok(["NOT_FOUND", "VALIDATION_ERROR", "CONFIG_INVALID"].includes(errorOf(list).code))
      const preview = await api.post("/api/projects/p_hub/config/preview?repo=alpha", cookie, { edits })
      assert.ok(preview.status >= 400 && preview.status < 500, `preview status ${preview.status}`)
      const outsideBefore = readFileSync(path.join(siblingRepo, ".dev-rover", "repo.jsonc"), "utf8")
      const save = await api.post("/api/projects/p_hub/config/save?repo=alpha", cookie, {
        edits,
        expectedRevisions: { project: null, hub: null, repo: null, gitignore: null },
      })
      assert.ok(save.status >= 400 && save.status < 500, `save status ${save.status}`)
      assert.equal(readFileSync(path.join(siblingRepo, ".dev-rover", "repo.jsonc"), "utf8"), outsideBefore)
    } finally {
      await runtime.dispose()
    }

    const linkWs = makeWorkspace()
    const linkDir = path.join(linkWs.work, "hub")
    mkdirSync(path.join(linkDir, ".git"), { recursive: true })
    writeFile(linkDir, ".dev-rover/config.jsonc", JSON.stringify({
      tracker: { adapter: "local-md" },
      repos: { discovery: { roots: [".", "linked-child"] } },
    }))
    const outside = path.join(linkWs.root, "outside-alpha")
    writeFile(outside, ".git/HEAD", "ref: refs/heads/main\n")
    writeFile(outside, ".git/config", '[remote "origin"]\n\turl = https://github.com/acme/alpha.git\n')
    writeFile(outside, ".dev-rover/repo.jsonc", JSON.stringify({ vcs: { main_branch: "outside" } }))
    makeDirLink(outside, path.join(linkDir, "linked-child"))
    writeRegistry(linkWs, [{ id: "p_hub", name: "hub", path: linkDir, kind: "hub" }])
    const linkRuntime = runtimeFor(linkWs)
    try {
      const { api, cookie } = await connect(linkRuntime)
      const edits = [{ kind: "set" as const, layer: "project" as const, path: "repos.discovery.roots", value: ["."] }]
      const preview = await api.post("/api/projects/p_hub/config/preview?repo=alpha", cookie, { edits })
      assert.ok(preview.status >= 400 && preview.status < 500, `symlink preview status ${preview.status}`)
      const save = await api.post("/api/projects/p_hub/config/save?repo=alpha", cookie, {
        edits,
        expectedRevisions: { project: null, hub: null, repo: null, gitignore: null },
      })
      assert.ok(save.status >= 400 && save.status < 500, `symlink save status ${save.status}`)
      assert.equal(readFileSync(path.join(outside, ".dev-rover", "repo.jsonc"), "utf8"), JSON.stringify({ vcs: { main_branch: "outside" } }))
      assert.equal(existsSync(path.join(outside, ".dev-rover", "repos")), false)
    } finally {
      await linkRuntime.dispose()
    }
  })

  it("answers prototype-key repository selectors with a structured 4xx on repositories and config routes without crashing", async () => {
    const ws = makeWorkspace()
    const dir = hubFixture(ws)
    const single = path.join(ws.work, "app")
    writeFile(single, ".git/HEAD", "ref: refs/heads/main\n")
    writeFile(single, ".dev-rover/config.jsonc", JSON.stringify({ tracker: { adapter: "local-md" } }))
    writeRegistry(ws, [
      { id: "p_hub", name: "hub", path: dir, kind: "hub" },
      { id: "p_app", name: "app", path: single, kind: "single" },
    ])
    const runtime = runtimeFor(ws)
    try {
      const { api, cookie } = await connect(runtime)
      for (const selector of ["constructor", "__proto__", "toString", "valueOf", "hasOwnProperty"]) {
        for (const project of ["p_hub", "p_app"]) {
          const list = await api.get(`/api/projects/${project}/repositories?repo=${selector}`, cookie)
          assert.equal(list.status, 404, `list ${project} ${selector}: ${list.body}`)
          assert.equal(errorOf(list).code, "NOT_FOUND")
          const candidate = await api.post(`/api/projects/${project}/repositories/preview?repo=${selector}`, cookie, { edits: [] })
          assert.equal(candidate.status, 404, `repositories preview ${project} ${selector}: ${candidate.body}`)
          assert.equal(errorOf(candidate).code, "NOT_FOUND")
          const read = await api.get(`/api/projects/${project}/config?repo=${selector}`, cookie)
          assert.equal(read.status, 404, `config read ${project} ${selector}: ${read.body}`)
          assert.equal(errorOf(read).code, "NOT_FOUND")
          const preview = await api.post(`/api/projects/${project}/config/preview?repo=${selector}`, cookie, { edits: [] })
          assert.equal(preview.status, 404, `config preview ${project} ${selector}: ${preview.body}`)
          assert.equal(errorOf(preview).code, "NOT_FOUND")
          const save = await api.post(`/api/projects/${project}/config/save?repo=${selector}`, cookie, {
            edits: [],
            expectedRevisions: { project: null, hub: null, repo: null, gitignore: null },
          })
          assert.equal(save.status, 404, `config save ${project} ${selector}: ${save.body}`)
          assert.equal(errorOf(save).code, "NOT_FOUND")
        }
      }
    } finally {
      await runtime.dispose()
    }
  })

  it("redacts embedded credentials from repository origin URLs on reads and previews", async () => {
    const ws = makeWorkspace()
    const dir = path.join(ws.work, "app")
    const password = "origin-password-secret"
    const token = "origin-query-token-secret"
    writeFile(dir, ".git/HEAD", "ref: refs/heads/main\n")
    writeFile(dir, ".git/config", `[remote "origin"]\n\turl = https://oauth2:${password}@github.com/acme/app.git?token=${token}&ref=main\n`)
    writeFile(dir, ".dev-rover/config.jsonc", JSON.stringify({ tracker: { adapter: "local-md" } }))
    writeRegistry(ws, [{ id: "p_app", name: "app", path: dir, kind: "single" }])
    const runtime = runtimeFor(ws)
    try {
      const { api, cookie } = await connect(runtime)
      const expected = "https://[redacted]@github.com/acme/app.git?token=[redacted]&ref=main"
      const read = await api.get("/api/projects/p_app/repositories", cookie)
      assert.equal(read.status, 200, read.body)
      const readText = JSON.stringify(read.json())
      assert.equal(readText.includes(password), false)
      assert.equal(readText.includes(token), false)
      assert.equal(RepositoriesResponseSchema.parse(read.json()).repositories[0]?.origin, expected)

      const preview = await api.post("/api/projects/p_app/repositories/preview", cookie, {
        edits: [{ kind: "set", layer: "repo", path: "vcs.main_branch", value: "trunk" }],
      })
      assert.equal(preview.status, 200, preview.body)
      const previewText = JSON.stringify(preview.json())
      assert.equal(previewText.includes(password), false)
      assert.equal(previewText.includes(token), false)
      assert.equal(RepositoriesResponseSchema.parse(preview.json()).repositories[0]?.origin, expected)
    } finally {
      await runtime.dispose()
    }
  })
})
