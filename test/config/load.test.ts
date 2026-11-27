import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { describe, it } from "node:test"
import { ConfigError, loadConfig } from "../../src/config/index.ts"
import { rejectedValue, validateLayer } from "../../src/config/validate.ts"

function workspace() {
  const root = mkdtempSync(path.join(tmpdir(), "dev-rover-config-"))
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
    repo: (dir: string, content: unknown) => write(path.join(dir, ".dev-rover", "repo.jsonc"), content),
    file: write,
  }
}

const minimalProject = { tracker: { adapter: "local-md" } }

function expectConfigError(fn: () => unknown, ...fragments: string[]) {
  assert.throws(fn, (error: unknown) => {
    assert.ok(error instanceof ConfigError, `expected ConfigError, got ${String(error)}`)
    for (const fragment of fragments) assert.match(error.message, new RegExp(escape(fragment)))
    return true
  })
}
const escape = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")

describe("loadConfig — layers", () => {
  it("fills everything the project does not set from the defaults", () => {
    const ws = workspace()
    ws.project(minimalProject)

    const { config, sources } = loadConfig({ projectDir: ws.projectDir, userConfigPath: ws.userConfigPath })

    assert.equal(config.policy.review_gate, "must-fix")
    assert.equal(config.policy.max_dev_turns, 3)
    assert.equal(config.policy.human_review_point, "before-merge")
    assert.deepEqual(config.policy.reviewers, ["code", "security", "test"])
    assert.equal(config.ci.adapter, "none")
    assert.deepEqual(config.policy.ci.run_on, ["branch", "main"])
    assert.equal(config.vcs.push_branch, true)
    assert.equal(config.vcs.merge.mode, "local-merge")
    assert.equal(sources["policy.review_gate"], "default")
    assert.equal(sources["tracker.adapter"], ".dev-rover/config.jsonc")
  })

  it("lets the project override the user layer", () => {
    const ws = workspace()
    ws.user({ drive_mode: { default: "cruise", eco: "fake/fast#low", cruise: "fake/strong#medium" } })
    ws.project({ ...minimalProject, drive_mode: { default: "manual" } })

    const { config, sources } = loadConfig({ projectDir: ws.projectDir, userConfigPath: ws.userConfigPath })

    assert.equal(config.drive_mode.default, "manual")
    assert.equal(config.drive_mode.eco, "fake/fast#low")
    assert.equal(sources["drive_mode.default"], ".dev-rover/config.jsonc")
  })

  it("lets the local file override the project", () => {
    const ws = workspace()
    ws.project({ ...minimalProject, policy: { review_gate: "all" } })
    ws.local({ policy: { review_gate: "none" } })

    const { config, sources } = loadConfig({ projectDir: ws.projectDir, userConfigPath: ws.userConfigPath })

    assert.equal(config.policy.review_gate, "none")
    assert.equal(sources["policy.review_gate"], ".dev-rover/config.local.jsonc")
  })

  it("lets command flags override every file", () => {
    const ws = workspace()
    ws.project({ ...minimalProject, policy: { max_dev_turns: 2 } })

    const { config, sources } = loadConfig({
      projectDir: ws.projectDir,
      userConfigPath: ws.userConfigPath,
      overrides: [{ path: "policy.max_dev_turns", value: 5, source: "flag --max-dev-turns" }],
    })

    assert.equal(config.policy.max_dev_turns, 5)
    assert.equal(sources["policy.max_dev_turns"], "flag --max-dev-turns")
  })

  it("merges objects key by key across layers", () => {
    const ws = workspace()
    ws.user({ policy: { review_gate: "all" } })
    ws.project({ ...minimalProject, policy: { max_dev_turns: 4 } })

    const { config } = loadConfig({ projectDir: ws.projectDir, userConfigPath: ws.userConfigPath })

    assert.equal(config.policy.review_gate, "all")
    assert.equal(config.policy.max_dev_turns, 4)
  })

  it("replaces arrays instead of concatenating them", () => {
    const ws = workspace()
    ws.project({ ...minimalProject, policy: { reviewers: ["code", "security", "test"] } })
    ws.local({ policy: { reviewers: ["security"] } })

    const { config } = loadConfig({ projectDir: ws.projectDir, userConfigPath: ws.userConfigPath })

    assert.deepEqual(config.policy.reviewers, ["security"])
  })

  it("removes an inherited value when a higher layer sets it to null", () => {
    const ws = workspace()
    ws.project({ tracker: { adapter: "local-md", states: { blocked: "Blocked", done: "Done" } } })
    ws.local({ tracker: { states: { blocked: null } } })

    const { config, sources } = loadConfig({ projectDir: ws.projectDir, userConfigPath: ws.userConfigPath })

    assert.equal(config.tracker.states.blocked, undefined)
    assert.equal(config.tracker.states.done, "Done")
    assert.equal(sources["tracker.states.blocked"], undefined)
  })

  it("drops inherited adapter settings when a higher layer switches adapter", () => {
    const ws = workspace()
    ws.project({ tracker: { adapter: "jira", options: { site: "acme.atlassian.net", project: "ABC" }, states: { done: "Done" } } })
    ws.local({ tracker: { adapter: "local-md", options: { dir: "tasks" } } })

    const { config } = loadConfig({ projectDir: ws.projectDir, userConfigPath: ws.userConfigPath })

    assert.equal(config.tracker.adapter, "local-md")
    assert.deepEqual(config.tracker.options, { dir: "tasks" })
    assert.deepEqual(config.tracker.states, {})
  })

  it("keeps adapter options when a higher layer only refines them", () => {
    const ws = workspace()
    ws.project({ tracker: { adapter: "jira", options: { site: "acme.atlassian.net", project: "ABC" } } })
    ws.local({ tracker: { options: { project: "XYZ" } } })

    const { config } = loadConfig({ projectDir: ws.projectDir, userConfigPath: ws.userConfigPath })

    assert.deepEqual(config.tracker.options, { site: "acme.atlassian.net", project: "XYZ" })
  })

  it("works without a user config file", () => {
    const ws = workspace()
    ws.project(minimalProject)

    const { config } = loadConfig({ projectDir: ws.projectDir, userConfigPath: path.join(ws.root, "missing.jsonc") })

    assert.equal(config.tracker.adapter, "local-md")
  })
})

