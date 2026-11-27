import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { describe, it } from "node:test"
import { loadConfig } from "../../src/config/index.ts"
import { templateProblems } from "../../src/template/index.ts"

/** A project whose plan and explore templates come from `plan` and from files under .dev-rover/. */
function project(plan: Record<string, string>, explore: Record<string, string> = {}, files: Record<string, string> = {}) {
  const dir = mkdtempSync(path.join(tmpdir(), "dev-rover-template-problems-"))
  mkdirSync(path.join(dir, ".dev-rover"), { recursive: true })
  writeFileSync(path.join(dir, ".dev-rover", "config.jsonc"), JSON.stringify({
    tracker: { adapter: "local-md" },
    plan: { templates: plan },
    explore: { templates: explore },
  }))
  for (const [name, text] of Object.entries(files)) {
    const file = path.join(dir, ".dev-rover", name)
    mkdirSync(path.dirname(file), { recursive: true })
    writeFileSync(file, text)
  }
  const { config, sources } = loadConfig({ projectDir: dir, repoDir: dir, userConfigPath: path.join(dir, "no-user-config.jsonc") })
  return { dir, problems: templateProblems(config, sources, dir) }
}

describe("template references that do not resolve", () => {
  it("names the plan template key and the file that sets an unknown built-in", () => {
    const { problems } = project({ "*": "builtin:does-not-exist" })

    assert.deepEqual(problems, [{
      file: ".dev-rover/config.jsonc",
      key: "plan.templates.*",
      value: "builtin:does-not-exist",
      reason: 'no built-in template "does-not-exist"',
    }])
  })

  it("names the explore template key and the missing file", () => {
    const { dir, problems } = project(
      { "*": "builtin:work-item" },
      { container: "builtin:initiative", item: "templates/missing.md" },
    )

    assert.equal(problems.length, 1)
    assert.equal(problems[0]!.key, "explore.templates.item")
    assert.equal(problems[0]!.value, "templates/missing.md")
    assert.match(problems[0]!.reason, /^file not found: /)
    assert.ok(problems[0]!.reason.includes(path.join(dir, ".dev-rover", "templates", "missing.md")))
  })

  it("collects every unresolved reference instead of stopping at the first", () => {
    const { problems } = project(
      { "*": "builtin:work-item", bug: "builtin:no-bug" },
      { container: "builtin:no-container", item: "builtin:draft" },
    )

    assert.deepEqual(problems.map((problem) => problem.key), ["plan.templates.bug", "explore.templates.container"])
  })

  it("reports a project template without the required acceptance criteria section", () => {
    const { problems } = project({ "*": "templates/story.md" }, {}, {
      "templates/story.md": "## Goal\n\n## Notes\n",
    })

    assert.equal(problems.length, 1)
    assert.equal(problems[0]!.key, "plan.templates.*")
    assert.match(problems[0]!.reason, /acceptance-criteria/)
  })

  it("accepts a built-in and a project template that resolve", () => {
    const { problems } = project(
      { "*": "builtin:work-item", bug: "templates/bug.md" },
      { container: "builtin:initiative", item: "builtin:draft" },
      { "templates/bug.md": "## Summary\n\n## Acceptance criteria\n<!-- dev-rover: acceptance-criteria -->\n- one\n" },
    )

    assert.deepEqual(problems, [])
  })
})
