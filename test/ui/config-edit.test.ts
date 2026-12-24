import assert from "node:assert/strict"
import { mkdirSync, readFileSync, writeFileSync } from "node:fs"
import path from "node:path"
import { describe, it } from "node:test"
import { ConfigPreviewResponseSchema, ConfigResponseSchema, ConfigSaveResponseSchema, ErrorEnvelopeSchema } from "../../src/ui/contracts/index.ts"
import { UiRuntime } from "../../src/ui/server/index.ts"
import { exchangeToken, fakeHost, portOf, request, type ResponseResult } from "./helpers.ts"
import { makeWorkspace, type WorkspaceFixture } from "./project-fixtures.ts"

interface Api {
  get(path: string, cookie: string, method?: string): Promise<ResponseResult>
  post(path: string, cookie: string | undefined, body?: unknown, method?: string): Promise<ResponseResult>
}

async function connect(runtime: UiRuntime): Promise<{ api: Api; cookie: string }> {
  const opened = await runtime.open()
  const port = portOf(opened.url)
  const { cookie } = await exchangeToken(opened.url)
  const api: Api = {
    get(pathname, activeCookie, method = "GET") {
      return request({ port, method, path: pathname, headers: { Cookie: activeCookie } })
    },
    post(pathname, activeCookie, body, method = "POST") {
      return request({
        port,
        method,
        path: pathname,
        headers: activeCookie ? { Cookie: activeCookie } : {},
        ...(body !== undefined ? { body: body as Record<string, unknown> } : {}),
      })
    },
  }
  return { api, cookie }
}

function runtimeFor(workspace: WorkspaceFixture, extra: ConstructorParameters<typeof UiRuntime>[1] = {}): UiRuntime {
  return new UiRuntime(fakeHost(), {
    env: workspace.env,
    home: workspace.home,
    browseRoots: [{ label: "Home", kind: "home", path: workspace.home }],
    registryPath: workspace.registryPath,
    ...extra,
  })
}

function writeFile(dir: string, relative: string, content: unknown): void {
  const file = path.join(dir, relative)
  mkdirSync(path.dirname(file), { recursive: true })
  writeFileSync(file, typeof content === "string" ? content : JSON.stringify(content, null, 2))
}

function writeRegistry(workspace: WorkspaceFixture, projects: Array<{ id: string; name: string; path: string; kind: "single" | "hub" }>): void {
  mkdirSync(path.dirname(workspace.registryPath), { recursive: true })
  writeFileSync(workspace.registryPath, JSON.stringify({ version: 1, activeProjectId: projects[0]?.id ?? null, projects }))
}

function errorOf(response: ResponseResult) {
  return ErrorEnvelopeSchema.parse(response.json()).error
}