describe("loadConfig — file format", () => {
  it("accepts comments and trailing commas", () => {
    const ws = workspace()
    ws.project(`{
      // the team's tracker
      "tracker": { "adapter": "local-md", },
      /* block comment */
      "policy": { "max_dev_turns": 2, },
    }`)

    const { config } = loadConfig({ projectDir: ws.projectDir, userConfigPath: ws.userConfigPath })

    assert.equal(config.policy.max_dev_turns, 2)
  })

  it("substitutes {env:VAR} from the environment", () => {
    const ws = workspace()
    ws.project({ tracker: { adapter: "jira", options: { token: "{env:JIRA_TOKEN}", site: "{env:JIRA_SITE}.atlassian.net" } } })

    const { config } = loadConfig({
      projectDir: ws.projectDir,
      userConfigPath: ws.userConfigPath,
      env: { JIRA_TOKEN: "secret", JIRA_SITE: "acme" },
    })

    assert.equal(config.tracker.options.token, "secret")
    assert.equal(config.tracker.options.site, "acme.atlassian.net")
  })

  it("warns when an {env:VAR} is not set and substitutes an empty string", () => {
    const ws = workspace()
    ws.project({ tracker: { adapter: "jira", options: { token: "{env:JIRA_TOKEN}" } } })

    const { config, warnings } = loadConfig({ projectDir: ws.projectDir, userConfigPath: ws.userConfigPath, env: {} })

    assert.equal(config.tracker.options.token, "")
    assert.ok(warnings.some((w) => w.includes("JIRA_TOKEN") && w.includes(".dev-rover/config.jsonc")))
  })

  it("substitutes {file:path} relative to the config file", () => {
    const ws = workspace()
    ws.file(path.join(ws.projectDir, ".dev-rover", "jira-token.txt"), "from-file\n")
    ws.project({ tracker: { adapter: "jira", options: { token: "{file:jira-token.txt}" } } })

    const { config } = loadConfig({ projectDir: ws.projectDir, userConfigPath: ws.userConfigPath })

    assert.equal(config.tracker.options.token, "from-file")
  })

  it("reports a syntax error with the file name", () => {
    const ws = workspace()
    ws.project(`{ "tracker": { "adapter": "local-md" `)

    expectConfigError(
      () => loadConfig({ projectDir: ws.projectDir, userConfigPath: ws.userConfigPath }),
      ".dev-rover/config.jsonc",
    )
  })
})

