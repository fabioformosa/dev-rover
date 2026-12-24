import assert from "node:assert/strict"
import { mkdirSync, readFileSync, writeFileSync } from "node:fs"
import path from "node:path"
import { describe, it } from "node:test"
import { DiscoveryService } from "../../src/application/discovery.ts"
import { DiscoverySnapshotSchema, type DiscoverySnapshot } from "../../src/ui/contracts/discovery.ts"
import { fakeHost, type FakeHostEnvironment } from "../ui/helpers.ts"
import { DISCOVERY_SECRET, makeProject } from "../support/discovery.ts"

function registryFor(root: string, projectPath: string, id = "p_app"): string {
  const registryPath = path.join(root, "xdg", "dev-rover", "projects.json")
  mkdirSync(path.dirname(registryPath), { recursive: true })
  writeFileSync(registryPath, JSON.stringify({
    version: 1,
    activeProjectId: id,
    projects: [{ id, name: "app", path: projectPath, kind: "single" }],
  }))
  return registryPath
}

function environment(overrides: Partial<FakeHostEnvironment> = {}): FakeHostEnvironment {
  return {
    mcpServers: [
      { name: "tracker-mcp", title: "Tracker server", status: "connected" },
      { name: "ci-mcp", title: "CI server", status: "connected" },
      { name: "forge-mcp", status: "connected" },
      { name: "release-mcp", status: "connected" },
      { name: "oauth-server", title: "OAuth", status: "auth_required", error: "401 Authorization: Bearer credential-token-12345" },
    ],
    mcpTools: {
      "tracker-mcp": ["get_issue", "move_issue", "comment_issue"],
      "ci-mcp": ["list_runs"],
      "forge-mcp": ["get_pull", "get_commits", "get_diff"],
      "release-mcp": ["publish_release"],
    },
    skills: [
      { id: "test-driven-development", name: "Test Driven Development", description: "Red, green, refactor." },
      { id: "unused-skill", name: "Unused Skill", description: "Not required." },
    ],
    providers: [
      { providerID: "fake", name: "Fake Provider", models: [{ id: "fast", name: "Fake fast" }, { id: "alternate", name: "Fake alternate" }] },
    ],
    ...overrides,
  }
}

function serviceFor(root: string, registryPath: string, now: () => number = () => Date.parse("2026-12-24T10:00:00.000Z")): DiscoveryService {
  return new DiscoveryService({
    registryPath,
    env: { XDG_CONFIG_HOME: path.join(root, "xdg"), DEV_ROVER_DISCOVERY_SECRET: DISCOVERY_SECRET },
    home: root,
    userConfigPath: path.join(root, "no-user-config.jsonc"),
    now,
  })
}

async function snapshotOf(service: DiscoveryService, host: ReturnType<typeof fakeHost>, id = "p_app"): Promise<DiscoverySnapshot> {
  const outcome = await service.discover(id, host)
  assert.equal(outcome.kind, "snapshot")
  if (outcome.kind !== "snapshot") throw new Error("unreachable")
  return DiscoverySnapshotSchema.parse(outcome.snapshot)
}

