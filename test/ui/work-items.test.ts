import assert from "node:assert/strict"
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { describe, it } from "node:test"
import {
  ConfigPreviewResponseSchema,
  ErrorEnvelopeSchema,
  TemplateInventorySchema,
  TemplateOverrideResponseSchema,
  TemplatePreviewSchema,
  TemplateRemoveResponseSchema,
  TemplateResetResponseSchema,
  WorkItemsLifecycleResponseSchema,
  type ConfigPreviewRequest,
  type ConfigSaveRequest,
} from "../../src/ui/contracts/index.ts"
import { UiRuntime, type UiRuntimeOptions } from "../../src/ui/server/index.ts"
import { builtinTemplateContent, builtinTemplates } from "../../src/template/index.ts"
import { exchangeToken, fakeHost, portOf, request, type ResponseResult } from "./helpers.ts"
import { makeDirLink, makeWorkspace, type WorkspaceFixture } from "./project-fixtures.ts"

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

const VALID_TEMPLATE = [
  "Whole item guidance.",
  "",
  "## Summary",
  "Summary guidance.",
  "",
  "## Acceptance criteria",
  "<!-- dev-rover: acceptance-criteria -->",
  "Acceptance guidance.",
  "",
  "## Route",
  "<!-- dev-rover: optional, route -->",
  "Route guidance.",
  "",
].join("\n")

const NO_ACCEPTANCE_TEMPLATE = [
  "Preamble guidance.",
  "",
  "## Summary",
  "Summary guidance.",
  "",
  "## Notes",
  "<!-- dev-rover: optional -->",
  "Notes guidance.",
  "",
].join("\n")

interface WorkItemsWorkspace {
  readonly ws: WorkspaceFixture
  readonly dir: string
  readonly runtime: UiRuntime
  readonly api: Api
  readonly cookie: string
  dispose(): Promise<void>
}

async function workspaceWith(
  configText: string,
  options: {
    templates?: Record<string, string>
    extraFiles?: Record<string, string>
    runtime?: UiRuntimeOptions
  } = {},
): Promise<WorkItemsWorkspace> {
  const ws = makeWorkspace()
  const dir = path.join(ws.work, "project")
  mkdirSync(path.join(dir, ".git"), { recursive: true })
  writeFile(dir, ".dev-rover/config.jsonc", configText)
  for (const [relative, content] of Object.entries(options.templates ?? {})) {
    writeFile(dir, `.dev-rover/${relative}`, content)
  }
  for (const [relative, content] of Object.entries(options.extraFiles ?? {})) {
    writeFile(dir, relative, content)
  }
  writeRegistry(ws, [{ id: "p_project", name: "project", path: dir, kind: "single" }])
  const runtime = runtimeFor(ws, options.runtime)
  const { api, cookie } = await connect(runtime)
  return {
    ws,
    dir,
    runtime,
    api,
    cookie,
    async dispose() {
      await runtime.dispose()
    },
  }
}

const DEFAULT_CONFIG = `// keep this comment
{
  "tracker": { "adapter": "local-md" },
  "run": { "review_gate": "all" }
}
`

