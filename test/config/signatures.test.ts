import assert from "node:assert/strict"
import { mkdirSync, writeFileSync } from "node:fs"
import path from "node:path"
import { describe, it } from "node:test"
import { ConfigError, loadConfig } from "../../src/config/index.ts"
import { validateLayer } from "../../src/config/validate.ts"
import { openProject } from "../../src/plugin/project.ts"
import { configTable } from "../../src/plugin/runtime.ts"
import { tempDir } from "../support/temp.ts"

function workspace() {
  const root = tempDir("dev-rover-signature-config-")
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
    file: write,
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

describe("configuration - presentation signatures", () => {
  it("defaults both signatures to dev-rover, with the default source", () => {
    const ws = workspace()
    ws.project(minimalProject)

    const { config, sources } = loadConfig({ projectDir: ws.projectDir, userConfigPath: ws.userConfigPath })

    assert.equal(config.tracker["dev-rover-signature"], "dev-rover")
    assert.equal(config.pr["dev-rover-signature"], "dev-rover")
    assert.equal(sources["tracker.dev-rover-signature"], "default")
    assert.equal(sources["pr.dev-rover-signature"], "default")
  })

  it("sets the two signatures independently, with normal user, project and local precedence", () => {
    const ws = workspace()
    ws.user({ tracker: { "dev-rover-signature": "User Tracker" }, pr: { "dev-rover-signature": "User PR" } })
    ws.project({ ...minimalProject, pr: { "dev-rover-signature": "Project PR" } })
    ws.local({ tracker: { "dev-rover-signature": "Local Tracker" } })

    const { config, sources } = loadConfig({ projectDir: ws.projectDir, userConfigPath: ws.userConfigPath })

    assert.equal(config.tracker["dev-rover-signature"], "Local Tracker")
    assert.equal(sources["tracker.dev-rover-signature"], ".dev-rover/config.local.jsonc")
    assert.equal(config.pr["dev-rover-signature"], "Project PR")
    assert.equal(sources["pr.dev-rover-signature"], ".dev-rover/config.jsonc")
    assert.equal(sources["tracker.adapter"], ".dev-rover/config.jsonc")
  })

  it("trims outer whitespace and accepts Unicode and emoji", () => {
    const ws = workspace()
    ws.project({ ...minimalProject, tracker: { adapter: "local-md", "dev-rover-signature": "  🤖 Acme Bot  " }, pr: { "dev-rover-signature": "Ünïcode Bot" } })

    const { config } = loadConfig({ projectDir: ws.projectDir, userConfigPath: ws.userConfigPath })

    assert.equal(config.tracker["dev-rover-signature"], "🤖 Acme Bot")
    assert.equal(config.pr["dev-rover-signature"], "Ünïcode Bot")
  })

  it("rejects blank, whitespace-only and multiline signatures, naming the key", () => {
    for (const invalid of ["", "   ", "\t", "Acme\nBot", "Acme\rBot", "Acme\u2028Bot"]) {
      for (const key of ["tracker", "pr"] as const) {
        const ws = workspace()
        ws.project({ ...minimalProject, ...(key === "pr" ? { pr: { "dev-rover-signature": invalid } } : { tracker: { adapter: "local-md", "dev-rover-signature": invalid } }) })
        expectConfigError(
          () => loadConfig({ projectDir: ws.projectDir, userConfigPath: ws.userConfigPath }),
          `${key}.dev-rover-signature`,
        )
      }
    }
  })

  it("does not allow tracker or pr in repository configuration files", () => {
    assert.match(validateLayer("repo", { tracker: { "dev-rover-signature": "Acme" } }, "repo")[0]!.message, /unknown key "tracker"/)
    assert.match(validateLayer("repo", { pr: { "dev-rover-signature": "Acme" } }, "repo")[0]!.message, /unknown key "pr"/)
  })

  it("shows the effective signatures and their sources through config reporting", () => {
    const ws = workspace()
    ws.project({ ...minimalProject, tracker: { adapter: "local-md", "dev-rover-signature": "Acme Bot" } })
    const opened = openProject(ws.projectDir, { userConfigPath: ws.userConfigPath })

    const table = configTable(opened, "tracker", (_at, value) => String(value))

    assert.match(table, /tracker\.dev-rover-signature\s+Acme Bot\s+\.dev-rover\/config\.jsonc/)
    assert.match(configTable(opened, "pr", (_at, value) => String(value)), /pr\.dev-rover-signature\s+dev-rover\s+default/)
  })
})
