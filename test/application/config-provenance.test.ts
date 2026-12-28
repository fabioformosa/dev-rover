import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { describe, it } from "node:test"
import { readConfigProvenance } from "../../src/application/config-provenance.ts"
import { buildConfigProperties, ConfigReadService } from "../../src/application/config-service.ts"

function workspace() {
  const root = mkdtempSync(path.join(tmpdir(), "dev-rover-config-read-"))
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
    env: { XDG_CONFIG_HOME: path.join(root, "xdg") },
    user: (content: unknown) => write(userConfigPath, content),
    project: (content: unknown) => write(path.join(projectDir, ".dev-rover", "config.jsonc"), content),
    local: (content: unknown) => write(path.join(projectDir, ".dev-rover", "config.local.jsonc"), content),
    repo: (dir: string, content: unknown) => write(path.join(dir, ".dev-rover", "repo.jsonc"), content),
    hub: (name: string, content: unknown) => write(path.join(projectDir, ".dev-rover", "repos", `${name}.jsonc`), content),
  }
}

describe("configuration provenance service", () => {
  it("orders every layer and records overshadowed values and the winning source", () => {
    const ws = workspace()
    const repoDir = path.join(ws.projectDir, "repos", "alpha")
    mkdirSync(path.join(repoDir, ".dev-rover"), { recursive: true })
    writeFileSync(path.join(repoDir, "package.json"), JSON.stringify({ scripts: { test: "vitest" } }))
    ws.user({ run: { review_gate: "all", max_dev_turns: 2 } })
    ws.project({ tracker: { adapter: "local-md" }, run: { review_gate: "none", max_dev_turns: 4 } })
    ws.local({ run: { review_gate: "all" } })
    ws.hub("alpha", { vcs: { merge: { mode: "pull-request" } } })
    ws.repo(repoDir, { vcs: { push_branch: false } })

    const resolution = readConfigProvenance({
      projectDir: ws.projectDir,
      repoDir,
      repoName: "alpha",
      userConfigPath: ws.userConfigPath,
      env: ws.env,
    })
    assert.equal(resolution.kind, "ok")
    if (resolution.kind !== "ok") return
    const rows = buildConfigProperties(resolution)
    const gate = rows.find((row) => row.path === "run.review_gate")!
    assert.equal(gate.value, "all")
    assert.equal(gate.source, ".dev-rover/config.local.jsonc")
    assert.equal(gate.explicitlyConfigured, true)
    assert.equal(gate.explicitlySetToDefault, false)
    assert.deepEqual(gate.provenance.map((entry) => [entry.layer, entry.source, entry.value, entry.isEffective]), [
      ["user", ws.userConfigPath, "all", false],
      ["project", ".dev-rover/config.jsonc", "none", false],
      ["local", ".dev-rover/config.local.jsonc", "all", true],
    ])
    assert.equal(gate.overridden, true)
    assert.match(gate.overrideExplanation ?? "", /\.dev-rover\/config\.local\.jsonc overrides \.dev-rover\/config\.jsonc/)
    assert.match(gate.overrideExplanation ?? "", /\.dev-rover\/config\.jsonc overrides/)

    const turns = rows.find((row) => row.path === "run.max_dev_turns")!
    assert.equal(turns.value, 4)
    assert.equal(turns.source, ".dev-rover/config.jsonc")
    assert.deepEqual(turns.provenance.map((entry) => [entry.layer, entry.isEffective]), [["user", false], ["project", true]])

    const checks = rows.find((row) => row.path === "checks")!
    assert.deepEqual(checks.value, [{ id: "test", run: "npm test" }])
    assert.match(checks.source, /^detected: package\.json/)
    const checksMode = rows.find((row) => row.path === "checks_mode")!
    assert.equal(checksMode.value, "replace")
    assert.equal(checksMode.source, "default")
    assert.equal(checksMode.explicitlyConfigured, false)
    assert.equal(checksMode.defaultValue, "replace")
    assert.deepEqual(checks.itemProperties?.map((item) => item.path), ["checks[].blocking", "checks[].id", "checks[].run", "checks[].targeted", "checks[].timeout", "checks[].when"])

    const push = rows.find((row) => row.path === "vcs.push_branch")!
    assert.equal(push.value, false)
    assert.equal(push.source, "repos/alpha/.dev-rover/repo.jsonc")
    const mergeMode = rows.find((row) => row.path === "vcs.merge.mode")!
    assert.equal(mergeMode.value, "pull-request")
    assert.equal(mergeMode.source, ".dev-rover/repos/alpha.jsonc")
  })

  it("reports checks_mode and effective check sources in the configuration catalog for replace and merge modes", () => {
    for (const mode of ["replace", "merge"] as const) {
      const ws = workspace()
      const repoDir = path.join(ws.projectDir, "repos", "alpha")
      mkdirSync(path.join(repoDir, ".dev-rover"), { recursive: true })
      writeFileSync(path.join(repoDir, "package.json"), JSON.stringify({ scripts: { lint: "eslint .", test: "node --test" } }))
      ws.project({ tracker: { adapter: "local-md" } })
      ws.repo(repoDir, { checks_mode: mode, checks: [{ id: "test", run: "vitest" }] })
      const resolved = readConfigProvenance({
        projectDir: ws.projectDir,
        repoDir,
        repoName: "alpha",
        userConfigPath: ws.userConfigPath,
        env: ws.env,
      })
      assert.equal(resolved.kind, "ok", mode)
      if (resolved.kind !== "ok") return
      const rows = buildConfigProperties(resolved)
      const checksMode = rows.find((row) => row.path === "checks_mode")!
      assert.equal(checksMode.value, mode)
      assert.equal(checksMode.source, "repos/alpha/.dev-rover/repo.jsonc")
      assert.equal(checksMode.explicitlyConfigured, true)
      const checks = rows.find((row) => row.path === "checks")!
      assert.equal(checks.source, "repos/alpha/.dev-rover/repo.jsonc")
      if (mode === "replace") {
        assert.deepEqual(checks.value, [{ id: "test", run: "vitest" }])
        assert.equal(rows.find((row) => row.path === "checks.lint"), undefined)
      } else {
        assert.deepEqual(checks.value, [
          { id: "lint", run: "npm run lint" },
          { id: "test", run: "vitest" },
        ])
        assert.equal(rows.find((row) => row.path === "checks.test")?.source, "repos/alpha/.dev-rover/repo.jsonc")
        assert.equal(rows.find((row) => row.path === "checks.lint")?.source, "detected: package.json")
      }
    }
  })

  it("distinguishes an explicitly configured value equal to its default from inheriting the default", () => {
    const ws = workspace()
    ws.project({ tracker: { adapter: "local-md" }, run: { max_dev_turns: 3, review_gate: "must-fix" } })
    ws.local({ run: { review_gate: "all" } })
    const resolved = readConfigProvenance({ projectDir: ws.projectDir, userConfigPath: ws.userConfigPath, env: ws.env })
    assert.equal(resolved.kind, "ok")
    if (resolved.kind !== "ok") return
    const rows = buildConfigProperties(resolved)
    const explicitDefault = rows.find((row) => row.path === "run.max_dev_turns")!
    assert.equal(explicitDefault.value, 3)
    assert.equal(explicitDefault.defaultValue, 3)
    assert.equal(explicitDefault.explicitlyConfigured, true)
    assert.equal(explicitDefault.explicitlySetToDefault, true)
    assert.match(explicitDefault.overrideExplanation ?? "", /explicitly sets it to its default/i)

    const inherited = rows.find((row) => row.path === "run.turn_idle_timeout")!
    assert.equal(inherited.value, "15m")
    assert.equal(inherited.explicitlyConfigured, false)
    assert.equal(inherited.explicitlySetToDefault, false)
    assert.equal(inherited.source, "default")
    assert.deepEqual(inherited.provenance, [])
  })

  it("aggregates descendant provenance for configured object containers", () => {
    const ws = workspace()
    ws.project({ tracker: { adapter: "local-md" }, run: { max_dev_turns: 4 } })
    const resolved = readConfigProvenance({ projectDir: ws.projectDir, userConfigPath: ws.userConfigPath, env: ws.env })
    assert.equal(resolved.kind, "ok")
    if (resolved.kind !== "ok") return
    const rows = buildConfigProperties(resolved)
    const run = rows.find((row) => row.path === "run")!
    assert.equal((run.value as Record<string, unknown>).max_dev_turns, 4)
    assert.equal(run.explicitlyConfigured, true)
    assert.equal(run.explicitlySetToDefault, false)
    assert.equal(run.source, ".dev-rover/config.jsonc")
    assert.equal(run.overridden, false)
    assert.deepEqual(run.provenance.map((entry) => [entry.layer, entry.source, entry.value, entry.isEffective]), [
      ["project", ".dev-rover/config.jsonc", 4, true],
    ])
    assert.match(run.overrideExplanation ?? "", /\.dev-rover\/config\.jsonc/)
    const chat = rows.find((row) => row.path === "chat")!
    assert.equal(chat.explicitlyConfigured, false)
    assert.equal(chat.source, "default")
    assert.deepEqual(chat.provenance, [])

    const defaultWs = workspace()
    defaultWs.project({ tracker: { adapter: "local-md" }, run: { max_dev_turns: 3 } })
    const defaultResolved = readConfigProvenance({ projectDir: defaultWs.projectDir, userConfigPath: defaultWs.userConfigPath, env: defaultWs.env })
    assert.equal(defaultResolved.kind, "ok")
    if (defaultResolved.kind !== "ok") return
    const explicitDefault = buildConfigProperties(defaultResolved).find((row) => row.path === "run")!
    assert.equal(explicitDefault.explicitlyConfigured, true)
    assert.equal(explicitDefault.explicitlySetToDefault, true)
    assert.equal(explicitDefault.source, ".dev-rover/config.jsonc")
    assert.equal(explicitDefault.provenance.at(-1)?.isEffective, true)
  })

  it("preserves null deletion outside tracker.states and null transition inside it", () => {
    const ws = workspace()
    ws.project({
      tracker: { adapter: "local-md", options: { dir: "work", prefix: "DR" }, states: { done: "Done", blocked: "Blocked" } },
      release: { adapter: "command", params: { kind: "snapshot" } },
    })
    ws.local({
      tracker: { options: { dir: null }, states: { blocked: null } },
      release: { params: { kind: null } },
    })
    const resolved = readConfigProvenance({ projectDir: ws.projectDir, userConfigPath: ws.userConfigPath, env: ws.env })
    assert.equal(resolved.kind, "ok")
    if (resolved.kind !== "ok") return
    const rows = buildConfigProperties(resolved)
    const dir = rows.find((row) => row.path === "tracker.options.dir")!
    assert.equal(dir.valuePresent, false)
    assert.equal(dir.explicitlyConfigured, true)
    assert.equal(dir.source, ".dev-rover/config.local.jsonc")
    assert.deepEqual(dir.provenance.map((entry) => [entry.layer, entry.removed, entry.isEffective]), [
      ["project", false, false],
      ["local", true, true],
    ])
    assert.match(dir.overrideExplanation ?? "", /removes the inherited value/)
    assert.equal(rows.find((row) => row.path === "tracker.options.prefix")?.value, "DR")

    const tracker = rows.find((row) => row.path === "tracker")!
    assert.equal(tracker.explicitlyConfigured, true)
    assert.equal(tracker.source, ".dev-rover/config.local.jsonc")
    assert.ok(tracker.provenance.some((entry) => entry.layer === "local" && entry.removed && entry.isEffective))
    const release = rows.find((row) => row.path === "release")!
    assert.equal(release.explicitlyConfigured, true)
    assert.equal(release.source, ".dev-rover/config.local.jsonc")
    assert.ok(release.provenance.some((entry) => entry.layer === "local" && entry.removed && entry.isEffective))

    const blocked = rows.find((row) => row.path === "tracker.states.blocked")!
    assert.equal(blocked.valuePresent, true)
    assert.equal(blocked.value, null)
    assert.equal(blocked.explicitlyConfigured, true)
    assert.equal(blocked.provenance.at(-1)?.removed, false)
    assert.equal(blocked.provenance.at(-1)?.value, null)
    const done = rows.find((row) => row.path === "tracker.states.done")!
    assert.equal(done.value, "Done")

    const params = rows.find((row) => row.path === "release.params")!
    assert.deepEqual(params.value, {})
    assert.equal(params.explicitlyConfigured, true)
    assert.equal(params.source, ".dev-rover/config.local.jsonc")
    assert.deepEqual(params.provenance.map((entry) => [entry.layer, entry.removed, entry.isEffective]), [
      ["project", false, false],
      ["local", true, true],
    ])
    assert.equal(rows.some((row) => row.path === "release.params.kind"), false, "deleted map entries are not effective entries")
  })

  it("redacts credentials and substituted secrets in values, provenance, defaults and issues", () => {
    const ws = workspace()
    ws.project({
      tracker: { adapter: "local-md", options: { token: "plain-secret", note: "{env:DEV_ROVER_TOKEN}", prefix: "DR" } },
      run: { review_gate: "all" },
    })
    const resolved = readConfigProvenance({
      projectDir: ws.projectDir,
      userConfigPath: ws.userConfigPath,
      env: { ...ws.env, DEV_ROVER_TOKEN: "super-secret-value" },
    })
    assert.equal(resolved.kind, "ok")
    if (resolved.kind !== "ok") return
    const rows = buildConfigProperties(resolved)
    const token = rows.find((row) => row.path === "tracker.options.token")!
    assert.equal(token.redacted, true)
    assert.equal(token.value, "[redacted]")
    assert.equal(token.provenance[0]?.value, "[redacted]")
    assert.equal(JSON.stringify(rows).includes("plain-secret"), false)
    const note = rows.find((row) => row.path === "tracker.options.note")!
    assert.equal(note.redacted, true)
    assert.equal(note.value, "[redacted]")
    assert.equal(note.provenance[0]?.value, "[redacted]")
    assert.equal(JSON.stringify(rows).includes("super-secret-value"), false)

    const invalidWs = workspace()
    invalidWs.project(`{ "tracker": { "adapter": "local-md", "options": { "token": "{env:DEV_ROVER_TOKEN}" } }, "run": { "review_gate": "bogus" } }`)
    const invalid = readConfigProvenance({
      projectDir: invalidWs.projectDir,
      userConfigPath: invalidWs.userConfigPath,
      env: { ...invalidWs.env, DEV_ROVER_TOKEN: "super-secret-value" },
    })
    assert.equal(invalid.kind, "invalid")
    if (invalid.kind !== "invalid") return
    assert.ok(invalid.issues.some((issue) => issue.path === "run.review_gate"))
    assert.equal(JSON.stringify(invalid.issues).includes("super-secret-value"), false)

    const credentialWs = workspace()
    credentialWs.project({ tracker: { adapter: "local-md", options: { token: "plain-secret-token" } }, limits: { "tracker.options.token": ["allowed-value"] } })
    const credential = readConfigProvenance({ projectDir: credentialWs.projectDir, userConfigPath: credentialWs.userConfigPath, env: credentialWs.env })
    assert.equal(credential.kind, "invalid")
    if (credential.kind !== "invalid") return
    const limitIssue = credential.issues.find((issue) => issue.path === "tracker.options.token")
    assert.ok(limitIssue)
    assert.equal(limitIssue.message.includes("plain-secret-token"), false)
    assert.match(limitIssue.message, /\[redacted\]/)

    for (const [kind, tokenValue, secretText] of [
      ["array", ["array-secret-value"], "array-secret-value"],
      ["object", { nested: "object-secret-value" }, "object-secret-value"],
      ["number", 987654321, "987654321"],
      ["boolean", true, "true"],
    ] as const) {
      const nonStringWs = workspace()
      nonStringWs.project({
        tracker: { adapter: "local-md", options: { token: tokenValue } },
        limits: { "tracker.options.token": ["allowed-value"] },
      })
      const nonString = readConfigProvenance({ projectDir: nonStringWs.projectDir, userConfigPath: nonStringWs.userConfigPath, env: nonStringWs.env })
      assert.equal(nonString.kind, "invalid", `${kind} credential with a limit rule is invalid`)
      if (nonString.kind !== "invalid") continue
      const issue = nonString.issues.find((entry) => entry.path === "tracker.options.token")
      assert.ok(issue, `${kind} credential produces a property-level issue`)
      assert.equal(issue.message.includes(secretText), false, `${kind} credential secret never appears in the issue text`)
      assert.match(issue.message, /\[redacted\]/)
    }
  })

  it("returns the defaults inventory for an unconfigured project and structured issues for an invalid one", () => {
    const ws = workspace()
    const unconfigured = readConfigProvenance({ projectDir: ws.projectDir, userConfigPath: ws.userConfigPath, env: ws.env })
    assert.equal(unconfigured.kind, "unconfigured")
    if (unconfigured.kind !== "unconfigured") return
    assert.equal(unconfigured.layers.find((layer) => layer.id === "project")?.present, false)
    const rows = buildConfigProperties(unconfigured)
    const gate = rows.find((row) => row.path === "run.review_gate")!
    assert.equal(gate.value, "must-fix")
    assert.equal(gate.source, "default")
    assert.equal(gate.explicitlyConfigured, false)
    assert.equal(rows.some((row) => row.path === "tracker.options.dir"), false)

    const invalidWs = workspace()
    invalidWs.project("{ not jsonc")
    const invalid = readConfigProvenance({ projectDir: invalidWs.projectDir, userConfigPath: invalidWs.userConfigPath, env: invalidWs.env })
    assert.equal(invalid.kind, "invalid")
    if (invalid.kind !== "invalid") return
    assert.ok(invalid.issues.some((issue) => /invalid JSONC/.test(issue.message)))
  })

  it("exposes dynamic map entries, known and unknown adapter options and conditional visibility", () => {
    const ws = workspace()
    ws.project({
      tracker: { adapter: "jira", options: { cloudId: "acme.atlassian.net", project: "APP", custom_thing: { nested: 1 } } },
      ci: { adapter: "none" },
      plan: { templates: { "*": "builtin:work-item", spike: "spike.md" } },
      limits: { "run.check_timeout": { max: "2h" } },
      release: { adapter: "command", options: { publish: "npm run publish" }, params: { kind: "snapshot" } },
    })
    const resolved = readConfigProvenance({ projectDir: ws.projectDir, userConfigPath: ws.userConfigPath, env: ws.env })
    assert.equal(resolved.kind, "ok")
    if (resolved.kind !== "ok") return
    const rows = buildConfigProperties(resolved)
    const cloud = rows.find((row) => row.path === "tracker.options.cloudId")!
    assert.equal(cloud.value, "acme.atlassian.net")
    assert.equal(cloud.adapter?.known, true)
    assert.equal(cloud.label, "Jira site")
    const custom = rows.find((row) => row.path === "tracker.options.custom_thing")!
    assert.equal(custom.adapter?.known, false)
    assert.equal(custom.dynamic, true)
    assert.match(custom.description, /custom adapter options/i)
    assert.equal(rows.some((row) => row.path === "tracker.options.dir"), false, "options of another adapter are not invented")
    const spike = rows.find((row) => row.path === "plan.templates.spike")!
    assert.equal(spike.value, "spike.md")
    assert.equal(spike.dynamic, true)
    const defaultTemplate = rows.find((row) => row.path === "plan.templates.*")!
    assert.equal(defaultTemplate.explicitlySetToDefault, true)
    const limit = rows.find((row) => row.path === "limits.run.check_timeout")!
    assert.deepEqual(limit.value, { max: "2h" })
    const param = rows.find((row) => row.path === "release.params.kind")!
    assert.equal(param.value, "snapshot")
    const publish = rows.find((row) => row.path === "release.options.publish")!
    assert.equal(publish.adapter?.known, true)
    const ciTarget = rows.find((row) => row.path === "run.ci.run_on")!
    assert.equal(ciTarget.conditional.visible, false)
    assert.match(ciTarget.conditional.reason ?? "", /CI adapter/)
    const eco = rows.find((row) => row.path === "drive_mode.eco")!
    assert.equal(eco.conditional.visible, true)
  })
})