describe("loadConfig — validation", () => {
  it("rejects an invalid value, naming the file and the key", () => {
    const ws = workspace()
    ws.project({ ...minimalProject, policy: { review_gate: "maybe" } })

    expectConfigError(
      () => loadConfig({ projectDir: ws.projectDir, userConfigPath: ws.userConfigPath }),
      ".dev-rover/config.jsonc",
      "policy.review_gate",
    )
  })

  it("rejects unknown keys", () => {
    const ws = workspace()
    ws.project({ ...minimalProject, policy: { max_turns: 3 } })

    expectConfigError(
      () => loadConfig({ projectDir: ws.projectDir, userConfigPath: ws.userConfigPath }),
      "policy",
      "max_turns",
    )
  })

  it("tells the user to run setup when no project config exists", () => {
    const ws = workspace()

    expectConfigError(
      () => loadConfig({ projectDir: ws.projectDir, userConfigPath: ws.userConfigPath }),
      "/dev-rover setup",
    )
  })

  it("requires a tracker adapter", () => {
    const ws = workspace()
    ws.project({ policy: { max_dev_turns: 2 } })

    expectConfigError(
      () => loadConfig({ projectDir: ws.projectDir, userConfigPath: ws.userConfigPath }),
      "tracker.adapter",
      "/dev-rover setup",
    )
  })

  it("runs in eco by default, and loads without the models: a run asks for them", () => {
    const ws = workspace()
    ws.project(minimalProject)

    const { config } = loadConfig({ projectDir: ws.projectDir, userConfigPath: ws.userConfigPath })

    assert.deepEqual(config.drive_mode, { default: "eco" })
  })

  it("rejects the old policy.drive and drive_modes keys", () => {
    const ws = workspace()
    ws.project({ ...minimalProject, policy: { drive: "eco" }, drive_modes: {} })

    expectConfigError(
      () => loadConfig({ projectDir: ws.projectDir, userConfigPath: ws.userConfigPath }),
      `unknown key "drive"`,
      `unknown key "drive_modes"`,
    )
  })

  it("rejects a layer model without provider, or one that inherits", () => {
    for (const model of ["gpt-without-provider", "inherit"]) {
      const ws = workspace()
      ws.user({ drive_mode: { eco: model } })
      ws.project(minimalProject)

      expectConfigError(
        () => loadConfig({ projectDir: ws.projectDir, userConfigPath: ws.userConfigPath }),
        "drive_mode.eco",
        `"provider/model#effort"`,
      )
    }
  })

  it("lets the team limit the drive modes, flags included", () => {
    const ws = workspace()
    ws.project({ ...minimalProject, limits: { "drive_mode.default": ["manual", "eco", "cruise"] } })

    expectConfigError(
      () => loadConfig({
        projectDir: ws.projectDir, userConfigPath: ws.userConfigPath,
        overrides: [{ path: "drive_mode.default", value: "expedition", source: "flag --drive-mode" }],
      }),
      "drive_mode.default",
      "flag --drive-mode",
    )
  })

  it("explains the expected duration format", () => {
    const ws = workspace()
    ws.project({ ...minimalProject, policy: { ci: { queue_timeout: "ten minutes" } } })

    expectConfigError(
      () => loadConfig({ projectDir: ws.projectDir, userConfigPath: ws.userConfigPath }),
      "policy.ci.queue_timeout",
      `"10m"`,
    )
  })

  it("cites the value a pattern rejected", () => {
    const ws = workspace()
    ws.project({ ...minimalProject, policy: { ci: { queue_timeout: "60 m" } } })

    expectConfigError(
      () => loadConfig({ projectDir: ws.projectDir, userConfigPath: ws.userConfigPath }),
      `policy.ci.queue_timeout: "60 m" is not a duration — expected a duration such as "90s", "10m" or "1h"`,
    )
  })

  it("still accepts the durations the grammar allows", () => {
    const ws = workspace()
    ws.project({ ...minimalProject, policy: { ci: { queue_timeout: "60m", run_timeout: "1h" } } })

    const { config } = loadConfig({ projectDir: ws.projectDir, userConfigPath: ws.userConfigPath })

    assert.equal(config.policy.ci.queue_timeout, "60m")
    assert.equal(config.policy.ci.run_timeout, "1h")
  })
})

