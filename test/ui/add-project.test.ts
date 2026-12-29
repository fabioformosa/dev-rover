import assert from "node:assert/strict"
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import path from "node:path"
import { describe, it } from "node:test"
import { registerDevRoverUi, UI_COMMAND, type UiCommandDefinition } from "../../src/plugin/ui.ts"
import { ErrorEnvelopeSchema } from "../../src/ui/contracts/index.ts"
import { FolderInspectionError, inspectFolderPathAsync, ProjectService, UiRuntime, UiServiceError } from "../../src/ui/server/index.ts"
import { exchangeToken, fakeHost, portOf, request, type ResponseResult } from "./helpers.ts"
import { makeGitRepo, makeWorkspace, type WorkspaceFixture } from "./project-fixtures.ts"

function makeTree(root: string, depth: number, branching: number): number {
  mkdirSync(root, { recursive: true })
  let created = 0
  const walk = (dir: string, level: number) => {
    if (level > depth) return
    for (let index = 0; index < branching; index++) {
      const child = path.join(dir, `d${index}`)
      mkdirSync(child)
      created++
      walk(child, level + 1)
    }
  }
  walk(root, 0)
  return created
}

function makeChain(root: string, depth: number): string {
  mkdirSync(root, { recursive: true })
  let current = root
  for (let index = 0; index < depth; index++) {
    current = path.join(current, `level-${index}`)
    mkdirSync(current)
  }
  return current
}

function errorEnvelope(response: ResponseResult): { code: string; message: string; details?: Array<{ path: string; message: string }> } {
  return ErrorEnvelopeSchema.parse(response.json()).error
}

interface Api {
  get(pathname: string): Promise<ResponseResult>
  post(pathname: string, body?: unknown): Promise<ResponseResult>
}

async function connect(url: string): Promise<Api> {
  const { cookie } = await exchangeToken(url)
  const port = portOf(url)
  return {
    get: (pathname) => request({ port, path: pathname, headers: { Cookie: cookie } }),
    post: (pathname, body) => request({
      port,
      method: "POST",
      path: pathname,
      headers: { Cookie: cookie },
      ...(body !== undefined ? { body: body as Record<string, unknown> } : {}),
    }),
  }
}

function pluginRuntime(workspace: WorkspaceFixture) {
  const host = fakeHost()
  const synthetics: string[] = []
  const session = {
    async synthetic(input: { text: string }) {
      synthetics.push(input.text)
    },
    async prompt() {
      throw new Error("a model turn must not start")
    },
  }
  const commands = new Map<string, UiCommandDefinition>()
  const editor = {
    add(definition: UiCommandDefinition) {
      commands.set(definition.name, definition)
    },
  }
  const ui = registerDevRoverUi({ session } as never, host, {
    env: workspace.env,
    home: workspace.home,
    inspectionLimits: { maxEntries: 80, maxDurationMs: 5_000 },
  })
  editor.add({
    name: "dev-rover",
    description: "existing plugin command",
    execute: async () => {},
  })
  editor.add(ui.command)
  return { host, session, synthetics, commands, ui }
}

