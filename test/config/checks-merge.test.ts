import assert from "node:assert/strict"
import { mkdirSync, writeFileSync } from "node:fs"
import path from "node:path"
import { describe, it } from "node:test"
import { ConfigError, evaluateConfig, loadConfig, mergeCheckLayers, removeLayerCheck, upsertLayerCheck } from "../../src/config/index.ts"
import { readConfigProvenance } from "../../src/application/config-provenance.ts"
import { tempDir } from "../support/temp.ts"

function workspace() {
  const root = tempDir("dev-rover-checks-merge-")
  const projectDir = path.join(root, "project")
  const repoDir = path.join(projectDir, "repos", "web")
  const userConfigPath = path.join(root, "home", ".config", "dev-rover", "config.jsonc")
  mkdirSync(path.join(projectDir, ".dev-rover"), { recursive: true })
  mkdirSync(repoDir, { recursive: true })
  const write = (file: string, content: unknown) => {
    mkdirSync(path.dirname(file), { recursive: true })
    writeFileSync(file, typeof content === "string" ? content : JSON.stringify(content))
  }
  return {
    root,
    projectDir,
    repoDir,
    userConfigPath,
    project: (content: unknown) => write(path.join(projectDir, ".dev-rover", "config.jsonc"), content),
    hub: (name: string, content: unknown) => write(path.join(projectDir, ".dev-rover", "repos", `${name}.jsonc`), content),
    repo: (content: unknown) => write(path.join(repoDir, ".dev-rover", "repo.jsonc"), content),
    packageJson: (scripts: Record<string, string>) => write(path.join(repoDir, "package.json"), { scripts }),
  }
}

const minimal = { tracker: { adapter: "local-md" } }

