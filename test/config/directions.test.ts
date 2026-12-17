import assert from "node:assert/strict"
import { mkdirSync, writeFileSync } from "node:fs"
import path from "node:path"
import { describe, it } from "node:test"
import { ConfigError, loadConfig } from "../../src/config/index.ts"
import { validateLayer } from "../../src/config/validate.ts"
import { tempDir } from "../support/temp.ts"

function workspace() {
  const root = tempDir("dev-rover-directions-config-")
  const projectDir = path.join(root, "project")
  const userConfigPath = path.join(root, "home", ".config", "dev-rover", "config.jsonc")
  mkdirSync(path.join(projectDir, ".dev-rover"), { recursive: true })
  const write = (file: string, content: unknown) => {
    mkdirSync(path.dirname(file), { recursive: true })
    writeFileSync(file, typeof content === "string" ? content : JSON.stringify(content))
  }
  return {
    root,
    projectDir,
    userConfigPath,
    user: (content: unknown) => write(userConfigPath, content),
    project: (content: unknown) => write(path.join(projectDir, ".dev-rover", "config.jsonc"), content),
    local: (content: unknown) => write(path.join(projectDir, ".dev-rover", "config.local.jsonc"), content),
    repo: (content: unknown) => write(path.join(projectDir, ".dev-rover", "repo.jsonc"), content),
    hubRepo: (repo: string, content: unknown) => write(path.join(projectDir, ".dev-rover", "repos", `${repo}.jsonc`), content),
  }
}

const minimalProject = { tracker: { adapter: "local-md" } }

function expectConfigError(fn: () => unknown, ...fragments: string[]) {
  assert.throws(fn, (error: unknown) => {
    assert.ok(error instanceof ConfigError, `expected ConfigError, got ${String(error)}`)
    for (const fragment of fragments) assert.match(error.message, new RegExp(fragment.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")))
    return true
  })
}

describe("configuration - directions_group", () => {
  it("accepts an optional directions_group in repository configuration", () => {
    const ws = workspace()
    ws.project(minimalProject)
    ws.repo({ directions_group: "backend" })

    const { config, sources } = loadConfig({ projectDir: ws.projectDir, repoDir: ws.projectDir, userConfigPath: ws.userConfigPath })

    assert.equal(config.directions_group, "backend")
    assert.equal(sources.directions_group, ".dev-rover/repo.jsonc")
  })

  it("accepts directions_group in a repository's hub file too", () => {
    const ws = workspace()
    ws.project(minimalProject)
    ws.hubRepo("billing-service", { directions_group: "backend" })
    const repoDir = path.join(ws.root, "billing-service")
    mkdirSync(path.join(repoDir, ".dev-rover"), { recursive: true })

    const { config } = loadConfig({ projectDir: ws.projectDir, repoDir, repoName: "billing-service", userConfigPath: ws.userConfigPath })

    assert.equal(config.directions_group, "backend")
  })

  it("leaves a repository without directions_group unchanged: membership is never inferred", () => {
    const ws = workspace()
    ws.project(minimalProject)
    ws.repo({ vcs: { main_branch: "main" } })

    const { config } = loadConfig({ projectDir: ws.projectDir, repoDir: ws.projectDir, userConfigPath: ws.userConfigPath })

    assert.equal(config.directions_group, undefined)
  })

  it("rejects directions_group in project, user and local configuration", () => {
    for (const layer of ["project", "user", "local"] as const) {
      const ws = workspace()
      const value = { directions_group: "backend" }
      ws.project(layer === "project" ? { ...minimalProject, ...value } : minimalProject)
      if (layer === "user") ws.user(value)
      if (layer === "local") ws.local(value)

      assert.throws(
        () => loadConfig({ projectDir: ws.projectDir, repoDir: ws.projectDir, userConfigPath: ws.userConfigPath }),
        (error: unknown) => {
          assert.ok(error instanceof ConfigError, `expected ConfigError, got ${String(error)}`)
          assert.ok(
            error.issues.some((issue) => issue.path === "directions_group" && issue.message === 'unknown key "directions_group"'),
            JSON.stringify(error.issues),
          )
          return true
        },
        layer,
      )
    }
  })

  it("rejects group names that are not safe lowercase identifiers", () => {
    for (const bad of ["Backend", "back.end", "a/b", "../escape", "", "-bad", "bad name", "bad\\name", 42]) {
      const ws = workspace()
      ws.project(minimalProject)
      ws.repo({ directions_group: bad })

      expectConfigError(
        () => loadConfig({ projectDir: ws.projectDir, repoDir: ws.projectDir, userConfigPath: ws.userConfigPath }),
        "directions_group",
      )
    }
  })

  it("accepts safe names with digits, dashes and underscores", () => {
    for (const good of ["backend", "team-1", "team_2", "0front"]) {
      const ws = workspace()
      ws.project(minimalProject)
      ws.repo({ directions_group: good })

      const { config } = loadConfig({ projectDir: ws.projectDir, repoDir: ws.projectDir, userConfigPath: ws.userConfigPath })

      assert.equal(config.directions_group, good)
    }
  })

  it("rejects directions_group in repository validation when it is not a string", () => {
    const issues = validateLayer("repo", { directions_group: true }, "repo.jsonc")
    assert.ok(issues.some((issue) => issue.path === "directions_group"), JSON.stringify(issues))
  })
})