describe("add-project regression", () => {
  it("inspects a large/deep tree without blocking the event loop and bounds work over its entry budget", async () => {
    const workspace = makeWorkspace()
    const big = path.join(workspace.work, "big-hub")
    makeTree(big, 2, 8)
    makeGitRepo(path.join(big, "d0", "d1", "git-repo"))
    const service = new ProjectService({
      registryPath: workspace.registryPath,
      home: workspace.home,
      inspectionLimits: { maxEntries: 100_000, maxDurationMs: 10_000 },
    })
    const ticks: number[] = []
    const timer = setInterval(() => ticks.push(Date.now()), 1)
    try {
      const inspection = await service.inspect({ path: big })
      assert.equal(inspection.kind, "hub")
      assert.equal(inspection.repositoryCount, 1)
    } finally {
      clearInterval(timer)
    }
    assert.ok(ticks.length > 0, "inspection yielded to the event loop while scanning")

    const limited = new ProjectService({
      registryPath: workspace.registryPath,
      home: workspace.home,
      inspectionLimits: { maxEntries: 50, maxDurationMs: 10_000 },
    })
    await assert.rejects(
      limited.inspect({ path: big }),
      (error: unknown) => error instanceof UiServiceError && error.status === 400 && error.code === "VALIDATION_ERROR" && /too large/i.test(error.message),
    )
  })

  it("adds adversarial folders as normal results or structured 4xx errors while the server and commands stay alive", async () => {
    const workspace = makeWorkspace()
    const single = path.join(workspace.work, "single-repo")
    makeGitRepo(single)
    const hub = path.join(workspace.work, "hub-repo")
    makeGitRepo(path.join(hub, "alpha"))
    makeGitRepo(path.join(hub, "services", "beta"))
    const missing = path.join(workspace.work, "missing-folder")
    const file = path.join(workspace.work, "plain.txt")
    writeFileSync(file, "not a directory")
    const plain = path.join(workspace.work, "plain-folder")
    mkdirSync(plain)
    const large = path.join(workspace.work, "large-folder")
    makeTree(large, 2, 5)
    const deepRepo = path.join(workspace.work, "deep-repo")
    makeChain(deepRepo, 3)
    makeGitRepo(path.join(deepRepo, "level-0", "level-1", "level-2", "repo"))
    const deepEmpty = path.join(workspace.work, "deep-empty")
    makeChain(deepEmpty, 16)
    const unreadable = path.join(workspace.work, "unreadable-repo")
    makeGitRepo(unreadable)
    if (process.platform !== "win32") chmodSync(unreadable, 0o000)

    const { host, synthetics, commands, ui } = pluginRuntime(workspace)
    try {
      await ui.command.execute({ sessionID: "ses_ui", prompt: { text: "" } })
      assert.equal(synthetics.length, 1)
      const url = /http:\/\/127\.0\.0\.1:\d+\/#token=[A-Za-z0-9_-]+/.exec(synthetics[0]!)![0]
      assert.equal(host.browserUrls[0], url)
      const api = await connect(url)
      const port = portOf(url)
      const assertAlive = async () => {
        const status = await api.get("/api/status")
        assert.equal(status.status, 200)
        assert.equal(ui.runtime.address, `http://127.0.0.1:${port}`)
        assert.equal(host.disposalRegistrations(), 1)
        assert.equal(host.disposals.size, 1, "the plugin disposal was not called")
        assert.ok(commands.has("dev-rover"), "/dev-rover stays registered")
        assert.ok(commands.has(UI_COMMAND), "/dev-rover-ui stays registered")
      }

      const singleResponse = await api.post("/api/projects", { path: single })
      assert.equal(singleResponse.status, 201)
      await assertAlive()
      const hubResponse = await api.post("/api/projects", { path: hub })
      assert.equal(hubResponse.status, 201)
      await assertAlive()
      const deepResponse = await api.post("/api/projects", { path: deepRepo })
      assert.equal(deepResponse.status, 201)
      await assertAlive()

      for (const input of [missing, file, plain, large, deepEmpty]) {
        const response = await api.post("/api/projects", { path: input })
        assert.equal(response.status, 400, input)
        assert.equal(errorEnvelope(response).code, "VALIDATION_ERROR", input)
        await assertAlive()
      }
      assert.match(errorEnvelope(await api.post("/api/projects", { path: large })).message, /too large/i)

      const unreadableResponse = await api.post("/api/projects", { path: unreadable })
      if (process.platform !== "win32") {
        assert.equal(unreadableResponse.status, 400)
        assert.equal(errorEnvelope(unreadableResponse).code, "VALIDATION_ERROR")
      } else {
        assert.ok(unreadableResponse.status === 201 || unreadableResponse.status === 400)
      }
      await assertAlive()

      const stored = JSON.parse(readFileSync(workspace.registryPath, "utf8")) as { activeProjectId: string; projects: Array<{ path: string }> }
      assert.ok(stored.projects.some((project) => project.path.endsWith("hub-repo")))
      assert.ok(stored.activeProjectId.length > 0)
      assert.equal(existsSync(workspace.registryPath), true)
    } finally {
      if (process.platform !== "win32") chmodSync(unreadable, 0o755)
      await ui.dispose()
    }
  })

  it("cancels an in-flight inspection when its abort signal fires", async () => {
    const workspace = makeWorkspace()
    const repo = path.join(workspace.work, "cancel-repo")
    makeGitRepo(repo)
    const controller = new AbortController()
    const pending = inspectFolderPathAsync(repo, { signal: controller.signal })
    controller.abort()
    await assert.rejects(
      pending,
      (error: unknown) => error instanceof FolderInspectionError && error.reason === "cancelled",
    )
  })

  it("does not dispose or reload a running UI runtime when adding a large folder", async () => {
    const workspace = makeWorkspace()
    const large = path.join(workspace.work, "large-hub")
    makeTree(large, 2, 5)
    makeGitRepo(path.join(large, "d0", "repo"))
    const host = fakeHost()
    const runtime = new UiRuntime(host, {
      env: workspace.env,
      home: workspace.home,
      inspectionLimits: { maxEntries: 500, maxDurationMs: 5_000 },
    })
    try {
      const opened = await runtime.open()
      const api = await connect(opened.url)
      const response = await api.post("/api/projects", { path: large })
      assert.equal(response.status, 201)
      assert.equal(runtime.address, `http://127.0.0.1:${portOf(opened.url)}`)
      assert.equal(host.disposals.size, 1)
      assert.equal(host.disposalRegistrations(), 1)
      assert.equal((await api.get("/api/status")).status, 200)
    } finally {
      await runtime.dispose()
    }
  })
})
