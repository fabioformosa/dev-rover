import assert from "node:assert/strict"
import { mkdirSync, writeFileSync } from "node:fs"
import path from "node:path"
import { describe, it } from "node:test"
import { resolveWorktreeChecks } from "../../src/config/index.ts"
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
  it("reads the repository layer from the worktree and lets it replace the hub checks from the main project", () => {
    const { projectDir, worktree } = dirs()
    write(projectDir, path.join(".dev-rover", "repos", "web.jsonc"), JSON.stringify({ checks: [{ id: "hub", run: "npm run hub" }] }))
    write(worktree, path.join(".dev-rover", "repo.jsonc"), JSON.stringify({ checks: [{ id: "work", run: "npm test" }] }))

    const resolved = resolveWorktreeChecks(input(projectDir, worktree, "web"))

    assert.equal(resolved.ok, true)
    assert.equal(resolved.hasRepositoryFile, true)
    assert.deepEqual(resolved.checks, [{ id: "work", run: "npm test" }])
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

  it("still reads the project configuration from the main project directory, not the worktree", () => {
    const { projectDir, worktree } = dirs(null)
    write(worktree, path.join(".dev-rover", "repo.jsonc"), JSON.stringify({ checks: [{ id: "test", run: "npm test" }] }))

    const resolved = resolveWorktreeChecks(input(projectDir, worktree))

    assert.equal(resolved.ok, false)
    assert.ok(resolved.issues.some((issue) => issue.source === ".dev-rover/config.jsonc" && /not configured/.test(issue.message)))
  })
})