describe("Work items lifecycle API", () => {
  it("requires authentication and permits only declared methods", async () => {
    const fixture = await workspaceWith(DEFAULT_CONFIG)
    try {
      assert.equal((await fixture.api.get("/api/projects/p_project/work-items/lifecycle", "")).status, 401)
      const wrong = await fixture.api.post("/api/projects/p_project/work-items/lifecycle", fixture.cookie, { edits: [] })
      assert.equal(wrong.status, 405)
      assert.equal(wrong.headers.allow, "GET")
      const previewWrong = await fixture.api.get("/api/projects/p_project/work-items/lifecycle/preview", fixture.cookie)
      assert.equal(previewWrong.status, 405)
      assert.equal(previewWrong.headers.allow, "POST")
      assert.equal((await fixture.api.post("/api/projects/p_project/work-items/templates/preview", fixture.cookie, { ref: "x", content: "x", extra: true })).status, 400)
      assert.equal((await fixture.api.get("/api/projects/p_project/work-items/templates/override", fixture.cookie)).status, 405)
    } finally {
      await fixture.dispose()
    }
  })

  it("derives six logical states, explicit null comment-only, inheritance, controls, derived steps and integration explanation", async () => {
    const userConfig = JSON.stringify({
      tracker: { adapter: "local-md", states: { ready: "Ready for work", blocked: "Blocked" } },
    })
    const config = `// lifecycle config
{
  "tracker": {
    "adapter": "local-md",
    "states": {
      "draft": "Backlog",
      "in_review": "In review",
      "done": null
    },
    "finished_states": ["Closed"],
    "entry_states": ["ready", "blocked"]
  },
  "plan": {
    "templates": { "*": "builtin:work-item" },
    "entry_states": ["draft", "ready"],
    "target_state": "ready"
  },
  "explore": {
    "templates": { "container": "builtin:initiative", "item": "builtin:draft" },
    "target_state": "draft"
  }
}
`
    const fixture = await workspaceWith(config)
    // Place a user-layer configuration to verify inherited values are distinguished from project explicit values.
    const xdgUser = path.join(fixture.ws.xdg, "dev-rover", "config.jsonc")
    mkdirSync(path.dirname(xdgUser), { recursive: true })
    writeFileSync(xdgUser, userConfig)
    try {
      const response = await fixture.api.get("/api/projects/p_project/work-items/lifecycle", fixture.cookie)
      assert.equal(response.status, 200)
      const body = WorkItemsLifecycleResponseSchema.parse(response.json())
      const lifecycle = body.lifecycle
      assert.deepEqual(lifecycle.states.map((state) => state.state), ["draft", "ready", "in_progress", "in_review", "done", "blocked"])
      const byState = Object.fromEntries(lifecycle.states.map((state) => [state.state, state]))
      assert.equal(byState.draft?.effective, "Backlog")
      assert.equal(byState.draft?.kind, "mapped")
      assert.equal(byState.draft?.explicitInProject, true)
      assert.equal(byState.ready?.effective, "Ready for work")
      assert.equal(byState.ready?.origin, "inherited")
      assert.equal(byState.ready?.explicitInProject, false)
      assert.equal(byState.ready?.source, xdgUser)
      assert.equal(byState.done?.effective, null)
      assert.equal(byState.done?.commentOnly, true)
      assert.equal(byState.done?.kind, "comment-only")
      assert.equal(byState.in_progress?.effective, null)
      assert.equal(byState.in_progress?.commentOnly, false)
      assert.equal(byState.in_progress?.kind, "unmapped")
      assert.deepEqual(lifecycle.suggestions, ["Backlog", "Ready for work", "In review", "Blocked"])
      assert.deepEqual(lifecycle.trackerEntryStates.value, ["ready", "blocked"])
      assert.equal(lifecycle.trackerEntryStates.path, "tracker.entry_states")
      assert.deepEqual(lifecycle.trackerFinishedStates.value, ["Closed"])
      assert.equal(lifecycle.exploreTargetState.value, "draft")
      assert.deepEqual(lifecycle.planEntryStates.value, ["draft", "ready"])
      assert.equal(lifecycle.planTargetState.value, "ready")
      assert.equal(lifecycle.derived.explored.targetState, "draft")
      assert.equal(lifecycle.derived.explored.accepted, true)
      assert.equal(lifecycle.derived.explored.targetPath, "explore.target_state")
      assert.equal(lifecycle.derived.planned.targetState, "ready")
      assert.equal(lifecycle.derived.planned.accepted, true)
      assert.equal(lifecycle.derived.planned.targetPath, "plan.target_state")
      assert.equal(lifecycle.integration.adapter, "local-md")
      assert.equal(lifecycle.integration.known, true)
      assert.equal(lifecycle.integration.canEnumerateStatuses, false)
      assert.match(lifecycle.integration.statusesNote, /cannot enumerate/i)
      assert.match(lifecycle.integration.mutationNote, /never reads, creates or changes/i)
      assert.match(lifecycle.integration.explanation, /local-md|Markdown/i)
      assert.ok(lifecycle.unsupported.length >= 3)
      assert.ok(lifecycle.unsupported.some((mode) => /additional.*stages/i.test(mode.label) && mode.reason.length > 10))
      assert.ok(lifecycle.unsupported.some((mode) => /transition/i.test(mode.label)))
      assert.ok(lifecycle.unsupported.some((mode) => /status/i.test(mode.label)))
      assert.equal(body.preview.valid, true)
      assert.equal(body.preview.affectedFiles.length, 0, "read never writes")
      const disk = readFileSync(path.join(fixture.dir, ".dev-rover", "config.jsonc"), "utf8")
      assert.equal(disk, config)
    } finally {
      await fixture.dispose()
    }
  })

  it("shows loader property-level errors for invalid target/entry/finished combinations and blocks save until fixed", async () => {
    const fixture = await workspaceWith(DEFAULT_CONFIG)
    try {
      const invalidRequest: ConfigPreviewRequest = {
        edits: [
          { kind: "set", layer: "project", path: "tracker.entry_states", value: ["ready"] },
          { kind: "set", layer: "project", path: "plan.target_state", value: "blocked" },
          { kind: "set", layer: "project", path: "plan.entry_states", value: ["draft"] },
          { kind: "set", layer: "project", path: "explore.target_state", value: "in_review" },
          { kind: "set", layer: "project", path: "tracker.states.done", value: null },
          { kind: "set", layer: "project", path: "tracker.finished_states", value: [] },
        ],
      }
      const preview = await fixture.api.post("/api/projects/p_project/work-items/lifecycle/preview", fixture.cookie, invalidRequest)
      assert.equal(preview.status, 200)
      const body = WorkItemsLifecycleResponseSchema.parse(preview.json())
      assert.equal(body.preview.valid, false)
      const paths = body.preview.issues.map((issue) => issue.path)
      assert.ok(paths.includes("plan.target_state"), JSON.stringify(body.preview.issues))
      assert.ok(paths.includes("explore.target_state"), JSON.stringify(body.preview.issues))
      assert.ok(paths.includes("tracker.finished_states"), JSON.stringify(body.preview.issues))
      const planIssue = body.preview.issues.find((issue) => issue.path === "plan.target_state")
      assert.match(planIssue?.message ?? "", /not one of tracker\.entry_states/)
      const exploreIssue = body.preview.issues.find((issue) => issue.path === "explore.target_state")
      assert.match(exploreIssue?.message ?? "", /not one of plan\.entry_states/)
      const finishedIssue = body.preview.issues.find((issue) => issue.path === "tracker.finished_states")
      assert.match(finishedIssue?.message ?? "", /nothing would ever count as finished/)
      assert.equal(body.lifecycle.planTargetState.value, "blocked")
      assert.equal(body.lifecycle.derived.planned.accepted, false)
      assert.equal(body.lifecycle.derived.explored.accepted, false)
      assert.equal(body.lifecycle.states.find((state) => state.state === "done")?.commentOnly, true)

      const save = await fixture.api.post("/api/projects/p_project/config/save", fixture.cookie, {
        edits: invalidRequest.edits,
        expectedRevisions: body.preview.revisions,
      } satisfies ConfigSaveRequest)
      assert.equal(save.status, 422)
      assert.equal(errorOf(save).code, "CONFIG_INVALID")
      const unchanged = readFileSync(path.join(fixture.dir, ".dev-rover", "config.jsonc"), "utf8")
      assert.equal(unchanged, DEFAULT_CONFIG)

      const fixedRequest: ConfigPreviewRequest = {
        edits: [
          { kind: "set", layer: "project", path: "tracker.entry_states", value: ["ready", "blocked"] },
          { kind: "set", layer: "project", path: "plan.target_state", value: "blocked" },
          { kind: "set", layer: "project", path: "plan.entry_states", value: ["draft", "in_review"] },
          { kind: "set", layer: "project", path: "explore.target_state", value: "in_review" },
          { kind: "set", layer: "project", path: "tracker.states.done", value: null },
          { kind: "set", layer: "project", path: "tracker.finished_states", value: ["Done", "Closed"] },
        ],
      }
      const fixedPreview = await fixture.api.post("/api/projects/p_project/work-items/lifecycle/preview", fixture.cookie, fixedRequest)
      const fixedBody = WorkItemsLifecycleResponseSchema.parse(fixedPreview.json())
      assert.equal(fixedBody.preview.valid, true)
      assert.equal(fixedBody.preview.affectedFiles.length, 1)
      const saved = await fixture.api.post("/api/projects/p_project/config/save", fixture.cookie, {
        edits: fixedRequest.edits,
        expectedRevisions: fixedBody.preview.revisions,
      })
      assert.equal(saved.status, 200)
      const savedBody = saved.json() as { status: string; files: Array<{ source: string }>; doctor: unknown }
      assert.equal(savedBody.status, "saved")
      assert.deepEqual(savedBody.files.map((file) => file.source).sort((left, right) => left.localeCompare(right)), [".dev-rover/config.jsonc"])
      const written = readFileSync(path.join(fixture.dir, ".dev-rover", "config.jsonc"), "utf8")
      assert.match(written, /\/\/ keep this comment/)
      assert.match(written, /"review_gate": "all"/)
      assert.match(written, /"done": null/)
      const reread = WorkItemsLifecycleResponseSchema.parse((await fixture.api.get("/api/projects/p_project/work-items/lifecycle", fixture.cookie)).json())
      assert.equal(reread.lifecycle.states.find((state) => state.state === "done")?.commentOnly, true)
      assert.deepEqual(reread.lifecycle.trackerFinishedStates.value, ["Done", "Closed"])
      assert.equal(reread.lifecycle.derived.explored.accepted, true)
    } finally {
      await fixture.dispose()
    }
  })

  it("reports an unknown tracker adapter explicitly without adding adapter capabilities or calling the tracker", async () => {
    const config = JSON.stringify({
      tracker: { adapter: "local-md", states: { draft: "Backlog" } },
      adapters: ["./missing-presets"],
    }, null, 2)
    const fixture = await workspaceWith(config)
    try {
      const response = await fixture.api.get("/api/projects/p_project/work-items/lifecycle", fixture.cookie)
      const body = WorkItemsLifecycleResponseSchema.parse(response.json())
      assert.equal(body.lifecycle.integration.adapter, "local-md")
      assert.equal(body.lifecycle.integration.canEnumerateStatuses, false)
      assert.deepEqual(body.lifecycle.suggestions, ["Backlog"])
      assert.match(body.lifecycle.integration.statusesNote, /cannot enumerate/i)
      assert.match(body.lifecycle.integration.explanation, /local-md|Markdown/i)
      assert.equal(response.headers["cache-control"], "no-store")
    } finally {
      await fixture.dispose()
    }
  })

  it("redacts resolved substitutions from lifecycle and preview responses, keeping an invalid candidate unsubstituted", async () => {
    const stateSecret = "super-secret-state-value"
    const listSecret = "super-secret-finished-value"
    const targetSecret = "super-secret-target-value"
    const validConfig = JSON.stringify({
      tracker: {
        adapter: "local-md",
        states: { draft: "{env:DEV_ROVER_STATE_SECRET}", done: "Done" },
        finished_states: ["{env:DEV_ROVER_LIST_SECRET}"],
        entry_states: ["ready", "blocked"],
      },
      plan: {
        templates: { "*": "builtin:work-item" },
        entry_states: ["draft", "ready"],
        target_state: "{env:DEV_ROVER_TARGET}",
      },
      explore: { target_state: "draft" },
    }, null, 2)
    const fixture = await workspaceWith(validConfig)
    fixture.ws.env.DEV_ROVER_STATE_SECRET = stateSecret
    fixture.ws.env.DEV_ROVER_LIST_SECRET = listSecret
    fixture.ws.env.DEV_ROVER_TARGET = "blocked"
    try {
      for (const response of [
        await fixture.api.get("/api/projects/p_project/work-items/lifecycle", fixture.cookie),
        await fixture.api.post("/api/projects/p_project/work-items/lifecycle/preview", fixture.cookie, { edits: [] }),
      ]) {
        assert.equal(response.status, 200, JSON.stringify(response.json()))
        const raw = JSON.stringify(response.json())
        assert.equal(raw.includes(stateSecret), false, raw)
        assert.equal(raw.includes(listSecret), false, raw)
        const body = WorkItemsLifecycleResponseSchema.parse(response.json())
        assert.equal(body.lifecycle.states.find((state) => state.state === "draft")?.effective, "[redacted]")
        assert.deepEqual(body.lifecycle.trackerFinishedStates.value, ["[redacted]"])
        assert.equal(body.lifecycle.planTargetState.value, "[redacted]")
        assert.deepEqual(body.lifecycle.suggestions, ["[redacted]", "Done"])
      }
    } finally {
      await fixture.dispose()
    }

    const invalidConfig = JSON.stringify({
      tracker: { adapter: "local-md", states: { draft: "Backlog", done: "Done" } },
      plan: {
        templates: { "*": "builtin:work-item" },
        entry_states: ["draft", "ready"],
        target_state: "{env:DEV_ROVER_TARGET_SECRET}",
      },
      explore: { target_state: "draft" },
    }, null, 2)
    const invalidFixture = await workspaceWith(invalidConfig)
    invalidFixture.ws.env.DEV_ROVER_TARGET_SECRET = targetSecret
    try {
      for (const response of [
        await invalidFixture.api.get("/api/projects/p_project/work-items/lifecycle", invalidFixture.cookie),
        await invalidFixture.api.post("/api/projects/p_project/work-items/lifecycle/preview", invalidFixture.cookie, { edits: [] }),
      ]) {
        assert.equal(response.status, 200)
        const raw = JSON.stringify(response.json())
        assert.equal(raw.includes(targetSecret), false, raw)
        assert.equal(raw.includes("{env:DEV_ROVER_TARGET_SECRET}"), true, raw)
        const body = WorkItemsLifecycleResponseSchema.parse(response.json())
        assert.equal(body.preview.valid, false)
        assert.equal(body.lifecycle.planTargetState.value, "{env:DEV_ROVER_TARGET_SECRET}")
      }
    } finally {
      await invalidFixture.dispose()
    }
  })
})

