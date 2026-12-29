import assert from "node:assert/strict"
import { mkdirSync, writeFileSync } from "node:fs"
import path from "node:path"
import { describe, it } from "node:test"
import { resolveWorktreeChecks } from "../../src/config/index.ts"
import { redactSubstitutions } from "../../src/config/redact.ts"
import { tempDir } from "../support/temp.ts"

function write(dir: string, file: string, contents: string): void {
  const target = path.join(dir, file)
  mkdirSync(path.dirname(target), { recursive: true })
  writeFileSync(target, contents)
}

const PROJECT = JSON.stringify({ tracker: { adapter: "local-md" } }, null, 2)

function dirs(project: string | null = PROJECT): { projectDir: string; worktree: string } {
  const root = tempDir("dev-rover-worktree-config-")
  const projectDir = path.join(root, "project")
  const worktree = path.join(root, "worktree")
  mkdirSync(projectDir, { recursive: true })
  mkdirSync(worktree, { recursive: true })
  if (project !== null) write(projectDir, path.join(".dev-rover", "config.jsonc"), project)
  return { projectDir, worktree }
}

const input = (projectDir: string, worktree: string, repoName?: string) => ({
  projectDir,
  worktree,
  env: {},
  userConfigPath: path.join(projectDir, "no-user-config.jsonc"),
  ...(repoName ? { repoName } : {}),
})

