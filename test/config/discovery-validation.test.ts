import assert from "node:assert/strict"
import { mkdirSync, writeFileSync } from "node:fs"
import path from "node:path"
import { describe, it } from "node:test"
import { ConfigError, loadConfig } from "../../src/config/index.ts"
import { makeDirLink } from "../ui/project-fixtures.ts"
import { tempDir } from "../support/temp.ts"

function workspace() {
  const root = tempDir("dev-rover-discovery-validation-")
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
    project: (discovery: Record<string, unknown>) => write(path.join(projectDir, ".dev-rover", "config.jsonc"), {
      tracker: { adapter: "local-md" },
      repos: { discovery },
    }),
  }
}

function expectIssue(fn: () => unknown, pathName: string, fragment: string) {
  assert.throws(fn, (error: unknown) => {
    assert.ok(error instanceof ConfigError, `expected ConfigError, got ${String(error)}`)
    assert.ok(error.issues.some((issue) => issue.path === pathName && issue.message.includes(fragment)), JSON.stringify(error.issues))
    return true
  })
}

describe("discovery configuration validation", () => {
  it("rejects absolute, traversal and symlink-escaping roots with the property path", () => {
    for (const root of ["../outside", "/etc", "C:\\Windows", "repos/../../outside", "..\\outside"]) {
      const ws = workspace()
      ws.project({ roots: [root] })
      expectIssue(() => loadConfig({ projectDir: ws.projectDir, userConfigPath: ws.userConfigPath }), "repos.discovery.roots", JSON.stringify(root))
    }
    const ws = workspace()
    const outside = path.join(ws.root, "outside")
    const inside = path.join(ws.projectDir, "repos")
    mkdirSync(outside, { recursive: true })
    mkdirSync(inside, { recursive: true })
    makeDirLink(outside, path.join(inside, "escape"))
    ws.project({ roots: ["repos/escape"] })
    expectIssue(() => loadConfig({ projectDir: ws.projectDir, userConfigPath: ws.userConfigPath }), "repos.discovery.roots", "symbolic link")
  })

  it("rejects traversing exclude globs, path-like skip names and traversal alias targets", () => {
    const glob = workspace()
    glob.project({ exclude: ["../outside/**"] })
    expectIssue(() => loadConfig({ projectDir: glob.projectDir, userConfigPath: glob.userConfigPath }), "repos.discovery.exclude", "..")

    const absoluteGlob = workspace()
    absoluteGlob.project({ exclude: ["/repos/**"] })
    expectIssue(() => loadConfig({ projectDir: absoluteGlob.projectDir, userConfigPath: absoluteGlob.userConfigPath }), "repos.discovery.exclude", "absolute")

    const skip = workspace()
    skip.project({ skip: ["../secrets"] })
    expectIssue(() => loadConfig({ projectDir: skip.projectDir, userConfigPath: skip.userConfigPath }), "repos.discovery.skip", "one directory name")

    const alias = workspace()
    alias.project({ aliases: { portal: "../outside" } })
    expectIssue(() => loadConfig({ projectDir: alias.projectDir, userConfigPath: alias.userConfigPath }), "repos.discovery.aliases.portal", "plain repository name")
  })

  it("accepts safe relative roots, aliases and globs", () => {
    const ws = workspace()
    mkdirSync(path.join(ws.projectDir, "repos"), { recursive: true })
    ws.project({
      roots: [".", "repos"],
      skip: ["node_modules"],
      exclude: ["repos/legacy-*"],
      aliases: { "the portal": "web-portal-ui" },
    })
    const loaded = loadConfig({ projectDir: ws.projectDir, userConfigPath: ws.userConfigPath })
    assert.deepEqual(loaded.config.repos?.discovery?.roots, [".", "repos"])
  })
})