describe("check merging by id across detected, hub and repo layers", () => {
  it("overrides matching detected checks in place, appends new ids and keeps per-check sources in merge mode", () => {
    const ws = workspace()
    ws.project(minimal)
    ws.packageJson({ lint: "eslint .", test: "node --test" })
    ws.hub("web", { checks: [{ id: "test", run: "npm run test:hub" }, { id: "e2e", run: "npm run e2e" }] })
    ws.repo({ checks_mode: "merge", checks: [{ id: "lint", run: "npm run lint:strict" }, { id: "typecheck", run: "tsc --noEmit" }] })

    const evaluated = evaluateConfig({ projectDir: ws.projectDir, repoDir: ws.repoDir, repoName: "web", userConfigPath: ws.userConfigPath })
    assert.equal(evaluated.ok, true)
    if (!evaluated.ok) return
    assert.deepEqual(evaluated.config.checks, [
      { id: "lint", run: "npm run lint:strict" },
      { id: "test", run: "npm run test:hub" },
      { id: "e2e", run: "npm run e2e" },
      { id: "typecheck", run: "tsc --noEmit" },
    ])
    assert.equal(evaluated.sources.checks, "repos/web/.dev-rover/repo.jsonc")
    assert.equal(evaluated.sources["checks.lint"], "repos/web/.dev-rover/repo.jsonc")
    assert.equal(evaluated.sources["checks.test"], ".dev-rover/repos/web.jsonc")
    assert.equal(evaluated.sources["checks.e2e"], ".dev-rover/repos/web.jsonc")
    assert.equal(evaluated.sources["checks.typecheck"], "repos/web/.dev-rover/repo.jsonc")
    assert.deepEqual(evaluated.checkSources, {
      lint: "repos/web/.dev-rover/repo.jsonc",
      test: ".dev-rover/repos/web.jsonc",
      e2e: ".dev-rover/repos/web.jsonc",
      typecheck: "repos/web/.dev-rover/repo.jsonc",
    })
    const entries = evaluated.provenance.checks ?? []
    assert.deepEqual(entries.map((entry) => entry.layer), ["detected", "hub", "repo"])
  })

  it("leaves detected checks that higher layers do not mention in merge mode", () => {
    const ws = workspace()
    ws.project(minimal)
    ws.packageJson({ lint: "eslint .", test: "node --test" })
    ws.repo({ checks_mode: "merge", checks: [{ id: "test", run: "vitest" }] })

    const loaded = loadConfig({ projectDir: ws.projectDir, repoDir: ws.repoDir, userConfigPath: ws.userConfigPath })
    assert.deepEqual(loaded.config.checks, [
      { id: "lint", run: "npm run lint" },
      { id: "test", run: "vitest" },
    ])
    assert.equal(loaded.sources.checks, "repos/web/.dev-rover/repo.jsonc")
    assert.equal(loaded.sources["checks.lint"], "detected: package.json")
  })

  it("treats checks: [] as explicitly no checks and clears per-check sources", () => {
    const ws = workspace()
    ws.project(minimal)
    ws.packageJson({ lint: "eslint .", test: "node --test" })
    ws.repo({ checks: [] })

    const evaluated = evaluateConfig({ projectDir: ws.projectDir, repoDir: ws.repoDir, userConfigPath: ws.userConfigPath })
    assert.equal(evaluated.ok, true)
    if (!evaluated.ok) return
    assert.deepEqual(evaluated.config.checks, [])
    assert.equal(evaluated.sources.checks, "repos/web/.dev-rover/repo.jsonc")
    assert.equal(evaluated.sources["checks.lint"], undefined)
    assert.deepEqual(evaluated.checkSources, {})
  })

  it("inherits lower checks when the higher layer has no checks key", () => {
    const ws = workspace()
    ws.project(minimal)
    ws.packageJson({ test: "node --test" })
    ws.hub("web", { checks: [{ id: "test", run: "hub-test" }] })
    ws.repo({ vcs: { main_branch: "trunk" } })

    const loaded = loadConfig({ projectDir: ws.projectDir, repoDir: ws.repoDir, repoName: "web", userConfigPath: ws.userConfigPath })
    assert.deepEqual(loaded.config.checks, [{ id: "test", run: "hub-test" }])
    assert.equal(loaded.sources.checks, ".dev-rover/repos/web.jsonc")
  })

  it("exposes per-check source in configuration provenance rows in merge mode", () => {
    const ws = workspace()
    ws.project(minimal)
    ws.packageJson({ lint: "eslint .", test: "node --test" })
    ws.repo({ checks_mode: "merge", checks: [{ id: "test", run: "vitest" }] })

    const resolution = readConfigProvenance({ projectDir: ws.projectDir, repoDir: ws.repoDir, userConfigPath: ws.userConfigPath })
    assert.equal(resolution.kind, "ok")
    if (resolution.kind !== "ok") return
    assert.deepEqual(resolution.checkSources, { lint: "detected: package.json", test: "repos/web/.dev-rover/repo.jsonc" })
  })
})

