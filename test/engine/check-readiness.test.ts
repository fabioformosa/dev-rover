import assert from "node:assert/strict"
import { mkdirSync, writeFileSync } from "node:fs"
import path from "node:path"
import { describe, it } from "node:test"
import { checkReadiness } from "../../src/engine/check-readiness.ts"
import { tempDir } from "../support/temp.ts"

function repo(files: Record<string, string> = {}): string {
  const dir = tempDir("dev-rover-check-")
  for (const [file, text] of Object.entries(files)) {
    const target = path.join(dir, file)
    mkdirSync(path.dirname(target), { recursive: true })
    writeFileSync(target, text)
  }
  return dir
}

const nodeProject = (scripts: Record<string, string>) => repo({ "package.json": JSON.stringify({ scripts }) })

describe("check readiness at the repository entry", () => {
  it("blocks when neither a file nor the build files state a check", () => {
    const dir = repo()
    const readiness = checkReadiness({ repo: "legacy", dir, checks: [], source: "default" })

    assert.equal(readiness.status, "missing")
    assert.equal(readiness.blocking, true)
    assert.match(readiness.message, /A local check is the command that proves a change did not break the repository/)
    assert.match(readiness.message, /npm test/)
    assert.ok(readiness.message.includes(".dev-rover/repo.jsonc"))
  })

  it("blocks when the build files derive checks but no file pins them", () => {
    const dir = nodeProject({ test: "vitest" })
    const readiness = checkReadiness({ repo: "app", dir, checks: [], source: "default" })

    assert.equal(readiness.status, "derived")
    assert.equal(readiness.blocking, true)
    assert.match(readiness.message, /derive local checks/)
    assert.match(readiness.message, /npm test/)
  })

  it("accepts an explicit empty list and states what disabling means", () => {
    const dir = nodeProject({ test: "vitest" })
    const readiness = checkReadiness({ repo: "app", dir, checks: [], source: ".dev-rover/repo.jsonc" })

    assert.equal(readiness.status, "disabled")
    assert.equal(readiness.blocking, false)
    assert.match(readiness.message, /CI, if configured, is the only verification/)
    assert.match(readiness.message, /no automated verification/)
  })

  it("accepts checks that match the build files", () => {
    const dir = nodeProject({ test: "vitest" })
    const readiness = checkReadiness({
      repo: "app", dir, source: ".dev-rover/repo.jsonc",
      checks: [{ id: "test", run: "npm test" }],
    })

    assert.equal(readiness.status, "ready")
    assert.equal(readiness.blocking, false)
    assert.match(readiness.message, /are current: npm test/)
  })

  it("blocks a pinned set that the build files have outgrown", () => {
    const dir = nodeProject({ test: "vitest", lint: "eslint ." })
    const readiness = checkReadiness({
      repo: "app", dir, source: ".dev-rover/repo.jsonc",
      checks: [{ id: "test", run: "npm test" }],
    })

    assert.equal(readiness.status, "stale")
    assert.equal(readiness.blocking, true)
    assert.match(readiness.message, /are stale/)
    assert.match(readiness.message, /npm run lint/)
    assert.ok(readiness.message.includes("commit it on the base branch"))
  })

  it("warns but does not block a custom command", () => {
    const dir = nodeProject({ test: "vitest" })
    const readiness = checkReadiness({
      repo: "app", dir, source: ".dev-rover/repo.jsonc",
      checks: [{ id: "verify", run: "./scripts/verify.sh" }],
    })

    assert.equal(readiness.status, "custom")
    assert.equal(readiness.blocking, false)
    assert.match(readiness.message, /are custom/)
    assert.match(readiness.message, /cannot be compared with the build files/)
  })
})
