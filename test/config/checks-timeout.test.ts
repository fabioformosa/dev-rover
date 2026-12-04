import assert from "node:assert/strict"
import { mkdirSync, writeFileSync } from "node:fs"
import path from "node:path"
import { describe, it } from "node:test"
import { ConfigError, loadConfig } from "../../src/config/index.ts"
import { tempDir } from "../support/temp.ts"

function workspace() {
  const root = tempDir("dev-rover-check-timeout-")
  const projectDir = path.join(root, "project")
  const repoDir = path.join(root, "repo")
  const userConfigPath = path.join(root, "home", ".config", "dev-rover", "config.jsonc")
  mkdirSync(path.join(projectDir, ".dev-rover"), { recursive: true })
  mkdirSync(path.join(repoDir, ".dev-rover"), { recursive: true })
  const write = (file: string, content: unknown) => {
    mkdirSync(path.dirname(file), { recursive: true })
    writeFileSync(file, typeof content === "string" ? content : JSON.stringify(content))
  }
  return {
    root,
    projectDir,
    repoDir,
    userConfigPath,
    user: (content: unknown) => write(userConfigPath, content),
    project: (content: unknown) => write(path.join(projectDir, ".dev-rover", "config.jsonc"), content),
    local: (content: unknown) => write(path.join(projectDir, ".dev-rover", "config.local.jsonc"), content),
    repo: (content: unknown) => write(path.join(repoDir, ".dev-rover", "repo.jsonc"), content),
    hubRepo: (name: string, content: unknown) => write(path.join(projectDir, ".dev-rover", "repos", `${name}.jsonc`), content),
  }
}

const minimalProject = { tracker: { adapter: "local-md" } }

const load = (ws: ReturnType<typeof workspace>, overrides: Parameters<typeof loadConfig>[0]["overrides"] = []) =>
  loadConfig({ projectDir: ws.projectDir, repoDir: ws.repoDir, userConfigPath: ws.userConfigPath, overrides })

function expectConfigError(fn: () => unknown, ...fragments: string[]) {
  assert.throws(fn, (error: unknown) => {
    assert.ok(error instanceof ConfigError, `expected ConfigError, got ${String(error)}`)
    for (const fragment of fragments) assert.match(error.message, new RegExp(escape(fragment)))
    return true
  })
}
const escape = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")