describe("Work items template inventory, preview and safe file operations", () => {
  it("lists all built-ins read-only and every project Markdown file with usage and real assignments", async () => {
    const config = `{
  "tracker": { "adapter": "local-md" },
  "plan": { "templates": { "*": "builtin:work-item", "bug": "builtin:bug", "story": "templates/existing.md" } },
  "explore": { "templates": { "container": "builtin:initiative", "item": "other-notes.md" } }
}
`
    const fixture = await workspaceWith(config, {
      templates: {
        "templates/existing.md": VALID_TEMPLATE,
        "other-notes.md": "# Notes\n\n## Summary\n\nBody.\n",
      },
    })
    try {
      const response = await fixture.api.get("/api/projects/p_project/work-items/templates", fixture.cookie)
      assert.equal(response.status, 200)
      const inventory = TemplateInventorySchema.parse(response.json())
      const builtins = inventory.templates.filter((entry) => entry.kind === "builtin")
      assert.deepEqual(builtins.map((entry) => entry.ref), builtinTemplates())
      assert.equal(builtins.length, 8)
      for (const entry of builtins) {
        assert.equal(entry.editable, false)
        assert.equal(entry.source, entry.ref)
      }
      const workItem = inventory.templates.find((entry) => entry.ref === "builtin:work-item")
      assert.equal(workItem?.active, true)
      assert.deepEqual(workItem?.usage, [{ key: "plan.templates.*", scope: "plan", type: "*", value: "builtin:work-item" }])
      const existing = inventory.templates.find((entry) => entry.ref === "templates/existing.md")
      assert.equal(existing?.kind, "project")
      assert.equal(existing?.editable, true)
      assert.equal(existing?.source, ".dev-rover/templates/existing.md")
      assert.equal(existing?.canonical, true)
      assert.equal(existing?.builtinOrigin, null)
      assert.equal(existing?.active, true)
      assert.deepEqual(existing?.usage, [{ key: "plan.templates.story", scope: "plan", type: "story", value: "templates/existing.md" }])
      const other = inventory.templates.find((entry) => entry.ref === "other-notes.md")
      assert.equal(other?.kind, "project")
      assert.equal(other?.editable, true)
      assert.equal(other?.source, ".dev-rover/other-notes.md")
      assert.equal(other?.canonical, false)
      assert.deepEqual(other?.usage, [{ key: "explore.templates.item", scope: "explore", value: "other-notes.md" }])
      assert.equal(other?.content, "# Notes\n\n## Summary\n\nBody.\n")
      assert.match(other?.revision ?? "", /^[0-9a-f]{64}$/)
      assert.deepEqual(inventory.availableTemplates, [...builtinTemplates(), "other-notes.md", "templates/existing.md"])
      assert.equal(inventory.requireAcceptanceCriteria, true)
      const planAssignments = Object.fromEntries(inventory.assignments.plan.map((entry) => [entry.type, entry]))
      assert.equal(planAssignments["*"]?.required, true)
      assert.equal(planAssignments["*"]?.explicitInProject, true)
      assert.equal(planAssignments["*"]?.effective, "builtin:work-item")
      assert.equal(planAssignments.bug?.explicitInProject, true)
      assert.equal(planAssignments.bug?.explicitValue, "builtin:bug")
      assert.equal(planAssignments.story?.explicitInProject, true)
      assert.equal(planAssignments.story?.effective, "templates/existing.md")
      assert.equal(inventory.assignments.explore.container.effective, "builtin:initiative")
      assert.equal(inventory.assignments.explore.container.explicitInProject, true)
      assert.equal(inventory.assignments.explore.item.explicitInProject, true)
      assert.equal(inventory.assignments.explore.item.effective, "other-notes.md")
      assert.equal(readFileSync(path.join(fixture.dir, ".dev-rover", "templates", "existing.md"), "utf8"), VALID_TEMPLATE)
    } finally {
      await fixture.dispose()
    }
  })

  it("previews valid and invalid template draft content with the real parser and plan-scoped acceptance-criteria rule", async () => {
    const fixture = await workspaceWith(DEFAULT_CONFIG)
    const planStoryDraft: ConfigPreviewRequest = {
      edits: [{ kind: "set", layer: "project", path: "plan.templates.story", value: "templates/story.md" }],
    }
    try {
      const valid = await fixture.api.post("/api/projects/p_project/work-items/templates/preview", fixture.cookie, {
        ref: "templates/story.md",
        content: VALID_TEMPLATE,
        draft: planStoryDraft,
      })
      assert.equal(valid.status, 200)
      const validBody = TemplatePreviewSchema.parse(valid.json())
      assert.equal(validBody.valid, true)
      assert.equal(validBody.acceptanceCriteriaRequired, true)
      assert.equal(validBody.template?.guidance, "Whole item guidance.")
      assert.deepEqual(validBody.template?.sections.map((section) => section.title), ["Summary", "Acceptance criteria", "Route"])
      assert.equal(validBody.template?.sections[0]?.required, true)
      assert.equal(validBody.template?.sections[1]?.acceptanceCriteria, true)
      assert.equal(validBody.template?.sections[2]?.required, false)
      assert.equal(validBody.template?.sections[2]?.route, true)
      assert.equal(validBody.template?.sections[1]?.guidance, "Acceptance guidance.")
      const rawValid = valid.json() as { template: Record<string, unknown>; [key: string]: unknown }
      const sortedKeys = (value: Record<string, unknown>) => Object.keys(value).sort((left, right) => left.localeCompare(right))
      assert.deepEqual(sortedKeys(rawValid), ["acceptanceCriteriaRequired", "errors", "ref", "template", "valid"])
      assert.deepEqual(sortedKeys(rawValid.template), ["guidance", "name", "sections"])
      for (const section of rawValid.template.sections as Array<Record<string, unknown>>) {
        assert.deepEqual(sortedKeys(section), ["acceptanceCriteria", "guidance", "required", "route", "title"])
      }
      assert.equal(JSON.stringify(validBody).includes("synthetic"), false)

      const unreferenced = await fixture.api.post("/api/projects/p_project/work-items/templates/preview", fixture.cookie, {
        ref: "templates/story.md",
        content: NO_ACCEPTANCE_TEMPLATE,
      })
      const unreferencedBody = TemplatePreviewSchema.parse(unreferenced.json())
      assert.equal(unreferencedBody.valid, true)
      assert.equal(unreferencedBody.acceptanceCriteriaRequired, false)
      assert.ok(unreferencedBody.template)

      const exploreReferenced = await fixture.api.post("/api/projects/p_project/work-items/templates/preview", fixture.cookie, {
        ref: "templates/story.md",
        content: NO_ACCEPTANCE_TEMPLATE,
        draft: { edits: [{ kind: "set", layer: "project", path: "explore.templates.item", value: "templates/story.md" }] },
      })
      const exploreBody = TemplatePreviewSchema.parse(exploreReferenced.json())
      assert.equal(exploreBody.valid, true)
      assert.equal(exploreBody.acceptanceCriteriaRequired, false)

      const noSections = await fixture.api.post("/api/projects/p_project/work-items/templates/preview", fixture.cookie, {
        ref: "templates/story.md",
        content: "just text with no heading\n",
      })
      const noSectionsBody = TemplatePreviewSchema.parse(noSections.json())
      assert.equal(noSectionsBody.valid, false)
      assert.equal(noSectionsBody.template, null)
      assert.match(noSectionsBody.errors[0] ?? "", /TemplateError|has no sections/)
      assert.match(noSectionsBody.errors[0] ?? "", /templates\/story\.md: has no sections/)

      const missingCriteria = await fixture.api.post("/api/projects/p_project/work-items/templates/preview", fixture.cookie, {
        ref: "templates/story.md",
        content: NO_ACCEPTANCE_TEMPLATE,
        draft: planStoryDraft,
      })
      const missingBody = TemplatePreviewSchema.parse(missingCriteria.json())
      assert.equal(missingBody.valid, false)
      assert.ok(missingBody.template)
      assert.match(missingBody.errors[0] ?? "", /acceptance-criteria/)
      assert.match(missingBody.errors[0] ?? "", /tracker\.require_acceptance_criteria is true/)

      const relaxed = await fixture.api.post("/api/projects/p_project/work-items/templates/preview", fixture.cookie, {
        ref: "templates/story.md",
        content: NO_ACCEPTANCE_TEMPLATE,
        draft: {
          edits: [
            { kind: "set", layer: "project", path: "plan.templates.story", value: "templates/story.md" },
            { kind: "set", layer: "project", path: "tracker.require_acceptance_criteria", value: false },
          ],
        },
      })
      const relaxedBody = TemplatePreviewSchema.parse(relaxed.json())
      assert.equal(relaxedBody.valid, true)
      assert.equal(relaxedBody.acceptanceCriteriaRequired, false)

      const duplicate = await fixture.api.post("/api/projects/p_project/work-items/templates/preview", fixture.cookie, {
        ref: "templates/story.md",
        content: "## Goal\nA\n\n## goal\nB\n",
      })
      const duplicateBody = TemplatePreviewSchema.parse(duplicate.json())
      assert.equal(duplicateBody.valid, false)
      assert.match(duplicateBody.errors[0] ?? "", /appears twice/)

      const traversal = await fixture.api.post("/api/projects/p_project/work-items/templates/preview", fixture.cookie, {
        ref: "../escape.md",
        content: VALID_TEMPLATE,
      })
      assert.equal(traversal.status, 400)
      assert.equal(errorOf(traversal).code, "VALIDATION_ERROR")
    } finally {
      await fixture.dispose()
    }
  })

  it("creates canonical templates in draft only, rejects traversal, unsafe names, collisions, symlink escapes and overwrites", async () => {
    const outside = makeWorkspace()
    const fixture = await workspaceWith(DEFAULT_CONFIG, {
      templates: { "templates/existing.md": VALID_TEMPLATE, "other-notes.md": "# Notes\n" },
    })
    try {
      const createRequest: ConfigPreviewRequest = {
        edits: [],
        templateFiles: [{ path: "templates/story.md", content: VALID_TEMPLATE, create: true }],
      }
      const preview = await fixture.api.post("/api/projects/p_project/config/preview", fixture.cookie, createRequest)
      assert.equal(preview.status, 200)
      const previewBody = ConfigPreviewResponseSchema.parse(preview.json())
      assert.equal(previewBody.valid, true)
      const created = previewBody.affectedFiles.find((file) => file.source === ".dev-rover/templates/story.md")
      assert.equal(created?.layer, "template")
      assert.equal(created?.operation, "create")
      assert.equal(created?.previousRevision, null)
      assert.match(created?.revision ?? "", /^[0-9a-f]{64}$/)
      assert.match(created?.diff ?? "", /\+Whole item guidance\./)
      assert.equal(previewBody.revisions.templates?.[".dev-rover/templates/story.md"], null)
      assert.equal(existsSync(path.join(fixture.dir, ".dev-rover", "templates", "story.md")), false, "preview never writes")

      const saved = await fixture.api.post("/api/projects/p_project/config/save", fixture.cookie, {
        ...createRequest,
        expectedRevisions: previewBody.revisions,
      })
      assert.equal(saved.status, 200)
      const savedBody = saved.json() as { status: string; files: Array<{ source: string; status: string; revision: string | null }>; revisions: { templates?: Record<string, string | null> } }
      assert.equal(savedBody.status, "saved")
      assert.equal(savedBody.files[0]?.source, ".dev-rover/templates/story.md")
      assert.equal(savedBody.files[0]?.status, "replaced")
      assert.equal(readFileSync(path.join(fixture.dir, ".dev-rover", "templates", "story.md"), "utf8"), VALID_TEMPLATE)
      assert.equal(savedBody.revisions.templates?.[".dev-rover/templates/story.md"], savedBody.files[0]?.revision)

      for (const requestBody of [
        { edits: [], templateFiles: [{ path: "../escape.md", content: VALID_TEMPLATE, create: true }] },
        { edits: [], templateFiles: [{ path: "templates/../escape.md", content: VALID_TEMPLATE, create: true }] },
        { edits: [], templateFiles: [{ path: "C:\\escape.md", content: VALID_TEMPLATE, create: true }] },
        { edits: [], templateFiles: [{ path: "templates/Upper.md", content: VALID_TEMPLATE, create: true }] },
        { edits: [], templateFiles: [{ path: "templates/nested/story.md", content: VALID_TEMPLATE, create: true }] },
        { edits: [], templateFiles: [{ path: "templates/existing.md", content: VALID_TEMPLATE, create: true }] },
        { edits: [], templateFiles: [{ path: "other-notes.md", content: VALID_TEMPLATE, create: true }] },
        { edits: [], templateFiles: [{ path: "notes.md", content: VALID_TEMPLATE, create: true }] },
        { edits: [], templateFiles: [{ path: "templates/story.md", content: "changed", create: true }] },
      ]) {
        const rejected = await fixture.api.post("/api/projects/p_project/config/preview", fixture.cookie, requestBody)
        assert.equal(rejected.status, 400, JSON.stringify(requestBody))
        assert.equal(errorOf(rejected).code, "VALIDATION_ERROR")
      }
      assert.equal(readFileSync(path.join(fixture.dir, ".dev-rover", "templates", "existing.md"), "utf8"), VALID_TEMPLATE)
      assert.equal(readFileSync(path.join(fixture.dir, ".dev-rover", "other-notes.md"), "utf8"), "# Notes\n")

      // A symlinked templates directory escaping the project is rejected by shared containment checks.
      mkdirSync(path.join(fixture.dir, ".dev-rover"), { recursive: true })
      const escaped = path.join(outside.root, "escaped-templates")
      mkdirSync(escaped, { recursive: true })
      makeDirLink(escaped, path.join(fixture.dir, ".dev-rover", "linked"))
      const symlinkAttack = await fixture.api.post("/api/projects/p_project/config/preview", fixture.cookie, {
        edits: [],
        templateFiles: [{ path: "linked/escape.md", content: VALID_TEMPLATE, create: true }],
      })
      assert.equal(symlinkAttack.status, 400)
      assert.match(errorOf(symlinkAttack).message, /escapes|Invalid template path/i)
      assert.equal(existsSync(path.join(escaped, "escape.md")), false)
    } finally {
      await fixture.dispose()
    }
  })

  it("edits existing files outside templates/, blocks invalid template saves, refuses referenced deletes and detects stale template revisions", async () => {
    const config = `// keep
{
  "tracker": { "adapter": "local-md" },
  "plan": { "templates": { "*": "builtin:work-item", "story": "other-notes.md" } }
}
`
    const fixture = await workspaceWith(config, {
      templates: { "other-notes.md": VALID_TEMPLATE, "templates/free.md": VALID_TEMPLATE },
    })
    try {
      const editRequest: ConfigPreviewRequest = {
        edits: [{ kind: "set", layer: "project", path: "run.review_gate", value: "none" }],
        templateFiles: [{ path: "other-notes.md", content: `${VALID_TEMPLATE}\nExtra guidance.\n` }],
      }
      const preview = await fixture.api.post("/api/projects/p_project/config/preview", fixture.cookie, editRequest)
      const previewBody = ConfigPreviewResponseSchema.parse(preview.json())
      assert.equal(previewBody.valid, true)
      assert.deepEqual(previewBody.affectedFiles.map((file) => `${file.source}:${file.operation}`).sort((left, right) => left.localeCompare(right)), [
        ".dev-rover/config.jsonc:update",
        ".dev-rover/other-notes.md:update",
      ])
      const templateChange = previewBody.affectedFiles.find((file) => file.layer === "template")!
      assert.equal(templateChange.editable, true)
      assert.match(templateChange.previousRevision ?? "", /^[0-9a-f]{64}$/)
      assert.notEqual(templateChange.revision, templateChange.previousRevision)
      assert.match(templateChange.diff, /\+Extra guidance\./)
      assert.ok(previewBody.revisions.templates?.[".dev-rover/other-notes.md"])

      // Invalid template content blocks the whole multi-file save and writes nothing.
      const invalidSave = await fixture.api.post("/api/projects/p_project/config/save", fixture.cookie, {
        edits: editRequest.edits,
        templateFiles: [{ path: "other-notes.md", content: "no sections here\n" }],
        expectedRevisions: previewBody.revisions,
      })
      assert.equal(invalidSave.status, 422)
      const invalidError = errorOf(invalidSave)
      assert.equal(invalidError.code, "CONFIG_INVALID")
      assert.ok(invalidError.details?.some((detail) => /has no sections/.test(detail.message)))
      assert.equal(readFileSync(path.join(fixture.dir, ".dev-rover", "other-notes.md"), "utf8"), VALID_TEMPLATE)
      assert.equal(readFileSync(path.join(fixture.dir, ".dev-rover", "config.jsonc"), "utf8"), config)

      const missingCriteriaSave = await fixture.api.post("/api/projects/p_project/config/save", fixture.cookie, {
        edits: editRequest.edits,
        templateFiles: [{ path: "other-notes.md", content: NO_ACCEPTANCE_TEMPLATE }],
        expectedRevisions: previewBody.revisions,
      })
      assert.equal(missingCriteriaSave.status, 422)
      assert.ok(errorOf(missingCriteriaSave).details?.some((detail) => /acceptance-criteria/.test(detail.message)))

      // A referenced custom template cannot be deleted.
      const deleteReferenced = await fixture.api.post("/api/projects/p_project/config/preview", fixture.cookie, {
        edits: [],
        templateFiles: [{ path: "other-notes.md", content: null }],
      })
      const deleteReferencedBody = ConfigPreviewResponseSchema.parse(deleteReferenced.json())
      assert.equal(deleteReferencedBody.valid, false)
      assert.ok(deleteReferencedBody.issues.some((issue) => /still referenced by plan\.templates\.story/.test(issue.message)))
      const deleteSave = await fixture.api.post("/api/projects/p_project/config/save", fixture.cookie, {
        edits: [],
        templateFiles: [{ path: "other-notes.md", content: null }],
        expectedRevisions: deleteReferencedBody.revisions,
      })
      assert.equal(deleteSave.status, 422)
      assert.equal(existsSync(path.join(fixture.dir, ".dev-rover", "other-notes.md")), true)

      // An unreferenced custom template can be deleted in the same multi-file save.
      const deleteDraft = await fixture.api.post("/api/projects/p_project/config/preview", fixture.cookie, {
        edits: editRequest.edits,
        templateFiles: [{ path: "templates/free.md", content: null }],
      })
      const deleteDraftBody = ConfigPreviewResponseSchema.parse(deleteDraft.json())
      assert.equal(deleteDraftBody.valid, true)
      const deleted = deleteDraftBody.affectedFiles.find((file) => file.source === ".dev-rover/templates/free.md")
      assert.equal(deleted?.operation, "delete")
      assert.equal(deleted?.revision, null)
      assert.match(deleted?.diff ?? "", /-Whole item guidance\./)

      // External edit to a template while reviewing yields 409 naming that file and no overwrite.
      const storyPath = path.join(fixture.dir, ".dev-rover", "other-notes.md")
      writeFileSync(storyPath, `${VALID_TEMPLATE}\nexternal edit\n`)
      const externalDisk = readFileSync(storyPath, "utf8")
      const stale = await fixture.api.post("/api/projects/p_project/config/save", fixture.cookie, {
        edits: editRequest.edits,
        templateFiles: editRequest.templateFiles,
        expectedRevisions: previewBody.revisions,
      })
      assert.equal(stale.status, 409)
      const staleError = errorOf(stale)
      assert.equal(staleError.code, "CONFIG_CONFLICT")
      assert.match(staleError.message, /\.dev-rover\/other-notes\.md/)
      assert.ok(staleError.details?.some((detail) => detail.path === ".dev-rover/other-notes.md"))
      assert.equal(readFileSync(storyPath, "utf8"), externalDisk)
      assert.equal(readFileSync(path.join(fixture.dir, ".dev-rover", "config.jsonc"), "utf8"), config)

      // Reload and reapply both files with fresh revisions.
      const freshBody = ConfigPreviewResponseSchema.parse((await fixture.api.post("/api/projects/p_project/config/preview", fixture.cookie, editRequest)).json())
      assert.match(freshBody.revisions.templates?.[".dev-rover/other-notes.md"] ?? "", /^[0-9a-f]{64}$/)
      assert.notEqual(freshBody.revisions.templates?.[".dev-rover/other-notes.md"], previewBody.revisions.templates?.[".dev-rover/other-notes.md"])
      const saved = await fixture.api.post("/api/projects/p_project/config/save", fixture.cookie, {
        edits: editRequest.edits,
        templateFiles: editRequest.templateFiles,
        expectedRevisions: freshBody.revisions,
      })
      assert.equal(saved.status, 200)
      const savedBody = saved.json() as { status: string; files: Array<{ source: string; status: string }> }
      assert.equal(savedBody.status, "saved")
      assert.deepEqual(savedBody.files.map((file) => file.source).sort((left, right) => left.localeCompare(right)), [".dev-rover/config.jsonc", ".dev-rover/other-notes.md"])
      assert.match(readFileSync(path.join(fixture.dir, ".dev-rover", "config.jsonc"), "utf8"), /\/\/ keep/)
      assert.equal(readFileSync(storyPath, "utf8"), `${VALID_TEMPLATE}\nExtra guidance.\n`)
    } finally {
      await fixture.dispose()
    }
  })

  it("allows overriding builtin:draft and builtin:initiative and editing explore templates without acceptance criteria", async () => {
    const fixture = await workspaceWith(DEFAULT_CONFIG, {
      templates: { "other-notes.md": VALID_TEMPLATE },
    })
    try {
      for (const ref of ["builtin:draft", "builtin:initiative"] as const) {
        const override = await fixture.api.post("/api/projects/p_project/work-items/templates/override", fixture.cookie, {
          ref,
          draft: { edits: [] },
        })
        assert.equal(override.status, 200)
        const overrideBody = TemplateOverrideResponseSchema.parse(override.json())
        assert.equal(overrideBody.edits.length, 1)
        const request: ConfigPreviewRequest = {
          edits: overrideBody.edits,
          templateFiles: [overrideBody.templateFile],
        }
        const preview = ConfigPreviewResponseSchema.parse((await fixture.api.post("/api/projects/p_project/config/preview", fixture.cookie, request)).json())
        assert.equal(preview.valid, true, JSON.stringify(preview.issues))
        assert.equal(preview.issues.some((issue) => /acceptance-criteria/.test(issue.message)), false)
        const saved = await fixture.api.post("/api/projects/p_project/config/save", fixture.cookie, {
          ...request,
          expectedRevisions: preview.revisions,
        })
        assert.equal(saved.status, 200, JSON.stringify(saved.json()))
        assert.equal(readFileSync(path.join(fixture.dir, ".dev-rover", overrideBody.templateFile.path), "utf8"), builtinTemplateContent(ref))
      }

      const editRequest: ConfigPreviewRequest = {
        edits: [{ kind: "set", layer: "project", path: "explore.templates.item", value: "other-notes.md" }],
        templateFiles: [{ path: "other-notes.md", content: NO_ACCEPTANCE_TEMPLATE }],
      }
      const editPreview = ConfigPreviewResponseSchema.parse((await fixture.api.post("/api/projects/p_project/config/preview", fixture.cookie, editRequest)).json())
      assert.equal(editPreview.valid, true, JSON.stringify(editPreview.issues))
      const editSaved = await fixture.api.post("/api/projects/p_project/config/save", fixture.cookie, {
        ...editRequest,
        expectedRevisions: editPreview.revisions,
      })
      assert.equal(editSaved.status, 200, JSON.stringify(editSaved.json()))
      assert.equal(readFileSync(path.join(fixture.dir, ".dev-rover", "other-notes.md"), "utf8"), NO_ACCEPTANCE_TEMPLATE)
      assert.match(readFileSync(path.join(fixture.dir, ".dev-rover", "config.jsonc"), "utf8"), /"item": "other-notes\.md"/)

      const planRequest: ConfigPreviewRequest = {
        edits: [
          { kind: "set", layer: "project", path: "explore.templates.item", value: "other-notes.md" },
          { kind: "set", layer: "project", path: "plan.templates.story", value: "other-notes.md" },
        ],
        templateFiles: [{ path: "other-notes.md", content: NO_ACCEPTANCE_TEMPLATE }],
      }
      const planPreview = ConfigPreviewResponseSchema.parse((await fixture.api.post("/api/projects/p_project/config/preview", fixture.cookie, planRequest)).json())
      assert.equal(planPreview.valid, false)
      assert.ok(planPreview.issues.some((issue) => issue.path === "plan.templates.story" && /acceptance-criteria/.test(issue.message)))
    } finally {
      await fixture.dispose()
    }
  })
})

