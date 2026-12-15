import assert from "node:assert/strict"
import { mkdirSync, writeFileSync } from "node:fs"
import path from "node:path"
import { describe, it } from "node:test"
import { ConfigError, loadConfig } from "../../src/config/index.ts"
import { validateLayer } from "../../src/config/validate.ts"
import { tempDir } from "../support/temp.ts"

function workspace() {
  const root = tempDir("dev-rover-worktree-config-")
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
    for (const fragment of fragments) assert.match(error.message, new RegExp(escape(fragment)))
    return true
  })
}

const escape = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")

describe("configuration - worktree hook", () => {
  it("loads the optional worktree hook from the repository configuration", () => {
    const ws = workspace()
    ws.project(minimalProject)
    ws.repo({ worktree: { run: "node .dev-rover/worktree-setup.mjs", watch: ["package.json", "locks/**/*.json"], timeout: "45m" } })

    const { config, sources } = loadConfig({ projectDir: ws.projectDir, repoDir: ws.projectDir, userConfigPath: ws.userConfigPath })

    assert.deepEqual(config.worktree, {
      run: "node .dev-rover/worktree-setup.mjs",
      watch: ["package.json", "locks/**/*.json"],
      timeout: "45m",
    })
    assert.equal(sources["worktree.run"], ".dev-rover/repo.jsonc")
  })

  it("loads the hook from the project's per-repository file too", () => {
    const ws = workspace()
    ws.project(minimalProject)
    ws.hubRepo("billing-service", { worktree: { run: "echo prepare" } })
    const repoDir = path.join(ws.root, "billing-service")
    mkdirSync(path.join(repoDir, ".dev-rover"), { recursive: true })

    const { config } = loadConfig({ projectDir: ws.projectDir, repoDir, repoName: "billing-service", userConfigPath: ws.userConfigPath })

    assert.deepEqual(config.worktree, { run: "echo prepare" })
  })

  it("leaves configuration without a worktree hook unchanged", () => {
    const ws = workspace()
    ws.project(minimalProject)

    const { config } = loadConfig({ projectDir: ws.projectDir, repoDir: ws.projectDir, userConfigPath: ws.userConfigPath })

    assert.equal(config.worktree, undefined)
  })

  it("rejects a missing or blank run with its path", () => {
    for (const worktree of [{}, { run: "" }, { run: "   " }]) {
      const ws = workspace()
      ws.project(minimalProject)
      ws.repo({ worktree })

      expectConfigError(
        () => loadConfig({ projectDir: ws.projectDir, repoDir: ws.projectDir, userConfigPath: ws.userConfigPath }),
        "worktree.run",
      )
    }
  })

  it("rejects malformed watch entries with the offending path", () => {
    const ws = workspace()
    ws.project(minimalProject)
    ws.repo({ worktree: { run: "echo ok", watch: "package.json" } })
    expectConfigError(() => loadConfig({ projectDir: ws.projectDir, repoDir: ws.projectDir, userConfigPath: ws.userConfigPath }), "worktree.watch")

    for (const entry of ["", "   ", "/absolute.json", "../outside.json", 42]) {
      const bad = workspace()
      bad.project(minimalProject)
      bad.repo({ worktree: { run: "echo ok", watch: ["package.json", entry] } })
      expectConfigError(
        () => loadConfig({ projectDir: bad.projectDir, repoDir: bad.projectDir, userConfigPath: bad.userConfigPath }),
        "worktree.watch.1",
      )
    }
  })

  it("rejects invalid timeouts with their path", () => {
    for (const timeout of ["0m", "ten minutes", "30", 5]) {
      const ws = workspace()
      ws.project(minimalProject)
      ws.repo({ worktree: { run: "echo ok", timeout } })

      expectConfigError(
        () => loadConfig({ projectDir: ws.projectDir, repoDir: ws.projectDir, userConfigPath: ws.userConfigPath }),
        "worktree.timeout",
      )
    }
  })

  it("rejects unknown keys inside the worktree object at their exact path", () => {
    const ws = workspace()
    ws.project(minimalProject)
    ws.repo({ worktree: { run: "echo ok", shell: true } })

    assert.throws(
      () => loadConfig({ projectDir: ws.projectDir, repoDir: ws.projectDir, userConfigPath: ws.userConfigPath }),
      (error: unknown) => {
        assert.ok(error instanceof ConfigError, `expected ConfigError, got ${String(error)}`)
        assert.ok(
          error.issues.some((issue) => issue.path === "worktree.shell" && issue.message === 'unknown key "shell"'),
          JSON.stringify(error.issues),
        )
        return true
      },
    )
  })

  it("accepts an empty watch list and an absent timeout", () => {
    const ws = workspace()
    ws.project(minimalProject)
    ws.repo({ worktree: { run: "echo ok", watch: [] } })

    const { config } = loadConfig({ projectDir: ws.projectDir, repoDir: ws.projectDir, userConfigPath: ws.userConfigPath })

    assert.deepEqual(config.worktree, { run: "echo ok", watch: [] })
  })

  it("rejects worktree in the project, user and local configuration layers at the exact path", () => {
    for (const layer of ["project", "user", "local"] as const) {
      const ws = workspace()
      const worktree = { run: "echo ok" }
      ws.project(layer === "project" ? { ...minimalProject, worktree } : minimalProject)
      if (layer === "user") ws.user({ worktree })
      if (layer === "local") ws.local({ worktree })

      assert.throws(
        () => loadConfig({ projectDir: ws.projectDir, repoDir: ws.projectDir, userConfigPath: ws.userConfigPath }),
        (error: unknown) => {
          assert.ok(error instanceof ConfigError, `expected ConfigError, got ${String(error)}`)
          assert.ok(
            error.issues.some((issue) => issue.path === "worktree" && issue.message === 'unknown key "worktree"'),
            JSON.stringify(error.issues),
          )
          return true
        },
      )
    }
  })

  it("rejects worktree in repository validation when its shape is wrong", () => {
    const issues = validateLayer("repo", { worktree: { run: "echo ok", watch: [""] } }, "repo.jsonc")
    assert.ok(issues.some((issue) => issue.path === "worktree.watch.0"), JSON.stringify(issues))
  })
})