describe("check timeouts — configuration", () => {
  it("defaults the ceiling of checks without a timeout to 30m", () => {
    const ws = workspace()
    ws.project(minimalProject)
    ws.repo({ checks: [{ id: "test", run: "npm test" }] })

    const { config, sources } = load(ws)

    assert.equal(config.run.check_timeout, "30m")
    assert.equal(sources["run.check_timeout"], "default")
    assert.equal(config.checks[0]!.timeout, undefined)
  })

  it("reads the default ceiling from a user, project or local config file", () => {
    for (const [layer, expected] of [["user", "1h"], ["project", "45m"], ["local", "2h"]] as const) {
      const ws = workspace()
      ws.project(layer === "project" ? { ...minimalProject, run: { check_timeout: expected } } : minimalProject)
      ws.user(layer === "user" ? { run: { check_timeout: expected } } : {})
      ws.local(layer === "local" ? { run: { check_timeout: expected } } : {})
      ws.repo({ checks: [{ id: "test", run: "npm test" }] })

      const { config, sources } = load(ws)

      assert.equal(config.run.check_timeout, expected, layer)
      const labels = { user: ws.userConfigPath, project: ".dev-rover/config.jsonc", local: ".dev-rover/config.local.jsonc" } as const
      assert.equal(sources["run.check_timeout"], labels[layer])
    }
  })

  it("lets --check-timeout win over every file, with its source", () => {
    const ws = workspace()
    ws.project({ ...minimalProject, run: { check_timeout: "45m" } })
    ws.repo({ checks: [{ id: "test", run: "npm test", timeout: "20m" }] })

    const { config, sources } = load(ws, [{ path: "run.check_timeout", value: "2h", source: "flag --check-timeout" }])

    assert.equal(config.run.check_timeout, "2h")
    assert.equal(sources["run.check_timeout"], "flag --check-timeout")
  })

  it("accepts checks[].timeout in the repository file, and refuses checks in the project file", () => {
    const ws = workspace()
    ws.project(minimalProject)
    ws.repo({ checks: [{ id: "e2e", run: "npm run e2e", timeout: "45m" }] })

    assert.equal(load(ws).config.checks[0]!.timeout, "45m")

    ws.project({ ...minimalProject, checks: [{ id: "e2e", run: "npm run e2e" }] })
    expectConfigError(() => load(ws), "checks", "repository settings")
  })

  it("rejects zero and words for both new keys, asking for a positive duration", () => {
    for (const value of ["0s", "none", "unlimited"]) {
      const ws = workspace()
      ws.project({ ...minimalProject, run: { check_timeout: value } })
      ws.repo({ checks: [{ id: "test", run: "npm test" }] })
      expectConfigError(() => load(ws), JSON.stringify(value), "positive duration")
    }
    for (const value of ["0s", "none", "unlimited"]) {
      const ws = workspace()
      ws.project(minimalProject)
      ws.repo({ checks: [{ id: "e2e", run: "npm run e2e", timeout: value }] })
      expectConfigError(() => load(ws), JSON.stringify(value), "positive duration")
    }
  })

  it("refuses a default ceiling above the team cap, naming the value and the limit", () => {
    const ws = workspace()
    ws.project({ ...minimalProject, run: { check_timeout: "20m" }, limits: { "run.check_timeout": { max: "10m" } } })
    ws.repo({ checks: [{ id: "test", run: "npm test" }] })

    expectConfigError(() => load(ws), "run.check_timeout", '"20m"', '"10m"', "at most")
  })

  it("refuses a flag above the team cap, naming the value and the limit", () => {
    const ws = workspace()
    ws.project({ ...minimalProject, limits: { "run.check_timeout": { max: "2h" } } })
    ws.repo({ checks: [{ id: "test", run: "npm test" }] })

    expectConfigError(
      () => load(ws, [{ path: "run.check_timeout", value: "4h", source: "flag --check-timeout" }]),
      "run.check_timeout", '"4h"', '"2h"', "at most",
    )
  })

  it("refuses a check ceiling above the team cap, naming the check, the value and the limit", () => {
    const ws = workspace()
    ws.project({ ...minimalProject, limits: { "run.check_timeout": { max: "2h" } } })
    ws.repo({ checks: [{ id: "e2e", run: "npm run e2e", timeout: "4h" }] })

    expectConfigError(() => load(ws), "checks.e2e.timeout", '"4h"', '"2h"', "check \"e2e\"")
  })

  it("applies min to durations, and keeps numeric and allowlist limits unchanged", () => {
    const ws = workspace()
    ws.project({
      ...minimalProject,
      run: { check_timeout: "5m", max_dev_turns: 7, review_gate: "all" },
      limits: { "run.check_timeout": { min: "10m" }, "run.max_dev_turns": { max: 5 }, "run.review_gate": ["must-fix", "none"] },
    })
    ws.repo({ checks: [{ id: "test", run: "npm test" }] })

    expectConfigError(() => load(ws), "run.check_timeout", '"5m"', '"10m"', "at least")
    expectConfigError(() => load(ws), "run.max_dev_turns", "7", "at most 5")
    expectConfigError(() => load(ws), "run.review_gate", "allowed values are must-fix, none")
  })

  it("refuses a check timeout above the cap in a hub repository's file", () => {
    const ws = workspace()
    ws.project({ ...minimalProject, limits: { "run.check_timeout": { max: "2h" } } })
    ws.hubRepo("billing-service", { checks: [{ id: "e2e", run: "npm run e2e", timeout: "4h" }] })

    expectConfigError(
      () => loadConfig({ projectDir: ws.projectDir, repoDir: ws.repoDir, repoName: "billing-service", userConfigPath: ws.userConfigPath }),
      "checks.e2e.timeout", '"4h"', '"2h"',
    )
  })
})