describe("configuration preview and save HTTP API", () => {
  it("requires authentication and allows only GET reads and POST preview/save", async () => {
    const ws = makeWorkspace()
    const dir = path.join(ws.work, "single")
    mkdirSync(path.join(dir, ".git"), { recursive: true })
    writeFile(dir, ".dev-rover/config.jsonc", JSON.stringify({ tracker: { adapter: "local-md" } }))
    writeRegistry(ws, [{ id: "p_single", name: "single", path: dir, kind: "single" }])
    const runtime = runtimeFor(ws)
    try {
      const { api, cookie } = await connect(runtime)
      assert.equal((await api.post("/api/projects/p_single/config/preview", undefined, { edits: [] })).status, 401)
      assert.equal((await api.post("/api/projects/p_single/config/save", undefined, { edits: [], expectedRevisions: {} })).status, 401)
      for (const route of ["preview", "save"]) {
        const wrong = await api.get(`/api/projects/p_single/config/${route}`, cookie)
        assert.equal(wrong.status, 405)
        assert.equal(wrong.headers.allow, "POST")
      }
      const wrongRead = await api.post("/api/projects/p_single/config", cookie, {})
      assert.equal(wrongRead.status, 405)
      assert.equal(wrongRead.headers.allow, "GET")
    } finally {
      await runtime.dispose()
    }
  })

  it("returns read revisions and previews without writing, then saves with expected revisions", async () => {
    const ws = makeWorkspace()
    const dir = path.join(ws.work, "configured")
    mkdirSync(path.join(dir, ".git"), { recursive: true })
    const original = "// keep me\n{\n  \"tracker\": { \"adapter\": \"local-md\" },\n  \"run\": { \"review_gate\": \"all\" }\n}\n"
    writeFile(dir, ".dev-rover/config.jsonc", original)
    writeFile(dir, ".dev-rover/config.local.jsonc", JSON.stringify({ run: { max_dev_turns: 9 } }))
    writeRegistry(ws, [{ id: "p_single", name: "configured", path: dir, kind: "single" }])
    const runtime = runtimeFor(ws)
    try {
      const { api, cookie } = await connect(runtime)
      const read = await api.get("/api/projects/p_single/config", cookie)
      assert.equal(read.status, 200)
      const readBody = ConfigResponseSchema.parse(read.json())
      assert.match(readBody.revisions.project ?? "", /^[0-9a-f]{64}$/)
      assert.equal(readBody.revisions.repo, null)
      assert.equal(readBody.revisions.hub, null)
      assert.equal(readBody.revisions.gitignore, null)

      const preview = await api.post("/api/projects/p_single/config/preview", cookie, {
        edits: [{ kind: "set", layer: "project", path: "run.review_gate", value: "none" }],
      })
      assert.equal(preview.status, 200)
      const previewBody = ConfigPreviewResponseSchema.parse(preview.json())
      assert.equal(previewBody.valid, true)
      assert.equal(previewBody.affectedFiles.length, 1)
      assert.equal(previewBody.revisions.project, readBody.revisions.project)
      assert.equal(previewBody.properties.find((row) => row.path === "run.review_gate")?.value, "none")
      assert.equal(readFileSync(path.join(dir, ".dev-rover/config.jsonc"), "utf8"), original, "preview never writes")

      const saved = await api.post("/api/projects/p_single/config/save", cookie, {
        edits: [{ kind: "set", layer: "project", path: "run.review_gate", value: "none" }],
        expectedRevisions: previewBody.revisions,
      })
      assert.equal(saved.status, 200)
      const savedBody = ConfigSaveResponseSchema.parse(saved.json())
      assert.equal(savedBody.status, "saved")
      if (savedBody.status !== "saved") return
      assert.equal(savedBody.files[0]?.status, "replaced")
      assert.equal(savedBody.revisions.project, savedBody.files[0]?.revision)
      assert.notEqual(savedBody.revisions.project, readBody.revisions.project)
      assert.ok(Array.isArray(savedBody.doctor.findings))
      assert.match(readFileSync(path.join(dir, ".dev-rover/config.jsonc"), "utf8"), /\/\/ keep me/)
      assert.match(readFileSync(path.join(dir, ".dev-rover/config.jsonc"), "utf8"), /"review_gate": "none"/)
      assert.match(readFileSync(path.join(dir, ".dev-rover/config.local.jsonc"), "utf8"), /"max_dev_turns"\s*:\s*9/, "local layer stays untouched")

      const unchanged = await api.post("/api/projects/p_single/config/save", cookie, {
        edits: [{ kind: "set", layer: "project", path: "run.review_gate", value: "none" }],
        expectedRevisions: savedBody.revisions,
      })
      assert.equal(unchanged.status, 400)
      assert.equal(errorOf(unchanged).code, "VALIDATION_ERROR")
    } finally {
      await runtime.dispose()
    }
  })

  it("answers 409 on stale or missing revisions naming the changed file, and 422 for invalid candidates without writing", async () => {
    const ws = makeWorkspace()
    const dir = path.join(ws.work, "conflict")
    mkdirSync(path.join(dir, ".git"), { recursive: true })
    const original = JSON.stringify({ tracker: { adapter: "local-md" }, run: { review_gate: "all" } }, null, 2)
    writeFile(dir, ".dev-rover/config.jsonc", original)
    writeRegistry(ws, [{ id: "p_single", name: "conflict", path: dir, kind: "single" }])
    const runtime = runtimeFor(ws)
    try {
      const { api, cookie } = await connect(runtime)
      const read = ConfigResponseSchema.parse((await api.get("/api/projects/p_single/config", cookie)).json())
      const edited = original.replace("all", "none")
      writeFile(dir, ".dev-rover/config.jsonc", edited)
      const stale = await api.post("/api/projects/p_single/config/save", cookie, {
        edits: [{ kind: "set", layer: "project", path: "run.review_gate", value: "all" }],
        expectedRevisions: read.revisions,
      })
      assert.equal(stale.status, 409)
      const staleError = errorOf(stale)
      assert.equal(staleError.code, "CONFIG_CONFLICT")
      assert.match(staleError.message, /\.dev-rover\/config\.jsonc/)
      assert.ok(staleError.details?.some((detail) => detail.path === ".dev-rover/config.jsonc"))
      assert.equal(readFileSync(path.join(dir, ".dev-rover/config.jsonc"), "utf8"), edited, "stale save writes nothing")

      const missing = await api.post("/api/projects/p_single/config/save", cookie, {
        edits: [{ kind: "set", layer: "project", path: "run.review_gate", value: "all" }],
        expectedRevisions: {},
      })
      assert.equal(missing.status, 409)
      assert.equal(errorOf(missing).code, "CONFIG_CONFLICT")
      assert.equal(readFileSync(path.join(dir, ".dev-rover/config.jsonc"), "utf8"), edited)

      const fresh = ConfigResponseSchema.parse((await api.get("/api/projects/p_single/config", cookie)).json())
      const invalid = await api.post("/api/projects/p_single/config/save", cookie, {
        edits: [{ kind: "set", layer: "project", path: "run.review_gate", value: "bogus" }],
        expectedRevisions: fresh.revisions,
      })
      assert.equal(invalid.status, 422)
      const invalidError = errorOf(invalid)
      assert.equal(invalidError.code, "CONFIG_INVALID")
      assert.ok(invalidError.details?.some((detail) => detail.path === "run.review_gate" && /must be one of/.test(detail.message)))
      assert.equal(readFileSync(path.join(dir, ".dev-rover/config.jsonc"), "utf8"), edited, "invalid save writes nothing")
    } finally {
      await runtime.dispose()
    }
  })

  it("rejects non-writable layers, unknown keys and bad selectors; returns partial failure details from atomic writes", async () => {
    const ws = makeWorkspace()
    const dir = path.join(ws.work, "hub")
    const repoDir = path.join(dir, "repos", "alpha")
    mkdirSync(path.join(repoDir, ".git"), { recursive: true })
    mkdirSync(path.join(dir, ".dev-rover"), { recursive: true })
    writeFile(dir, ".dev-rover/config.jsonc", JSON.stringify({ tracker: { adapter: "local-md" }, run: { review_gate: "all" } }))
    writeRegistry(ws, [{ id: "p_hub", name: "hub", path: dir, kind: "hub" }])
    let failRepo = true
    const runtime = runtimeFor(ws, {
      replaceConfigFile: async (temp, target) => {
        if (failRepo && target.endsWith(`${path.sep}repo.jsonc`)) {
          failRepo = false
          throw new Error("simulated disk failure")
        }
        const { rename } = await import("node:fs/promises")
        await rename(temp, target)
      },
    })
    try {
      const { api, cookie } = await connect(runtime)
      for (const body of [
        { edits: [{ kind: "set", layer: "gitignore", path: "x", value: 1 }] },
        { edits: [{ kind: "set", layer: "project", path: "run.review_gate", value: "all", pathFile: "/etc/passwd" }] },
        { edits: [{ kind: "remove", layer: "project", path: "__proto__.polluted" }] },
      ]) {
        const response = await api.post(`/api/projects/p_hub/config/preview?repo=alpha`, cookie, body)
        assert.equal(response.status, 400, JSON.stringify(body))
      }
      assert.equal((await api.post("/api/projects/p_hub/config/preview?repo=..%2Fevil", cookie, { edits: [] })).status, 400)
      assert.equal((await api.post("/api/projects/p_hub/config/preview?repo=gamma", cookie, { edits: [] })).status, 404)
      assert.equal((await api.post("/api/projects/p_nope/config/preview", cookie, { edits: [] })).status, 404)

      const edits = [
        { kind: "set", layer: "project", path: "run.review_gate", value: "none" },
        { kind: "set", layer: "repo", path: "vcs.main_branch", value: "trunk" },
      ]
      const preview = ConfigPreviewResponseSchema.parse((await api.post("/api/projects/p_hub/config/preview?repo=alpha", cookie, { edits })).json())
      const partial = await api.post("/api/projects/p_hub/config/save?repo=alpha", cookie, { edits, expectedRevisions: preview.revisions })
      assert.equal(partial.status, 200)
      const partialBody = ConfigSaveResponseSchema.parse(partial.json())
      assert.equal(partialBody.status, "partial")
      if (partialBody.status !== "partial") return
      const byLayer = new Map(partialBody.files.map((file) => [file.layer, file]))
      assert.equal(byLayer.get("project")?.status, "replaced")
      assert.equal(byLayer.get("repo")?.status, "untouched")
      assert.match(byLayer.get("repo")?.error ?? "", /simulated disk failure/)
      assert.match(partialBody.guidance, /reload/i)
      assert.equal(partialBody.revisions.project, byLayer.get("project")?.revision)
      assert.equal(partialBody.revisions.repo, null)
    } finally {
      await runtime.dispose()
    }
  })

  it("previews and saves initial configuration with both config.jsonc and .gitignore", async () => {
    const ws = makeWorkspace()
    const dir = path.join(ws.work, "fresh")
    mkdirSync(path.join(dir, ".git"), { recursive: true })
    writeFile(dir, ".gitignore", "node_modules\n")
    writeRegistry(ws, [{ id: "p_fresh", name: "fresh", path: dir, kind: "single" }])
    const runtime = runtimeFor(ws)
    try {
      const { api, cookie } = await connect(runtime)
      const read = ConfigResponseSchema.parse((await api.get("/api/projects/p_fresh/config", cookie)).json())
      assert.equal(read.status, "unconfigured")
      assert.equal(read.revisions.project, null)
      assert.match(read.revisions.gitignore ?? "", /^[0-9a-f]{64}$/)
      const preview = await api.post("/api/projects/p_fresh/config/preview", cookie, { edits: [], createInitial: true })
      assert.equal(preview.status, 200)
      const previewBody = ConfigPreviewResponseSchema.parse(preview.json())
      assert.equal(previewBody.valid, true)
      assert.deepEqual(previewBody.affectedFiles.map((file) => file.layer), ["project", "gitignore"])
      assert.equal(previewBody.revisions.project, null)
      const saved = await api.post("/api/projects/p_fresh/config/save", cookie, {
        edits: [],
        createInitial: true,
        expectedRevisions: previewBody.revisions,
      })
      assert.equal(saved.status, 200)
      const savedBody = ConfigSaveResponseSchema.parse(saved.json())
      assert.equal(savedBody.status, "saved")
      assert.equal(readFileSync(path.join(dir, ".gitignore"), "utf8"), "node_modules\n.dev-rover/config.local.jsonc\n")
      assert.match(readFileSync(path.join(dir, ".dev-rover/config.jsonc"), "utf8"), /dev-rover configuration of the project/)
      const after = ConfigResponseSchema.parse((await api.get("/api/projects/p_fresh/config", cookie)).json())
      assert.equal(after.status, "ok")
      assert.match(after.revisions.project ?? "", /^[0-9a-f]{64}$/)
    } finally {
      await runtime.dispose()
    }
  })
})