describe("validateLayer — rejected values", () => {
  it("quotes a short value, redacts credentials and truncates long ones", () => {
    assert.equal(rejectedValue("policy.ci.queue_timeout", "60 m"), '"60 m"')
    assert.equal(rejectedValue("tracker.options.token", "s3cret"), "[redacted]")
    assert.equal(rejectedValue("release.params.api-key", "s3cret"), "[redacted]")
    assert.equal(rejectedValue("policy.ci.queue_timeout", "x".repeat(81)), `"${"x".repeat(80)}…"`)
  })

  it("cites a value rejected inside an array", () => {
    const issues = validateLayer("config", {
      tracker: { adapter: "local-md" },
      checks: [{ id: "Integration Tests", run: "npm test" }],
    }, "config.jsonc")

    const issue = issues.find(({ path }) => path === "checks.0.id")
    assert.ok(issue, `expected an issue at checks.0.id, got ${JSON.stringify(issues)}`)
    assert.match(issue.message, /^"Integration Tests" has an invalid format \(expected \^\[a-z0-9\]\[a-z0-9-\]\*\$\)$/)
  })
})

describe("loadConfig — team limits", () => {
  it("rejects a flag outside the values the team allows", () => {
    const ws = workspace()
    ws.project({ ...minimalProject, limits: { "policy.human_review_point": ["before-merge", "before-push"] } })

    expectConfigError(
      () => loadConfig({
        projectDir: ws.projectDir,
        userConfigPath: ws.userConfigPath,
        overrides: [{ path: "policy.human_review_point", value: "never", source: "flag --human-review-point" }],
      }),
      "policy.human_review_point",
      "never",
      "flag --human-review-point",
      "before-merge, before-push",
    )
  })

  it("rejects a local value above a numeric maximum", () => {
    const ws = workspace()
    ws.project({ ...minimalProject, limits: { "policy.max_dev_turns": { max: 3 } } })
    ws.local({ policy: { max_dev_turns: 5 } })

    expectConfigError(
      () => loadConfig({ projectDir: ws.projectDir, userConfigPath: ws.userConfigPath }),
      "policy.max_dev_turns",
      ".dev-rover/config.local.jsonc",
      "at most 3",
    )
  })

  it("accepts values inside the limits", () => {
    const ws = workspace()
    ws.project({ ...minimalProject, limits: { "policy.human_review_point": ["before-merge", "before-push"] } })
    ws.local({ policy: { human_review_point: "before-push" } })

    const { config } = loadConfig({ projectDir: ws.projectDir, userConfigPath: ws.userConfigPath })

    assert.equal(config.policy.human_review_point, "before-push")
  })

  it("accepts limits only from the project file", () => {
    const ws = workspace()
    ws.project(minimalProject)
    ws.local({ limits: { "policy.max_dev_turns": { max: 9 } } })

    expectConfigError(
      () => loadConfig({ projectDir: ws.projectDir, userConfigPath: ws.userConfigPath }),
      "limits",
      ".dev-rover/config.local.jsonc",
    )
  })
})