describe("repository checks mode", () => {
  it("defaults to replace and keeps exactly the repository checks, dropping derived and hub checks and their sources", () => {
    const ws = workspace()
    ws.project(minimal)
    ws.packageJson({ lint: "eslint .", test: "node --test" })
    ws.hub("web", { checks: [{ id: "e2e", run: "npm run e2e" }] })
    ws.repo({ checks: [{ id: "checks", run: "npm run check" }] })

    const evaluated = evaluateConfig({ projectDir: ws.projectDir, repoDir: ws.repoDir, repoName: "web", userConfigPath: ws.userConfigPath })
    assert.equal(evaluated.ok, true)
    if (!evaluated.ok) return
    assert.equal(evaluated.config.checks_mode, "replace")
    assert.deepEqual(evaluated.config.checks, [{ id: "checks", run: "npm run check" }])
    assert.equal(evaluated.sources.checks_mode, "default")
    assert.equal(evaluated.sources.checks, "repos/web/.dev-rover/repo.jsonc")
    assert.equal(evaluated.sources["checks.lint"], undefined)
    assert.equal(evaluated.sources["checks.e2e"], undefined)
    assert.equal(evaluated.sources["checks.checks"], "repos/web/.dev-rover/repo.jsonc")
    assert.deepEqual(evaluated.checkSources, { checks: "repos/web/.dev-rover/repo.jsonc" })
  })

  it("accepts explicit replace like the default", () => {
    const ws = workspace()
    ws.project(minimal)
    ws.packageJson({ test: "node --test" })
    ws.repo({ checks_mode: "replace", checks: [{ id: "checks", run: "npm run check" }] })

    const loaded = loadConfig({ projectDir: ws.projectDir, repoDir: ws.repoDir, userConfigPath: ws.userConfigPath })
    assert.equal(loaded.config.checks_mode, "replace")
    assert.deepEqual(loaded.config.checks, [{ id: "checks", run: "npm run check" }])
    assert.equal(loaded.sources.checks_mode, "repos/web/.dev-rover/repo.jsonc")
  })

  it("treats checks: [] as no checks in both replace and merge modes", () => {
    for (const checks_mode of ["replace", "merge"] as const) {
      const ws = workspace()
      ws.project(minimal)
      ws.packageJson({ lint: "eslint .", test: "node --test" })
      ws.hub("web", { checks: [{ id: "e2e", run: "npm run e2e" }] })
      ws.repo({ checks_mode, checks: [] })

      const evaluated = evaluateConfig({ projectDir: ws.projectDir, repoDir: ws.repoDir, repoName: "web", userConfigPath: ws.userConfigPath })
      assert.equal(evaluated.ok, true, checks_mode)
      if (!evaluated.ok) return
      assert.equal(evaluated.config.checks_mode, checks_mode)
      assert.deepEqual(evaluated.config.checks, [])
      assert.equal(evaluated.sources.checks, "repos/web/.dev-rover/repo.jsonc")
      assert.deepEqual(evaluated.checkSources, {})
      assert.equal(evaluated.sources["checks.lint"], undefined)
      assert.equal(evaluated.sources["checks.e2e"], undefined)
    }
  })

  it("inherits lower layers when the repository has no checks key, whatever checks_mode says", () => {
    for (const checks_mode of [undefined, "replace", "merge"] as const) {
      const ws = workspace()
      ws.project(minimal)
      ws.packageJson({ lint: "eslint .", test: "node --test" })
      ws.hub("web", { checks: [{ id: "e2e", run: "npm run e2e" }] })
      ws.repo({ ...(checks_mode ? { checks_mode } : {}), vcs: { main_branch: "trunk" } })

      const loaded = loadConfig({ projectDir: ws.projectDir, repoDir: ws.repoDir, repoName: "web", userConfigPath: ws.userConfigPath })
      assert.equal(loaded.config.checks_mode, checks_mode ?? "replace")
      assert.deepEqual(loaded.config.checks, [
        { id: "lint", run: "npm run lint" },
        { id: "test", run: "npm test" },
        { id: "e2e", run: "npm run e2e" },
      ])
      assert.deepEqual(loaded.sources.checks, ".dev-rover/repos/web.jsonc")
      assert.equal(loaded.sources["checks.lint"], "detected: package.json")
    }
  })

  it("always merges hub checks by id over derived checks", () => {
    const ws = workspace()
    ws.project(minimal)
    ws.packageJson({ lint: "eslint .", test: "node --test" })
    ws.hub("web", { checks: [{ id: "test", run: "hub-test" }, { id: "e2e", run: "npm run e2e" }] })

    const loaded = loadConfig({ projectDir: ws.projectDir, repoDir: ws.repoDir, repoName: "web", userConfigPath: ws.userConfigPath })
    assert.deepEqual(loaded.config.checks, [
      { id: "lint", run: "npm run lint" },
      { id: "test", run: "hub-test" },
      { id: "e2e", run: "npm run e2e" },
    ])
    assert.equal(loaded.sources["checks.lint"], "detected: package.json")
    assert.equal(loaded.sources["checks.test"], ".dev-rover/repos/web.jsonc")
    assert.equal(loaded.sources["checks.e2e"], ".dev-rover/repos/web.jsonc")
  })

  it("rejects a checks_mode value other than replace or merge with a configuration issue", () => {
    const ws = workspace()
    ws.project(minimal)
    ws.repo({ checks_mode: "append", checks: [] })

    assert.throws(() => loadConfig({ projectDir: ws.projectDir, repoDir: ws.repoDir, userConfigPath: ws.userConfigPath }), (error: unknown) => {
      assert.ok(error instanceof ConfigError)
      const issue = error.issues.find((candidate) => candidate.path === "checks_mode")
      assert.ok(issue, JSON.stringify(error.issues))
      assert.match(issue.message, /replace/)
      assert.match(issue.message, /merge/)
      return true
    })
  })

  it("rejects checks_mode in user, project and local configuration", () => {
    for (const layer of ["user", "project", "local"] as const) {
      const ws = workspace()
      if (layer === "project") ws.project({ ...minimal, checks_mode: "merge" })
      else {
        ws.project(minimal)
        if (layer === "user") {
          mkdirSync(path.dirname(ws.userConfigPath), { recursive: true })
          writeFileSync(ws.userConfigPath, JSON.stringify({ checks_mode: "merge" }))
        } else {
          writeFileSync(path.join(ws.projectDir, ".dev-rover", "config.local.jsonc"), JSON.stringify({ checks_mode: "merge" }))
        }
      }
      assert.throws(() => loadConfig({ projectDir: ws.projectDir, repoDir: ws.repoDir, userConfigPath: ws.userConfigPath }), (error: unknown) => {
        assert.ok(error instanceof ConfigError, layer)
        assert.ok(error.issues.some((issue) => issue.path === "checks_mode" && /unknown key/.test(issue.message)), `${layer}: ${JSON.stringify(error.issues)}`)
        return true
      })
    }
  })

  it("rejects checks_mode in a hub override file, including replace and merge values", () => {
    for (const checks_mode of ["replace", "merge"] as const) {
      const ws = workspace()
      ws.project(minimal)
      ws.packageJson({ test: "node --test" })
      ws.hub("web", { checks_mode, checks: [{ id: "e2e", run: "npm run e2e" }] })

      assert.throws(() => loadConfig({ projectDir: ws.projectDir, repoDir: ws.repoDir, repoName: "web", userConfigPath: ws.userConfigPath }), (error: unknown) => {
        assert.ok(error instanceof ConfigError, checks_mode)
        const issue = error.issues.find((candidate) => candidate.path === "checks_mode")
        assert.ok(issue, `${checks_mode}: ${JSON.stringify(error.issues)}`)
        assert.match(issue.message, /repository/)
        assert.match(issue.message, /hub/i)
        return true
      })
    }
  })
})

