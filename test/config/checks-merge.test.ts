import assert from "node:assert/strict"
import { mkdirSync, writeFileSync } from "node:fs"
import path from "node:path"
import { describe, it } from "node:test"
import { evaluateConfig, loadConfig, mergeCheckLayers, removeLayerCheck, upsertLayerCheck } from "../../src/config/index.ts"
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
  it("overrides matching detected checks in place, appends new ids and keeps per-check sources", () => {
    const ws = workspace()
    ws.project(minimal)
    ws.packageJson({ lint: "eslint .", test: "node --test" })
    ws.hub("web", { checks: [{ id: "test", run: "npm run test:hub" }, { id: "e2e", run: "npm run e2e" }] })
    ws.repo({ checks: [{ id: "lint", run: "npm run lint:strict" }, { id: "typecheck", run: "tsc --noEmit" }] })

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

  it("leaves detected checks that higher layers do not mention", () => {
    const ws = workspace()
    ws.project(minimal)
    ws.packageJson({ lint: "eslint .", test: "node --test" })
    ws.repo({ checks: [{ id: "test", run: "vitest" }] })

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

  it("exposes per-check source in configuration provenance rows", () => {
    const ws = workspace()
    ws.project(minimal)
    ws.packageJson({ lint: "eslint .", test: "node --test" })
    ws.repo({ checks: [{ id: "test", run: "vitest" }] })

    const resolution = readConfigProvenance({ projectDir: ws.projectDir, repoDir: ws.repoDir, userConfigPath: ws.userConfigPath })
    assert.equal(resolution.kind, "ok")
    if (resolution.kind !== "ok") return
    assert.deepEqual(resolution.checkSources, { lint: "detected: package.json", test: "repos/web/.dev-rover/repo.jsonc" })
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