describe("loadConfig — plan", () => {
  it("defaults to the built-in templates and the ready state", () => {
    const ws = workspace()
    ws.project(minimalProject)

    const { config } = loadConfig({ projectDir: ws.projectDir, userConfigPath: ws.userConfigPath })

    assert.deepEqual(config.plan.templates, { "*": "builtin:work-item", bug: "builtin:bug" })
    assert.deepEqual(config.plan.entry_states, ["draft", "ready", "in_progress", "blocked"])
    assert.equal(config.plan.target_state, "ready")
    assert.deepEqual(config.explore, { templates: { container: "builtin:initiative", item: "builtin:draft" }, target_state: "draft" })
    assert.deepEqual(config.tracker.hierarchy, { container_types: ["epic"] })
  })

  it("rejects an explore target state that plan would not accept", () => {
    const ws = workspace()
    ws.project({ ...minimalProject, plan: { entry_states: ["ready"] } })

    expectConfigError(
      () => loadConfig({ projectDir: ws.projectDir, userConfigPath: ws.userConfigPath }),
      "explore.target_state",
      "plan.entry_states",
    )
  })

  it("maps the draft state like any other", () => {
    const ws = workspace()
    ws.project({ tracker: { adapter: "local-md", states: { draft: "Backlog" }, hierarchy: { container_types: ["Epic", "Initiative"] } } })

    const { config } = loadConfig({ projectDir: ws.projectDir, userConfigPath: ws.userConfigPath })

    assert.equal(config.tracker.states.draft, "Backlog")
    assert.deepEqual(config.tracker.hierarchy.container_types, ["Epic", "Initiative"])
  })

  it("lets the team replace one template and keep the others", () => {
    const ws = workspace()
    ws.project({ ...minimalProject, plan: { templates: { "*": "templates/story.md" } } })

    const { config, sources } = loadConfig({ projectDir: ws.projectDir, userConfigPath: ws.userConfigPath })

    assert.deepEqual(config.plan.templates, { "*": "templates/story.md", bug: "builtin:bug" })
    assert.equal(sources["plan.templates.*"], ".dev-rover/config.jsonc")
  })

  it("rejects a target state that run would not accept", () => {
    const ws = workspace()
    ws.project({ ...minimalProject, plan: { target_state: "in_review" } })

    expectConfigError(
      () => loadConfig({ projectDir: ws.projectDir, userConfigPath: ws.userConfigPath }),
      "plan.target_state",
      "tracker.entry_states",
    )
  })

  it("accepts a target state the team added to the entry states", () => {
    const ws = workspace()
    ws.project({ tracker: { adapter: "local-md", entry_states: ["in_review"] }, plan: { target_state: "in_review" } })

    const { config } = loadConfig({ projectDir: ws.projectDir, userConfigPath: ws.userConfigPath })

    assert.equal(config.plan.target_state, "in_review")
  })

  it("requires a default template", () => {
    const ws = workspace()
    ws.project({ ...minimalProject, plan: { templates: { "*": null } } })

    expectConfigError(
      () => loadConfig({ projectDir: ws.projectDir, userConfigPath: ws.userConfigPath }),
      "plan.templates",
      `"*"`,
    )
  })
})

describe("loadConfig — repository layer", () => {
  it("accepts the new merge mode and normalizes the deprecated name", () => {
    const ws = workspace()
    ws.project({ ...minimalProject, vcs: { merge: { mode: "local-push" } } })
    const result = loadConfig({ projectDir: ws.projectDir, userConfigPath: ws.userConfigPath })
    assert.equal(result.config.vcs.merge.mode, "local-merge")
    assert.ok(result.warnings.some((warning) => warning.includes("local-push") && warning.includes("local-merge")))
  })

  it("accepts local-merge with existing local-push project limits", () => {
    const ws = workspace()
    ws.project({ ...minimalProject, vcs: { merge: { mode: "local-merge" } }, limits: { "vcs.merge.mode": ["local-push"] } })
    const { config } = loadConfig({ projectDir: ws.projectDir, userConfigPath: ws.userConfigPath })
    assert.equal(config.vcs.merge.mode, "local-merge")
  })

  it("does not let local-merge loosen a pull-request requirement", () => {
    const ws = workspace()
    const repoDir = path.join(ws.root, "repos", "billing")
    ws.project({ ...minimalProject, vcs: { merge: { mode: "pull-request" } } })
    ws.repo(repoDir, { vcs: { merge: { mode: "local-merge" } } })
    expectConfigError(() => loadConfig({ projectDir: ws.projectDir, repoDir, userConfigPath: ws.userConfigPath }), "vcs.merge.mode", "pull-request")
  })

  it("takes checks and the main branch from the repository file", () => {
    const ws = workspace()
    const repoDir = path.join(ws.root, "repos", "billing")
    ws.project(minimalProject)
    ws.repo(repoDir, { vcs: { main_branch: "master" }, checks: [{ id: "test", run: "./gradlew test" }] })

    const { config, sources } = loadConfig({ projectDir: ws.projectDir, repoDir, userConfigPath: ws.userConfigPath })

    assert.equal(config.vcs.main_branch, "master")
    assert.deepEqual(config.checks, [{ id: "test", run: "./gradlew test" }])
    assert.equal(sources["vcs.main_branch"], path.join(repoDir, ".dev-rover", "repo.jsonc"))
  })

  it("refines the CI adapter options without changing the adapter", () => {
    const ws = workspace()
    const repoDir = path.join(ws.root, "repos", "billing")
    ws.project({ ...minimalProject, ci: { adapter: "jenkins", options: { url: "https://jenkins.acme.com" } } })
    ws.repo(repoDir, { ci: { options: { job: "Team/billing" } } })

    const { config } = loadConfig({ projectDir: ws.projectDir, repoDir, userConfigPath: ws.userConfigPath })

    assert.equal(config.ci.adapter, "jenkins")
    assert.deepEqual(config.ci.options, { url: "https://jenkins.acme.com", job: "Team/billing" })
  })

  it("rejects policy keys in the repository file", () => {
    const ws = workspace()
    const repoDir = path.join(ws.root, "repos", "billing")
    ws.project(minimalProject)
    ws.repo(repoDir, { policy: { human_review_point: "never" } })

    expectConfigError(
      () => loadConfig({ projectDir: ws.projectDir, repoDir, userConfigPath: ws.userConfigPath }),
      "repo.jsonc",
      "policy",
    )
  })

  it("lets a repository require pull requests", () => {
    const ws = workspace()
    const repoDir = path.join(ws.root, "repos", "billing")
    ws.project(minimalProject)
    ws.repo(repoDir, { vcs: { merge: { mode: "pull-request" } } })

    const { config } = loadConfig({ projectDir: ws.projectDir, repoDir, userConfigPath: ws.userConfigPath })

    assert.equal(config.vcs.merge.mode, "pull-request")
  })

  it("does not let a repository loosen the project's merge mode", () => {
    const ws = workspace()
    const repoDir = path.join(ws.root, "repos", "billing")
    ws.project({ ...minimalProject, vcs: { merge: { mode: "pull-request" } } })
    ws.repo(repoDir, { vcs: { merge: { mode: "local-push" } } })

    expectConfigError(
      () => loadConfig({ projectDir: ws.projectDir, repoDir, userConfigPath: ws.userConfigPath }),
      "vcs.merge.mode",
      "pull-request",
    )
  })

  it("reads repo.jsonc from the project itself in a single-repo setup", () => {
    const ws = workspace()
    ws.project(minimalProject)
    ws.repo(ws.projectDir, { checks: [{ id: "test", run: "npm test" }] })

    const { config } = loadConfig({ projectDir: ws.projectDir, repoDir: ws.projectDir, userConfigPath: ws.userConfigPath })

    assert.deepEqual(config.checks, [{ id: "test", run: "npm test" }])
  })
})