describe("check layer editing helpers", () => {
  it("merges by id, upserts and removes entries, dropping the key when empty", () => {
    const detected = [{ id: "lint", run: "lint" }, { id: "test", run: "test" }]
    assert.deepEqual(mergeCheckLayers(detected, [{ id: "test", run: "vitest" }, { id: "e2e", run: "e2e" }]), [
      { id: "lint", run: "lint" },
      { id: "test", run: "vitest" },
      { id: "e2e", run: "e2e" },
    ])
    assert.deepEqual(mergeCheckLayers(detected, []), [])

    const added = upsertLayerCheck([{ id: "test", run: "test" }], { id: "e2e", run: "e2e" })
    assert.deepEqual(added, [{ id: "test", run: "test" }, { id: "e2e", run: "e2e" }])
    const edited = upsertLayerCheck(added, { id: "test", run: "vitest" })
    assert.deepEqual(edited, [{ id: "test", run: "vitest" }, { id: "e2e", run: "e2e" }])
    assert.deepEqual(removeLayerCheck(edited, "e2e"), [{ id: "test", run: "vitest" }])
    assert.equal(removeLayerCheck([{ id: "test", run: "vitest" }], "test"), undefined)
    assert.equal(removeLayerCheck(undefined, "test"), undefined)
  })
})
