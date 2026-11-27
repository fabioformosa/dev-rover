import assert from "node:assert/strict"
import { describe, it } from "node:test"
import { parse } from "jsonc-parser"
import { legacyIssues, migrateText, takeRepositoryKeys } from "../../src/config/migrate.ts"

describe("migrations", () => {
  it("renames policy to run in place, keeping comments and layout", () => {
    const text = `{\n  // the team's rules\n  "policy": {\n    "max_dev_turns": 2 // two is enough\n  }\n}\n`

    const { text: migrated, changes } = migrateText(text, "config")

    assert.equal(migrated, `{\n  // the team's rules\n  "run": {\n    "max_dev_turns": 2 // two is enough\n  }\n}\n`)
    assert.deepEqual(changes, ["`policy` is now `run`"])
  })

  it("merges policy into an existing run, where run wins", () => {
    const { text } = migrateText(`{ "policy": { "max_dev_turns": 2, "ci": { "max_fix_turns": 1, "run_on": ["main"] } }, "run": { "max_dev_turns": 4, "ci": { "max_fix_turns": 2 } } }`, "config")

    assert.deepEqual(parse(text), { run: { max_dev_turns: 4, ci: { max_fix_turns: 2, run_on: ["main"] } } })
  })

  it("renames the limits on policy keys, dropping one the run key already has", () => {
    const { text } = migrateText(`{ "limits": { "policy.legs": ["halt"], "policy.max_dev_turns": { "max": 3 }, "run.max_dev_turns": { "max": 2 }, "release.params.kind": ["snapshot"] } }`, "config")

    assert.deepEqual(parse(text), { limits: { "run.legs": ["halt"], "run.max_dev_turns": { max: 2 }, "release.params.kind": ["snapshot"] } })
  })

  it("turns local-push into local-merge, in the project and in a repository", () => {
    for (const kind of ["config", "repo"] as const) {
      const { text, changes } = migrateText(`{ "vcs": { "merge": { "mode": "local-push" } } }`, kind)
      assert.deepEqual(parse(text), { vcs: { merge: { mode: "local-merge" } } })
      assert.equal(changes.length, 1)
    }
  })

  it("removes repos.catalog and repos.resolve, keeping discovery", () => {
    const { text } = migrateText(`{ "repos": { "catalog": { "a": { "path": "a" } }, "resolve": [], "discovery": { "roots": ["."] } } }`, "config")

    assert.deepEqual(parse(text), { repos: { discovery: { roots: ["."] } } })
  })

  it("changes nothing on a current file, and nothing the second time", () => {
    const current = `{\n  "run": { "max_dev_turns": 2 }\n}\n`
    assert.deepEqual(migrateText(current, "config"), { text: current, changes: [] })

    const once = migrateText(`{ "policy": { "legs": "halt" }, "limits": { "policy.legs": ["halt"] } }`, "config").text
    assert.deepEqual(migrateText(once, "config"), { text: once, changes: [] })
  })

  it("leaves an unparsable file alone", () => {
    assert.deepEqual(migrateText(`{ "policy": `, "config"), { text: `{ "policy": `, changes: [] })
  })

  it("names the migration of each old key the loader refuses", () => {
    const issues = legacyIssues({ policy: {}, limits: { "policy.legs": ["halt"] }, vcs: { merge: { mode: "local-push" } } }, "config", ".dev-rover/config.jsonc")

    assert.deepEqual(issues.map((issue) => issue.path), ["policy", "limits.policy.legs"])
    assert.match(issues[0]!.message, /`policy` is now `run`: run \/dev-rover setup to migrate/)
  })

  it("turns the CI job or workflow into a list of pipelines, in the project and in a repository", () => {
    for (const kind of ["config", "repo"] as const) {
      const { text, changes } = migrateText(`{ "ci": { "options": { "job": "Team/app", "poll": 60 } } }`, kind)
      assert.deepEqual(parse(text), { ci: { options: { poll: 60, pipelines: ["Team/app"] } } })
      assert.deepEqual(changes, ["`ci.options.job` and `ci.options.workflow` are now `ci.options.pipelines`, a list"])
    }
    assert.deepEqual(parse(migrateText(`{ "ci": { "options": { "workflow": "ci.yml" } } }`, "config").text), { ci: { options: { pipelines: ["ci.yml"] } } })
    assert.deepEqual(legacyIssues({ ci: { options: { job: "x" } } }, "repo", "repo.jsonc").map((issue) => issue.path), ["ci.options.job"])
  })

  it("takes the repository settings out of a project file, leaving the rest and its comments", () => {
    const { text, taken } = takeRepositoryKeys(`// ours\n{\n  "checks": [{ "id": "test", "run": "npm test" }],\n  "vcs": { "main_branch": "master", "branch": "dev/{id}" }\n}\n`)

    assert.deepEqual(taken, { checks: [{ id: "test", run: "npm test" }], "vcs.main_branch": "master" })
    assert.match(text, /\/\/ ours/)
    assert.deepEqual(parse(text), { vcs: { branch: "dev/{id}" } })
  })

  it("refuses checks and vcs.main_branch outside the repository files", () => {
    const issues = legacyIssues({ checks: [], vcs: { main_branch: "main" } }, "config", ".dev-rover/config.jsonc")

    assert.deepEqual(issues.map((issue) => issue.path), ["checks", "vcs.main_branch"])
    assert.deepEqual(legacyIssues({ checks: [], vcs: { main_branch: "main" } }, "repo", ".dev-rover/repo.jsonc"), [])
  })
})