describe("Work items template persistence races", () => {
  it("returns 409 naming a template file that appeared externally while saving a creation", async () => {
    const fixture = await workspaceWith(DEFAULT_CONFIG)
    try {
      const request: ConfigPreviewRequest = {
        edits: [],
        templateFiles: [{ path: "templates/story.md", content: VALID_TEMPLATE, create: true }],
      }
      const preview = ConfigPreviewResponseSchema.parse((await fixture.api.post("/api/projects/p_project/config/preview", fixture.cookie, request)).json())
      assert.equal(preview.valid, true)
      const external = `${VALID_TEMPLATE}\nexternal\n`
      writeFile(fixture.dir, ".dev-rover/templates/story.md", external)
      const save = await fixture.api.post("/api/projects/p_project/config/save", fixture.cookie, {
        ...request,
        expectedRevisions: preview.revisions,
      })
      assert.equal(save.status, 409)
      const error = errorOf(save)
      assert.equal(error.code, "CONFIG_CONFLICT")
      assert.match(error.message, /\.dev-rover\/templates\/story\.md/)
      assert.ok(error.details?.some((detail) => detail.path === ".dev-rover/templates/story.md"))
      assert.equal(readFileSync(path.join(fixture.dir, ".dev-rover", "templates", "story.md"), "utf8"), external)

      // Reloading turns the draft creation into an update against the new base revision.
      const reloaded = ConfigPreviewResponseSchema.parse((await fixture.api.post("/api/projects/p_project/config/preview", fixture.cookie, {
        edits: [],
        templateFiles: [{ path: "templates/story.md", content: VALID_TEMPLATE }],
      })).json())
      assert.equal(reloaded.valid, true)
      assert.equal(reloaded.affectedFiles[0]?.operation, "update")
      assert.match(reloaded.revisions.templates?.[".dev-rover/templates/story.md"] ?? "", /^[0-9a-f]{64}$/)
      const saved = await fixture.api.post("/api/projects/p_project/config/save", fixture.cookie, {
        edits: [],
        templateFiles: [{ path: "templates/story.md", content: VALID_TEMPLATE }],
        expectedRevisions: reloaded.revisions,
      })
      assert.equal(saved.status, 200)
      assert.equal(readFileSync(path.join(fixture.dir, ".dev-rover", "templates", "story.md"), "utf8"), VALID_TEMPLATE)
    } finally {
      await fixture.dispose()
    }
  })

  it("returns 409 naming the template file when expectedRevisions.templates is omitted or missing that file", async () => {
    const fixture = await workspaceWith(DEFAULT_CONFIG, {
      templates: {
        "templates/free.md": VALID_TEMPLATE,
        "other-notes.md": VALID_TEMPLATE,
      },
    })
    try {
      const cases: Array<{ label: string; request: ConfigPreviewRequest; source: string }> = [
        {
          label: "create",
          request: { edits: [], templateFiles: [{ path: "templates/story.md", content: VALID_TEMPLATE, create: true }] },
          source: ".dev-rover/templates/story.md",
        },
        {
          label: "update",
          request: { edits: [], templateFiles: [{ path: "other-notes.md", content: `${VALID_TEMPLATE}\nExtra.\n` }] },
          source: ".dev-rover/other-notes.md",
        },
        {
          label: "delete",
          request: { edits: [], templateFiles: [{ path: "templates/free.md", content: null }] },
          source: ".dev-rover/templates/free.md",
        },
      ]
      for (const testCase of cases) {
        const preview = ConfigPreviewResponseSchema.parse((await fixture.api.post("/api/projects/p_project/config/preview", fixture.cookie, testCase.request)).json())
        assert.equal(preview.valid, true, testCase.label)
        const revised = [
          { project: preview.revisions.project },
          { project: preview.revisions.project, templates: {} },
          ...(testCase.label === "create" ? [] : [{ project: preview.revisions.project, templates: { [testCase.source]: null } }]),
        ]
        for (const expectedRevisions of revised) {
          const save = await fixture.api.post("/api/projects/p_project/config/save", fixture.cookie, {
            ...testCase.request,
            expectedRevisions,
          })
          assert.equal(save.status, 409, `${testCase.label}: ${JSON.stringify(expectedRevisions)}`)
          const error = errorOf(save)
          assert.equal(error.code, "CONFIG_CONFLICT")
          assert.match(error.message, new RegExp(testCase.source.replace(/[.]/g, "\\.")))
          assert.ok(error.details?.some((detail) => detail.path === testCase.source))
          assert.equal(existsSync(path.join(fixture.dir, testCase.source)), testCase.label !== "create", testCase.label)
          assert.equal(readFileSync(path.join(fixture.dir, ".dev-rover", "other-notes.md"), "utf8"), VALID_TEMPLATE)
          assert.equal(readFileSync(path.join(fixture.dir, ".dev-rover", "templates", "free.md"), "utf8"), VALID_TEMPLATE)
          assert.equal(readFileSync(path.join(fixture.dir, ".dev-rover", "config.jsonc"), "utf8"), DEFAULT_CONFIG)
        }
      }
    } finally {
      await fixture.dispose()
    }
  })

  it("returns 409 naming an externally deleted template when saving an update or a delete", async () => {
    const fixture = await workspaceWith(DEFAULT_CONFIG, {
      templates: {
        "templates/free.md": VALID_TEMPLATE,
        "other-notes.md": VALID_TEMPLATE,
      },
    })
    try {
      const updateRequest: ConfigPreviewRequest = {
        edits: [],
        templateFiles: [{ path: "other-notes.md", content: `${VALID_TEMPLATE}\nDraft update.\n` }],
      }
      const updatePreview = ConfigPreviewResponseSchema.parse((await fixture.api.post("/api/projects/p_project/config/preview", fixture.cookie, updateRequest)).json())
      assert.equal(updatePreview.valid, true)
      const notesPath = path.join(fixture.dir, ".dev-rover", "other-notes.md")
      rmSync(notesPath)
      const updateSave = await fixture.api.post("/api/projects/p_project/config/save", fixture.cookie, {
        ...updateRequest,
        expectedRevisions: updatePreview.revisions,
      })
      assert.equal(updateSave.status, 409, JSON.stringify(updateSave.json()))
      const updateError = errorOf(updateSave)
      assert.equal(updateError.code, "CONFIG_CONFLICT")
      assert.match(updateError.message, /\.dev-rover\/other-notes\.md/)
      assert.ok(updateError.details?.some((detail) => detail.path === ".dev-rover/other-notes.md"))
      assert.equal(existsSync(notesPath), false)
      assert.equal(readFileSync(path.join(fixture.dir, ".dev-rover", "config.jsonc"), "utf8"), DEFAULT_CONFIG)

      const deleteRequest: ConfigPreviewRequest = {
        edits: [],
        templateFiles: [{ path: "templates/free.md", content: null }],
      }
      const deletePreview = ConfigPreviewResponseSchema.parse((await fixture.api.post("/api/projects/p_project/config/preview", fixture.cookie, deleteRequest)).json())
      assert.equal(deletePreview.valid, true)
      assert.equal(deletePreview.affectedFiles.find((file) => file.source === ".dev-rover/templates/free.md")?.operation, "delete")
      const freePath = path.join(fixture.dir, ".dev-rover", "templates", "free.md")
      rmSync(freePath)
      const deleteSave = await fixture.api.post("/api/projects/p_project/config/save", fixture.cookie, {
        ...deleteRequest,
        expectedRevisions: deletePreview.revisions,
      })
      assert.equal(deleteSave.status, 409, JSON.stringify(deleteSave.json()))
      const deleteError = errorOf(deleteSave)
      assert.equal(deleteError.code, "CONFIG_CONFLICT")
      assert.match(deleteError.message, /\.dev-rover\/templates\/free\.md/)
      assert.ok(deleteError.details?.some((detail) => detail.path === ".dev-rover/templates/free.md"))
      assert.equal(existsSync(freePath), false)
      assert.equal(readFileSync(path.join(fixture.dir, ".dev-rover", "config.jsonc"), "utf8"), DEFAULT_CONFIG)
    } finally {
      await fixture.dispose()
    }
  })
})

