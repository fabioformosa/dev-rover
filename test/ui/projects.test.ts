import assert from "node:assert/strict"
import { existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs"
import path from "node:path"
import { describe, it } from "node:test"
import { defaultUserConfigDir, defaultUserConfigPath } from "../../src/config/load.ts"
import {
  defaultProjectsRegistryPath,
  expandUserPath,
  FolderInspectionError,
  inspectFolderPath,
  parseRegistry,
  ProjectsRegistryStore,
  revalidateActivePath,
  RegistryCorruptError,
  REGISTRY_CORRUPT_MESSAGE,
  UiRuntime,
  type UiRuntimeOptions,
} from "../../src/ui/server/index.ts"
import { exchangeToken, fakeHost, portOf, request, type ResponseResult } from "./helpers.ts"
import { makeDirLink, makeGitRepo, makeWorkspace, type WorkspaceFixture } from "./project-fixtures.ts"

const SECRET_CONFIG = "// SECRET_CONFIG_CONTENT_MUST_NOT_LEAK\n{}\n"

function sortedStrings(values: readonly string[]): string[] {
  return [...values].sort((left, right) => left.localeCompare(right))
}

interface Api {
  readonly port: number
  readonly cookie: string
  get(path: string): Promise<ResponseResult>
  post(path: string, body?: unknown): Promise<ResponseResult>
  put(path: string, body?: unknown): Promise<ResponseResult>
  del(path: string): Promise<ResponseResult>
}

async function connect(runtime: UiRuntime): Promise<Api> {
  const opened = await runtime.open()
  const { cookie } = await exchangeToken(opened.url)
  const port = portOf(opened.url)
  const call = (method: string, pathname: string, body?: unknown) =>
    request({
      port,
      method,
      path: pathname,
      headers: { Cookie: cookie },
      ...(body !== undefined ? { body: body as Record<string, unknown> } : {}),
    })
  return {
    port,
    cookie,
    get: (pathname) => call("GET", pathname),
    post: (pathname, body) => call("POST", pathname, body),
    put: (pathname, body) => call("PUT", pathname, body),
    del: (pathname) => call("DELETE", pathname),
  }
}

function runtimeFor(workspace: WorkspaceFixture, extra: Partial<UiRuntimeOptions> = {}): UiRuntime {
  return new UiRuntime(fakeHost(), {
    env: workspace.env,
    home: workspace.home,
    ...extra,
  })
}

function errorEnvelope(response: ResponseResult): { code: string; message: string; details?: Array<{ path: string; message: string }> } {
  return response.json<{ error: { code: string; message: string; details?: Array<{ path: string; message: string }> } }>().error
}

function treeSnapshot(root: string): string[] {
  const entries: string[] = []
  const walk = (directory: string) => {
    for (const dirent of readdirSync(directory, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const full = path.join(directory, dirent.name)
      const relative = path.relative(root, full).replaceAll("\\", "/")
      if (dirent.isDirectory()) {
        entries.push(`dir:${relative}`)
        walk(full)
      } else {
        entries.push(`file:${relative}:${readFileSync(full, "utf8")}`)
      }
    }
  }
  walk(root)
  return entries
}

describe("projects registry path and storage", () => {
  it("resolves projects.json from XDG_CONFIG_HOME or ~/.config using the shared config directory convention", () => {
    const workspace = makeWorkspace()
    const xdgPath = defaultProjectsRegistryPath(workspace.env, workspace.home)
    assert.equal(xdgPath, path.join(workspace.xdg, "dev-rover", "projects.json"))
    assert.equal(path.dirname(xdgPath), defaultUserConfigDir(workspace.env, workspace.home))
    assert.equal(path.join(defaultUserConfigDir(workspace.env, workspace.home), "config.jsonc"), defaultUserConfigPath(workspace.env, workspace.home))

    const defaultPath = defaultProjectsRegistryPath({}, workspace.home)
    assert.equal(defaultPath, path.join(workspace.home, ".config", "dev-rover", "projects.json"))
  })

  it("treats a missing registry as empty and writes updates atomically and serially", async () => {
    const workspace = makeWorkspace()
    const store = new ProjectsRegistryStore({ filePath: workspace.registryPath })
    const empty = await store.read()
    assert.deepEqual(empty, { version: 1, activeProjectId: null, projects: [] })
    assert.equal(existsSync(workspace.registryPath), false, "reading a missing registry creates no file")

    await Promise.all([
      store.update((registry) => {
        registry.projects.push({ id: "p_a", name: "alpha", path: path.join(workspace.root, "alpha"), kind: "single" })
        registry.activeProjectId = "p_a"
      }),
      store.update((registry) => {
        registry.projects.push({ id: "p_b", name: "beta", path: path.join(workspace.root, "beta"), kind: "hub" })
      }),
    ])
    const written = JSON.parse(readFileSync(workspace.registryPath, "utf8")) as { version: number; activeProjectId: string; projects: Array<{ id: string }> }
    assert.equal(written.version, 1)
    assert.equal(written.activeProjectId, "p_a")
    assert.deepEqual(sortedStrings(written.projects.map((entry) => entry.id)), ["p_a", "p_b"])
    const leftovers = readdirSync(path.dirname(workspace.registryPath)).filter((name) => name.endsWith(".tmp"))
    assert.deepEqual(leftovers, [], "atomic writes leave no temporary file behind")
  })

  it("reports corrupt registry content explicitly and never overwrites it", async () => {
    const workspace = makeWorkspace()
    mkdirSync(path.dirname(workspace.registryPath), { recursive: true })
    for (const content of ["{ not json", JSON.stringify({ version: 2, activeProjectId: null, projects: [] }), JSON.stringify({ version: 1, activeProjectId: "missing", projects: [] })]) {
      writeFileSync(workspace.registryPath, content)
      const store = new ProjectsRegistryStore({ filePath: workspace.registryPath })
      await assert.rejects(store.read(), (error: unknown) => error instanceof RegistryCorruptError && error.message === REGISTRY_CORRUPT_MESSAGE)
      await assert.rejects(
        store.update((registry) => {
          registry.projects.push({ id: "p_x", name: "x", path: path.join(workspace.root, "x"), kind: "single" })
        }),
        RegistryCorruptError,
      )
      assert.equal(readFileSync(workspace.registryPath, "utf8"), content, "corrupt registry bytes stay untouched")
    }
    assert.throws(() => parseRegistry(JSON.stringify({ version: 1, activeProjectId: null, projects: [{ id: "p_1", name: "n", path: "/p", kind: "single" }, { id: "p_1", name: "m", path: "/q", kind: "single" }] })), RegistryCorruptError)
  })
})

describe("project folder inspection", () => {
  it("classifies a Git root as a single repository even with nested clones and reports config presence only", () => {
    const workspace = makeWorkspace()
    const single = path.join(workspace.work, "single-repo")
    makeGitRepo(single, SECRET_CONFIG)
    makeGitRepo(path.join(single, "nested-clone"))
    const inspection = inspectFolderPath(single, { home: workspace.home })
    assert.equal(inspection.canonicalPath, realpathSync(single))
    assert.equal(inspection.name, "single-repo")
    assert.equal(inspection.kind, "single")
    assert.equal(inspection.repositoryCount, 1)
    assert.equal(inspection.maxDepth, 0)
    assert.equal(inspection.hasConfig, true)
    assert.ok(!JSON.stringify(inspection).includes("SECRET_CONFIG_CONTENT_MUST_NOT_LEAK"), "config content is never read or returned")
  })

  it("classifies a non-Git folder with nested repositories as a hub with count and maximum depth", () => {
    const workspace = makeWorkspace()
    const hub = path.join(workspace.work, "hub-folder")
    makeGitRepo(path.join(hub, "repos", "alpha"))
    makeGitRepo(path.join(hub, "services", "team", "beta"))
    const inspection = inspectFolderPath(hub, { home: workspace.home })
    assert.equal(inspection.kind, "hub")
    assert.equal(inspection.repositoryCount, 2)
    assert.equal(inspection.maxDepth, 3)
    assert.equal(inspection.hasConfig, false)

    mkdirSync(path.join(hub, ".dev-rover"), { recursive: true })
    writeFileSync(path.join(hub, ".dev-rover", "config.jsonc"), SECRET_CONFIG)
    const withConfig = inspectFolderPath(hub, { home: workspace.home })
    assert.equal(withConfig.hasConfig, true)
    assert.ok(!JSON.stringify(withConfig).includes("SECRET_CONFIG_CONTENT_MUST_NOT_LEAK"))
  })

  it("rejects missing, non-directory, non-Git, relative and traversal paths with structured reasons", () => {
    const workspace = makeWorkspace()
    const plain = path.join(workspace.work, "plain")
    mkdirSync(plain)
    const file = path.join(workspace.work, "file.txt")
    writeFileSync(file, "content")
    const cases: Array<[string, string]> = [
      [path.join(workspace.work, "missing"), "missing"],
      [file, "not-a-directory"],
      [plain, "not-a-repository"],
      ["relative/path", "invalid-path"],
      ["", "invalid-path"],
      [`${workspace.work}${path.sep}..${path.sep}secret`, "invalid-path"],
      ["~/../secret", "invalid-path"],
      [`${workspace.work}\0hidden`, "invalid-path"],
    ]
    for (const [input, reason] of cases) {
      assert.throws(
        () => inspectFolderPath(input, { home: workspace.home }),
        (error: unknown) => error instanceof FolderInspectionError && error.reason === reason,
        input,
      )
    }
    assert.equal(expandUserPath("~/dev/single-repo", workspace.home), path.join(workspace.home, "dev", "single-repo"))
  })

  it("canonicalises symlinked typed paths with realpath", () => {
    const workspace = makeWorkspace()
    const single = path.join(workspace.work, "linked-repo")
    makeGitRepo(single)
    const link = path.join(workspace.work, "shortcut")
    makeDirLink(single, link)
    const inspection = inspectFolderPath(link, { home: workspace.home })
    assert.equal(inspection.canonicalPath, realpathSync(single))
  })

  it("revalidates active paths with explicit stale reasons", () => {
    const workspace = makeWorkspace()
    const repo = path.join(workspace.work, "active-repo")
    makeGitRepo(repo)
    assert.equal(revalidateActivePath(realpathSync(repo)).ok, true)
    rmSync(path.join(repo, ".git"), { recursive: true, force: true })
    assert.deepEqual(revalidateActivePath(repo), { ok: false, reason: "not-a-repository" })
    rmSync(repo, { recursive: true, force: true })
    assert.deepEqual(revalidateActivePath(repo), { ok: false, reason: "missing" })
    const file = path.join(workspace.work, "now-a-file")
    writeFileSync(file, "x")
    assert.deepEqual(revalidateActivePath(file), { ok: false, reason: "not-a-directory" })

    const retargeted = path.join(workspace.work, "retargeted-repo")
    makeGitRepo(retargeted)
    const canonicalRetargeted = realpathSync(retargeted)
    const replacement = path.join(workspace.work, "replacement-repo")
    makeGitRepo(replacement)
    renameSync(retargeted, path.join(workspace.work, "moved-away-repo"))
    makeDirLink(replacement, retargeted)
    assert.deepEqual(revalidateActivePath(canonicalRetargeted), { ok: false, reason: "path-changed" }, "a retargeted link never redirects the stored canonical path")
  })
})

describe("typed folder path validation", () => {
  it("expands home references, trims whitespace and resolves absolute paths", () => {
    const workspace = makeWorkspace()
    assert.equal(expandUserPath("~", workspace.home), path.resolve(workspace.home))
    assert.equal(expandUserPath("  ~/dev/repo  ", workspace.home), path.join(workspace.home, "dev", "repo"))
    assert.equal(expandUserPath("~/dev/alpha", workspace.home), path.join(workspace.home, "dev", "alpha"))
    assert.equal(expandUserPath(path.join(workspace.work, "repo"), workspace.home), path.resolve(workspace.work, "repo"))
    assert.equal(expandUserPath(` ${workspace.work}${path.sep}spaced  `, workspace.home), path.resolve(workspace.work, "spaced"))
    assert.equal(expandUserPath("/", workspace.home), path.resolve("/"))
  })

  it("rejects empty, non-string, null-byte, relative and traversal paths with invalid-path", () => {
    const workspace = makeWorkspace()
    const invalid: unknown[] = ["", "   ", "relative/path", "../escape", "~/../escape", "a/../b", `${workspace.work}\0hidden`, 42, null, undefined]
    for (const input of invalid) {
      assert.throws(
        () => expandUserPath(input as string, workspace.home),
        (error: unknown) => error instanceof FolderInspectionError && error.reason === "invalid-path",
        String(input),
      )
    }
  })
})

describe("projects API", () => {
  it("lists an empty registry, inspects by typed path and adds single and hub projects with active persistence", async () => {
    const workspace = makeWorkspace()
    const single = path.join(workspace.work, "single-repo")
    makeGitRepo(single, SECRET_CONFIG)
    const hub = path.join(workspace.work, "hub-folder")
    makeGitRepo(path.join(hub, "repos", "alpha"))
    makeGitRepo(path.join(hub, "servers", "nested", "beta"))
    const runtime = runtimeFor(workspace)
    try {
      const api = await connect(runtime)
      const empty = await api.get("/api/projects")
      assert.equal(empty.status, 200)
      assert.deepEqual(empty.json(), { projects: [], active: { state: "none" } })
      assert.deepEqual((await api.get("/api/projects/active")).json(), { active: { state: "none" } })
      assert.equal(existsSync(workspace.registryPath), false, "listing does not create the registry")

      const inspect = await api.post("/api/projects/inspect", { path: "~/dev/single-repo" })
      assert.equal(inspect.status, 200)
      const inspected = inspect.json<{ inspection: Record<string, unknown> }>().inspection
      assert.equal(inspected.kind, "single")
      assert.equal(inspected.canonicalPath, realpathSync(single))
      assert.equal(inspected.hasConfig, true)
      assert.equal(inspected.repositoryCount, 1)
      assert.equal(inspected.maxDepth, 0)
      assert.ok(!inspect.body.includes("SECRET_CONFIG_CONTENT_MUST_NOT_LEAK"))

      const addedSingle = await api.post("/api/projects", { path: "~/dev/single-repo" })
      assert.equal(addedSingle.status, 201)
      const singleBody = addedSingle.json<{ project: { id: string; name: string; path: string; kind: string; metadata: Record<string, unknown> }; created: boolean }>()
      assert.equal(singleBody.created, true)
      assert.equal(singleBody.project.path, realpathSync(single))
      assert.equal(singleBody.project.kind, "single")
      assert.deepEqual(singleBody.project.metadata, { repositoryCount: 1, maxDepth: 0, hasConfig: true })
      assert.match(singleBody.project.id, /^[A-Za-z0-9_-]+$/)

      const addedHub = await api.post("/api/projects", { path: "~/dev/hub-folder" })
      assert.equal(addedHub.status, 201)
      const hubBody = addedHub.json<{ project: { id: string; path: string; kind: string; metadata: Record<string, unknown> } }>()
      assert.equal(hubBody.project.kind, "hub")
      assert.equal(hubBody.project.metadata.repositoryCount, 2)
      assert.equal(hubBody.project.metadata.maxDepth, 3)
      assert.equal(hubBody.project.metadata.hasConfig, false)

      const stored = JSON.parse(readFileSync(workspace.registryPath, "utf8")) as { version: number; activeProjectId: string; projects: Array<{ id: string; path: string }> }
      assert.equal(stored.version, 1)
      assert.equal(stored.activeProjectId, hubBody.project.id)
      assert.equal(stored.projects.length, 2)
      assert.equal(stored.projects[0]!.path, realpathSync(single))

      const listed = await api.get("/api/projects")
      assert.equal(listed.status, 200)
      const listBody = listed.json<{ projects: Array<{ id: string }>; active: { state: string; project: { id: string } } }>()
      assert.equal(listBody.projects.length, 2)
      assert.equal(listBody.active.state, "usable")
      assert.equal(listBody.active.project.id, hubBody.project.id)
      const active = await api.get("/api/projects/active")
      assert.equal(active.json<{ active: { state: string; project: { id: string } } }>().active.project.id, hubBody.project.id)
    } finally {
      await runtime.dispose()
    }
  })

  it("deduplicates additions by canonical path after revalidation", async () => {
    const workspace = makeWorkspace()
    const single = path.join(workspace.work, "canonical-repo")
    makeGitRepo(single)
    const link = path.join(workspace.work, "link-repo")
    makeDirLink(single, link)
    const runtime = runtimeFor(workspace)
    try {
      const api = await connect(runtime)
      const first = await api.post("/api/projects", { path: single })
      const firstId = first.json<{ project: { id: string } }>().project.id
      const second = await api.post("/api/projects", { path: link })
      assert.equal(second.status, 200)
      const secondBody = second.json<{ project: { id: string; path: string }; created: boolean }>()
      assert.equal(secondBody.created, false)
      assert.equal(secondBody.project.id, firstId)
      assert.equal(secondBody.project.path, realpathSync(single))
      const list = (await api.get("/api/projects")).json<{ projects: unknown[] }>()
      assert.equal(list.projects.length, 1)
    } finally {
      await runtime.dispose()
    }
  })

  it("rejects missing, non-Git, invalid and traversing folder requests as structured client errors", async () => {
    const workspace = makeWorkspace()
    const plain = path.join(workspace.work, "plain")
    mkdirSync(plain)
    const file = path.join(workspace.work, "plain.txt")
    writeFileSync(file, "x")
    const runtime = runtimeFor(workspace)
    try {
      const api = await connect(runtime)
      for (const input of [path.join(workspace.work, "missing"), file, plain, "relative/path", path.join(workspace.work, "..", "escape"), "~/../escape"]) {
        const inspect = await api.post("/api/projects/inspect", { path: input })
        assert.equal(inspect.status, 400, input)
        assert.equal(errorEnvelope(inspect).code, "VALIDATION_ERROR")
        const add = await api.post("/api/projects", { path: input })
        assert.equal(add.status, 400, input)
        assert.equal(errorEnvelope(add).code, "VALIDATION_ERROR")
        assert.ok(errorEnvelope(add).details?.some((detail) => detail.path === "path"))
      }
      const extraField = await api.post("/api/projects", { path: plain, extra: true })
      assert.equal(extraField.status, 400)
      const method = await api.get("/api/projects/inspect")
      assert.equal(method.status, 405)
      assert.equal(errorEnvelope(method).code, "METHOD_NOT_ALLOWED")
      const list = (await api.get("/api/projects")).json<{ projects: unknown[] }>()
      assert.equal(list.projects.length, 0)
      assert.equal(existsSync(workspace.registryPath), false)
    } finally {
      await runtime.dispose()
    }
  })

  it("returns an explicit structured REGISTRY_CORRUPT error and leaves corrupt content untouched", async () => {
    const workspace = makeWorkspace()
    const single = path.join(workspace.work, "repo")
    makeGitRepo(single)
    mkdirSync(path.dirname(workspace.registryPath), { recursive: true })
    const corrupt = "{ this is not a projects registry"
    writeFileSync(workspace.registryPath, corrupt)
    const runtime = runtimeFor(workspace)
    try {
      const api = await connect(runtime)
      for (const response of [
        await api.get("/api/projects"),
        await api.get("/api/projects/active"),
        await api.post("/api/projects", { path: single }),
      ]) {
        assert.equal(response.status, 500)
        const envelope = errorEnvelope(response)
        assert.equal(envelope.code, "REGISTRY_CORRUPT")
        assert.equal(envelope.message, REGISTRY_CORRUPT_MESSAGE)
      }
      assert.equal(readFileSync(workspace.registryPath, "utf8"), corrupt)
    } finally {
      await runtime.dispose()
    }
  })

  it("persists projects and the active selection across server restarts", async () => {
    const workspace = makeWorkspace()
    const single = path.join(workspace.work, "restart-single")
    makeGitRepo(single)
    const hub = path.join(workspace.work, "restart-hub")
    makeGitRepo(path.join(hub, "one"))
    makeGitRepo(path.join(hub, "two"))
    const first = runtimeFor(workspace)
    let singleId = ""
    let hubId = ""
    try {
      const api = await connect(first)
      singleId = (await api.post("/api/projects", { path: single })).json<{ project: { id: string } }>().project.id
      hubId = (await api.post("/api/projects", { path: hub })).json<{ project: { id: string } }>().project.id
      const selected = await api.put("/api/projects/active", { id: singleId })
      assert.equal(selected.status, 200)
      assert.equal(selected.json<{ active: { project: { id: string } } }>().active.project.id, singleId)
    } finally {
      await first.dispose()
    }
    const second = runtimeFor(workspace)
    try {
      const api = await connect(second)
      const listed = await api.get("/api/projects")
      assert.equal(listed.status, 200)
      const body = listed.json<{ projects: Array<{ id: string; path: string }>; active: { state: string; project: { id: string; path: string } } }>()
      assert.deepEqual(sortedStrings(body.projects.map((entry) => entry.id)), sortedStrings([singleId, hubId]))
      assert.equal(body.active.state, "usable")
      assert.equal(body.active.project.id, singleId)
      assert.equal(body.active.project.path, realpathSync(single))
    } finally {
      await second.dispose()
    }
  })

  it("reports a stale active project explicitly without auto-switching and rejects switching to it", async () => {
    const workspace = makeWorkspace()
    const single = path.join(workspace.work, "stale-single")
    makeGitRepo(single)
    const hub = path.join(workspace.work, "healthy-hub")
    makeGitRepo(path.join(hub, "alpha"))
    const runtime = runtimeFor(workspace)
    try {
      const api = await connect(runtime)
      const singleId = (await api.post("/api/projects", { path: single })).json<{ project: { id: string } }>().project.id
      const hubId = (await api.post("/api/projects", { path: hub })).json<{ project: { id: string } }>().project.id
      await api.put("/api/projects/active", { id: singleId })
      renameSync(single, path.join(workspace.work, "moved-away"))

      const listed = await api.get("/api/projects")
      assert.equal(listed.status, 200)
      const body = listed.json<{ projects: Array<{ id: string }>; active: { state: string; reason: string; project: { id: string } } }>()
      assert.equal(body.active.state, "stale")
      assert.equal(body.active.reason, "missing")
      assert.equal(body.active.project.id, singleId, "the stale active project is reported, not replaced")
      assert.equal(body.projects.length, 2)
      const stored = JSON.parse(readFileSync(workspace.registryPath, "utf8")) as { activeProjectId: string }
      assert.equal(stored.activeProjectId, singleId)

      const active = await api.get("/api/projects/active")
      assert.equal(active.json<{ active: { state: string; reason: string } }>().active.state, "stale")
      assert.equal(active.json<{ active: { reason: string } }>().active.reason, "missing")

      const rejected = await api.put("/api/projects/active", { id: singleId })
      assert.equal(rejected.status, 400)
      assert.equal(errorEnvelope(rejected).code, "VALIDATION_ERROR")
      assert.equal((JSON.parse(readFileSync(workspace.registryPath, "utf8")) as { activeProjectId: string }).activeProjectId, singleId)

      const switched = await api.put("/api/projects/active", { id: hubId })
      assert.equal(switched.status, 200)
      assert.equal(switched.json<{ active: { state: string; project: { id: string } } }>().active.project.id, hubId)

      const pathField = await api.put("/api/projects/active", { id: hubId, path: hub })
      assert.equal(pathField.status, 400, "clients never select by path")
      assert.equal(errorEnvelope(pathField).code, "VALIDATION_ERROR")

      rmSync(single, { recursive: true, force: true })
      rmSync(path.join(hub, "alpha", ".git"), { recursive: true, force: true })
      const hubActive = await api.get("/api/projects/active")
      assert.equal(hubActive.json<{ active: { state: string; reason: string } }>().active.reason, "not-a-repository")
    } finally {
      await runtime.dispose()
    }
  })

  it("removes registry entries only, clears an active removal and leaves every file on disk unchanged", async () => {
    const workspace = makeWorkspace()
    const firstRepo = path.join(workspace.work, "remove-first")
    makeGitRepo(firstRepo, SECRET_CONFIG)
    const secondRepo = path.join(workspace.work, "remove-second")
    makeGitRepo(secondRepo)
    const runtime = runtimeFor(workspace)
    try {
      const api = await connect(runtime)
      const firstId = (await api.post("/api/projects", { path: firstRepo })).json<{ project: { id: string } }>().project.id
      const secondId = (await api.post("/api/projects", { path: secondRepo })).json<{ project: { id: string } }>().project.id
      const before = treeSnapshot(workspace.work)
      const firstMtime = statSync(path.join(firstRepo, ".dev-rover", "config.jsonc")).mtimeMs

      const removedActive = await api.del(`/api/projects/${secondId}`)
      assert.equal(removedActive.status, 200)
      assert.deepEqual(removedActive.json<{ active: { state: string } }>().active, { state: "none" }, "removing the active entry clears active without choosing the remaining one")
      const afterActiveRemoval = JSON.parse(readFileSync(workspace.registryPath, "utf8")) as { activeProjectId: string | null; projects: Array<{ id: string }> }
      assert.equal(afterActiveRemoval.activeProjectId, null)
      assert.deepEqual(afterActiveRemoval.projects.map((entry) => entry.id), [firstId])
      const stillListed = (await api.get("/api/projects")).json<{ projects: Array<{ id: string }>; active: { state: string } }>()
      assert.deepEqual(stillListed.projects.map((entry) => entry.id), [firstId])
      assert.equal(stillListed.active.state, "none")

      const secondAgain = await api.post("/api/projects", { path: secondRepo })
      assert.equal(secondAgain.status, 201)
      const secondAgainId = secondAgain.json<{ project: { id: string } }>().project.id
      await api.put("/api/projects/active", { id: firstId })
      const removedNonActive = await api.del(`/api/projects/${secondAgainId}`)
      assert.equal(removedNonActive.status, 200)
      assert.equal(removedNonActive.json<{ active: { state: string; project: { id: string } } }>().active.project.id, firstId, "removing a non-active entry keeps active")

      const removedFirst = await api.del(`/api/projects/${firstId}`)
      assert.equal(removedFirst.status, 200)
      assert.deepEqual(removedFirst.json<{ active: { state: string } }>().active, { state: "none" })
      const stored = JSON.parse(readFileSync(workspace.registryPath, "utf8")) as { activeProjectId: string | null; projects: unknown[] }
      assert.equal(stored.activeProjectId, null)
      assert.deepEqual(stored.projects, [])
      assert.deepEqual(treeSnapshot(workspace.work), before, "removal never changes files on disk")
      assert.equal(statSync(path.join(firstRepo, ".dev-rover", "config.jsonc")).mtimeMs, firstMtime)

      assert.equal((await api.del("/api/projects/unknown-id")).status, 404)
      const badId = await api.del("/api/projects/bad%2Fid")
      assert.equal(badId.status, 400)
      assert.equal(errorEnvelope(badId).code, "VALIDATION_ERROR")
      const traversalPath = await api.del("/api/projects/..%2Fescape")
      assert.equal(traversalPath.status, 403)
      const invalidSelect = await api.put("/api/projects/active", { id: "../escape" })
      assert.equal(invalidSelect.status, 400)
      assert.equal(errorEnvelope(invalidSelect).code, "VALIDATION_ERROR")
    } finally {
      await runtime.dispose()
    }
  })

  it("requires an authenticated session on project and folder endpoints", async () => {
    const workspace = makeWorkspace()
    const runtime = runtimeFor(workspace)
    try {
      const opened = await runtime.open()
      const port = portOf(opened.url)
      assert.equal((await request({ port, path: "/api/projects" })).status, 401)
      assert.equal((await request({ port, path: "/api/projects/active" })).status, 401)
      assert.equal((await request({ port, method: "POST", path: "/api/projects/inspect", body: { path: "~" } })).status, 401)
      assert.equal((await request({ port, path: "/api/folders/browse" })).status, 401)
      assert.equal((await request({ port, method: "POST", path: "/api/folders/suggestions", body: { path: "~" } })).status, 401)
      assert.equal((await request({ port, method: "POST", path: "/api/folders/pick" })).status, 401)
      const foreignOrigin = await request({
        port,
        method: "POST",
        path: "/api/projects",
        origin: "http://evil.test",
        body: { path: "~" },
      })
      assert.equal(foreignOrigin.status, 403)
    } finally {
      await runtime.dispose()
    }
  })

  it("removes the browse and suggestion routes as structured unknown-route 404s and accepts paths only", async () => {
    const workspace = makeWorkspace()
    const single = path.join(workspace.work, "alpha-repo")
    makeGitRepo(single)
    const runtime = runtimeFor(workspace)
    try {
      const api = await connect(runtime)
      const browse = await api.get("/api/folders/browse")
      assert.equal(browse.status, 404)
      assert.equal(errorEnvelope(browse).code, "NOT_FOUND")
      const suggestions = await api.post("/api/folders/suggestions", { path: "~/dev" })
      assert.equal(suggestions.status, 404)
      assert.equal(errorEnvelope(suggestions).code, "NOT_FOUND")
      for (const [route, body] of [
        ["/api/projects/inspect", { folderId: "d_repo" }],
        ["/api/projects", { folderId: "d_repo" }],
        ["/api/projects/inspect", { path: "~/dev/alpha-repo", folderId: "d_repo" }],
        ["/api/projects", { path: "~/dev/alpha-repo", folderId: "d_repo" }],
      ] as const) {
        const response = await api.post(route, body)
        assert.equal(response.status, 400, `${route} ${JSON.stringify(body)}`)
        assert.equal(errorEnvelope(response).code, "VALIDATION_ERROR")
        assert.ok(errorEnvelope(response).details?.some((detail) => detail.path === "folderId" || detail.path === "path"), JSON.stringify(errorEnvelope(response)))
      }
      assert.equal(existsSync(workspace.registryPath), false, "invalid targets write no registry")
      const added = await api.post("/api/projects", { path: "~/dev/alpha-repo" })
      assert.equal(added.status, 201)
      assert.equal(added.json<{ project: { path: string } }>().project.path, realpathSync(single))
    } finally {
      await runtime.dispose()
    }
  })

  it("canonicalises symlinked typed paths for inspect and add without exposing surrounding files", async () => {
    const workspace = makeWorkspace()
    const outside = path.join(workspace.root, "outside-folder")
    makeGitRepo(outside, SECRET_CONFIG)
    writeFileSync(path.join(outside, "outside-secret.txt"), "OUTSIDE_SECRET_CONTENT")
    const link = path.join(workspace.work, "escaping-link")
    makeDirLink(outside, link)
    const runtime = runtimeFor(workspace)
    try {
      const api = await connect(runtime)
      const inspected = await api.post("/api/projects/inspect", { path: link })
      assert.equal(inspected.status, 200)
      const inspection = inspected.json<{ inspection: { canonicalPath: string; kind: string; hasConfig: boolean } }>().inspection
      assert.equal(inspection.canonicalPath, realpathSync(outside))
      assert.equal(inspection.kind, "single")
      assert.equal(inspection.hasConfig, true)
      assert.ok(!inspected.body.includes("outside-secret.txt"))
      assert.ok(!inspected.body.includes("OUTSIDE_SECRET_CONTENT"))
      assert.ok(!inspected.body.includes("SECRET_CONFIG_CONTENT_MUST_NOT_LEAK"))

      const added = await api.post("/api/projects", { path: link })
      assert.equal(added.status, 201)
      const addedBody = added.json<{ project: { id: string; path: string; kind: string; metadata: Record<string, unknown> }; created: boolean }>()
      assert.equal(addedBody.created, true)
      assert.equal(addedBody.project.path, realpathSync(outside))
      assert.equal(addedBody.project.kind, "single")
      assert.deepEqual(addedBody.project.metadata, { repositoryCount: 1, maxDepth: 0, hasConfig: true })
      assert.ok(!added.body.includes("OUTSIDE_SECRET_CONTENT"))
      const stored = JSON.parse(readFileSync(workspace.registryPath, "utf8")) as { projects: Array<{ path: string }> }
      assert.equal(stored.projects.length, 1)
      assert.equal(stored.projects[0]!.path, realpathSync(outside))
      const listed = await api.get("/api/projects")
      assert.equal(listed.status, 200)
      assert.equal(listed.json<{ projects: Array<{ path: string }> }>().projects[0]!.path, realpathSync(outside))
    } finally {
      await runtime.dispose()
    }
  })

  it("rejects missing, non-directory, control-character, relative and traversal path variants on inspect and add", async () => {
    const workspace = makeWorkspace()
    const file = path.join(workspace.work, "not-a-folder.txt")
    writeFileSync(file, "x")
    const runtime = runtimeFor(workspace)
    try {
      const api = await connect(runtime)
      const rejected = [
        path.join(workspace.work, "missing-folder"),
        file,
        "relative/folder",
        "../parent-folder",
        "~/../escape",
        `${workspace.work}${path.sep}inner${path.sep}..${path.sep}secret`,
        `${workspace.work}\0hidden`,
        "   ",
      ]
      for (const input of rejected) {
        const inspect = await api.post("/api/projects/inspect", { path: input })
        assert.equal(inspect.status, 400, input)
        assert.equal(errorEnvelope(inspect).code, "VALIDATION_ERROR", input)
        const inspectDetails = errorEnvelope(inspect).details
        assert.ok(Array.isArray(inspectDetails) && inspectDetails.length > 0, input)
        assert.equal(inspectDetails?.[0]?.path, "path", input)
        const add = await api.post("/api/projects", { path: input })
        assert.equal(add.status, 400, input)
        assert.equal(errorEnvelope(add).code, "VALIDATION_ERROR", input)
        const addDetails = errorEnvelope(add).details
        assert.ok(Array.isArray(addDetails) && addDetails.length > 0, input)
        assert.equal(addDetails?.[0]?.path, "path", input)
      }
      assert.equal(existsSync(workspace.registryPath), false, "rejected paths never write the registry")
    } finally {
      await runtime.dispose()
    }
  })

  it("rejects malformed JSON, non-object bodies, unknown fields and non-string paths without writing the registry", async () => {
    const workspace = makeWorkspace()
    const repo = path.join(workspace.work, "strict-repo")
    makeGitRepo(repo)
    const runtime = runtimeFor(workspace)
    try {
      const api = await connect(runtime)
      const bodies: unknown[] = [
        {},
        { path: 42 },
        { path: null },
        { path: "" },
        { path: repo, kind: "single" },
        { path: repo, folderId: "p_repo" },
        { folderId: "p_repo" },
      ]
      for (const route of ["/api/projects/inspect", "/api/projects"] as const) {
        for (const body of bodies) {
          const response = await api.post(route, body)
          assert.equal(response.status, 400, `${route} ${JSON.stringify(body)}`)
          assert.equal(errorEnvelope(response).code, "VALIDATION_ERROR", `${route} ${JSON.stringify(body)}`)
          assert.ok((errorEnvelope(response).details?.length ?? 0) > 0, `${route} ${JSON.stringify(body)}`)
        }
      }
      const malformed = await request({ port: api.port, method: "POST", path: "/api/projects/inspect", headers: { Cookie: api.cookie, "Content-Type": "application/json" }, body: "{ not json" })
      assert.equal(malformed.status, 400)
      assert.equal(errorEnvelope(malformed).code, "VALIDATION_ERROR")
      assert.equal(errorEnvelope(malformed).details?.[0]?.path, "body")
      const arrayBody = await request({ port: api.port, method: "POST", path: "/api/projects", headers: { Cookie: api.cookie, "Content-Type": "application/json" }, body: JSON.stringify(["array"]) })
      assert.equal(arrayBody.status, 400)
      assert.equal(errorEnvelope(arrayBody).code, "VALIDATION_ERROR")
      const nullBody = await request({ port: api.port, method: "POST", path: "/api/projects", headers: { Cookie: api.cookie, "Content-Type": "application/json" }, body: JSON.stringify(null) })
      assert.equal(nullBody.status, 400)
      assert.equal(errorEnvelope(nullBody).code, "VALIDATION_ERROR")
      assert.equal(existsSync(workspace.registryPath), false)
    } finally {
      await runtime.dispose()
    }
  })

  it("classifies repositories at the scan depth boundary and rejects deeper or oversized trees as validation errors", async () => {
    const workspace = makeWorkspace()
    const within = path.join(workspace.work, "within-depth")
    mkdirSync(within, { recursive: true })
    let withinLeaf = within
    for (let level = 0; level < 8; level++) {
      withinLeaf = path.join(withinLeaf, `level-${level}`)
      mkdirSync(withinLeaf)
    }
    makeGitRepo(withinLeaf)
    const withinInspection = inspectFolderPath(within, { home: workspace.home })
    assert.equal(withinInspection.kind, "hub")
    assert.equal(withinInspection.repositoryCount, 1)
    assert.equal(withinInspection.maxDepth, 8)

    const beyond = path.join(workspace.work, "beyond-depth")
    mkdirSync(beyond, { recursive: true })
    let beyondLeaf = beyond
    for (let level = 0; level < 9; level++) {
      beyondLeaf = path.join(beyondLeaf, `level-${level}`)
      mkdirSync(beyondLeaf)
    }
    makeGitRepo(beyondLeaf)
    assert.throws(
      () => inspectFolderPath(beyond, { home: workspace.home }),
      (error: unknown) => error instanceof FolderInspectionError && error.reason === "not-a-repository",
    )

    const large = path.join(workspace.work, "oversized-hub")
    for (let index = 0; index < 30; index++) mkdirSync(path.join(large, `folder-${index}`), { recursive: true })
    makeGitRepo(path.join(large, "folder-0"))
    const runtime = runtimeFor(workspace, { inspectionLimits: { maxEntries: 10, maxDurationMs: 5_000 } })
    try {
      const api = await connect(runtime)
      const response = await api.post("/api/projects/inspect", { path: large })
      assert.equal(response.status, 400)
      assert.equal(errorEnvelope(response).code, "VALIDATION_ERROR")
      assert.match(errorEnvelope(response).message, /too large/i)
      assert.ok(errorEnvelope(response).details?.some((detail) => detail.path === "path"))
      assert.equal(existsSync(workspace.registryPath), false)
    } finally {
      await runtime.dispose()
    }
  })

  it("re-adds an existing canonical path as created false, refreshes metadata and switches the active project", async () => {
    const workspace = makeWorkspace()
    const single = path.join(workspace.work, "refresh-single")
    makeGitRepo(single)
    const hub = path.join(workspace.work, "refresh-hub")
    makeGitRepo(path.join(hub, "alpha"))
    makeGitRepo(path.join(hub, "beta"))
    const link = path.join(workspace.work, "refresh-link")
    makeDirLink(single, link)
    const runtime = runtimeFor(workspace)
    try {
      const api = await connect(runtime)
      const first = await api.post("/api/projects", { path: single })
      assert.equal(first.status, 201)
      const firstBody = first.json<{ project: { id: string; metadata: Record<string, unknown> }; created: boolean }>()
      assert.equal(firstBody.created, true)
      assert.deepEqual(firstBody.project.metadata, { repositoryCount: 1, maxDepth: 0, hasConfig: false })
      const second = await api.post("/api/projects", { path: hub })
      assert.equal(second.status, 201)
      const secondBody = second.json<{ project: { id: string } }>()
      assert.equal((await api.get("/api/projects/active")).json<{ active: { project: { id: string } } }>().active.project.id, secondBody.project.id)
      makeGitRepo(single, SECRET_CONFIG)
      const reAdded = await api.post("/api/projects", { path: link })
      assert.equal(reAdded.status, 200)
      const reAddedBody = reAdded.json<{ project: { id: string; path: string; metadata: Record<string, unknown> }; created: boolean }>()
      assert.equal(reAddedBody.created, false)
      assert.equal(reAddedBody.project.id, firstBody.project.id)
      assert.equal(reAddedBody.project.path, realpathSync(single))
      assert.deepEqual(reAddedBody.project.metadata, { repositoryCount: 1, maxDepth: 0, hasConfig: true })
      const active = await api.get("/api/projects/active")
      assert.equal(active.status, 200)
      assert.equal(active.json<{ active: { state: string; project: { id: string } } }>().active.state, "usable")
      assert.equal(active.json<{ active: { project: { id: string } } }>().active.project.id, firstBody.project.id)
      const stored = JSON.parse(readFileSync(workspace.registryPath, "utf8")) as { activeProjectId: string; projects: Array<{ id: string }> }
      assert.equal(stored.activeProjectId, firstBody.project.id)
      assert.deepEqual(sortedStrings(stored.projects.map((entry) => entry.id)), sortedStrings([firstBody.project.id, secondBody.project.id]))
      assert.equal(existsSync(path.join(single, ".dev-rover", "config.jsonc")), true)
    } finally {
      await runtime.dispose()
    }
  })
})
