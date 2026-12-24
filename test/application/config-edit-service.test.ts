import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs"
import path from "node:path"
import { describe, it } from "node:test"
import { parse } from "jsonc-parser"
import { ConfigEditService, type ConfigEditServiceOptions } from "../../src/application/config-edit-service.ts"
import { contentHash } from "../../src/application/config-files.ts"
import { projectConfigText, projectScaffold } from "../../src/plugin/init.ts"
import type { ConfigPreviewRequest, ConfigSaveRequest } from "../../src/ui/contracts/index.ts"
import { tempDir } from "../support/temp.ts"
import { makeDirLink } from "../ui/project-fixtures.ts"

interface Workspace {
  readonly root: string
  readonly home: string
  readonly xdg: string
  readonly projectDir: string
  readonly registryPath: string
  readonly env: Record<string, string>
  readonly userFile: string
  readonly localFile: string
  readonly projectFile: string
  readonly ignoreFile: string
  write(relative: string, content: unknown): string
  read(relative: string): string
  registry(entries: Array<{ id: string; name: string; path: string; kind: "single" | "hub" }>): void
  service(options?: Partial<ConfigEditServiceOptions>): ConfigEditService
}

function workspace(kind: "single" | "hub" = "single", config?: string): Workspace {
  const root = tempDir("dev-rover-config-edit-")
  const home = path.join(root, "home")
  const xdg = path.join(root, "xdg")
  const projectDir = path.join(root, kind === "single" ? "project" : "hub")
  mkdirSync(projectDir, { recursive: true })
  if (kind === "single") mkdirSync(path.join(projectDir, ".git"), { recursive: true })
  mkdirSync(home, { recursive: true })
  const env = { XDG_CONFIG_HOME: xdg, DEV_ROVER_LANG: "it", DEV_ROVER_SECRET: "super-secret-value" }
  const registryPath = path.join(xdg, "dev-rover", "projects.json")
  const write = (relative: string, content: unknown) => {
    const file = path.join(projectDir, relative)
    mkdirSync(path.dirname(file), { recursive: true })
    writeFileSync(file, typeof content === "string" ? content : JSON.stringify(content, null, 2))
    return file
  }
  if (config !== undefined) write(".dev-rover/config.jsonc", config)
  return {
    root,
    home,
    xdg,
    projectDir,
    registryPath,
    env,
    userFile: path.join(xdg, "dev-rover", "config.jsonc"),
    localFile: path.join(projectDir, ".dev-rover", "config.local.jsonc"),
    projectFile: path.join(projectDir, ".dev-rover", "config.jsonc"),
    ignoreFile: path.join(projectDir, ".gitignore"),
    write,
    read: (relative: string) => readFileSync(path.join(projectDir, relative), "utf8"),
    registry(entries) {
      mkdirSync(path.dirname(registryPath), { recursive: true })
      writeFileSync(registryPath, JSON.stringify({
        version: 1,
        activeProjectId: entries[0]?.id ?? null,
        projects: entries.map((entry) => ({ ...entry, metadata: { repositoryCount: 1, maxDepth: 0, hasConfig: existsSync(path.join(entry.path, ".dev-rover", "config.jsonc")) } })),
      }))
    },
    service(options = {}) {
      return new ConfigEditService({ registryPath, env, home, ...options })
    },
  }
}

function singleService(ws: Workspace, options: Partial<ConfigEditServiceOptions> = {}): ConfigEditService {
  ws.registry([{ id: "p_project", name: "project", path: ws.projectDir, kind: "single" }])
  return ws.service(options)
}

function previewRequest(edits: ConfigPreviewRequest["edits"], createInitial = false): ConfigPreviewRequest {
  return { edits, ...(createInitial ? { createInitial: true } : {}) }
}

function saveRequest(edits: ConfigSaveRequest["edits"], revisions: ConfigSaveRequest["expectedRevisions"], createInitial = false): ConfigSaveRequest {
  return { edits, expectedRevisions: revisions, ...(createInitial ? { createInitial: true } : {}) }
}

const CRLF_CONFIG = [
  "// project header: keep this comment",
  "{",
  "    \"$schema\": \"https://example.invalid/config.schema.json\",",
  "    \"tracker\": { \"adapter\": \"local-md\", \"options\": { \"dir\": \"tasks\", \"note\": \"{file:missing.txt}\" } },",
  "    // explicit default below must stay explicit",
  "    \"run\": {",
  "        \"max_dev_turns\": 3,",
  "        \"review_gate\": \"all\"",
  "    },",
  "    \"escalation\": { \"after_failed_turns\": 1 },",
  "    \"chat\": { \"language\": \"{env:DEV_ROVER_LANG}\" }",
  "}",
  "",
].join("\r\n")