describe("config read service context resolution", () => {
  it("resolves single repositories automatically and rejects unknown or unsafe selectors", async () => {
    const ws = workspace()
    ws.project({ tracker: { adapter: "local-md" } })
    writeFileSync(path.join(ws.projectDir, ".git"), "gitdir: somewhere")
    const registryPath = path.join(ws.root, "projects.json")
    writeFileSync(registryPath, JSON.stringify({ version: 1, activeProjectId: "p_single", projects: [{ id: "p_single", name: "project", path: ws.projectDir, kind: "single" }] }))
    const service = new ConfigReadService({ registryPath, env: ws.env, userConfigPath: ws.userConfigPath })
    const outcome = await service.read("p_single")
    assert.equal(outcome.kind, "response")
    if (outcome.kind !== "response") return
    assert.equal(outcome.response.status, "ok")
    assert.equal(outcome.response.context.kind, "single")
    assert.equal(outcome.response.context.repository?.selected, true)
    assert.equal(outcome.response.context.repositoryPending, false)
    assert.equal((await service.read("p_single", "../secret")).kind, "unsafe-repository")
    assert.equal((await service.read("p_single", "a/b")).kind, "unsafe-repository")
    assert.equal((await service.read("p_single", "unknown")).kind, "unknown-repository")
    assert.equal((await service.read("p_missing")).kind, "unknown-project")
  })

  it("never guesses a hub repository, lists repositories and resolves an explicit selection", async () => {
    const ws = workspace()
    ws.project({ tracker: { adapter: "local-md" } })
    const alpha = path.join(ws.projectDir, "repos", "alpha")
    const beta = path.join(ws.projectDir, "services", "beta")
    for (const dir of [alpha, beta]) {
      mkdirSync(path.join(dir, ".git"), { recursive: true })
    }
    ws.repo(alpha, { vcs: { main_branch: "trunk" }, checks: [{ id: "unit", run: "npm test" }] })
    ws.hub("alpha", { vcs: { push_branch: false } })
    writeFileSync(path.join(ws.root, "projects.json"), JSON.stringify({ version: 1, activeProjectId: "p_hub", projects: [{ id: "p_hub", name: "hub", path: ws.projectDir, kind: "hub" }] }))
    const service = new ConfigReadService({ registryPath: path.join(ws.root, "projects.json"), env: ws.env, userConfigPath: ws.userConfigPath })

    const pending = await service.read("p_hub")
    assert.equal(pending.kind, "response")
    if (pending.kind !== "response") return
    assert.equal(pending.response.status, "repository-pending")
    assert.equal(pending.response.context.repository, null)
    assert.equal(pending.response.context.repositoryPending, true)
    assert.match(pending.response.context.repositoryPrompt ?? "", /select a repository/i)
    assert.deepEqual(pending.response.context.repositories.map((repo) => repo.name), ["alpha", "beta"])

    const selected = await service.read("p_hub", "alpha")
    assert.equal(selected.kind, "response")
    if (selected.kind !== "response") return
    assert.equal(selected.response.status, "ok")
    assert.equal(selected.response.context.repository?.name, "alpha")
    assert.equal(selected.response.context.repositoryPending, false)
    const hubSource = selected.response.layers.find((layer) => layer.id === "hub")!
    assert.equal(hubSource.present, true)
    assert.equal(hubSource.source, ".dev-rover/repos/alpha.jsonc")
    const main = selected.response.properties.find((row) => row.path === "vcs.main_branch")!
    assert.equal(main.value, "trunk")
    assert.equal(main.source, "repos/alpha/.dev-rover/repo.jsonc")
    const checks = selected.response.properties.find((row) => row.path === "checks")!
    assert.deepEqual(checks.value, [{ id: "unit", run: "npm test" }])
    assert.equal((await service.read("p_hub", "../alpha")).kind, "unsafe-repository")
    assert.equal((await service.read("p_hub", "gamma")).kind, "unknown-repository")
  })

  it("returns unconfigured status with defaults and guidance for a project without config", async () => {
    const ws = workspace()
    const dir = path.join(ws.root, "plain")
    mkdirSync(path.join(dir, ".git"), { recursive: true })
    writeFileSync(path.join(ws.root, "projects.json"), JSON.stringify({ version: 1, activeProjectId: "p_plain", projects: [{ id: "p_plain", name: "plain", path: dir, kind: "single" }] }))
    const service = new ConfigReadService({ registryPath: path.join(ws.root, "projects.json"), env: ws.env, userConfigPath: ws.userConfigPath })
    const outcome = await service.read("p_plain")
    assert.equal(outcome.kind, "response")
    if (outcome.kind !== "response") return
    assert.equal(outcome.response.status, "unconfigured")
    assert.match(outcome.response.guidance ?? "", /no \.dev-rover\/config\.jsonc/)
    const gate = outcome.response.properties.find((row) => row.path === "run.review_gate")!
    assert.equal(gate.value, "must-fix")
    assert.equal(gate.source, "default")
  })
})
