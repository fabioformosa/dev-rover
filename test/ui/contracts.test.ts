import assert from "node:assert/strict"
import { describe, it } from "node:test"
import {
  ConfigPreviewRequestSchema,
  ConfigPropertyEditSchema,
  ConfigRevisionsSchema,
  ConfigSaveRequestSchema,
  DiagnosticFindingSchema,
  DiagnosticTargetSchema,
  DiagnosticsReportSchema,
  ERROR_CODES,
  ErrorEnvelopeSchema,
  FolderTargetRequestSchema,
  PickFolderResponseSchema,
  StatusResponseSchema,
  TokenExchangeRequestSchema,
  TokenExchangeResponseSchema,
} from "../../src/ui/contracts/index.ts"

describe("UI transport contracts", () => {
  it("validates the token exchange request and rejects missing, empty or extra fields", () => {
    assert.deepEqual(TokenExchangeRequestSchema.parse({ token: "abc123" }), { token: "abc123" })

    const missing = TokenExchangeRequestSchema.safeParse({})
    assert.equal(missing.success, false)
    assert.equal(missing.error?.issues[0]?.path.join("."), "token")

    assert.equal(TokenExchangeRequestSchema.safeParse({ token: "" }).success, false)
    assert.equal(TokenExchangeRequestSchema.safeParse({ token: 42 }).success, false)
    assert.equal(TokenExchangeRequestSchema.safeParse({ token: "abc", extra: true }).success, false)
  })

  it("validates the token exchange response and the status DTO", () => {
    assert.deepEqual(TokenExchangeResponseSchema.parse({ authenticated: true }), { authenticated: true })
    assert.equal(TokenExchangeResponseSchema.safeParse({ authenticated: false }).success, false)

    const status = { project: { name: "demo", directory: "C:\\work\\demo" }, server: { version: "1.2.3" } }
    assert.deepEqual(StatusResponseSchema.parse(status), status)
    assert.equal(StatusResponseSchema.safeParse({ project: { name: "demo" }, server: { version: "1" } }).success, false)
    assert.equal(StatusResponseSchema.safeParse({ ...status, extra: true }).success, true)
    assert.equal(StatusResponseSchema.safeParse({ project: { name: "", directory: "/x" }, server: { version: "1" } }).success, false)
  })

  it("validates draft edits, preview requests, expected revisions and save requests strictly", () => {
    const hash = "a".repeat(64)
    assert.deepEqual(ConfigPropertyEditSchema.parse({ kind: "set", layer: "project", path: "run.max_dev_turns", value: 7 }), {
      kind: "set",
      layer: "project",
      path: "run.max_dev_turns",
      value: 7,
    })
    assert.equal(ConfigPropertyEditSchema.safeParse({ kind: "set", layer: "local", path: "run.max_dev_turns", value: 7 }).success, false)
    assert.equal(ConfigPropertyEditSchema.safeParse({ kind: "set", layer: "gitignore", path: "run.max_dev_turns", value: 7 }).success, false)
    assert.equal(ConfigPropertyEditSchema.safeParse({ kind: "set", layer: "project", path: "__proto__.polluted", value: 7 }).success, false)
    assert.equal(ConfigPropertyEditSchema.safeParse({ kind: "set", layer: "project", path: "a..b", value: 7 }).success, false)
    assert.equal(ConfigPropertyEditSchema.safeParse({ kind: "set", layer: "project", path: "run.max_dev_turns", value: undefined }).success, false)
    assert.equal(ConfigPropertyEditSchema.safeParse({ kind: "set", layer: "project", path: "run.max_dev_turns", value: 7, filePath: "/etc/passwd" }).success, false)
    assert.equal(ConfigPreviewRequestSchema.safeParse({ edits: [], createInitial: true }).success, true)
    assert.equal(ConfigPreviewRequestSchema.safeParse({ edits: [], extra: true }).success, false)
    assert.deepEqual(ConfigRevisionsSchema.parse({ project: hash, hub: null, repo: null, gitignore: null }), { project: hash, hub: null, repo: null, gitignore: null })
    assert.equal(ConfigRevisionsSchema.safeParse({ project: "not-a-hash", hub: null, repo: null, gitignore: null }).success, false)
    assert.equal(ConfigSaveRequestSchema.safeParse({ edits: [], expectedRevisions: { project: null } }).success, true)
    assert.equal(ConfigSaveRequestSchema.safeParse({ edits: [], expectedRevisions: { project: "bad" } }).success, false)
    assert.equal(ConfigSaveRequestSchema.safeParse({ edits: [] }).success, false)
  })

  it("shapes the structured error envelope and maps codes to the required statuses", () => {
    assert.deepEqual(ERROR_CODES, {
      VALIDATION_ERROR: 400,
      UNAUTHENTICATED: 401,
      FORBIDDEN: 403,
      NOT_FOUND: 404,
      METHOD_NOT_ALLOWED: 405,
      PICKER_BUSY: 409,
      REGISTRY_CORRUPT: 500,
      INTERNAL_ERROR: 500,
      PICKER_UNAVAILABLE: 503,
    })
    const envelope = { error: { code: "VALIDATION_ERROR", message: "Invalid request body.", details: [{ path: "token", message: "Invalid input" }] } }
    assert.deepEqual(ErrorEnvelopeSchema.parse(envelope), envelope)
    assert.equal(ErrorEnvelopeSchema.safeParse({ error: { code: "UNKNOWN", message: "x" } }).success, false)
    assert.equal(ErrorEnvelopeSchema.safeParse({ error: { code: "NOT_FOUND", message: "x" }, extra: 1 }).success, true)
  })

  it("accepts only a path target and validates the native picker response", () => {
    assert.deepEqual(FolderTargetRequestSchema.parse({ path: "~/dev/alpha" }), { path: "~/dev/alpha" })
    assert.equal(FolderTargetRequestSchema.safeParse({ folderId: "d_repo" }).success, false)
    assert.equal(FolderTargetRequestSchema.safeParse({ path: "~/dev/alpha", folderId: "d_repo" }).success, false)
    assert.equal(FolderTargetRequestSchema.safeParse({ path: "~/dev/alpha", extra: true }).success, false)
    assert.equal(PickFolderResponseSchema.parse({ status: "selected", path: "/projects/repo" }).status, "selected")
    assert.deepEqual(PickFolderResponseSchema.parse({ status: "cancelled" }), { status: "cancelled" })
    assert.equal(PickFolderResponseSchema.safeParse({ status: "selected", path: "" }).success, false)
    assert.equal(PickFolderResponseSchema.safeParse({ status: "selected", path: "/projects/repo", extra: true }).success, false)
    assert.equal(PickFolderResponseSchema.safeParse({ status: "cancelled", path: "/projects/repo" }).success, false)
  })

  it("validates diagnostic navigation targets as logical identifiers, never filesystem paths", () => {
    assert.deepEqual(DiagnosticTargetSchema.parse({ screen: "settings", section: "tracker", property: "tracker.adapter" }), {
      screen: "settings",
      section: "tracker",
      property: "tracker.adapter",
    })
    assert.equal(DiagnosticTargetSchema.safeParse({ screen: "repos", property: "checks", repository: "alpha" }).success, true)
    assert.equal(DiagnosticTargetSchema.safeParse({ screen: "work-items", property: "plan.templates" }).success, true)
    assert.equal(DiagnosticTargetSchema.safeParse({ screen: "workflow", property: "checks[].run" }).success, true)
    assert.equal(DiagnosticTargetSchema.safeParse({ screen: "connect", section: "tracker" }).success, true)

    for (const invalid of [
      { screen: "settings", property: "tracker.adapter", extra: true },
      { screen: "unknown", property: "tracker.adapter" },
      { screen: "settings", property: "/etc/passwd" },
      { screen: "settings", property: "C:\\work\\config.jsonc" },
      { screen: "settings", property: "../config" },
      { screen: "settings", property: "tracker..adapter" },
      { screen: "settings", repository: "alpha" },
      { screen: "settings", property: "checks", repository: "alpha/beta" },
      { screen: "settings", property: "checks", repository: "..\\alpha" },
      { screen: "settings", section: "Tracker Settings" },
      { property: "tracker.adapter" },
    ]) {
      assert.equal(DiagnosticTargetSchema.safeParse(invalid).success, false, JSON.stringify(invalid))
    }
  })

  it("validates diagnostics findings, counts and the full report response", () => {
    const finding = {
      severity: "warning",
      area: "repository",
      message: "repository app has no checks",
      action: "Set checks.",
      target: { screen: "repos", section: "checks", property: "checks", repository: "alpha" },
    }
    assert.deepEqual(DiagnosticFindingSchema.parse(finding), finding)
    assert.equal(DiagnosticFindingSchema.safeParse({ ...finding, severity: "info" }).success, false)
    assert.equal(DiagnosticFindingSchema.safeParse({ ...finding, message: "" }).success, false)
    assert.equal(DiagnosticFindingSchema.safeParse({ ...finding, action: "" }).success, false)
    assert.equal(DiagnosticFindingSchema.safeParse({ ...finding, extra: 1 }).success, false)

    const snapshot = {
      generatedAt: "2026-12-24T10:00:00.000Z",
      sections: {
        mcp: { status: "ok", items: [] },
        skills: { status: "ok", items: [] },
        models: { status: "ok", items: [] },
        prerequisites: { status: "ok", items: [] },
      },
    }
    const report = { generatedAt: "2026-12-24T10:00:00.000Z", findings: [finding], counts: { errors: 0, warnings: 1 }, discovery: snapshot }
    assert.deepEqual(DiagnosticsReportSchema.parse(report), report)
    assert.equal(DiagnosticsReportSchema.safeParse({ ...report, counts: { errors: 0 } }).success, false)
    assert.equal(DiagnosticsReportSchema.safeParse({ ...report, counts: { errors: -1, warnings: 1 } }).success, false)
    assert.equal(DiagnosticsReportSchema.safeParse({ ...report, findings: [{ ...finding, target: { screen: "settings", property: "C:/path" } }] }).success, false)
  })
})