describe("ConfigEditService preview", () => {
  it("applies edits to original JSONC in memory, preserves comments/formatting, validates with the real loader and never writes", async () => {
    const ws = workspace("single", CRLF_CONFIG)
    mkdirSync(path.dirname(ws.userFile), { recursive: true })
    writeFileSync(ws.userFile, JSON.stringify({ run: { max_dev_turns: 5 } }))
    writeFileSync(ws.localFile, JSON.stringify({ run: { review_gate: "none" } }))
    const userBefore = readFileSync(ws.userFile, "utf8")
    const localBefore = readFileSync(ws.localFile, "utf8")
    const original = readFileSync(ws.projectFile, "utf8")
    const service = singleService(ws)

    const outcome = await service.preview("p_project", undefined, previewRequest([
      { kind: "set", layer: "project", path: "run.max_dev_turns", value: 7 },
      { kind: "set", layer: "project", path: "release.options.publish", value: "npm run release" },
    ]))
    assert.equal(outcome.kind, "response")
    if (outcome.kind !== "response") return
    const preview = outcome.response
    assert.equal(preview.valid, true)
    assert.equal(preview.status, "ok")
    assert.equal(preview.revisions.project, originalHash(original))
    assert.equal(preview.revisions.hub, null)
    assert.equal(preview.revisions.repo, null)
    assert.equal(preview.revisions.gitignore, null)
    assert.equal(preview.affectedFiles.length, 1)
    const file = preview.affectedFiles[0]!
    assert.equal(file.layer, "project")
    assert.equal(file.source, ".dev-rover/config.jsonc")
    assert.equal(file.operation, "update")
    assert.equal(file.editable, true)
    assert.equal(file.previousRevision, originalHash(original))
    assert.match(file.diff, /^-\s{8}"max_dev_turns": 3,$/m)
    assert.match(file.diff, /^\+\s{8}"max_dev_turns": 7,$/m)
    assert.match(file.diff, /^\+\s{4}"release": \{/m)
    assert.doesNotMatch(file.diff, /^\-.*review_gate/m)
    assert.match(file.diff, /^\s{5}\/\/ explicit default below must stay explicit$/m)

    const turns = preview.properties.find((row) => row.path === "run.max_dev_turns")!
    assert.equal(turns.value, 7)
    assert.equal(turns.source, ".dev-rover/config.jsonc")
    const gate = preview.properties.find((row) => row.path === "run.review_gate")!
    assert.equal(gate.value, "none")
    assert.equal(gate.source, ".dev-rover/config.local.jsonc")
    assert.match(gate.overrideExplanation ?? "", /config\.local\.jsonc overrides/)
    const language = preview.properties.find((row) => row.path === "chat.language")!
    assert.equal(language.value, "[redacted]", "resolved substitutions stay redacted")
    assert.equal(language.source, ".dev-rover/config.jsonc")
    assert.equal(preview.sensitiveChanges.length, 1)
    assert.equal(preview.sensitiveChanges[0]?.path, "release.options.publish")
    assert.equal(preview.sensitiveChanges[0]?.operation, "set")
    assert.match(preview.sensitiveChanges[0]?.warning ?? "", /influences commands/)

    assert.equal(readFileSync(ws.projectFile, "utf8"), original, "preview never writes the project file")
    assert.equal(readFileSync(ws.userFile, "utf8"), userBefore, "user layer stays untouched")
    assert.equal(readFileSync(ws.localFile, "utf8"), localBefore, "local layer stays untouched")
  })

  it("removes an explicit property on reset without materialising an inherited value, keeping comments and layout", async () => {
    const ws = workspace("single", CRLF_CONFIG)
    const source = ws.read(".dev-rover/config.jsonc")
    const service = singleService(ws)
    const outcome = await service.preview("p_project", undefined, previewRequest([
      { kind: "remove", layer: "project", path: "run.review_gate" },
    ]))
    assert.equal(outcome.kind, "response")
    if (outcome.kind !== "response") return
    const preview = outcome.response
    assert.equal(preview.valid, true)
    assert.equal(preview.affectedFiles.length, 1)
    const diff = preview.affectedFiles[0]!.diff
    assert.match(diff, /^-\s*"review_gate": "all"/m)
    assert.doesNotMatch(diff, /^\+.*review_gate/m)
    const gate = preview.properties.find((row) => row.path === "run.review_gate")!
    assert.equal(gate.value, "must-fix", "effective value falls back to the default")
    assert.equal(gate.source, "default")
    assert.equal(gate.explicitlyConfigured, false)
    assert.equal(gate.provenance.some((entry) => entry.layer === "project"), false)
    assert.equal(readFileSync(ws.projectFile, "utf8"), source)
    const again = await service.preview("p_project", undefined, previewRequest([{ kind: "remove", layer: "project", path: "run.turn_idle_timeout" }]))
    assert.equal(again.kind, "response")
    if (again.kind === "response") assert.deepEqual(again.response.affectedFiles, [])
  })

  it("redacts credential objects, arrays and commented values across the whole diff before diffing", async () => {
    const ws = workspace("single", [
      "{",
      "  \"tracker\": { \"adapter\": \"local-md\", \"options\": {",
      "    \"token\": { \"nested\": \"object-secret-value\", \"password\": \"nested-secret-value\" },",
      "    \"api_keys\": [\"first-array-secret\", \"second-array-secret\"],",
      "    \"secret\": /* keep the comment */ \"comment-secret-value\",",
      "    \"auth\": { \"credential\": \"nested-credential-value\" },",
      "    \"note\": \"visible-note\"",
      "  } },",
      "  \"run\": { \"review_gate\": \"all\" }",
      "}",
    ].join("\n"))
    const service = singleService(ws)
    const outcome = await service.preview("p_project", undefined, previewRequest([
      { kind: "set", layer: "project", path: "run.review_gate", value: "none" },
    ]))
    assert.equal(outcome.kind, "response")
    if (outcome.kind !== "response") return
    const preview = outcome.response
    const serialized = JSON.stringify(preview)
    for (const secret of [
      "object-secret-value",
      "nested-secret-value",
      "first-array-secret",
      "second-array-secret",
      "comment-secret-value",
      "nested-credential-value",
    ]) {
      assert.equal(serialized.includes(secret), false, `${secret} must not leak in the preview`)
    }
    const diff = preview.affectedFiles[0]!.diff
    assert.match(diff, /\[redacted\]/)
    assert.match(diff, /"visible-note"|"note": "visible-note"/)
  })

  it("fails closed when malformed JSONC contains a credential value and a valid property edit", async () => {
    const ws = workspace("single", [
      "{",
      "  \"tracker\": { \"adapter\": \"local-md\", \"options\": { \"token\": \"malformed-secret-value\" } },",
      "  \"run\": { \"review_gate\": \"all\" }",
      "} trailing garbage",
    ].join("\n"))
    const service = singleService(ws)
    const outcome = await service.preview("p_project", undefined, previewRequest([
      { kind: "set", layer: "project", path: "run.review_gate", value: "none" },
    ]))
    assert.equal(outcome.kind, "response")
    if (outcome.kind !== "response") return
    const serialized = JSON.stringify(outcome.response)
    assert.equal(serialized.includes("malformed-secret-value"), false, "credential must not leak from malformed JSONC")
    const diff = outcome.response.affectedFiles[0]?.diff ?? ""
    assert.match(diff, /\[redacted\]/)
  })

  it("redacts credential-like values inside JSONC comments before diffing", async () => {
    const ws = workspace("single", [
      "{",
      "  // token: \"comment-line-secret\"",
      "  /* password = block-comment-secret */",
      "  \"tracker\": { \"adapter\": \"local-md\" },",
      "  \"run\": { \"review_gate\": \"all\" }",
      "}",
    ].join("\n"))
    const service = singleService(ws)
    const outcome = await service.preview("p_project", undefined, previewRequest([
      { kind: "set", layer: "project", path: "run.review_gate", value: "none" },
    ]))
    assert.equal(outcome.kind, "response")
    if (outcome.kind !== "response") return
    const serialized = JSON.stringify(outcome.response)
    assert.equal(serialized.includes("comment-line-secret"), false)
    assert.equal(serialized.includes("block-comment-secret"), false)
    assert.match(outcome.response.affectedFiles[0]?.diff ?? "", /\[redacted\]/)
  })

  it("flags an adapters edit as command-influencing in preview sensitive changes", async () => {
    const ws = workspace("single", JSON.stringify({ tracker: { adapter: "local-md" } }))
    const service = singleService(ws)
    const outcome = await service.preview("p_project", undefined, previewRequest([
      { kind: "set", layer: "project", path: "adapters", value: ["./presets"] },
    ]))
    assert.equal(outcome.kind, "response")
    if (outcome.kind !== "response") return
    const change = outcome.response.sensitiveChanges.find((entry) => entry.path === "adapters")
    assert.ok(change, "an adapters edit must carry a command-influencing warning")
    assert.match(change.warning, /influences commands dev-rover runs/)
  })

  it("never leaks plain credentials or resolved substitutions in values, provenance, issues or diffs", async () => {
    const ws = workspace("single", [
      "{",
      "  \"tracker\": { \"adapter\": \"local-md\", \"options\": { \"token\": \"plain-secret-token\", \"note\": \"{env:DEV_ROVER_SECRET}\" } },",
      "  \"run\": { \"review_gate\": \"all\", \"turn_idle_timeout\": \"{env:DEV_ROVER_SECRET}\" }",
      "}",
    ].join("\n"))
    const service = singleService(ws)
    const outcome = await service.preview("p_project", undefined, previewRequest([
      { kind: "set", layer: "project", path: "run.review_gate", value: "none" },
      { kind: "remove", layer: "project", path: "tracker.options.token" },
      { kind: "set", layer: "project", path: "run.review_gate", value: "bogus" },
    ]))
    assert.equal(outcome.kind, "response")
    if (outcome.kind !== "response") return
    const preview = outcome.response
    assert.equal(preview.valid, false)
    assert.ok(preview.issues.some((issue) => issue.path === "run.review_gate"))
    const serialized = JSON.stringify(preview)
    assert.equal(serialized.includes("plain-secret-token"), false)
    assert.equal(serialized.includes("super-secret-value"), false)
  })

  it("reports schema, migration and cross-file semantic errors from the real loader, and saves nothing invalid", async () => {
    const ws = workspace("single", JSON.stringify({
      tracker: { adapter: "local-md" },
      plan: { target_state: "ready" },
      vcs: { merge: { mode: "pull-request" } },
    }))
    const before = readFileSync(ws.projectFile, "utf8")
    const service = singleService(ws)
    const invalidSchema = await service.preview("p_project", undefined, previewRequest([
      { kind: "set", layer: "project", path: "run.review_gate", value: "bogus" },
    ]))
    assert.equal(invalidSchema.kind, "response")
    if (invalidSchema.kind === "response") {
      assert.equal(invalidSchema.response.valid, false)
      assert.ok(invalidSchema.response.issues.some((issue) => issue.path === "run.review_gate" && /must be one of/.test(issue.message)))
    }

    const semantic = await service.preview("p_project", undefined, previewRequest([
      { kind: "set", layer: "project", path: "plan.target_state", value: "done" },
    ]))
    assert.equal(semantic.kind, "response")
    if (semantic.kind === "response") {
      assert.equal(semantic.response.valid, false)
      assert.ok(semantic.response.issues.some((issue) => issue.path === "plan.target_state" && /tracker\.entry_states/.test(issue.message)))
    }

    const migration = await service.preview("p_project", undefined, previewRequest([
      { kind: "set", layer: "project", path: "policy", value: {} },
    ]))
    assert.equal(migration.kind, "response")
    if (migration.kind === "response") {
      assert.equal(migration.response.valid, false)
      assert.ok(migration.response.issues.some((issue) => issue.path === "policy" && /`policy` is now `run`/.test(issue.message)))
    }

    const revisions = { project: contentHash(before), hub: null, repo: null, gitignore: null }
    const saved = await service.save("p_project", undefined, saveRequest([
      { kind: "set", layer: "project", path: "run.review_gate", value: "bogus" },
    ], revisions))
    assert.equal(saved.kind, "invalid")
    assert.equal(readFileSync(ws.projectFile, "utf8"), before, "an invalid candidate writes nothing")
  })

  it("resolves hub override and repository files by selected repository name and rejects hub edits without a selection", async () => {
    const ws = workspace("hub", JSON.stringify({ tracker: { adapter: "local-md" } }))
    for (const repo of ["alpha", "beta"]) {
      mkdirSync(path.join(ws.projectDir, "repos", repo, ".git"), { recursive: true })
      writeFileSync(path.join(ws.projectDir, "repos", repo, "package.json"), JSON.stringify({ name: repo }))
    }
    mkdirSync(path.join(ws.projectDir, "repos", "alpha", ".dev-rover"), { recursive: true })
    ws.write(".dev-rover/repos/alpha.jsonc", JSON.stringify({ vcs: { push_branch: false } }))
    writeFileSync(path.join(ws.projectDir, "repos", "alpha", ".dev-rover", "repo.jsonc"), JSON.stringify({ vcs: { main_branch: "main" } }))
    ws.registry([{ id: "p_hub", name: "hub", path: ws.projectDir, kind: "hub" }])
    const service = ws.service()

    const pending = await service.preview("p_hub", undefined, previewRequest([
      { kind: "set", layer: "hub", path: "vcs.push_branch", value: true },
    ]))
    assert.equal(pending.kind, "request-invalid")

    const projectEdit = await service.preview("p_hub", undefined, previewRequest([
      { kind: "set", layer: "project", path: "run.max_dev_turns", value: 4 },
    ]))
    assert.equal(projectEdit.kind, "response")
    if (projectEdit.kind === "response") assert.equal(projectEdit.response.affectedFiles[0]?.layer, "project")

    const selected = await service.preview("p_hub", "alpha", previewRequest([
      { kind: "set", layer: "hub", path: "vcs.push_branch", value: true },
      { kind: "set", layer: "repo", path: "vcs.main_branch", value: "trunk" },
    ]))
    assert.equal(selected.kind, "response")
    if (selected.kind !== "response") return
    const preview = selected.response
    assert.equal(preview.valid, true)
    assert.deepEqual(preview.affectedFiles.map((file) => [file.layer, file.source]), [
      ["hub", ".dev-rover/repos/alpha.jsonc"],
      ["repo", "repos/alpha/.dev-rover/repo.jsonc"],
    ])
    assert.equal(preview.properties.find((row) => row.path === "vcs.push_branch")?.value, true)
    assert.equal(preview.properties.find((row) => row.path === "vcs.main_branch")?.value, "trunk")

    const unknown = await service.preview("p_hub", "gamma", previewRequest([]))
    assert.equal(unknown.kind, "unknown-repository")
    const unsafe = await service.preview("p_hub", "../alpha", previewRequest([]))
    assert.equal(unsafe.kind, "unsafe-repository")
  })

  it("uses the repo schema comment starter for a new repository file and redacts stale identities", async () => {
    const ws = workspace("single", JSON.stringify({ tracker: { adapter: "local-md" } }))
    const service = singleService(ws)
    const outcome = await service.preview("p_project", undefined, previewRequest([
      { kind: "set", layer: "repo", path: "vcs.main_branch", value: "trunk" },
      { kind: "set", layer: "repo", path: "worktree.run", value: "npm test" },
    ]))
    assert.equal(outcome.kind, "response")
    if (outcome.kind !== "response") return
    const file = outcome.response.affectedFiles[0]!
    assert.equal(file.layer, "repo")
    assert.equal(file.operation, "create")
    assert.equal(file.previousRevision, null)
    assert.match(file.diff, /dev-rover settings of this repository that cannot be derived from it/)
    assert.match(file.diff, /\$schema/)
    assert.match(file.diff, /"main_branch": "trunk"/)
    assert.equal(outcome.response.sensitiveChanges.some((change) => change.path === "worktree.run"), true)
    assert.equal(existsSync(path.join(ws.projectDir, ".dev-rover", "repo.jsonc")), false)
  })

  it("rejects symlink escapes and non-writable layers", async () => {
    const ws = workspace("hub", JSON.stringify({ tracker: { adapter: "local-md" } }))
    mkdirSync(path.join(ws.projectDir, "repos", "alpha", ".git"), { recursive: true })
    mkdirSync(path.join(ws.projectDir, ".dev-rover"), { recursive: true })
    const outside = path.join(ws.root, "outside")
    mkdirSync(outside, { recursive: true })
    writeFileSync(path.join(outside, "alpha.jsonc"), JSON.stringify({ vcs: { push_branch: false } }))
    makeDirLink(outside, path.join(ws.projectDir, ".dev-rover", "repos"))
    ws.registry([{ id: "p_hub", name: "hub", path: ws.projectDir, kind: "hub" }])
    const service = ws.service()
    const escaped = await service.preview("p_hub", "alpha", previewRequest([
      { kind: "set", layer: "hub", path: "vcs.push_branch", value: true },
    ]))
    assert.equal(escaped.kind, "request-invalid")
    if (escaped.kind === "request-invalid") assert.match(escaped.message, /escapes/)

    const single = workspace("single", JSON.stringify({ tracker: { adapter: "local-md" } }))
    const singleEdit = singleService(single)
    const readOnly = await singleEdit.preview("p_project", undefined, previewRequest([
      { kind: "set", layer: "local" as never, path: "run.review_gate", value: "none" },
    ]))
    assert.equal(readOnly.kind, "request-invalid")
  })
})

describe("ConfigEditService save", () => {
  it("preserves comments, 4-space indentation, CRLF, env references, explicit defaults and unrelated properties", async () => {
    const ws = workspace("single", CRLF_CONFIG)
    if (process.platform !== "win32") chmodSync(ws.projectFile, 0o640)
    const service = singleService(ws)
    const preview = await service.preview("p_project", undefined, previewRequest([
      { kind: "set", layer: "project", path: "run.max_dev_turns", value: 8 },
      { kind: "remove", layer: "project", path: "run.review_gate" },
    ]))
    assert.equal(preview.kind, "response")
    if (preview.kind !== "response") return
    const saved = await service.save("p_project", undefined, saveRequest(preview.response.affectedFiles.length > 0
      ? [
        { kind: "set", layer: "project", path: "run.max_dev_turns", value: 8 },
        { kind: "remove", layer: "project", path: "run.review_gate" },
      ]
      : [], preview.response.revisions))
    assert.equal(saved.kind, "response")
    if (saved.kind !== "response") return
    assert.equal(saved.response.status, "saved")
    if (saved.response.status !== "saved") return
    assert.equal(saved.response.files.length, 1)
    assert.equal(saved.response.files[0]?.status, "replaced")
    const text = readFileSync(ws.projectFile, "utf8")
    assert.equal(text.includes("\r\n"), true)
    assert.equal(/(^|[^\r])\n/.test(text), false, "line endings stay CRLF")
    assert.match(text, /^\/\/ project header: keep this comment\r$/m)
    assert.match(text, /^\s{4}"tracker": \{ "adapter": "local-md", "options": \{ "dir": "tasks", "note": "\{file:missing\.txt\}" \} \},$/m)
    assert.match(text, /^\s{8}"max_dev_turns": 8$/m)
    assert.doesNotMatch(text, /"review_gate"/)
    assert.match(text, /"after_failed_turns": 1/, "explicit default stays explicit")
    assert.match(text, /"language": "\{env:DEV_ROVER_LANG\}"/)
    assert.equal(text.includes("turn_idle_timeout"), false, "defaults are never materialised")
    assert.equal(saved.response.revisions.project, contentHash(text))
    assert.equal(saved.response.revisions.repo, null)
    if (process.platform !== "win32") assert.equal(statSync(ws.projectFile).mode & 0o777, 0o640, "file mode is preserved")
    const tail = readdirSync(path.join(ws.projectDir, ".dev-rover")).filter((name) => name.endsWith(".tmp"))
    assert.deepEqual(tail, [], "atomic replacement leaves no temporary files")
  })

  it("preserves CRLF line endings and 4-space indentation when inserting a new property", async () => {
    const ws = workspace("single", CRLF_CONFIG)
    const service = singleService(ws)
    const edits: ConfigSaveRequest["edits"] = [
      { kind: "set", layer: "project", path: "release.options.publish", value: "npm run release" },
    ]
    const preview = await service.preview("p_project", undefined, previewRequest(edits))
    assert.equal(preview.kind, "response")
    if (preview.kind !== "response") return
    const saved = await service.save("p_project", undefined, saveRequest(edits, preview.response.revisions))
    assert.equal(saved.kind, "response")
    if (saved.kind !== "response") return
    assert.equal(saved.response.status, "saved")
    const text = readFileSync(ws.projectFile, "utf8")
    assert.equal(/(^|[^\r])\n/.test(text), false, "newly inserted lines stay CRLF")
    const lines = text.split("\r\n")
    assert.ok(lines.includes("    \"release\": {"), `top-level insertion keeps 4-space indentation:\n${text}`)
    assert.ok(lines.includes("        \"options\": {"), `nested object keeps 8-space indentation:\n${text}`)
    assert.ok(lines.includes("            \"publish\": \"npm run release\""), `nested value keeps 12-space indentation:\n${text}`)
    assert.match(text, /^\/\/ project header: keep this comment\r$/m)
    assert.match(text, /"language": "\{env:DEV_ROVER_LANG\}"/)
  })

  it("redacts resolved substitutions from post-save doctor lines and findings", async () => {
    const ws = workspace("single", JSON.stringify({
      tracker: { adapter: "local-md", options: { dir: "{env:DEV_ROVER_DOCTOR_DIR}" } },
      run: { review_gate: "all" },
    }))
    ws.env.DEV_ROVER_DOCTOR_DIR = "doctor-resolved-secret-dir"
    const service = singleService(ws)
    const edits: ConfigSaveRequest["edits"] = [
      { kind: "set", layer: "project", path: "run.review_gate", value: "none" },
    ]
    const preview = await service.preview("p_project", undefined, previewRequest(edits))
    assert.equal(preview.kind, "response")
    if (preview.kind !== "response") return
    const saved = await service.save("p_project", undefined, saveRequest(edits, preview.response.revisions))
    assert.equal(saved.kind, "response")
    if (saved.kind !== "response") return
    assert.equal(saved.response.status, "saved")
    if (saved.response.status !== "saved") return
    const serialized = JSON.stringify(saved.response)
    assert.equal(serialized.includes("doctor-resolved-secret-dir"), false, "resolved substitution never appears in the save response")
    assert.match(serialized, /\[redacted\]/)
    assert.ok(saved.response.doctor.lines.some((line) => /tracker\s+local-md in \[redacted\]/.test(line)), saved.response.doctor.lines.join("\n"))
    assert.ok(saved.response.doctor.findings.some((finding) => finding.area === "tracker" && /\[redacted\]/.test(finding.action)))
  })

  it("rechecks revisions immediately before writing and returns a conflict when a file changes after validation", async () => {
    const ws = workspace("single", JSON.stringify({ tracker: { adapter: "local-md" }, run: { review_gate: "all" } }))
    const original = readFileSync(ws.projectFile, "utf8")
    const external = original.replace("\"all\"", "\"none\"")
    let mutated = false
    const service = singleService(ws, {
      beforeRevisionRecheck: () => {
        if (mutated) return
        mutated = true
        writeFileSync(ws.projectFile, external)
      },
    })
    const outcome = await service.save("p_project", undefined, saveRequest([
      { kind: "set", layer: "project", path: "run.max_dev_turns", value: 7 },
    ], { project: contentHash(original), hub: null, repo: null, gitignore: null }))
    assert.equal(outcome.kind, "conflict")
    if (outcome.kind === "conflict") {
      assert.deepEqual(outcome.files, [".dev-rover/config.jsonc"])
      assert.match(outcome.message, /\.dev-rover\/config\.jsonc/)
    }
    assert.equal(readFileSync(ws.projectFile, "utf8"), external, "external edit is preserved and nothing is overwritten")
  })

  it("returns a 409-style conflict naming changed files when revisions are stale or missing, writing nothing", async () => {
    const ws = workspace("single", JSON.stringify({ tracker: { adapter: "local-md" }, run: { review_gate: "all" } }))
    const service = singleService(ws)
    const before = readFileSync(ws.projectFile, "utf8")
    const stale = await service.save("p_project", undefined, saveRequest([
      { kind: "set", layer: "project", path: "run.review_gate", value: "none" },
    ], { project: "0".repeat(64), hub: null, repo: null, gitignore: null }))
    assert.equal(stale.kind, "conflict")
    if (stale.kind === "conflict") {
      assert.deepEqual(stale.files, [".dev-rover/config.jsonc"])
      assert.match(stale.message, /\.dev-rover\/config\.jsonc/)
    }
    assert.equal(readFileSync(ws.projectFile, "utf8"), before)

    const missing = await service.save("p_project", undefined, saveRequest([
      { kind: "set", layer: "project", path: "run.review_gate", value: "none" },
    ], {}))
    assert.equal(missing.kind, "conflict")
    assert.equal(readFileSync(ws.projectFile, "utf8"), before)

    writeFileSync(ws.projectFile, before.replace("\"all\"", "\"none\""))
    const external = readFileSync(ws.projectFile, "utf8")
    const edited = await service.save("p_project", undefined, saveRequest([
      { kind: "set", layer: "project", path: "run.review_gate", value: "all" },
    ], { project: contentHash(before), hub: null, repo: null, gitignore: null }))
    assert.equal(edited.kind, "conflict")
    assert.equal(readFileSync(ws.projectFile, "utf8"), external, "external edit is never overwritten")
  })

  it("serializes concurrent saves per service instance so only one wins the base revision", async () => {
    const ws = workspace("single", JSON.stringify({ tracker: { adapter: "local-md" }, run: { review_gate: "all" } }))
    const service = singleService(ws)
    const revisions = { project: contentHash(readFileSync(ws.projectFile, "utf8")), hub: null, repo: null, gitignore: null }
    const [first, second] = await Promise.all([
      service.save("p_project", undefined, saveRequest([{ kind: "set", layer: "project", path: "run.max_dev_turns", value: 7 }], revisions)),
      service.save("p_project", undefined, saveRequest([{ kind: "set", layer: "project", path: "run.max_dev_turns", value: 8 }], revisions)),
    ])
    const kinds = [first.kind, second.kind].sort((left, right) => left.localeCompare(right))
    assert.deepEqual(kinds, ["conflict", "response"])
    const saved = (first.kind === "response" ? first : second) as Extract<typeof first, { kind: "response" }>
    assert.equal(saved.response.status, "saved")
    const winner = (first.kind === "response" ? 7 : 8)
    assert.match(readFileSync(ws.projectFile, "utf8"), new RegExp(`"max_dev_turns": ${winner}`))
  })

  it("keeps already-replaced files on a partial multi-file failure, reports every file and lets reload replay the rest", async () => {
    const ws = workspace("hub", JSON.stringify({ tracker: { adapter: "local-md" }, run: { review_gate: "all" } }))
    mkdirSync(path.join(ws.projectDir, "repos", "alpha", ".git"), { recursive: true })
    ws.registry([{ id: "p_hub", name: "hub", path: ws.projectDir, kind: "hub" }])
    let failRepo = true
    const service = ws.service({
      replaceFile: async (temp, target) => {
        if (failRepo && target.endsWith(`${path.sep}repo.jsonc`)) {
          failRepo = false
          throw new Error("simulated replacement failure")
        }
        const { rename } = await import("node:fs/promises")
        await rename(temp, target)
      },
    })
    const edits: ConfigSaveRequest["edits"] = [
      { kind: "set", layer: "project", path: "run.review_gate", value: "none" },
      { kind: "set", layer: "repo", path: "vcs.main_branch", value: "trunk" },
    ]
    const preview = await service.preview("p_hub", "alpha", previewRequest(edits))
    assert.equal(preview.kind, "response")
    if (preview.kind !== "response") return
    const saved = await service.save("p_hub", "alpha", saveRequest(edits, preview.response.revisions))
    assert.equal(saved.kind, "response")
    if (saved.kind !== "response") return
    assert.equal(saved.response.status, "partial")
    if (saved.response.status !== "partial") return
    const byLayer = new Map(saved.response.files.map((file) => [file.layer, file]))
    assert.equal(byLayer.get("project")?.status, "replaced")
    assert.equal(byLayer.get("project")?.revision, contentHash(readFileSync(ws.projectFile, "utf8")))
    assert.equal(byLayer.get("repo")?.status, "untouched")
    assert.equal(byLayer.get("repo")?.revision, null)
    assert.match(byLayer.get("repo")?.error ?? "", /simulated replacement failure/)
    assert.match(saved.response.guidance, /reload/i)
    assert.match(saved.response.guidance, /review/i)
    assert.match(readFileSync(ws.projectFile, "utf8"), /"review_gate"\s*:\s*"none"/)
    assert.equal(existsSync(path.join(ws.projectDir, "repos", "alpha", ".dev-rover", "repo.jsonc")), false, "no rollback and no second write")
    const leftovers = readdirSync(path.join(ws.projectDir, "repos", "alpha", ".dev-rover")).filter((name) => name.endsWith(".tmp"))
    assert.deepEqual(leftovers, [], "failed replacement cleans its temporary file")

    const replay = await service.preview("p_hub", "alpha", previewRequest(edits))
    assert.equal(replay.kind, "response")
    if (replay.kind !== "response") return
    assert.equal(replay.response.valid, true)
    assert.deepEqual(replay.response.affectedFiles.map((file) => file.layer), ["repo"], "already-written edit is a no-op on reload")
    const retry = await service.save("p_hub", "alpha", saveRequest(edits, replay.response.revisions))
    assert.equal(retry.kind, "response")
    if (retry.kind === "response") assert.equal(retry.response.status, "saved")
    assert.match(readFileSync(path.join(ws.projectDir, "repos", "alpha", ".dev-rover", "repo.jsonc"), "utf8"), /"main_branch": "trunk"/)
  })

  it("creates the initial configuration from the existing scaffold, updates .gitignore only when needed and reports doctor findings", async () => {
    const ws = workspace("single")
    writeFileSync(ws.ignoreFile, "node_modules\n")
    const service = singleService(ws)
    const preview = await service.preview("p_project", undefined, previewRequest([], true))
    assert.equal(preview.kind, "response")
    if (preview.kind !== "response") return
    const previewBody = preview.response
    assert.equal(previewBody.valid, true)
    assert.deepEqual(previewBody.affectedFiles.map((file) => [file.layer, file.operation, file.editable]), [
      ["project", "create", true],
      ["gitignore", "update", false],
    ])
    assert.equal(previewBody.revisions.project, null)
    assert.equal(previewBody.revisions.gitignore, contentHash("node_modules\n"))
    assert.match(previewBody.affectedFiles[0]!.diff, /dev-rover configuration of the project, committed/)
    assert.match(previewBody.affectedFiles[1]!.diff, /^\+\.dev-rover\/config\.local\.jsonc$/m)
    assert.equal(existsSync(ws.projectFile), false)
    assert.equal(readFileSync(ws.ignoreFile, "utf8"), "node_modules\n")

    const saved = await service.save("p_project", undefined, saveRequest([], previewBody.revisions, true))
    assert.equal(saved.kind, "response")
    if (saved.kind !== "response") return
    assert.equal(saved.response.status, "saved")
    if (saved.response.status !== "saved") return
    assert.equal(readFileSync(ws.projectFile, "utf8"), projectConfigText(projectScaffold(ws.projectDir)))
    assert.equal(readFileSync(ws.ignoreFile, "utf8"), "node_modules\n.dev-rover/config.local.jsonc\n")
    assert.equal(saved.response.files.every((file) => file.status === "replaced"), true)
    assert.equal(saved.response.revisions.project, contentHash(projectConfigText(projectScaffold(ws.projectDir))))
    assert.equal(saved.response.revisions.gitignore, contentHash("node_modules\n.dev-rover/config.local.jsonc\n"))
    assert.ok(saved.response.doctor.findings.some((finding) => finding.area === "tracker" && /doesn't exist yet/.test(finding.action)))
    assert.equal(existsSync(ws.userFile), false, "user layer is untouched")
    assert.equal(existsSync(ws.localFile), false, "local layer is untouched")
  })

  it("lists only config.jsonc for initial creation when .gitignore already has the line, and rejects existing projects or concurrent creation", async () => {
    const ws = workspace("single")
    writeFileSync(ws.ignoreFile, "node_modules\r\n.dev-rover/config.local.jsonc\r\n")
    const service = singleService(ws)
    const preview = await service.preview("p_project", undefined, previewRequest([], true))
    assert.equal(preview.kind, "response")
    if (preview.kind !== "response") return
    assert.deepEqual(preview.response.affectedFiles.map((file) => file.layer), ["project"])
    const saved = await service.save("p_project", undefined, saveRequest([], preview.response.revisions, true))
    assert.equal(saved.kind, "response")
    assert.equal(readFileSync(ws.ignoreFile, "utf8"), "node_modules\r\n.dev-rover/config.local.jsonc\r\n", ".gitignore stays untouched")
    const again = await service.preview("p_project", undefined, previewRequest([], true))
    assert.equal(again.kind, "request-invalid")

    const race = workspace("single")
    const raceService = singleService(race)
    const revisions = { project: null, hub: null, repo: null, gitignore: null }
    const [first, second] = await Promise.all([
      raceService.save("p_project", undefined, saveRequest([], revisions, true)),
      raceService.save("p_project", undefined, saveRequest([], revisions, true)),
    ])
    assert.deepEqual([first.kind, second.kind].sort((left, right) => left.localeCompare(right)), ["conflict", "response"])
    const conflict = (first.kind === "conflict" ? first : second) as Extract<typeof first, { kind: "conflict" }>
    assert.ok(conflict.files.includes(".dev-rover/config.jsonc"))
  })

  it("recovers a partial initial creation by replaying only the remaining .gitignore change", async () => {
    const ws = workspace("single")
    writeFileSync(ws.ignoreFile, "node_modules\n")
    ws.registry([{ id: "p_project", name: "project", path: ws.projectDir, kind: "single" }])
    let failIgnore = true
    const service = ws.service({
      replaceFile: async (temp, target) => {
        if (failIgnore && target.endsWith(`${path.sep}.gitignore`)) {
          failIgnore = false
          throw new Error("simulated gitignore failure")
        }
        const { rename } = await import("node:fs/promises")
        await rename(temp, target)
      },
    })
    const preview = await service.preview("p_project", undefined, previewRequest([], true))
    assert.equal(preview.kind, "response")
    if (preview.kind !== "response") return
    const partial = await service.save("p_project", undefined, saveRequest([], preview.response.revisions, true))
    assert.equal(partial.kind, "response")
    if (partial.kind !== "response") return
    assert.equal(partial.response.status, "partial")
    if (partial.response.status !== "partial") return
    assert.equal(partial.response.files.find((file) => file.layer === "project")?.status, "replaced")
    const ignoreFile = partial.response.files.find((file) => file.layer === "gitignore")
    assert.equal(ignoreFile?.status, "untouched")
    const ignoreRevision = contentHash("node_modules\n")
    assert.equal(ignoreFile?.revision, ignoreRevision, "untouched existing file reports its current revision")
    assert.equal(partial.response.revisions.gitignore, ignoreRevision)
    const projectRevision = contentHash(readFileSync(ws.projectFile, "utf8"))
    assert.equal(partial.response.files.find((file) => file.layer === "project")?.revision, projectRevision)
    assert.equal(partial.response.revisions.project, projectRevision)
    assert.equal(readFileSync(ws.projectFile, "utf8"), projectConfigText(projectScaffold(ws.projectDir)))
    assert.equal(readFileSync(ws.ignoreFile, "utf8"), "node_modules\n")

    const replay = await service.preview("p_project", undefined, previewRequest([], true))
    assert.equal(replay.kind, "response")
    if (replay.kind !== "response") return
    assert.equal(replay.response.valid, true)
    assert.deepEqual(replay.response.affectedFiles.map((file) => file.layer), ["gitignore"])
    assert.equal(replay.response.revisions.project, contentHash(projectConfigText(projectScaffold(ws.projectDir))))
    const retry = await service.save("p_project", undefined, saveRequest([], replay.response.revisions, true))
    assert.equal(retry.kind, "response")
    if (retry.kind === "response") assert.equal(retry.response.status, "saved")
    assert.equal(readFileSync(ws.ignoreFile, "utf8"), "node_modules\n.dev-rover/config.local.jsonc\n")
    assert.equal(readFileSync(ws.projectFile, "utf8"), projectConfigText(projectScaffold(ws.projectDir)))
  })

  it("recovers a partial initial creation whose project write already includes draft edits, replaying only .gitignore", async () => {
    const ws = workspace("single")
    writeFileSync(ws.ignoreFile, "node_modules\n")
    ws.registry([{ id: "p_project", name: "project", path: ws.projectDir, kind: "single" }])
    let failIgnore = true
    const service = ws.service({
      replaceFile: async (temp, target) => {
        if (failIgnore && target.endsWith(`${path.sep}.gitignore`)) {
          failIgnore = false
          throw new Error("simulated gitignore failure")
        }
        const { rename } = await import("node:fs/promises")
        await rename(temp, target)
      },
    })
    const edits: ConfigSaveRequest["edits"] = [
      { kind: "set", layer: "project", path: "run.max_dev_turns", value: 6 },
    ]
    const preview = await service.preview("p_project", undefined, previewRequest(edits, true))
    assert.equal(preview.kind, "response")
    if (preview.kind !== "response") return
    assert.deepEqual(preview.response.affectedFiles.map((file) => file.layer), ["project", "gitignore"])
    const partial = await service.save("p_project", undefined, saveRequest(edits, preview.response.revisions, true))
    assert.equal(partial.kind, "response")
    if (partial.kind !== "response") return
    assert.equal(partial.response.status, "partial")
    if (partial.response.status !== "partial") return
    assert.equal(partial.response.files.find((file) => file.layer === "project")?.status, "replaced")
    assert.equal(partial.response.files.find((file) => file.layer === "gitignore")?.status, "untouched")
    const written = readFileSync(ws.projectFile, "utf8")
    assert.match(written, /"max_dev_turns": 6/)
    assert.equal(readFileSync(ws.ignoreFile, "utf8"), "node_modules\n")

    const staleReplay = await service.save("p_project", undefined, saveRequest(edits, { project: null, hub: null, repo: null, gitignore: contentHash("node_modules\n") }, true))
    assert.equal(staleReplay.kind, "conflict", "an existing project is never treated as newly created without its revision")
    if (staleReplay.kind === "conflict") assert.deepEqual(staleReplay.files, [".dev-rover/config.jsonc"])
    assert.equal(readFileSync(ws.projectFile, "utf8"), written)

    const replay = await service.preview("p_project", undefined, previewRequest(edits, true))
    assert.equal(replay.kind, "response")
    if (replay.kind !== "response") return
    assert.equal(replay.response.valid, true)
    assert.deepEqual(replay.response.affectedFiles.map((file) => file.layer), ["gitignore"])
    assert.equal(replay.response.revisions.project, contentHash(written))
    const retry = await service.save("p_project", undefined, saveRequest(edits, replay.response.revisions, true))
    assert.equal(retry.kind, "response")
    if (retry.kind === "response") assert.equal(retry.response.status, "saved")
    assert.equal(readFileSync(ws.ignoreFile, "utf8"), "node_modules\n.dev-rover/config.local.jsonc\n")
    assert.equal(readFileSync(ws.projectFile, "utf8"), written, "project file with draft edits stays as written")
  })

  it("returns a conflict when the replayed initial project file changes externally before the retry save", async () => {
    const ws = workspace("single")
    writeFileSync(ws.ignoreFile, "node_modules\n")
    ws.registry([{ id: "p_project", name: "project", path: ws.projectDir, kind: "single" }])
    let failIgnore = true
    const service = ws.service({
      replaceFile: async (temp, target) => {
        if (failIgnore && target.endsWith(`${path.sep}.gitignore`)) {
          failIgnore = false
          throw new Error("simulated gitignore failure")
        }
        const { rename } = await import("node:fs/promises")
        await rename(temp, target)
      },
    })
    const edits: ConfigSaveRequest["edits"] = [
      { kind: "set", layer: "project", path: "run.max_dev_turns", value: 6 },
    ]
    const preview = await service.preview("p_project", undefined, previewRequest(edits, true))
    assert.equal(preview.kind, "response")
    if (preview.kind !== "response") return
    const partial = await service.save("p_project", undefined, saveRequest(edits, preview.response.revisions, true))
    assert.equal(partial.kind, "response")
    if (partial.kind !== "response") return
    assert.equal(partial.response.status, "partial")

    const replay = await service.preview("p_project", undefined, previewRequest(edits, true))
    assert.equal(replay.kind, "response")
    if (replay.kind !== "response") return
    assert.notEqual(replay.response.revisions.project, null, "replay reports the already-written project revision")

    const externalEdit = `${readFileSync(ws.projectFile, "utf8")}\n// edited outside the browser\n`
    writeFileSync(ws.projectFile, externalEdit)
    const retry = await service.save("p_project", undefined, saveRequest(edits, replay.response.revisions, true))
    assert.equal(retry.kind, "conflict")
    if (retry.kind !== "conflict") return
    assert.deepEqual(retry.files, [".dev-rover/config.jsonc"])
    assert.match(retry.message, /\.dev-rover\/config\.jsonc/)
    assert.equal(readFileSync(ws.projectFile, "utf8"), externalEdit, "external edit is preserved")
    assert.equal(readFileSync(ws.ignoreFile, "utf8"), "node_modules\n", ".gitignore is not written on conflict")
  })

  it("returns a conflict when the project changes externally on the already-ignored initial replay branch", async () => {
    const ws = workspace("single")
    writeFileSync(ws.ignoreFile, "node_modules\n.dev-rover/config.local.jsonc\n")
    const initialProject = projectConfigText(projectScaffold(ws.projectDir))
    ws.write(".dev-rover/config.jsonc", initialProject)
    const service = singleService(ws)
    const expectedRevisions = {
      project: contentHash(initialProject),
      hub: null,
      repo: null,
      gitignore: contentHash("node_modules\n.dev-rover/config.local.jsonc\n"),
    }
    const externalEdit = `${initialProject}// edited outside the browser\n`
    writeFileSync(ws.projectFile, externalEdit)
    const retry = await service.save("p_project", undefined, saveRequest([], expectedRevisions, true))
    assert.equal(retry.kind, "conflict")
    if (retry.kind !== "conflict") return
    assert.deepEqual(retry.files, [".dev-rover/config.jsonc"])
    assert.equal(readFileSync(ws.projectFile, "utf8"), externalEdit, "external edit is preserved")
  })

  it("writes arrays instead of numeric-keyed objects when nested edits target preset-default options absent from config.jsonc", async () => {
    const ws = workspace("single", JSON.stringify({
      tracker: { adapter: "github-issues", options: { owner: "acme", repo: "app" } },
      ci: { adapter: "jenkins", options: { pipelines: ["Platform/{repo}"] } },
      release: { adapter: "tagged" },
    }))
    ws.write(".dev-rover/adapters/tagged/preset.jsonc", {
      port: "release",
      extends: "command",
      options: { publish: "echo publish", tags: ["alpha", "beta"] },
    })
    const service = singleService(ws)
    const edits: ConfigSaveRequest["edits"] = [
      { kind: "set", layer: "project", path: "tracker.options.capture.fields.0.prompt", value: "Owner (GitHub login)" },
      { kind: "set", layer: "project", path: "ci.options.operations.find.steps.0.tool", value: "get_item" },
      { kind: "set", layer: "project", path: "release.options.tags.1", value: "gamma" },
    ]
    const preview = await service.preview("p_project", undefined, previewRequest(edits))
    assert.equal(preview.kind, "response")
    if (preview.kind !== "response") return
    assert.equal(preview.response.valid, true, JSON.stringify(preview.response.issues))
    const saved = await service.save("p_project", undefined, saveRequest(edits, preview.response.revisions))
    assert.equal(saved.kind, "response")
    if (saved.kind !== "response") return
    assert.equal(saved.response.status, "saved")
    const parsed = parse(readFileSync(ws.projectFile, "utf8")) as {
      tracker: { options: { capture: { fields: unknown } } }
      ci: { options: { operations: { find: { steps: unknown } } } }
      release: { options: { tags: unknown } }
    }
    assert.equal(Array.isArray(parsed.tracker.options.capture.fields), true, JSON.stringify(parsed.tracker.options.capture))
    assert.deepEqual(parsed.tracker.options.capture.fields, [{ key: "assignee", prompt: "Owner (GitHub login)" }])
    assert.equal(Array.isArray(parsed.ci.options.operations.find.steps), true, JSON.stringify(parsed.ci.options.operations.find))
    assert.equal((parsed.ci.options.operations.find.steps as Array<{ tool?: string }>)[0]?.tool, "get_item")
    assert.equal(Array.isArray(parsed.release.options.tags), true, JSON.stringify(parsed.release.options))
    assert.deepEqual(parsed.release.options.tags, ["alpha", "gamma"])
  })

  it("materialises arrays from the candidate effective configuration when the adapter and arrays come from the local layer", async () => {
    const ws = workspace("single", JSON.stringify({
      tracker: { adapter: "local-md", options: { dir: "tasks" } },
    }))
    mkdirSync(path.dirname(ws.localFile), { recursive: true })
    writeFileSync(ws.localFile, JSON.stringify({
      tracker: {
        adapter: "github-issues",
        options: {
          owner: "acme",
          repo: "app",
          server: "github",
          capture: { fields: [{ key: "assignee", prompt: "Assignee" }] },
        },
      },
      ci: { adapter: "jenkins", options: { pipelines: ["Platform/{repo}"] } },
      release: { adapter: "tagged", options: { tags: ["local-a", "local-b"] } },
    }, null, 2))
    ws.write(".dev-rover/adapters/tagged/preset.jsonc", {
      port: "release",
      extends: "command",
      options: { publish: "echo publish", tags: ["alpha", "beta"] },
    })
    const service = singleService(ws)
    const edits: ConfigSaveRequest["edits"] = [
      { kind: "set", layer: "project", path: "tracker.options.capture.fields.0.prompt", value: "Owner" },
      { kind: "set", layer: "project", path: "ci.options.operations.find.steps.0.tool", value: "get_item" },
      { kind: "set", layer: "project", path: "release.options.tags.1", value: "gamma" },
    ]
    const preview = await service.preview("p_project", undefined, previewRequest(edits))
    assert.equal(preview.kind, "response")
    if (preview.kind !== "response") return
    assert.equal(preview.response.valid, true, JSON.stringify(preview.response.issues))
    const saved = await service.save("p_project", undefined, saveRequest(edits, preview.response.revisions))
    assert.equal(saved.kind, "response")
    if (saved.kind !== "response") return
    assert.equal(saved.response.status, "saved")
    const parsed = parse(readFileSync(ws.projectFile, "utf8")) as {
      tracker: { options: { capture: { fields: unknown } } }
      ci: { options: { operations: { find: { steps: Array<{ tool?: string; args?: unknown; as?: string }> } } } }
      release: { options: { tags: unknown } }
    }
    assert.equal(Array.isArray(parsed.tracker.options.capture.fields), true, JSON.stringify(parsed.tracker.options.capture))
    assert.deepEqual(parsed.tracker.options.capture.fields, [{ key: "assignee", prompt: "Owner" }])
    const steps = parsed.ci.options.operations.find.steps
    assert.equal(Array.isArray(steps), true, JSON.stringify(parsed.ci.options.operations.find))
    assert.equal(steps[0]?.tool, "get_item")
    assert.equal(steps[0]?.as, "build", "preset step defaults survive materialisation")
    assert.equal(typeof steps[0]?.args, "object")
    assert.equal(steps[1]?.tool, "get_build_console_output")
    assert.equal(Array.isArray(parsed.release.options.tags), true, JSON.stringify(parsed.release.options))
    assert.deepEqual(parsed.release.options.tags, ["local-a", "gamma"])
  })

  it("materialises arrays from the candidate effective configuration when the adapter and array come from the user layer", async () => {
    const ws = workspace("single", JSON.stringify({ run: { reviewers: ["code"] } }))
    mkdirSync(path.dirname(ws.userFile), { recursive: true })
    const userConfig = JSON.stringify({
      tracker: {
        adapter: "github-issues",
        options: {
          owner: "acme",
          repo: "app",
          server: "github",
          capture: { fields: [{ key: "assignee", prompt: "User assignee" }] },
        },
      },
    }, null, 2)
    writeFileSync(ws.userFile, userConfig)
    const service = singleService(ws)
    const edits: ConfigSaveRequest["edits"] = [
      { kind: "set", layer: "project", path: "tracker.options.capture.fields.0.prompt", value: "Owner" },
    ]
    const preview = await service.preview("p_project", undefined, previewRequest(edits))
    assert.equal(preview.kind, "response")
    if (preview.kind !== "response") return
    assert.equal(preview.response.valid, true, JSON.stringify(preview.response.issues))
    const saved = await service.save("p_project", undefined, saveRequest(edits, preview.response.revisions))
    assert.equal(saved.kind, "response")
    if (saved.kind !== "response") return
    assert.equal(saved.response.status, "saved")
    const parsed = parse(readFileSync(ws.projectFile, "utf8")) as {
      tracker: { options: { capture: { fields: unknown } } }
    }
    assert.equal(Array.isArray(parsed.tracker.options.capture.fields), true, JSON.stringify(parsed.tracker.options.capture))
    assert.deepEqual(parsed.tracker.options.capture.fields, [{ key: "assignee", prompt: "Owner" }])
    assert.equal(readFileSync(ws.userFile, "utf8"), userConfig, "user layer stays untouched")
  })

  for (const layer of ["user", "local"] as const) {
    it(`refuses to materialise a credential-bearing option array inherited from the ${layer} layer into the project file`, async () => {
      const ws = workspace("single", JSON.stringify({ run: { reviewers: ["code"] } }))
      ws.write(".dev-rover/adapters/target-list/preset.jsonc", {
        port: "tracker",
        extends: "script",
        options: { module: "adapter.js", targets: [{ name: "alpha" }] },
      })
      const secret = `${layer}-layer-target-secret`
      const layerConfig = JSON.stringify({
        tracker: {
          adapter: "target-list",
          options: { targets: [{ name: "alpha", token: secret }] },
        },
      }, null, 2)
      if (layer === "user") {
        mkdirSync(path.dirname(ws.userFile), { recursive: true })
        writeFileSync(ws.userFile, layerConfig)
      } else {
        mkdirSync(path.dirname(ws.localFile), { recursive: true })
        writeFileSync(ws.localFile, layerConfig)
      }
      const projectBefore = readFileSync(ws.projectFile, "utf8")
      const service = singleService(ws)
      const edit = { kind: "set" as const, layer: "project" as const, path: "tracker.options.targets.0.name", value: "beta" }

      const preview = await service.preview("p_project", undefined, previewRequest([edit]))
      assert.equal(preview.kind, "request-invalid")
      if (preview.kind === "request-invalid") {
        assert.equal(preview.path, "tracker.options.targets.0.name")
        assert.match(preview.message, /explicit/i)
        assert.equal(preview.message.includes(secret), false)
      }

      const saved = await service.save("p_project", undefined, saveRequest([edit], {
        project: contentHash(projectBefore),
        hub: null,
        repo: null,
        gitignore: null,
      }))
      assert.equal(saved.kind, "request-invalid")
      if (saved.kind === "request-invalid") {
        assert.equal(saved.path, "tracker.options.targets.0.name")
        assert.match(saved.message, /explicit/i)
        assert.equal(saved.message.includes(secret), false)
      }

      const projectText = readFileSync(ws.projectFile, "utf8")
      assert.equal(projectText.includes(secret), false, "literal higher-layer secret never enters the project config")
      assert.equal(projectText, projectBefore, "refused save leaves the project config unchanged")
      assert.equal(readFileSync(layer === "user" ? ws.userFile : ws.localFile, "utf8"), layerConfig, "source layer stays untouched")
    })
  }

  it("returns a structured result for an inherited prototype key segment in an options edit path", async () => {
    const ws = workspace("single", JSON.stringify({
      tracker: { adapter: "local-md", options: { dir: "tasks" } },
    }))
    const service = singleService(ws)
    const edits: ConfigSaveRequest["edits"] = [
      { kind: "set", layer: "project", path: "tracker.options.toString.0.bar", value: "value" },
    ]
    const preview = await service.preview("p_project", undefined, previewRequest(edits))
    assert.equal(preview.kind, "response")
    if (preview.kind !== "response") return
    assert.equal(Array.isArray(preview.response.issues), true)
    assert.equal(typeof preview.response.valid, "boolean")
    const saved = await service.save("p_project", undefined, saveRequest(edits, preview.response.revisions))
    assert.equal(saved.kind, "response")
    if (saved.kind !== "response") return
    assert.equal(saved.response.status, "saved")
    const parsed = parse(readFileSync(ws.projectFile, "utf8")) as {
      tracker: { options: Record<string, unknown> }
    }
    assert.equal(Object.hasOwn(parsed.tracker.options, "toString"), true)
    assert.deepEqual(parsed.tracker.options.toString, { "0": { bar: "value" } })
  })

  it("rejects gitignore edits and client-supplied paths through the contracts", async () => {
    const ws = workspace("single", JSON.stringify({ tracker: { adapter: "local-md" } }))
    const service = singleService(ws)
    const outcome = await service.preview("p_project", undefined, {
      edits: [{ kind: "set", layer: "gitignore" as never, path: "x", value: 1 }],
    })
    assert.equal(outcome.kind, "request-invalid")
  })
})

describe("ConfigEditService revisions", () => {
  it("hashes exact UTF-8 content with SHA-256 and returns null for missing files", async () => {
    const ws = workspace("single", CRLF_CONFIG)
    const service = singleService(ws)
    const outcome = await service.preview("p_project", undefined, previewRequest([
      { kind: "set", layer: "project", path: "run.max_dev_turns", value: 4 },
    ]))
    assert.equal(outcome.kind, "response")
    if (outcome.kind !== "response") return
    assert.equal(outcome.response.revisions.project, createHash("sha256").update(CRLF_CONFIG, "utf8").digest("hex"))
    assert.equal(outcome.response.revisions.repo, null)
    assert.equal(outcome.response.revisions.hub, null)
    assert.equal(outcome.response.revisions.gitignore, null)
  })
})

function originalHash(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex")
}