describe("resolveWorktreeChecks — layering with the worktree as repository directory", () => {
  it("replaces hub checks by default when the worktree repository declares checks", () => {
    const { projectDir, worktree } = dirs()
    write(projectDir, path.join(".dev-rover", "repos", "web.jsonc"), JSON.stringify({ checks: [{ id: "hub", run: "npm run hub" }] }))
    write(worktree, path.join(".dev-rover", "repo.jsonc"), JSON.stringify({ checks: [{ id: "work", run: "npm test" }] }))

    const resolved = resolveWorktreeChecks(input(projectDir, worktree, "web"))

    assert.equal(resolved.ok, true)
    assert.equal(resolved.hasRepositoryFile, true)
    assert.deepEqual(resolved.checks, [{ id: "work", run: "npm test" }])
  })

  it("merges the repository layer from the worktree with the hub checks from the main project by id in merge mode", () => {
    const { projectDir, worktree } = dirs()
    write(projectDir, path.join(".dev-rover", "repos", "web.jsonc"), JSON.stringify({ checks: [{ id: "hub", run: "npm run hub" }] }))
    write(worktree, path.join(".dev-rover", "repo.jsonc"), JSON.stringify({ checks_mode: "merge", checks: [{ id: "work", run: "npm test" }] }))

    const resolved = resolveWorktreeChecks(input(projectDir, worktree, "web"))

    assert.equal(resolved.ok, true)
    assert.equal(resolved.hasRepositoryFile, true)
    assert.deepEqual(resolved.checks, [
      { id: "hub", run: "npm run hub" },
      { id: "work", run: "npm test" },
    ])
  })

  it("replaces detected and hub checks by default when the worktree repository declares checks", () => {
    const { projectDir, worktree } = dirs()
    write(worktree, "package.json", JSON.stringify({ scripts: { lint: "eslint .", test: "node --test" } }))
    write(projectDir, path.join(".dev-rover", "repos", "web.jsonc"), JSON.stringify({ checks: [{ id: "e2e", run: "npm run e2e" }] }))
    write(worktree, path.join(".dev-rover", "repo.jsonc"), JSON.stringify({
      checks: [{ id: "test", run: "vitest" }, { id: "typecheck", run: "tsc --noEmit" }],
    }))

    const resolved = resolveWorktreeChecks(input(projectDir, worktree, "web"))

    assert.equal(resolved.ok, true)
    assert.equal(resolved.hasRepositoryFile, true)
    assert.deepEqual(resolved.checks, [
      { id: "test", run: "vitest" },
      { id: "typecheck", run: "tsc --noEmit" },
    ])
  })

  it("preserves unmentioned detected and hub checks in merge mode", () => {
    const { projectDir, worktree } = dirs()
    write(worktree, "package.json", JSON.stringify({ scripts: { lint: "eslint .", test: "node --test" } }))
    write(projectDir, path.join(".dev-rover", "repos", "web.jsonc"), JSON.stringify({ checks: [{ id: "e2e", run: "npm run e2e" }] }))
    write(worktree, path.join(".dev-rover", "repo.jsonc"), JSON.stringify({
      checks_mode: "merge",
      checks: [{ id: "test", run: "vitest" }, { id: "typecheck", run: "tsc --noEmit" }],
    }))

    const resolved = resolveWorktreeChecks(input(projectDir, worktree, "web"))

    assert.equal(resolved.ok, true)
    assert.equal(resolved.hasRepositoryFile, true)
    assert.deepEqual(resolved.checks, [
      { id: "lint", run: "npm run lint" },
      { id: "test", run: "vitest" },
      { id: "e2e", run: "npm run e2e" },
      { id: "typecheck", run: "tsc --noEmit" },
    ])
  })

  it("resolves only the effective validated entry when the worktree file repeats a check id, never the shadowed over-limit one", () => {
    const project = JSON.stringify({ tracker: { adapter: "local-md" }, limits: { "run.check_timeout": { max: "1h" } } }, null, 2)
    const { projectDir, worktree } = dirs(project)
    write(worktree, path.join(".dev-rover", "repo.jsonc"), JSON.stringify({
      checks: [{ id: "test", run: "npm run shadowed", timeout: "99h" }, { id: "test", run: "npm test" }],
    }))

    const resolved = resolveWorktreeChecks(input(projectDir, worktree))

    assert.equal(resolved.ok, true)
    if (!resolved.ok) return
    assert.deepEqual(resolved.checks, [{ id: "test", run: "npm test" }])
  })

  it("stops with the ceiling issue when the surviving worktree check exceeds the project check timeout", () => {
    const project = JSON.stringify({ tracker: { adapter: "local-md" }, limits: { "run.check_timeout": { max: "1h" } } }, null, 2)
    const { projectDir, worktree } = dirs(project)
    write(worktree, path.join(".dev-rover", "repo.jsonc"), JSON.stringify({
      checks: [{ id: "test", run: "npm test", timeout: "99h" }],
    }))

    const resolved = resolveWorktreeChecks(input(projectDir, worktree))

    assert.equal(resolved.ok, false)
    if (resolved.ok) return
    assert.ok(resolved.issues.some((issue) => issue.path === "checks.test.timeout" && /not allowed by the project limits/.test(issue.message)), `issues: ${JSON.stringify(resolved.issues)}`)
  })

  it("falls through to checks derived from the worktree when the worktree has no repository file", () => {
    const { projectDir, worktree } = dirs()
    write(worktree, "package.json", JSON.stringify({ scripts: { test: "vitest" } }))

    const resolved = resolveWorktreeChecks(input(projectDir, worktree))

    assert.equal(resolved.ok, true)
    assert.equal(resolved.hasRepositoryFile, false)
    assert.deepEqual(resolved.checks, [{ id: "test", run: "npm test" }])
  })

  it("keeps the hub checks when the worktree repository file declares no checks", () => {
    const { projectDir, worktree } = dirs()
    write(projectDir, path.join(".dev-rover", "repos", "web.jsonc"), JSON.stringify({ checks: [{ id: "hub", run: "npm run hub" }] }))
    write(worktree, path.join(".dev-rover", "repo.jsonc"), JSON.stringify({ vcs: { push_branch: false } }))

    const resolved = resolveWorktreeChecks(input(projectDir, worktree, "web"))

    assert.equal(resolved.ok, true)
    assert.equal(resolved.hasRepositoryFile, true)
    assert.deepEqual(resolved.checks, [{ id: "hub", run: "npm run hub" }])
  })

  it("returns the invalid worktree layer's file and issues instead of falling back", () => {
    const { projectDir, worktree } = dirs()
    write(worktree, path.join(".dev-rover", "repo.jsonc"), JSON.stringify({ checks: [{ id: "test" }] }))
    const expectedFile = path.join(worktree, ".dev-rover", "repo.jsonc")

    const resolved = resolveWorktreeChecks(input(projectDir, worktree))

    assert.equal(resolved.ok, false)
    assert.equal(resolved.file, expectedFile)
    assert.ok(resolved.issues.some((issue) => issue.path === "checks.0.run"), `issues: ${JSON.stringify(resolved.issues)}`)
  })

  it("redacts a substituted secret from the issue source, path and message", () => {
    const project = JSON.stringify({ tracker: { adapter: "local-md" }, limits: { "run.check_timeout": { max: "1h" } } }, null, 2)
    const { projectDir, worktree } = dirs(project)
    const secret = "abc123secret456deadbeef7890"
    write(worktree, path.join(".dev-rover", "repo.jsonc"), JSON.stringify({
      checks: [{ id: "{env:CHECK_SECRET}", run: "npm test", timeout: "99h" }],
    }))

    const resolved = resolveWorktreeChecks({ ...input(projectDir, worktree), env: { CHECK_SECRET: secret } })

    assert.equal(resolved.ok, false)
    if (resolved.ok) return
    const text = JSON.stringify(resolved.issues)
    assert.equal(text.includes(secret), false, `issues leaked the secret: ${text}`)
    assert.ok(resolved.issues.some((issue) => /not allowed by the project limits/.test(issue.message)))
  })

  it("names a rejected value when an environment substitution resolves to an empty string", () => {
    const { projectDir, worktree } = dirs()
    write(worktree, path.join(".dev-rover", "repo.jsonc"), JSON.stringify({
      checks: [
        { id: "Bad Id", run: "npm test" },
        { id: "empty", run: "npm test {env:EMPTY_VAR}" },
      ],
    }))

    const resolved = resolveWorktreeChecks({ ...input(projectDir, worktree), env: { EMPTY_VAR: "" } })

    assert.equal(resolved.ok, false)
    if (resolved.ok) return
    assert.ok(
      resolved.issues.some((issue) => issue.message.includes('"Bad Id"')),
      `expected the issue to name the rejected value, got: ${JSON.stringify(resolved.issues)}`,
    )
  })

  it("ignores an empty substitution value instead of garbling the redacted text", () => {
    assert.equal(redactSubstitutions('"Bad Id" has an invalid format', ["", "secret-value"]), '"Bad Id" has an invalid format')
  })

  it("still reads the project configuration from the main project directory, not the worktree", () => {
    const { projectDir, worktree } = dirs(null)
    write(worktree, path.join(".dev-rover", "repo.jsonc"), JSON.stringify({ checks: [{ id: "test", run: "npm test" }] }))

    const resolved = resolveWorktreeChecks(input(projectDir, worktree))

    assert.equal(resolved.ok, false)
    assert.ok(resolved.issues.some((issue) => issue.source === ".dev-rover/config.jsonc" && /not configured/.test(issue.message)))
  })
})
