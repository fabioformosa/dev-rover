import assert from "node:assert/strict"
import { mkdirSync, writeFileSync } from "node:fs"
import path from "node:path"
import { describe, it } from "node:test"
import { doctor } from "../../src/plugin/doctor.ts"
import { openProject } from "../../src/plugin/project.ts"
import { configTable } from "../../src/plugin/runtime.ts"
import { gitFixture } from "../support/git.ts"

function project() {
  const fx = gitFixture("app")
  mkdirSync(path.join(fx.project, ".dev-rover"))
  writeFileSync(path.join(fx.project, ".dev-rover", "config.jsonc"), JSON.stringify({
    tracker: { adapter: "local-md" },
    run: { check_timeout: "20m" },
  }))
  writeFileSync(path.join(fx.project, ".dev-rover", "repo.jsonc"), JSON.stringify({
    vcs: { main_branch: "main" },
    checks: [{ id: "e2e", run: "npm run e2e", timeout: "45m" }, { id: "test", run: "npm test" }],
  }))
  return openProject(fx.project, { userConfigPath: path.join(fx.root, "no-user-config.jsonc") })
}

describe("checks — where the ceiling comes from", () => {
  it("doctor prints every check's effective ceiling and its source", async () => {
    const opened = project()

    const { lines } = await doctor({ project: opened, models: [], skills: [] })

    const checks = lines.find((line) => line.includes("checks:"))!
    assert.match(checks, /e2e \(45m, \.dev-rover\/repo\.jsonc\)/)
    assert.match(checks, /test \(20m, \.dev-rover\/config\.jsonc\)/)
  })

  it("config shows one derived checks.<id>.timeout row per check, with value and source", () => {
    const opened = project()

    const table = configTable(opened, "checks", (_at, value) => String(value))

    assert.match(table, /checks\.e2e\.timeout\s+45m\s+\.dev-rover\/repo\.jsonc/)
    assert.match(table, /checks\.test\.timeout\s+20m\s+\.dev-rover\/config\.jsonc/)
  })
})
