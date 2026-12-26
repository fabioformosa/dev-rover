import assert from "node:assert/strict"
import { mkdirSync, writeFileSync } from "node:fs"
import path from "node:path"
import { describe, it } from "node:test"
import {
  ConfigPreviewResponseSchema,
  ConfigSaveResponseSchema,
  ErrorEnvelopeSchema,
  WorkflowResponseSchema,
} from "../../src/ui/contracts/index.ts"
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

describe("workflow HTTP API", () => {
  it("requires authentication, guards methods and returns the five-tab model with draft preview", async () => {
    const ws = makeWorkspace()
    const dir = path.join(ws.work, "configured")
    mkdirSync(path.join(dir, ".git"), { recursive: true })
    writeFile(dir, ".dev-rover/config.jsonc", JSON.stringify({ tracker: { adapter: "local-md" }, run: { max_dev_turns: 3 } }))
    writeRegistry(ws, [{ id: "p_single", name: "configured", path: dir, kind: "single" }])
    const runtime = runtimeFor(ws)
    try {
      const { api, cookie } = await connect(runtime)
      assert.equal((await api.get("/api/projects/p_single/workflow", "")).status, 401)
      assert.equal((await api.post("/api/projects/p_single/workflow/preview", undefined, { edits: [] })).status, 401)

      const read = await api.get("/api/projects/p_single/workflow", cookie)
      assert.equal(read.status, 200)
      const body = WorkflowResponseSchema.parse(read.json())
      assert.deepEqual(body.model.tabs.map((tab) => tab.id), ["run", "review", "plan", "capture", "explore"])
      assert.equal(body.preview.status, "ok")
      assert.equal(body.model.creation.available, false)

      const preview = await api.post("/api/projects/p_single/workflow/preview", cookie, {
        edits: [{ kind: "set", layer: "project", path: "run.max_dev_turns", value: 8 }],
      })
      assert.equal(preview.status, 200)
      const previewBody = WorkflowResponseSchema.parse(preview.json())
      const develop = previewBody.model.tabs.find((tab) => tab.id === "run")!.steps.find((step) => step.id === "develop")!
      assert.match(develop.summary, /Budget 8 turns/)
      assert.equal(previewBody.preview.properties.find((property) => property.path === "run.max_dev_turns")!.value, 8)

      const wrongGet = await api.get("/api/projects/p_single/workflow/preview", cookie)
      assert.equal(wrongGet.status, 405)
      assert.equal(wrongGet.headers.allow, "POST")
      const wrongPost = await api.post("/api/projects/p_single/workflow", cookie, {})
      assert.equal(wrongPost.status, 405)
      assert.equal(wrongPost.headers.allow, "GET")

      const badBody = await api.post("/api/projects/p_single/workflow/preview", cookie, { edits: [{ kind: "set", layer: "user", path: "run.max_dev_turns", value: 4 }] })
      assert.equal(badBody.status, 400)
      assert.equal(errorOf(badBody).code, "VALIDATION_ERROR")

      assert.equal((await api.get("/api/projects/missing/workflow", cookie)).status, 404)
      assert.equal((await api.get("/api/projects/p_single/workflow?repo=../escape", cookie)).status, 400)
      assert.equal((await api.get("/api/projects/p_single/workflow?other=1", cookie)).status, 400)
    } finally {
      await runtime.dispose()
    }
  })

  it("updates Plan, Explore and Capture through real workflow preview requests", async () => {
    const ws = makeWorkspace()
    const dir = path.join(ws.work, "configured")
    mkdirSync(path.join(dir, ".git"), { recursive: true })
    writeFile(dir, ".dev-rover/config.jsonc", JSON.stringify({ tracker: { adapter: "script", options: { module: "./tracker.ts" } } }))
    writeRegistry(ws, [{ id: "p_single", name: "configured", path: dir, kind: "single" }])
    const runtime = runtimeFor(ws)
    try {
      const { api, cookie } = await connect(runtime)
      const preview = await api.post("/api/projects/p_single/workflow/preview", cookie, {
        edits: [
          { kind: "set", layer: "project", path: "tracker.options.capture.fields", value: [{ key: "sprint", prompt: "Which sprint?", required: true }] },
          { kind: "set", layer: "project", path: "tracker.language", value: "it" },
          { kind: "set", layer: "project", path: "tracker.states.draft", value: "Backlog" },
          { kind: "set", layer: "project", path: "plan.templates", value: { "*": "builtin:bug" } },
          { kind: "set", layer: "project", path: "plan.entry_states", value: ["draft", "ready", "in_progress"] },
          { kind: "set", layer: "project", path: "plan.target_state", value: "in_progress" },
          { kind: "set", layer: "project", path: "explore.templates.container", value: "builtin:initiative" },
          { kind: "set", layer: "project", path: "explore.templates.item", value: "builtin:draft" },
          { kind: "set", layer: "project", path: "explore.target_state", value: "ready" },
        ],
      })
      assert.equal(preview.status, 200)
      const body = WorkflowResponseSchema.parse(preview.json())
      assert.equal(body.preview.valid, true, JSON.stringify(body.preview.issues))
      const captureFields = body.preview.properties.find((property) => property.path === "tracker.options.capture.fields")!
      assert.deepEqual(captureFields.value, [{ key: "sprint", prompt: "Which sprint?", required: true }])
      assert.equal(captureFields.label, "Capture fields")
      const summaries: Array<[string, string, RegExp]> = [
        ["plan", "pl-write", /Template "\*" builtin:bug/],
        ["plan", "pl-mark", /Leaves the item in in_progress/],
        ["capture", "cp-fields", /1 capture field\(s\): sprint/],
        ["capture", "cp-language", /Tracker language: it/],
        ["capture", "cp-mark", /Moves to Backlog/],
        ["capture", "cp-handoff", /Explored items land in ready/],
        ["explore", "ex-split", /Container template builtin:initiative · item template builtin:draft/],
        ["explore", "ex-mark", /Leaves items in ready · plan accepts draft, ready, in_progress/],
      ]
      for (const [tabId, stepId, expected] of summaries) {
        const tab = body.model.tabs.find((entry) => entry.id === tabId)!
        const found = tab.steps.find((entry) => entry.id === stepId)!
        assert.match(found.summary, expected)
      }
    } finally {
      await runtime.dispose()
    }
  })

  it("reports real provenance origins through the HTTP workflow endpoint and resets a project override", async () => {
    const ws = makeWorkspace()
    const dir = path.join(ws.work, "configured")
    mkdirSync(path.join(dir, ".git"), { recursive: true })
    writeFile(dir, ".dev-rover/config.jsonc", JSON.stringify({ tracker: { adapter: "local-md" }, run: { max_dev_turns: 5 } }))
    writeFile(dir, ".dev-rover/config.local.jsonc", JSON.stringify({ run: { review_gate: "none" } }))
    writeFile(dir, "package.json", JSON.stringify({ name: "configured", scripts: { test: "node --test" } }))
    writeRegistry(ws, [{ id: "p_single", name: "configured", path: dir, kind: "single" }])
    const runtime = runtimeFor(ws)
    try {
      const { api, cookie } = await connect(runtime)
      const read = WorkflowResponseSchema.parse((await api.get("/api/projects/p_single/workflow", cookie)).json())
      const origins = new Map(read.model.provenance.map((entry) => [entry.path, entry]))
      assert.equal(origins.get("run.max_dev_turns")!.origin, "explicit")
      assert.equal(origins.get("run.max_dev_turns")!.layer, "project")
      assert.equal(origins.get("run.max_dev_turns")!.resetAvailable, true)
      assert.equal(origins.get("run.review_gate")!.origin, "inherited")
      assert.equal(origins.get("checks")!.origin, "detected")
      assert.equal(origins.get("run.turn_ceiling")!.origin, "default")
      assert.ok(read.model.lensCounts.explicit > 0)
      assert.ok(read.model.lensCounts.inherited > 0)
      assert.ok(read.model.lensCounts.detected > 0)
      assert.ok(read.model.lensCounts.default > 0)

      const reset = await api.post("/api/projects/p_single/workflow/preview", cookie, {
        edits: [{ kind: "remove", layer: "project", path: "run.max_dev_turns" }],
      })
      assert.equal(reset.status, 200)
      const body = WorkflowResponseSchema.parse(reset.json())
      const resetEntry = body.model.provenance.find((entry) => entry.path === "run.max_dev_turns")!
      assert.equal(resetEntry.origin, "default")
      assert.equal(resetEntry.resetAvailable, false)
      assert.equal(body.preview.properties.find((property) => property.path === "run.max_dev_turns")!.value, 3)
    } finally {
      await runtime.dispose()
    }
  })

  it("returns creation shapes for an unconfigured project and saves a shape through preview and save", async () => {
    const ws = makeWorkspace()
    const dir = path.join(ws.work, "fresh")
    mkdirSync(path.join(dir, ".git"), { recursive: true })
    writeRegistry(ws, [{ id: "p_single", name: "fresh", path: dir, kind: "single" }])
    const runtime = runtimeFor(ws)
    try {
      const { api, cookie } = await connect(runtime)
      const read = WorkflowResponseSchema.parse((await api.get("/api/projects/p_single/workflow", cookie)).json())
      assert.equal(read.model.status, "unconfigured")
      assert.equal(read.model.creation.available, true)
      const blankShape = read.model.creation.shapes.find((shape) => shape.id === "blank")!
      assert.equal(blankShape.saveable, false)
      const defaultsShape = read.model.creation.shapes.find((shape) => shape.id === "defaults")!
      assert.equal(defaultsShape.saveable, false)
      assert.match(defaultsShape.reason ?? "", /tracker\.adapter/)

      const blankPreview = await api.post("/api/projects/p_single/workflow/preview", cookie, {
        edits: blankShape.edits,
        createInitial: true,
        creationShape: "blank",
      })
      assert.equal(blankPreview.status, 200)
      const blocked = WorkflowResponseSchema.parse(blankPreview.json())
      assert.equal(blocked.preview.valid, false)
      assert.ok(blocked.preview.issues.some((issue) => issue.path === "tracker.adapter"))

      const pullShape = read.model.creation.shapes.find((shape) => shape.id === "pull-request")!
      const requestBody = {
        edits: pullShape.edits,
        createInitial: true,
        creationShape: pullShape.id,
      }
      const shapePreview = await api.post("/api/projects/p_single/config/preview", cookie, requestBody)
      assert.equal(shapePreview.status, 200)
      const preview = ConfigPreviewResponseSchema.parse(shapePreview.json())
      assert.equal(preview.valid, true)
      const saved = await api.post("/api/projects/p_single/config/save", cookie, {
        ...requestBody,
        expectedRevisions: preview.revisions,
      })
      assert.equal(saved.status, 200)
      const savedBody = ConfigSaveResponseSchema.parse(saved.json())
      assert.equal(savedBody.status, "saved")
      const reloaded = WorkflowResponseSchema.parse((await api.get("/api/projects/p_single/workflow", cookie)).json())
      assert.equal(reloaded.model.status, "ok")
      const merge = reloaded.model.tabs.find((tab) => tab.id === "run")!.steps.find((step) => step.id === "merge")!
      assert.equal(merge.label, "Pull request")
    } finally {
      await runtime.dispose()
    }
  })
})