describe("DiscoveryService snapshots", () => {
  it("builds the full minimal snapshot with MCP requiredBy, skills, models, configured refs and prerequisites", async () => {
    const { dir, root } = makeProject()
    const registryPath = registryFor(root, dir)
    const service = serviceFor(root, registryPath)
    const snapshot = await snapshotOf(service, fakeHost({ environment: environment() }))
    assert.equal(snapshot.generatedAt, "2026-12-24T10:00:00.000Z")

    assert.equal(snapshot.sections.mcp.status, "ok")
    const tracker = snapshot.sections.mcp.items.find((server) => server.name === "tracker-mcp")!
    assert.equal(tracker.title, "Tracker server")
    assert.equal(tracker.status, "connected")
    assert.deepEqual(tracker.tools, ["get_issue", "move_issue", "comment_issue"])
    assert.deepEqual(tracker.requiredBy, [{ port: "tracker", server: "tracker-mcp" }])
    assert.equal(tracker.error, undefined, "connected server exposes no error")
    assert.deepEqual(snapshot.sections.mcp.items.find((server) => server.name === "ci-mcp")!.requiredBy, [{ port: "ci", server: "ci-mcp" }])
    assert.deepEqual(snapshot.sections.mcp.items.find((server) => server.name === "forge-mcp")!.requiredBy, [{ port: "forge", server: "forge-mcp" }])
    assert.deepEqual(snapshot.sections.mcp.items.find((server) => server.name === "release-mcp")!.requiredBy, [{ port: "release", server: "release-mcp" }])
    const auth = snapshot.sections.mcp.items.find((server) => server.name === "oauth-server")!
    assert.equal(auth.status, "auth_required")
    assert.equal(auth.requiredBy, undefined)
    assert.ok(auth.error)
    assert.equal(auth.error.includes("credential-token-12345"), false)

    assert.equal(snapshot.sections.skills.status, "ok")
    const installed = snapshot.sections.skills.items.find((skill) => skill.id === "test-driven-development")!
    assert.equal(installed.installed, true)
    assert.equal(installed.required, true)
    assert.ok(installed.requiredBy?.includes("dev"))
    assert.equal(installed.description, "Red, green, refactor.")
    const unused = snapshot.sections.skills.items.find((skill) => skill.id === "unused-skill")!
    assert.equal(unused.required, false)
    const missing = snapshot.sections.skills.items.find((skill) => skill.id === "interview-me")!
    assert.equal(missing.installed, false)
    assert.equal(missing.required, true)
    assert.equal(missing.name, "interview-me")

    assert.equal(snapshot.sections.models.status, "ok")
    assert.deepEqual(snapshot.sections.models.items, [
      { providerID: "fake", name: "Fake Provider", models: [{ id: "fast", name: "Fake fast" }, { id: "alternate", name: "Fake alternate" }] },
    ])
    const configured = new Map(snapshot.sections.models.configured!.map((entry) => [entry.layer, entry]))
    assert.deepEqual(configured.get("default"), { layer: "default", ref: "fake/alternate", offered: true })
    assert.deepEqual(configured.get("eco"), { layer: "eco", ref: "fake/fast", offered: true })
    assert.deepEqual(configured.get("cruise"), { layer: "cruise", ref: "fake/alternate", offered: true })
    assert.deepEqual(configured.get("router"), { layer: "router", ref: "fake/fast", offered: true })

    assert.equal(snapshot.sections.prerequisites.status, "ok")
    const trackerPrereq = snapshot.sections.prerequisites.items.find((item) => item.id === "tracker.adapter")!
    assert.equal(trackerPrereq.status, "error")
    assert.match(trackerPrereq.message, /lacks: list_comments/)
    assert.match(trackerPrereq.action ?? "", /missing tools/)
    const forgePrereq = snapshot.sections.prerequisites.items.find((item) => item.id === "forge.adapter")!
    assert.equal(forgePrereq.status, "error")
    assert.match(forgePrereq.message, /get_comments/)
    const skillsPrereq = snapshot.sections.prerequisites.items.find((item) => item.id === "skills.required")!
    assert.equal(skillsPrereq.status, "warning")
    assert.match(skillsPrereq.action ?? "", /npx skills add/)
    const modelItems = snapshot.sections.prerequisites.items.filter((item) => item.port === "models")
    assert.ok(modelItems.every((item) => item.status === "ok"))
  })

  it("redacts substitution secrets, credential-like host errors, URLs and extra host/config fields", async () => {
    const { dir, root } = makeProject()
    const registryPath = registryFor(root, dir)
    const service = serviceFor(root, registryPath)
    const leakyEnvironment: FakeHostEnvironment = {
      mcpServers: [
        {
          name: "tracker-mcp",
          title: "Tracker",
          status: "failed",
          error: [
            `connection failed Bearer ${DISCOVERY_SECRET}`,
            "token=abc123",
            "https://user:pass@internal.example/mcp?token=secret",
            "glpat-AbCdEfGhIjKlMnOpQrSt",
            "gldt-AbCdEfGhIjKlMnOpQrSu",
            "glrt-AbCdEfGhIjKlMnOpQrSv",
            "glptt-AbCdEfGhIjKlMnOpQrSw",
            "-----BEGIN PRIVATE KEY-----\nMIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQDPEMSECRETBODY\n-----END PRIVATE KEY-----",
            "api key: spaced-api-secret-12345",
            "private key: spaced-private-secret-67890",
            "Cookie: theme=dark; session=cookie-session-secret-999; other=cookie-second-secret-888",
          ].join(" "),
          command: ["npx", "secret-mcp-command"],
          url: "https://internal.example/mcp",
          headers: { Authorization: "Bearer secret-header" },
          environment: { API_TOKEN: "secret-env" },
        } as never,
        { name: "ci-mcp", status: "connected" },
        { name: "forge-mcp", status: "connected" },
        { name: "release-mcp", status: "connected" },
      ],
      mcpTools: {
        "tracker-mcp": ["get_issue"],
        "ci-mcp": ["list_runs"],
        "forge-mcp": ["get_pull", "get_commits", "get_diff", "get_comments"],
        "release-mcp": ["publish_release"],
      },
      skills: [{
        id: "test-driven-development", name: "TDD", description: `loaded from ${DISCOVERY_SECRET}`,
        content: "SECRET-SKILL-CONTENT", path: "/home/u/.opencode/skills/secret-path",
      } as never],
      providers: [{
        providerID: "fake", name: "Fake", apiKey: "provider-secret-key", baseURL: "https://provider.internal",
        settings: { token: "provider-token" },
        models: [{ id: "fast", name: "Fake fast", cost: { input: 1, output: 2 } }, { id: "alternate", name: "Fake alternate" }],
      } as never],
    }
    const snapshot = await snapshotOf(service, fakeHost({ environment: leakyEnvironment }))
    const text = JSON.stringify(snapshot)
    for (const secret of [
      DISCOVERY_SECRET, "credential-token-12345", "abc123", "secret-header", "secret-env",
      "secret-mcp-command", "internal.example", "SECRET-SKILL-CONTENT", "secret-path",
      "provider-secret-key", "provider.internal", "provider-token", "cost",
      "glpat-AbCdEfGhIjKlMnOpQrSt", "gldt-AbCdEfGhIjKlMnOpQrSu", "glrt-AbCdEfGhIjKlMnOpQrSv",
      "glptt-AbCdEfGhIjKlMnOpQrSw", "MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQDPEMSECRETBODY",
      "BEGIN PRIVATE KEY", "spaced-api-secret-12345", "spaced-private-secret-67890", "cookie-session-secret-999",
      "cookie-second-secret-888", "theme=dark",
    ]) {
      assert.equal(text.includes(secret), false, `snapshot must not leak ${secret}`)
    }
    assert.equal(text.includes("https://user:pass"), false)
    const mcpError = snapshot.sections.mcp.items[0]!.error ?? ""
    assert.equal(mcpError.includes("[redacted]"), true)
    assert.match(mcpError, /api key: \[redacted\]/)
    assert.match(mcpError, /private key: \[redacted\]/)
    assert.match(mcpError, /Cookie: \[redacted\](?!;)/)
    assert.equal(mcpError.includes("Cookie: [redacted];"), false, "the whole Cookie header is consumed through its semicolons")
    const trackerPrereq = snapshot.sections.prerequisites.items.find((item) => item.id === "tracker.adapter")!
    assert.equal(trackerPrereq.status, "error")
    assert.equal(trackerPrereq.message.includes("[redacted]"), true)
    assert.equal("command" in snapshot.sections.mcp.items[0]!, false)
    assert.equal("content" in snapshot.sections.skills.items[0]!, false)
    assert.equal("path" in snapshot.sections.skills.items[0]!, false)
    assert.equal("settings" in snapshot.sections.models.items[0]!, false)
  })

  it("marks missing or throwing host capabilities per section and unknown prerequisites while others stay ok", async () => {
    const { dir, root } = makeProject()
    const registryPath = registryFor(root, dir)
    const service = serviceFor(root, registryPath)
    const missing = await snapshotOf(service, fakeHost({
      environment: environment({ missing: ["skills"] }),
    }))
    assert.equal(missing.sections.mcp.status, "ok")
    assert.equal(missing.sections.skills.status, "unavailable")
    assert.ok(missing.sections.skills.detail)
    assert.ok(missing.sections.skills.guidance)
    assert.deepEqual(missing.sections.skills.items, [])
    assert.equal(missing.sections.models.status, "ok")
    assert.equal(missing.sections.prerequisites.status, "unavailable")
    assert.ok(missing.sections.prerequisites.detail)
    assert.ok(missing.sections.prerequisites.guidance)
    assert.equal(missing.sections.prerequisites.items.find((item) => item.id === "skills.required")!.status, "unknown")
    assert.equal(missing.sections.prerequisites.items.find((item) => item.id === "models.drive-mode")!.status, "ok")

    const throwing = await snapshotOf(service, fakeHost({
      environment: environment({ fail: { mcpTools: new Error(`tool call failed Authorization: Bearer ${DISCOVERY_SECRET}`) } }),
    }))
    assert.equal(throwing.sections.mcp.status, "failed")
    assert.equal(throwing.sections.skills.status, "ok")
    assert.equal(throwing.sections.models.status, "ok")
    assert.equal(throwing.sections.prerequisites.status, "failed")
    assert.equal((throwing.sections.mcp.detail ?? "").includes(DISCOVERY_SECRET), false)
    assert.equal(JSON.stringify(throwing).includes(DISCOVERY_SECRET), false)
    assert.equal(throwing.sections.prerequisites.items.find((item) => item.id === "tracker.adapter")!.status, "unknown")
    assert.ok(throwing.sections.prerequisites.items.find((item) => item.id === "tracker.adapter")!.action)
  })

  it("reports a configuration load failure in prerequisites while environment sections remain", async () => {
    const { dir, root } = makeProject()
    writeFileSync(path.join(dir, ".dev-rover", "config.jsonc"), JSON.stringify({
      tracker: { adapter: "local-md", options: { token: "{env:DEV_ROVER_DISCOVERY_SECRET}" } },
      run: { review_gate: "bogus" },
    }))
    const registryPath = registryFor(root, dir)
    const service = serviceFor(root, registryPath)
    const snapshot = await snapshotOf(service, fakeHost({ environment: environment({ mcpServers: [{ name: "extra", status: "connected" }], mcpTools: { extra: ["tool"] } }) }))
    assert.equal(snapshot.sections.mcp.status, "ok")
    assert.deepEqual(snapshot.sections.mcp.items, [{ name: "extra", status: "connected", tools: ["tool"] }])
    assert.equal(snapshot.sections.skills.status, "ok")
    assert.ok(snapshot.sections.skills.items.every((skill) => "required" in skill === false))
    assert.equal(snapshot.sections.models.status, "ok")
    assert.equal(snapshot.sections.models.configured, undefined)
    assert.equal(snapshot.sections.prerequisites.status, "failed")
    assert.deepEqual(snapshot.sections.prerequisites.items, [])
    assert.match(snapshot.sections.prerequisites.detail ?? "", /run\.review_gate/)
    assert.ok(snapshot.sections.prerequisites.guidance)
    assert.equal(JSON.stringify(snapshot).includes(DISCOVERY_SECRET), false)
  })

  it("returns fresh snapshots and coalesces concurrent in-flight runs for one project", async () => {
    const { dir, root } = makeProject()
    const registryPath = registryFor(root, dir)
    let clock = Date.parse("2026-12-24T10:00:00.000Z")
    const service = serviceFor(root, registryPath, () => clock)
    const env = environment()
    const base = fakeHost({ environment: env })
    const calls = { servers: 0, tools: 0, skills: 0, providers: 0 }
    const host = {
      ...base,
      listMcpServers: async () => { calls.servers++; return (await base.listMcpServers!()) },
      listMcpTools: async () => { calls.tools++; return (await base.listMcpTools!()) },
      listSkills: async () => { calls.skills++; return (await base.listSkills!()) },
      listProviders: async () => { calls.providers++; return (await base.listProviders!()) },
    }
    const [first, second] = await Promise.all([service.discover("p_app", host), service.discover("p_app", host)])
    assert.equal(first.kind, "snapshot")
    assert.equal(second.kind, "snapshot")
    if (first.kind !== "snapshot" || second.kind !== "snapshot") throw new Error("unreachable")
    assert.equal(first.snapshot.generatedAt, second.snapshot.generatedAt)
    assert.deepEqual(first.snapshot, second.snapshot)
    assert.deepEqual(calls, { servers: 1, tools: 1, skills: 1, providers: 1 })

    clock += 1000
    env.mcpTools!["tracker-mcp"]!.push("list_comments")
    env.skills!.push({ id: "interview-me", name: "Interview me" })
    env.providers![0] = { providerID: "fake", name: "Fake Provider", models: [{ id: "fast", name: "Fake fast" }] }
    const refreshed = await snapshotOf(service, host)
    assert.equal(refreshed.generatedAt, "2026-12-24T10:00:01.000Z")
    assert.deepEqual(calls, { servers: 2, tools: 2, skills: 2, providers: 2 })
    assert.deepEqual(refreshed.sections.mcp.items.find((server) => server.name === "tracker-mcp")!.tools, ["get_issue", "move_issue", "comment_issue", "list_comments"])
    assert.equal(refreshed.sections.prerequisites.items.find((item) => item.id === "tracker.adapter")!.status, "ok")
    const interview = refreshed.sections.skills.items.find((skill) => skill.id === "interview-me")!
    assert.equal(interview.installed, true)
    assert.equal(interview.required, true)
    const configured = new Map(refreshed.sections.models.configured!.map((entry) => [entry.layer, entry]))
    assert.equal(configured.get("cruise")!.offered, false)
    assert.equal(configured.get("default")!.offered, false)
  })

  it("returns unknown-project and project-unavailable outcomes, and rejects extra contract fields", async () => {
    const { dir, root } = makeProject()
    const registryPath = registryFor(root, dir)
    const service = serviceFor(root, registryPath)
    assert.deepEqual(await service.discover("p_missing", fakeHost({ environment: environment() })), { kind: "unknown-project" })
    writeFileSync(path.join(root, "stale"), "x")
    const staleRoot = makeProject().root
    const staleRegistry = registryFor(staleRoot, path.join(staleRoot, "gone"), "p_gone")
    const stale = new DiscoveryService({ registryPath: staleRegistry, env: {}, home: staleRoot })
    assert.deepEqual(await stale.discover("p_gone", fakeHost({ environment: environment() })), { kind: "project-unavailable" })

    const snapshot = await snapshotOf(service, fakeHost({ environment: environment() }))
    assert.equal(DiscoverySnapshotSchema.safeParse({ ...snapshot, extra: true }).success, false)
    assert.equal(DiscoverySnapshotSchema.safeParse({ ...snapshot, sections: { ...snapshot.sections, extra: {} } }).success, false)
    assert.equal(DiscoverySnapshotSchema.safeParse({
      ...snapshot,
      sections: { ...snapshot.sections, mcp: { ...snapshot.sections.mcp, items: [{ ...snapshot.sections.mcp.items[0]!, command: "x" }] } },
    }).success, false)
    assert.equal(DiscoverySnapshotSchema.safeParse({
      ...snapshot,
      sections: { ...snapshot.sections, prerequisites: { ...snapshot.sections.prerequisites, items: [{ ...snapshot.sections.prerequisites.items[0]!, extra: true }] } },
    }).success, false)
    assert.equal(DiscoverySnapshotSchema.safeParse({ ...snapshot, generatedAt: "not-a-date" }).success, false)
  })

  it("uses no subprocess or network probe in the discovery path; gh auth status remains only in doctor", () => {
    const root = path.resolve(import.meta.dirname, "..", "..")
    const files = [
      "src/application/discovery.ts",
      "src/application/prerequisites.ts",
      "src/application/environment-project.ts",
      "src/application/skill-requirements.ts",
    ]
    const forbidden = ["child_process", "node:http", "node:https", "node:net", "node:child_process", "adapters/exec", "gh auth", "fetch(", "spawn(", "execFile", "execSync"]
    for (const relative of files) {
      const text = readFileSync(path.join(root, relative), "utf8")
      for (const token of forbidden) {
        assert.equal(text.includes(token), false, `${relative} must not probe through ${token}`)
      }
    }
    const doctor = readFileSync(path.join(root, "src/application/doctor.ts"), "utf8")
    assert.match(doctor, /exec\("gh", \["auth", "status", "--hostname", "github\.com"\]/)
  })
})