describe("loadConfig — legs and releases", () => {
  it("halts at every leg and releases nothing by default", () => {
    const ws = workspace()
    ws.project(minimalProject)

    const { config } = loadConfig({ projectDir: ws.projectDir, userConfigPath: ws.userConfigPath })

    assert.equal(config.policy.legs, "halt")
    assert.deepEqual(config.release, { adapter: "none", options: {}, params: {} })
  })

  it("lets a repository bring its own release logic, and a flag override its parameters", () => {
    const ws = workspace()
    const repoDir = path.join(ws.root, "repos", "billing-model")
    ws.project({ ...minimalProject, release: { adapter: "command", options: { run: "./release.sh" }, params: { kind: "snapshot" } } })
    ws.repo(repoDir, { release: { adapter: "gradle-release", options: { task: "publish" }, params: { bump: "minor" } } })

    const { config, sources } = loadConfig({
      projectDir: ws.projectDir, repoDir, userConfigPath: ws.userConfigPath,
      overrides: [{ path: "release.params.kind", value: "release", source: "flag --release.kind" }],
    })

    assert.equal(config.release.adapter, "gradle-release")
    assert.deepEqual(config.release.options, { task: "publish" })
    assert.deepEqual(config.release.params, { kind: "release", bump: "minor" })
    assert.equal(sources["release.params.kind"], "flag --release.kind")
  })

  it("lets the team restrict a release parameter it does not otherwise know", () => {
    const ws = workspace()
    ws.project({ ...minimalProject, limits: { "release.params.kind": ["snapshot"] } })

    expectConfigError(
      () => loadConfig({
        projectDir: ws.projectDir, userConfigPath: ws.userConfigPath,
        overrides: [{ path: "release.params.kind", value: "release", source: "flag --release.kind" }],
      }),
      "flag --release.kind",
      "allowed values are snapshot",
    )
  })

  it("rejects an unknown legs policy and a badly named release parameter", () => {
    const ws = workspace()
    ws.project({ ...minimalProject, policy: { legs: "pause" }, release: { params: { "Kind!": "x" } } })

    expectConfigError(
      () => loadConfig({ projectDir: ws.projectDir, userConfigPath: ws.userConfigPath }),
      "policy.legs",
      "release.params.Kind!",
    )
  })
})
