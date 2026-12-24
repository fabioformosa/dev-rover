import assert from "node:assert/strict"
import { describe, it } from "node:test"
import {
  ConfigPreviewRequestSchema,
  ConfigPropertyEditSchema,
  ConfigRevisionsSchema,
  ConfigSaveRequestSchema,
  ERROR_CODES,
  ErrorEnvelopeSchema,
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
      REGISTRY_CORRUPT: 500,
      INTERNAL_ERROR: 500,
    })
    const envelope = { error: { code: "VALIDATION_ERROR", message: "Invalid request body.", details: [{ path: "token", message: "Invalid input" }] } }
    assert.deepEqual(ErrorEnvelopeSchema.parse(envelope), envelope)
    assert.equal(ErrorEnvelopeSchema.safeParse({ error: { code: "UNKNOWN", message: "x" } }).success, false)
    assert.equal(ErrorEnvelopeSchema.safeParse({ error: { code: "NOT_FOUND", message: "x" }, extra: 1 }).success, true)
  })
})
