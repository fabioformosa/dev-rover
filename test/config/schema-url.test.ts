import assert from "node:assert/strict"
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs"
import path from "node:path"
import { describe, it } from "node:test"
import { parse } from "jsonc-parser"
import { PRESET_SCHEMA, REPO_SCHEMA, SCHEMA_BASE, pinRepoSettings } from "../../src/config/pin.ts"
import { CONFIG_SCHEMA, initDriveModes, initProject, initRepo } from "../../src/plugin/init.ts"
import { SetupDraft } from "../../src/plugin/setup-draft.ts"
import { tempDir } from "../support/temp.ts"

const ROOT = path.resolve(import.meta.dirname, "../..")
const RAW = "https://raw.githubusercontent.com/fabioformosa/dev-rover/main/schema"

function jsonc(file: string): Record<string, unknown> {
  return parse(readFileSync(file, "utf8"), [], { allowTrailingComma: true }) as Record<string, unknown>
}

describe("schema URLs", () => {
  it("derives every published schema URL from one base", () => {
    assert.equal(SCHEMA_BASE, RAW)
    assert.equal(REPO_SCHEMA, `${SCHEMA_BASE}/repo.schema.json`)
    assert.equal(CONFIG_SCHEMA, `${SCHEMA_BASE}/config.schema.json`)
    assert.equal(PRESET_SCHEMA, `${SCHEMA_BASE}/preset.schema.json`)
  })

  it("gives each schema file the raw URL as its $id, and each URL maps to that file", () => {
    for (const name of ["config", "repo", "preset"]) {
      const file = path.join(ROOT, "schema", `${name}.schema.json`)
      assert.equal(jsonc(file).$id, `${RAW}/${name}.schema.json`)
      const at = new URL(`${RAW}/${name}.schema.json`).pathname.split("/").slice(-2).join("/")
      assert.ok(existsSync(path.join(ROOT, at)), `${at} exists at the repository root`)
    }
  })

  it("gives every bundled preset the preset schema URL", () => {
    const presets = readdirSync(path.join(ROOT, "presets"), { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => path.join(ROOT, "presets", entry.name, "preset.jsonc"))
      .filter((file) => existsSync(file))

    assert.ok(presets.length > 0)
    for (const file of presets) assert.equal(jsonc(file).$schema, PRESET_SCHEMA, file)
  })

  it("writes the new $schema into a generated project configuration, repo file and pinned repo file", async () => {
    const project = tempDir("dev-rover-schema-project-")
    await initProject(project)
    assert.equal(jsonc(path.join(project, ".dev-rover", "config.jsonc")).$schema, CONFIG_SCHEMA)

    const repo = tempDir("dev-rover-schema-repo-")
    await initRepo(repo)
    assert.equal(jsonc(path.join(repo, ".dev-rover", "repo.jsonc")).$schema, REPO_SCHEMA)

    const pinFile = path.join(tempDir("dev-rover-schema-pin-"), "repo.jsonc")
    writeFileSync(pinFile, pinRepoSettings(undefined, { "vcs.main_branch": "main" }))
    assert.equal(jsonc(pinFile).$schema, REPO_SCHEMA)
  })

  it("writes the new $schema into the user configuration and the setup wizard's draft", async () => {
    const dir = tempDir("dev-rover-schema-user-")
    const user = path.join(dir, "dev-rover", "config.jsonc")
    initDriveModes(user, { eco: "p/a#low", cruise: "p/a#medium", expedition: "p/a#high" })
    assert.equal(jsonc(user).$schema, CONFIG_SCHEMA)

    const draftDir = tempDir("dev-rover-schema-draft-")
    const draftUser = path.join(draftDir, "user", "config.jsonc")
    const draft = SetupDraft.open(draftDir, draftUser, () => {})
    draft.set("run.review_gate", "all", "user")
    draft.save()
    assert.equal(jsonc(draftUser).$schema, CONFIG_SCHEMA)
  })

  it("updates this repository's own configuration files", () => {
    assert.equal(jsonc(path.join(ROOT, ".dev-rover", "config.jsonc")).$schema, CONFIG_SCHEMA)
    assert.equal(jsonc(path.join(ROOT, ".dev-rover", "repo.jsonc")).$schema, REPO_SCHEMA)
  })
})