describe("Work items override, reset, removal and assignment semantics", () => {
  it("creates an override and re-points every referencing key in one draft diff, then saves both files", async () => {
    const config = `// override config
{
  "tracker": { "adapter": "local-md" },
  "plan": { "templates": { "*": "builtin:work-item", "bug": "builtin:bug" } }
}
`
    const fixture = await workspaceWith(config)
    try {
      const override = await fixture.api.post("/api/projects/p_project/work-items/templates/override", fixture.cookie, {
        ref: "builtin:work-item",
        draft: { edits: [] },
      })
      assert.equal(override.status, 200)
      const overrideBody = TemplateOverrideResponseSchema.parse(override.json())
      assert.deepEqual(overrideBody.edits, [
        { kind: "set", layer: "project", path: "plan.templates.*", value: "templates/work-item.md" },
      ])
      assert.equal(overrideBody.templateFile.path, "templates/work-item.md")
      assert.equal(overrideBody.templateFile.create, true)
      assert.equal(overrideBody.templateFile.content, builtinTemplateContent("builtin:work-item"))
      assert.equal(existsSync(path.join(fixture.dir, ".dev-rover", "templates", "work-item.md")), false, "override writes nothing")

      const request: ConfigPreviewRequest = {
        edits: overrideBody.edits,
        templateFiles: [overrideBody.templateFile],
      }
      const preview = ConfigPreviewResponseSchema.parse((await fixture.api.post("/api/projects/p_project/config/preview", fixture.cookie, request)).json())
      assert.equal(preview.valid, true)
      assert.deepEqual(preview.affectedFiles.map((file) => `${file.source}:${file.operation}`).sort((left, right) => left.localeCompare(right)), [
        ".dev-rover/config.jsonc:update",
        ".dev-rover/templates/work-item.md:create",
      ])
      assert.ok(preview.issues.length === 0)

      const saved = await fixture.api.post("/api/projects/p_project/config/save", fixture.cookie, {
        ...request,
        expectedRevisions: preview.revisions,
      })
      assert.equal(saved.status, 200)
      const writtenConfig = readFileSync(path.join(fixture.dir, ".dev-rover", "config.jsonc"), "utf8")
      assert.match(writtenConfig, /\/\/ override config/)
      assert.match(writtenConfig, /"templates\/work-item\.md"/)
      assert.equal(readFileSync(path.join(fixture.dir, ".dev-rover", "templates", "work-item.md"), "utf8"), builtinTemplateContent("builtin:work-item"))
      const inventory = TemplateInventorySchema.parse((await fixture.api.get("/api/projects/p_project/work-items/templates", fixture.cookie)).json())
      const overridden = inventory.templates.find((entry) => entry.ref === "templates/work-item.md")
      assert.equal(overridden?.builtinOrigin, "builtin:work-item")
      assert.equal(overridden?.active, true)
      assert.deepEqual(overridden?.usage, [{ key: "plan.templates.*", scope: "plan", type: "*", value: "templates/work-item.md" }])
      assert.deepEqual(builtinTemplates().length, 8)
      assert.match(builtinTemplateContent("builtin:work-item") ?? "", /Acceptance criteria/)
    } finally {
      await fixture.dispose()
    }
  })

  it("re-points every referencing key across plan and explore on override and reset, deleting only when none remain", async () => {
    const config = `// multi references
{
  "tracker": { "adapter": "local-md" },
  "plan": { "templates": { "*": "builtin:work-item", "bug": "builtin:work-item" } },
  "explore": { "templates": { "container": "builtin:work-item", "item": "builtin:initiative" } }
}
`
    const fixture = await workspaceWith(config)
    try {
      const override = TemplateOverrideResponseSchema.parse((await fixture.api.post("/api/projects/p_project/work-items/templates/override", fixture.cookie, { ref: "builtin:work-item", draft: { edits: [] } })).json())
      const expectedKeys = ["plan.templates.*", "plan.templates.bug", "explore.templates.container"]
      assert.deepEqual(override.edits.map((edit) => edit.path), expectedKeys)
      assert.ok(override.edits.every((edit) => edit.kind === "set" && edit.value === "templates/work-item.md"))
      const overrideRequest: ConfigPreviewRequest = {
        edits: override.edits,
        templateFiles: [override.templateFile],
      }
      const overridePreview = ConfigPreviewResponseSchema.parse((await fixture.api.post("/api/projects/p_project/config/preview", fixture.cookie, overrideRequest)).json())
      assert.equal(overridePreview.valid, true, JSON.stringify(overridePreview.issues))
      const overrideDiff = overridePreview.affectedFiles.find((file) => file.layer === "project")?.diff ?? ""
      for (const pattern of [/"\*": "templates\/work-item\.md"/, /"bug": "templates\/work-item\.md"/, /"container": "templates\/work-item\.md"/]) {
        assert.match(overrideDiff, pattern)
      }
      const overrideInventory = TemplateInventorySchema.parse((await fixture.api.post("/api/projects/p_project/work-items/templates", fixture.cookie, overrideRequest)).json())
      assert.deepEqual(overrideInventory.templates.find((entry) => entry.ref === "templates/work-item.md")?.usage.map((usage) => usage.key), expectedKeys)
      const savedOverride = await fixture.api.post("/api/projects/p_project/config/save", fixture.cookie, {
        ...overrideRequest,
        expectedRevisions: overridePreview.revisions,
      })
      assert.equal(savedOverride.status, 200)
      assert.equal(readFileSync(path.join(fixture.dir, ".dev-rover", "templates", "work-item.md"), "utf8"), builtinTemplateContent("builtin:work-item"))

      const reset = TemplateResetResponseSchema.parse((await fixture.api.post("/api/projects/p_project/work-items/templates/reset", fixture.cookie, { path: "templates/work-item.md", draft: { edits: [] } })).json())
      assert.deepEqual(reset.edits.map((edit) => edit.path), expectedKeys)
      assert.ok(reset.edits.every((edit) => edit.kind === "set" && edit.value === "builtin:work-item"))
      assert.equal(reset.kept, false)
      assert.deepEqual(reset.remainingReferences, [])
      assert.deepEqual(reset.templateFile, { path: "templates/work-item.md", content: null })
      const resetRequest: ConfigPreviewRequest = {
        edits: reset.edits,
        templateFiles: reset.templateFile ? [reset.templateFile] : [],
      }
      const resetPreview = ConfigPreviewResponseSchema.parse((await fixture.api.post("/api/projects/p_project/config/preview", fixture.cookie, resetRequest)).json())
      assert.equal(resetPreview.valid, true, JSON.stringify(resetPreview.issues))
      const resetDiff = resetPreview.affectedFiles.find((file) => file.layer === "project")?.diff ?? ""
      for (const pattern of [/"\*": "builtin:work-item"/, /"bug": "builtin:work-item"/, /"container": "builtin:work-item"/]) {
        assert.match(resetDiff, pattern)
      }
      assert.deepEqual(resetPreview.affectedFiles.map((file) => `${file.source}:${file.operation}`).sort((left, right) => left.localeCompare(right)), [
        ".dev-rover/config.jsonc:update",
        ".dev-rover/templates/work-item.md:delete",
      ])
      const savedReset = await fixture.api.post("/api/projects/p_project/config/save", fixture.cookie, {
        ...resetRequest,
        expectedRevisions: resetPreview.revisions,
      })
      assert.equal(savedReset.status, 200)
      assert.equal(existsSync(path.join(fixture.dir, ".dev-rover", "templates", "work-item.md")), false)

      // Higher-priority local references stay and are all reported: the file is kept.
      writeFile(fixture.dir, ".dev-rover/config.local.jsonc", JSON.stringify({
        plan: { templates: { story: "templates/work-item.md" } },
        explore: { templates: { item: "templates/work-item.md" } },
      }))
      writeFile(fixture.dir, ".dev-rover/templates/work-item.md", VALID_TEMPLATE)
      writeFile(fixture.dir, ".dev-rover/config.jsonc", `{
  "tracker": { "adapter": "local-md" },
  "plan": { "templates": { "*": "templates/work-item.md", "bug": "templates/work-item.md" } },
  "explore": { "templates": { "container": "templates/work-item.md" } }
}
`)
      const kept = TemplateResetResponseSchema.parse((await fixture.api.post("/api/projects/p_project/work-items/templates/reset", fixture.cookie, { path: "templates/work-item.md", draft: { edits: [] } })).json())
      assert.equal(kept.kept, true)
      assert.equal(kept.templateFile, null)
      assert.deepEqual(kept.remainingReferences.map((reference) => reference.key).sort((left, right) => left.localeCompare(right)), [
        "explore.templates.item",
        "plan.templates.story",
      ])
      assert.deepEqual(kept.edits.filter((edit) => expectedKeys.includes(edit.path)).map((edit) => edit.path).sort((left, right) => left.localeCompare(right)), [...expectedKeys].sort((left, right) => left.localeCompare(right)))
      assert.equal(existsSync(path.join(fixture.dir, ".dev-rover", "templates", "work-item.md")), true)
    } finally {
      await fixture.dispose()
    }
  })

  it("reports an override collision instead of overwriting an existing canonical template", async () => {
    const config = JSON.stringify({ tracker: { adapter: "local-md" }, plan: { templates: { "*": "templates/work-item.md" } } }, null, 2)
    const fixture = await workspaceWith(config, { templates: { "templates/work-item.md": VALID_TEMPLATE } })
    try {
      const collision = await fixture.api.post("/api/projects/p_project/work-items/templates/override", fixture.cookie, { ref: "builtin:work-item" })
      assert.equal(collision.status, 409)
      assert.equal(errorOf(collision).code, "CONFIG_CONFLICT")
      assert.match(errorOf(collision).message, /templates\/work-item\.md/)
      assert.equal(readFileSync(path.join(fixture.dir, ".dev-rover", "templates", "work-item.md"), "utf8"), VALID_TEMPLATE)
    } finally {
      await fixture.dispose()
    }
  })

  it("resets an override, deletes only unreferenced files and keeps/reports still-referenced files", async () => {
    const config = `// reset config
{
  "tracker": { "adapter": "local-md" },
  "plan": { "templates": { "*": "templates/work-item.md", "bug": "builtin:bug" } }
}
`
    const fixture = await workspaceWith(config, { templates: { "templates/work-item.md": VALID_TEMPLATE } })
    try {
      const reset = await fixture.api.post("/api/projects/p_project/work-items/templates/reset", fixture.cookie, {
        path: "templates/work-item.md",
        draft: { edits: [] },
      })
      assert.equal(reset.status, 200)
      const resetBody = TemplateResetResponseSchema.parse(reset.json())
      assert.deepEqual(resetBody.edits, [{ kind: "set", layer: "project", path: "plan.templates.*", value: "builtin:work-item" }])
      assert.equal(resetBody.kept, false)
      assert.deepEqual(resetBody.remainingReferences, [])
      assert.deepEqual(resetBody.templateFile, { path: "templates/work-item.md", content: null })

      const request: ConfigPreviewRequest = {
        edits: resetBody.edits,
        templateFiles: resetBody.templateFile ? [resetBody.templateFile] : [],
      }
      const preview = ConfigPreviewResponseSchema.parse((await fixture.api.post("/api/projects/p_project/config/preview", fixture.cookie, request)).json())
      assert.equal(preview.valid, true)
      assert.deepEqual(preview.affectedFiles.map((file) => `${file.source}:${file.operation}`).sort((left, right) => left.localeCompare(right)), [
        ".dev-rover/config.jsonc:update",
        ".dev-rover/templates/work-item.md:delete",
      ])
      const saved = await fixture.api.post("/api/projects/p_project/config/save", fixture.cookie, {
        ...request,
        expectedRevisions: preview.revisions,
      })
      assert.equal(saved.status, 200)
      assert.equal(existsSync(path.join(fixture.dir, ".dev-rover", "templates", "work-item.md")), false)
      const written = readFileSync(path.join(fixture.dir, ".dev-rover", "config.jsonc"), "utf8")
      assert.match(written, /\/\/ reset config/)
      assert.match(written, /"builtin:work-item"/)

      // A still-referenced override is kept and its remaining references reported.
      writeFile(fixture.dir, ".dev-rover/config.local.jsonc", JSON.stringify({ plan: { templates: { story: "templates/work-item.md" } } }))
      writeFile(fixture.dir, ".dev-rover/templates/work-item.md", VALID_TEMPLATE)
      writeFile(fixture.dir, ".dev-rover/config.jsonc", JSON.stringify({ tracker: { adapter: "local-md" }, plan: { templates: { "*": "templates/work-item.md" } } }, null, 2))
      const kept = await fixture.api.post("/api/projects/p_project/work-items/templates/reset", fixture.cookie, {
        path: "templates/work-item.md",
        draft: { edits: [] },
      })
      assert.equal(kept.status, 200)
      const keptBody = TemplateResetResponseSchema.parse(kept.json())
      assert.equal(keptBody.kept, true)
      assert.equal(keptBody.templateFile, null)
      assert.ok(keptBody.remainingReferences.some((reference) => reference.key === "plan.templates.story"))
      assert.equal(existsSync(path.join(fixture.dir, ".dev-rover", "templates", "work-item.md")), true)
      assert.ok(keptBody.edits.some((edit) => edit.kind === "set" && edit.path === "plan.templates.*"))
    } finally {
      await fixture.dispose()
    }
  })

  it("removes unreferenced custom templates and reports remaining references instead of deleting referenced ones", async () => {
    const config = JSON.stringify({
      tracker: { adapter: "local-md" },
      plan: { templates: { "*": "builtin:work-item", story: "templates/used.md" } },
    }, null, 2)
    const fixture = await workspaceWith(config, {
      templates: { "templates/used.md": VALID_TEMPLATE, "templates/unused.md": VALID_TEMPLATE },
    })
    try {
      const referenced = await fixture.api.post("/api/projects/p_project/work-items/templates/remove", fixture.cookie, {
        path: "templates/used.md",
        draft: { edits: [] },
      })
      assert.equal(referenced.status, 200)
      const referencedBody = TemplateRemoveResponseSchema.parse(referenced.json())
      assert.equal(referencedBody.kept, true)
      assert.equal(referencedBody.templateFile, null)
      assert.deepEqual(referencedBody.remainingReferences.map((reference) => reference.key), ["plan.templates.story"])
      assert.equal(existsSync(path.join(fixture.dir, ".dev-rover", "templates", "used.md")), true)

      const unreferenced = await fixture.api.post("/api/projects/p_project/work-items/templates/remove", fixture.cookie, {
        path: "templates/unused.md",
        draft: { edits: [] },
      })
      assert.equal(unreferenced.status, 200)
      const unreferencedBody = TemplateRemoveResponseSchema.parse(unreferenced.json())
      assert.equal(unreferencedBody.kept, false)
      assert.deepEqual(unreferencedBody.templateFile, { path: "templates/unused.md", content: null })

      const deleteRequest: ConfigPreviewRequest = { edits: [], templateFiles: [{ path: "templates/used.md", content: null }] }
      const deletePreview = ConfigPreviewResponseSchema.parse((await fixture.api.post("/api/projects/p_project/config/preview", fixture.cookie, deleteRequest)).json())
      assert.equal(deletePreview.valid, false)
      const directDeleteReferenced = await fixture.api.post("/api/projects/p_project/config/save", fixture.cookie, {
        ...deleteRequest,
        expectedRevisions: deletePreview.revisions,
      })
      assert.equal(directDeleteReferenced.status, 422)
      assert.equal(existsSync(path.join(fixture.dir, ".dev-rover", "templates", "used.md")), true)
    } finally {
      await fixture.dispose()
    }
  })

  it("exposes assignment edits that preserve null removal and reset semantics through config preview and save", async () => {
    const config = `// assignments
{
  "tracker": { "adapter": "local-md" },
  "plan": { "templates": { "*": "builtin:work-item", "bug": "builtin:bug" } }
}
`
    const fixture = await workspaceWith(config, { templates: { "templates/story.md": VALID_TEMPLATE } })
    try {
      const request: ConfigPreviewRequest = {
        edits: [
          { kind: "set", layer: "project", path: "plan.templates.story", value: "templates/story.md" },
          { kind: "set", layer: "project", path: "explore.templates.container", value: "templates/story.md" },
          { kind: "set", layer: "project", path: "explore.templates.item", value: "templates/story.md" },
          { kind: "set", layer: "project", path: "plan.templates.bug", value: null },
        ],
      }
      const preview = ConfigPreviewResponseSchema.parse((await fixture.api.post("/api/projects/p_project/config/preview", fixture.cookie, request)).json())
      assert.equal(preview.valid, true)
      const inventory = TemplateInventorySchema.parse((await fixture.api.post("/api/projects/p_project/work-items/templates", fixture.cookie, request)).json())
      const plan = Object.fromEntries(inventory.assignments.plan.map((entry) => [entry.type, entry]))
      assert.equal(plan.story?.explicitInProject, true)
      assert.equal(plan.story?.effective, "templates/story.md")
      assert.equal(plan.bug?.explicitInProject, true)
      assert.equal(plan.bug?.explicitValue, null)
      assert.equal(plan.bug?.effective, null)
      assert.equal(plan["*"]?.effective, "builtin:work-item")
      assert.equal(inventory.assignments.explore.container.effective, "templates/story.md")
      assert.equal(inventory.assignments.explore.container.explicitInProject, true)
      assert.equal(inventory.assignments.explore.item.effective, "templates/story.md")
      assert.equal(inventory.assignments.explore.item.explicitInProject, true)
      assert.equal(inventory.templates.find((entry) => entry.ref === "templates/story.md")?.active, true)

      const saved = await fixture.api.post("/api/projects/p_project/config/save", fixture.cookie, {
        edits: request.edits,
        expectedRevisions: preview.revisions,
      })
      assert.equal(saved.status, 200)
      const written = readFileSync(path.join(fixture.dir, ".dev-rover", "config.jsonc"), "utf8")
      assert.match(written, /\/\/ assignments/)
      assert.match(written, /"story": "templates\/story\.md"/)
      assert.match(written, /"container": "templates\/story\.md"/)
      assert.match(written, /"item": "templates\/story\.md"/)
      assert.match(written, /"bug": null/)
      assert.match(written, /"\*": "builtin:work-item"/)

      // Reset removes explicit overrides instead of materialising defaults.
      const resetRequest: ConfigPreviewRequest = {
        edits: [
          { kind: "remove", layer: "project", path: "plan.templates.story" },
          { kind: "remove", layer: "project", path: "explore.templates.container" },
          { kind: "remove", layer: "project", path: "explore.templates.item" },
          { kind: "remove", layer: "project", path: "plan.templates.bug" },
        ],
      }
      const resetPreview = ConfigPreviewResponseSchema.parse((await fixture.api.post("/api/projects/p_project/config/preview", fixture.cookie, resetRequest)).json())
      assert.equal(resetPreview.valid, true)
      const projectChange = resetPreview.affectedFiles.find((file) => file.layer === "project")
      assert.ok(projectChange)
      const diffLines = projectChange.diff.split("\n")
      assert.ok(diffLines.some((line) => line.startsWith("-") && line.includes('"story": "templates/story.md"')), projectChange.diff)
      assert.ok(diffLines.some((line) => line.startsWith("-") && line.includes('"container": "templates/story.md"')), projectChange.diff)
      assert.ok(diffLines.some((line) => line.startsWith("-") && line.includes('"item": "templates/story.md"')), projectChange.diff)
      assert.ok(diffLines.some((line) => line.startsWith("-") && line.includes('"bug": null')), projectChange.diff)
      assert.equal(diffLines.some((line) => line.startsWith("+") && line.includes('"story"')), false)
      assert.equal(diffLines.some((line) => line.startsWith("+") && line.includes('"bug": "builtin:bug"')), false)
      const resetInventory = TemplateInventorySchema.parse((await fixture.api.post("/api/projects/p_project/work-items/templates", fixture.cookie, resetRequest)).json())
      const resetPlan = Object.fromEntries(resetInventory.assignments.plan.map((entry) => [entry.type, entry]))
      assert.equal(resetPlan.story, undefined)
      assert.equal(resetPlan.bug?.explicitInProject, false)
      assert.equal(resetPlan.bug?.effective, "builtin:bug")
      assert.equal(resetInventory.assignments.explore.container.effective, "builtin:initiative")
      assert.equal(resetInventory.assignments.explore.container.explicitInProject, false)
      assert.equal(resetInventory.assignments.explore.item.effective, "builtin:draft")
      assert.equal(resetInventory.assignments.explore.item.explicitInProject, false)
    } finally {
      await fixture.dispose()
    }
  })
})

