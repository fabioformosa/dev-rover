import assert from "node:assert/strict"
import { mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs"
import path from "node:path"
import { describe, it } from "node:test"
import {
  ErrorEnvelopeSchema,
  RehearsalCatalogResponseSchema,
  RehearsalSimulateResponseSchema,
} from "../../src/ui/contracts/index.ts"
import { UiRuntime } from "../../src/ui/server/index.ts"
import { exchangeToken, fakeHost, portOf, request, type ResponseResult } from "../ui/helpers.ts"
import { makeWorkspace, type WorkspaceFixture } from "../ui/project-fixtures.ts"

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

function writeRegistry(workspace: WorkspaceFixture, projects: Array<{ id: string; name: string; path: string; kind: "single" }>): void {
  mkdirSync(path.dirname(workspace.registryPath), { recursive: true })
  writeFileSync(workspace.registryPath, JSON.stringify({ version: 1, activeProjectId: projects[0]?.id ?? null, projects }))
}

function errorOf(response: ResponseResult) {
  return ErrorEnvelopeSchema.parse(response.json()).error
}

function setupProject(config: Record<string, unknown> = { tracker: { adapter: "local-md" } }) {
  const ws = makeWorkspace()
  const dir = path.join(ws.work, "configured")
  mkdirSync(path.join(dir, ".git"), { recursive: true })
  writeFile(dir, ".dev-rover/config.jsonc", JSON.stringify(config))
  writeRegistry(ws, [{ id: "p_single", name: "configured", path: dir, kind: "single" }])
  return { ws, dir, runtime: runtimeFor(ws) }
}

function snapshotTree(root: string): Record<string, string> {
  const out: Record<string, string> = {}
  const walk = (dir: string, relative: string) => {
    for (const entry of readdirSync(dir).sort((a, b) => a.localeCompare(b))) {
      const full = path.join(dir, entry)
      const rel = relative ? `${relative}/${entry}` : entry
      const stat = statSync(full)
      if (stat.isDirectory()) walk(full, rel)
      else out[rel] = readFileSync(full, "utf8")
    }
  }
  walk(root, "")
  return out
}

describe("rehearsal HTTP API", () => {
  it("guards authentication, methods, query and body, and returns the visible catalog and deterministic timeline", async () => {
    const { runtime } = setupProject()
    try {
      const { api, cookie } = await connect(runtime)
      assert.equal((await api.get("/api/projects/p_single/rehearsal/catalog", "")).status, 401)
      assert.equal((await api.post("/api/projects/p_single/rehearsal/simulate", undefined, { edits: [], fixtureId: "single-repo", scenarioId: "happy-path" })).status, 401)

      assert.equal((await api.get("/api/projects/p_single/rehearsal/simulate", cookie)).status, 405)
      assert.equal((await api.get("/api/projects/p_single/rehearsal/simulate", cookie)).headers.allow, "POST")
      assert.equal((await api.get("/api/projects/p_single/rehearsal/catalog", cookie, "DELETE")).status, 405)
      assert.equal((await api.get("/api/projects/missing/rehearsal/catalog", cookie)).status, 404)
      assert.equal((await api.get("/api/projects/p_single/rehearsal/catalog?other=1", cookie)).status, 400)
      assert.equal((await api.get("/api/projects/p_single/rehearsal/catalog?repo=../escape", cookie)).status, 400)
      const badBody = await api.post("/api/projects/p_single/rehearsal/simulate", cookie, { edits: [], fixtureId: "nope", scenarioId: "happy-path" })
      assert.equal(badBody.status, 400)
      assert.equal(errorOf(badBody).code, "VALIDATION_ERROR")
      const badCatalog = await api.post("/api/projects/p_single/rehearsal/catalog", cookie, { edits: [{ kind: "set", layer: "user", path: "run.max_dev_turns", value: 2 }] })
      assert.equal(badCatalog.status, 400)

      const catalogResponse = await api.get("/api/projects/p_single/rehearsal/catalog", cookie)
      assert.equal(catalogResponse.status, 200)
      const catalog = RehearsalCatalogResponseSchema.parse(catalogResponse.json())
      assert.equal(catalog.valid, true)
      assert.deepEqual(catalog.fixtures.map((fixture) => fixture.id), ["single-repo", "multi-repo-leg", "multi-leg-after", "release-leg"])
      assert.equal(catalog.scenarios.length, 10)
      assert.equal(catalog.fixtures.find((fixture) => fixture.id === "single-repo")!.applicable, true)
      const release = catalog.fixtures.find((fixture) => fixture.id === "release-leg")!
      assert.equal(release.applicable, false)
      assert.ok(release.reasons.some((reason) => reason.settingPath === "release.adapter"))
      assert.equal(catalog.scenarios.find((scenario) => scenario.id === "happy-path")!.applicable, true)
      assert.equal(catalog.scenarios.find((scenario) => scenario.id === "waiting-manual-pr-merge")!.applicable, false)
      for (const scenario of catalog.scenarios) {
        assert.deepEqual(Object.keys(scenario.byFixture).sort((a, b) => a.localeCompare(b)), ["multi-leg-after", "multi-repo-leg", "release-leg", "single-repo"])
        assert.equal(scenario.byFixture["release-leg"]!.applicable, false)
      }

      const editedCatalog = await api.post("/api/projects/p_single/rehearsal/catalog", cookie, {
        edits: [{ kind: "set", layer: "project", path: "run.local_checks", value: "off" }],
        fixtureId: "single-repo",
      })
      assert.equal(editedCatalog.status, 200)
      const edited = RehearsalCatalogResponseSchema.parse(editedCatalog.json())
      assert.equal(edited.scenarios.find((scenario) => scenario.id === "local-checks-fail")!.applicable, false)
      assert.ok(edited.scenarios.find((scenario) => scenario.id === "local-checks-fail")!.reasons.some((reason) => reason.settingPath === "run.local_checks"))
      assert.equal(edited.scenarios.length, 10)

      const simulateBody = { edits: [], fixtureId: "single-repo", scenarioId: "happy-path" }
      const first = await api.post("/api/projects/p_single/rehearsal/simulate", cookie, simulateBody)
      const second = await api.post("/api/projects/p_single/rehearsal/simulate", cookie, simulateBody)
      assert.equal(first.status, 200)
      assert.equal(second.status, 200)
      const firstParsed = RehearsalSimulateResponseSchema.parse(first.json())
      const secondParsed = RehearsalSimulateResponseSchema.parse(second.json())
      assert.equal(firstParsed.status, "ready")
      assert.deepEqual(firstParsed, secondParsed)
      assert.equal(first.body, second.body)
      if (firstParsed.status === "ready") {
        assert.equal(firstParsed.timeline.outcome.status, "done")
        assert.equal(firstParsed.workflow.fixtureId, "single-repo")
      }
    } finally {
      await runtime.dispose()
    }
  })

  it("blocks invalid drafts with structured issues, keeps catalogs visible and disabled, and does not fall back to persisted config", async () => {
    const { runtime, dir } = setupProject({ tracker: { adapter: "local-md" }, forge: { adapter: "github" } })
    try {
      const { api, cookie } = await connect(runtime)
      const before = snapshotTree(dir)
      const invalidEdits = [
        { kind: "set", layer: "project", path: "vcs.merge.mode", value: "pull-request" },
        { kind: "set", layer: "project", path: "vcs.push_branch", value: false },
      ]
      const catalog = RehearsalCatalogResponseSchema.parse((await api.post("/api/projects/p_single/rehearsal/catalog", cookie, { edits: invalidEdits })).json())
      assert.equal(catalog.valid, false)
      assert.ok(catalog.issues.length > 0)
      for (const issue of catalog.issues) {
        assert.equal(typeof issue.source, "string")
        assert.equal(typeof issue.path, "string")
        assert.equal(typeof issue.message, "string")
      }
      assert.ok(catalog.issues.some((issue) => issue.path === "vcs.push_branch" && /pull requests require vcs\.push_branch: true/.test(issue.message)))
      assert.deepEqual(catalog.fixtures.map((fixture) => fixture.id), ["single-repo", "multi-repo-leg", "multi-leg-after", "release-leg"])
      assert.equal(catalog.fixtures.every((fixture) => !fixture.applicable && fixture.reasons.every((reason) => reason.code === "draft-invalid")), true)
      assert.equal(catalog.scenarios.length, 10)
      assert.equal(catalog.scenarios.every((scenario) => !scenario.applicable), true)

      const simulate = await api.post("/api/projects/p_single/rehearsal/simulate", cookie, {
        edits: invalidEdits,
        fixtureId: "single-repo",
        scenarioId: "happy-path",
      })
      assert.equal(simulate.status, 200)
      const blocked = RehearsalSimulateResponseSchema.parse(simulate.json())
      assert.equal(blocked.status, "blocked")
      if (blocked.status === "blocked") {
        assert.equal(blocked.reason, "invalid-draft")
        assert.ok(blocked.issues.some((issue) => issue.path === "vcs.push_branch"))
        assert.equal("timeline" in blocked, false, "invalid draft produces no partial simulation")
      }

      // A schema-invalid edit also blocks with property-level source/path/message issues.
      const schemaInvalid = RehearsalSimulateResponseSchema.parse((await api.post("/api/projects/p_single/rehearsal/simulate", cookie, {
        edits: [{ kind: "set", layer: "project", path: "run.max_dev_turns", value: 0 }],
        fixtureId: "single-repo",
        scenarioId: "happy-path",
      })).json())
      assert.equal(schemaInvalid.status, "blocked")
      if (schemaInvalid.status === "blocked") {
        assert.equal(schemaInvalid.reason, "invalid-draft")
        assert.ok(schemaInvalid.issues.some((issue) => issue.path === "run.max_dev_turns" && issue.message.length > 0))
      }
      assert.deepEqual(snapshotTree(dir), before, "invalid rehearsal requests wrote no file and created none")
    } finally {
      await runtime.dispose()
    }
  })

  it("blocks inapplicable selections with structured reasons and setting paths, and applies draft edits without side effects", async () => {
    const { runtime, dir } = setupProject({ tracker: { adapter: "local-md" }, ci: { adapter: "github-actions" }, forge: { adapter: "github" } })
    try {
      const { api, cookie } = await connect(runtime)
      const before = snapshotTree(dir)

      const releaseBlocked = RehearsalSimulateResponseSchema.parse((await api.post("/api/projects/p_single/rehearsal/simulate", cookie, {
        edits: [],
        fixtureId: "release-leg",
        scenarioId: "happy-path",
      })).json())
      assert.equal(releaseBlocked.status, "blocked")
      if (releaseBlocked.status === "blocked") {
        assert.equal(releaseBlocked.reason, "inapplicable")
        assert.ok(releaseBlocked.blockers.some((reason) => reason.settingPath === "release.adapter"))
        assert.equal("timeline" in releaseBlocked, false)
      }

      const branchBlocked = RehearsalSimulateResponseSchema.parse((await api.post("/api/projects/p_single/rehearsal/simulate", cookie, {
        edits: [
          { kind: "set", layer: "project", path: "ci.adapter", value: "none" },
          { kind: "set", layer: "project", path: "run.ci.run_on", value: [] },
        ],
        fixtureId: "single-repo",
        scenarioId: "branch-ci-fail",
      })).json())
      assert.equal(branchBlocked.status, "blocked")
      if (branchBlocked.status === "blocked") {
        const paths = branchBlocked.blockers.map((reason) => reason.settingPath)
        assert.ok(paths.includes("ci.adapter"))
        assert.ok(paths.includes("run.ci.run_on"))
      }

      const approvalBlocked = RehearsalSimulateResponseSchema.parse((await api.post("/api/projects/p_single/rehearsal/simulate", cookie, {
        edits: [{ kind: "set", layer: "project", path: "run.human_review_point", value: "never" }],
        fixtureId: "single-repo",
        scenarioId: "approval-stop",
      })).json())
      assert.equal(approvalBlocked.status, "blocked")
      if (approvalBlocked.status === "blocked") {
        assert.ok(approvalBlocked.blockers.some((reason) => reason.settingPath === "run.human_review_point"))
      }

      const persisted = RehearsalSimulateResponseSchema.parse((await api.post("/api/projects/p_single/rehearsal/simulate", cookie, {
        edits: [],
        fixtureId: "single-repo",
        scenarioId: "target-ci-fail",
      })).json())
      const edited = RehearsalSimulateResponseSchema.parse((await api.post("/api/projects/p_single/rehearsal/simulate", cookie, {
        edits: [{ kind: "set", layer: "project", path: "run.ci.on_red_main", value: "stop" }],
        fixtureId: "single-repo",
        scenarioId: "target-ci-fail",
      })).json())
      assert.equal(persisted.status, "ready")
      assert.equal(edited.status, "ready")
      if (persisted.status === "ready" && edited.status === "ready") {
        assert.equal(persisted.timeline.outcome.status, "done")
        assert.equal(edited.timeline.outcome.status, "stopped")
        assert.match(edited.timeline.outcome.reason ?? "", /on_red_main is stop/)
      }

      const releaseReady = await api.post("/api/projects/p_single/rehearsal/simulate", cookie, {
        edits: [
          { kind: "set", layer: "project", path: "release.adapter", value: "command" },
          { kind: "set", layer: "project", path: "release.options.publish", value: "echo release" },
        ],
        fixtureId: "release-leg",
        scenarioId: "happy-path",
      })
      const ready = RehearsalSimulateResponseSchema.parse(releaseReady.json())
      assert.equal(ready.status, "ready")
      if (ready.status === "ready") {
        assert.ok(ready.timeline.events.some((event) => event.step === "release" && event.legIndex === 0))
        assert.equal(ready.timeline.outcome.status, "done")
      }

      assert.deepEqual(snapshotTree(dir), before, "simulation mutated no project file and created none")
    } finally {
      await runtime.dispose()
    }
  })
})
