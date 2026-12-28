import assert from "node:assert/strict"
import { cpSync, mkdirSync, writeFileSync } from "node:fs"
import path from "node:path"
import { describe, it } from "node:test"
import { DEFAULT_REPO } from "../../src/engine/types.ts"
import { openProject } from "../../src/plugin/project.ts"
import { gitFixture } from "../support/git.ts"
import { tempDir } from "../support/temp.ts"

/** A project directory that is not a repository, with other people's clones under repos/. */
function hub(roots: string[] = ["repos"], extra: Record<string, unknown> = {}) {
  const dir = tempDir("dev-rover-hub-")
  const billing = gitFixture("billing-service")
  const onboarding = gitFixture("s-onboarding-service")
  mkdirSync(path.join(dir, "repos"), { recursive: true })
  const clone = (source: string, folder: string, parent = path.join(dir, "repos")) => {
    const target = path.join(parent, folder)
    cpSync(source, target, { recursive: true })
    return target
  }
  clone(billing.project, "billing-service")
  clone(onboarding.project, "s-onboarding-service")
  mkdirSync(path.join(dir, ".dev-rover"))
  writeFileSync(path.join(dir, ".dev-rover", "config.jsonc"), JSON.stringify({
    tracker: { adapter: "local-md" },
    repos: { discovery: { roots, ...extra } },
  }))
  const project = openProject(dir, { userConfigPath: path.join(dir, "no-user-config.jsonc") })
  const reopen = () => openProject(dir, { userConfigPath: path.join(dir, "no-user-config.jsonc") })
  return { dir, billing, onboarding, clone, project, reopen }
}

describe("project — resolving a repository name", () => {
  it("keeps the project directory for a run without a route", () => {
    const { dir, project } = hub()

    assert.equal(project.repoDir(DEFAULT_REPO), dir)
  })

  it("resolves the names discovery found, by slug and by folder", () => {
    const h = hub()
    const onboarding = path.join(h.dir, "repos", "s-onboarding-service")

    assert.equal(h.project.repoDir("s-onboarding-service"), onboarding)
    assert.equal(h.project.repoDir("s-onboarding-service".toUpperCase()), onboarding)
    assert.deepEqual(h.project.repos.map((repo) => repo.name).sort((a, b) => a.localeCompare(b)), ["billing-service", "s-onboarding-service"])
  })

  it("finds a clone only under the configured roots", () => {
    const h = hub(["repos"])
    const outside = gitFixture("reporting")
    const elsewhere = path.join(h.dir, "elsewhere")
    mkdirSync(elsewhere, { recursive: true })
    cpSync(outside.project, path.join(elsewhere, "reporting"), { recursive: true })

    assert.equal(h.project.repoDir("billing-service"), path.join(h.dir, "repos", "billing-service"))
    assert.throws(() => h.project.repoDir("reporting"), /not found under repos\.discovery\.roots/)
  })

  it("names the closest repositories when the name matches nothing", () => {
    const { project } = hub()

    assert.throws(() => project.repoDir("onboarding-services"), /Closest: .*s-onboarding-service/)
  })

  it("refuses to pick between two clones with the same name", () => {
    const h = hub()
    h.clone(h.billing.project, "billing-service-again")

    assert.throws(() => h.reopen().repoDir("billing-service"), /ambiguous/)
  })

  it("excludes a path from discovery", () => {
    const h = hub(["repos"], { exclude: ["repos/s-onboarding-*"] })

    assert.throws(() => h.project.repoDir("s-onboarding-service"), /not found under repos\.discovery\.roots/)
  })

  it("answers to a configured alias, for the prose that cannot match a name", () => {
    const h = hub(["repos"], { aliases: { "the portal": "s-onboarding-service" } })

    assert.equal(h.project.repoDir("the portal"), path.join(h.dir, "repos", "s-onboarding-service"))
  })
})

describe("project — tracker states", () => {
  function projectWith(tracker: Record<string, unknown>) {
    const dir = tempDir("dev-rover-states-")
    mkdirSync(path.join(dir, ".dev-rover"))
    writeFileSync(path.join(dir, ".dev-rover", "config.jsonc"), JSON.stringify({ tracker }))
    return openProject(dir, { userConfigPath: path.join(dir, "no-user-config.jsonc") })
  }

  it("keeps the logical name for GitHub Issues, so a run can move an issue between labels", () => {
    const project = projectWith({ adapter: "github-issues", options: { owner: "acme", repo: "app" } })

    assert.deepEqual(project.config.tracker.states, {
      draft: "draft", ready: "ready", in_progress: "in_progress", in_review: "in_review", done: "done", blocked: "blocked",
    })
  })

  it("leaves a tracker with its own workflow unmapped, so a state it does not name is not touched", () => {
    const project = projectWith({ adapter: "jira", options: { cloudId: "acme.atlassian.net", project: "ABC" }, states: { ready: "Ready for Development" } })

    assert.deepEqual(project.config.tracker.states, { ready: "Ready for Development" })
  })
})