describe("Work items documentation", () => {
  it("documents the Work items lifecycle and template workflow, endpoints and changelog entry", () => {
    const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..")
    const readme = readFileSync(path.join(root, "README.md"), "utf8")
    const reference = readFileSync(path.join(root, "docs", "reference.md"), "utf8")
    const changelog = readFileSync(path.join(root, "CHANGELOG.md"), "utf8")
    assert.match(readme, /Work items opens Lifecycle and Templates tabs/)
    assert.match(readme, /plan\.templates/)
    assert.match(reference, /Work items: lifecycle mapping and template editing/)
    assert.match(reference, /\/work-items\/lifecycle/)
    assert.match(reference, /\/work-items\/templates/)
    assert.match(reference, /TemplateError/)
    assert.match(reference, /CONFIG_CONFLICT/)
    assert.match(reference, /deleting a referenced custom template is refused/i)
    const nextStart = changelog.indexOf("## [NEXT-VERSION]")
    const nextEnd = changelog.indexOf("\n## [", nextStart + 1)
    const section = nextEnd === -1 ? changelog.slice(nextStart) : changelog.slice(nextStart, nextEnd)
    assert.match(section, /Work items configures lifecycle state mapping and work-item templates/)
    assert.match(section, /\/work-items\/lifecycle/)
    assert.match(section, /\/work-items\/templates/)
  })
})
