import assert from "node:assert/strict"
import { mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs"
import path from "node:path"
import { describe, it } from "node:test"
import { ConfigEditService } from "../../src/application/config-edit-service.ts"
import type {
  ConfigPropertyEdit,
  RehearsalCatalogResponse,
  RehearsalFixtureId,
  RehearsalScenarioId,
  RehearsalSimulateResponse,
} from "../../src/ui/contracts/index.ts"
import { tempDir } from "../support/temp.ts"

interface Workspace {
  readonly root: string
  readonly projectDir: string
  readonly registryPath: string
  readonly env: Record<string, string>
  readonly home: string
  readonly projectFile: string
  service(): ConfigEditService
}

function workspace(config: Record<string, unknown>): Workspace {
  const root = tempDir("dev-rover-rehearsal-integration-")
  const home = path.join(root, "home")
  const xdg = path.join(root, "xdg")
  const projectDir = path.join(root, "project")
  mkdirSync(path.join(projectDir, ".git"), { recursive: true })
  mkdirSync(home, { recursive: true })
  const env = { XDG_CONFIG_HOME: xdg }
  const registryPath = path.join(xdg, "dev-rover", "projects.json")
  const projectFile = path.join(projectDir, ".dev-rover", "config.jsonc")
  mkdirSync(path.dirname(projectFile), { recursive: true })
  writeFileSync(projectFile, JSON.stringify(config, null, 2))
  mkdirSync(path.dirname(registryPath), { recursive: true })
  writeFileSync(registryPath, JSON.stringify({
    version: 1,
    activeProjectId: "p_project",
    projects: [{ id: "p_project", name: "project", path: projectDir, kind: "single", metadata: { repositoryCount: 1, maxDepth: 0, hasConfig: true } }],
  }))
  return {
    root,
    projectDir,
    registryPath,
    env,
    home,
    projectFile,
    service: () => new ConfigEditService({ registryPath, env, home }),
  }
}

const set = (path: string, value: ConfigPropertyEdit extends infer E ? E extends { kind: "set"; value: infer V } ? V : never : never): ConfigPropertyEdit => ({ kind: "set", layer: "project", path, value })

function snapshot(root: string): Record<string, string> {
  const out: Record<string, string> = {}
  const walk = (dir: string, relative: string) => {
    for (const entry of readdirSync(dir).sort((a, b) => a.localeCompare(b))) {
      const full = path.join(dir, entry)
      const rel = relative ? `${relative}/${entry}` : entry
      if (statSync(full).isDirectory()) walk(full, rel)
      else out[rel] = readFileSync(full, "utf8")
    }
  }
  walk(root, "")
  return out
}

async function catalog(service: ConfigEditService, edits: ConfigPropertyEdit[] = [], fixtureId?: RehearsalFixtureId): Promise<RehearsalCatalogResponse> {
  const outcome = await service.rehearsalCatalog("p_project", undefined, { edits, ...(fixtureId ? { fixtureId } : {}) })
  assert.equal(outcome.kind, "response")
  if (outcome.kind !== "response") throw new Error("unreachable")
  return outcome.response
}

async function simulate(service: ConfigEditService, fixtureId: RehearsalFixtureId, scenarioId: RehearsalScenarioId, edits: ConfigPropertyEdit[] = []): Promise<RehearsalSimulateResponse> {
  const outcome = await service.rehearsalSimulate("p_project", undefined, { edits, fixtureId, scenarioId })
  assert.equal(outcome.kind, "response")
  if (outcome.kind !== "response") throw new Error("unreachable")
  return outcome.response
}

async function readyTimeline(service: ConfigEditService, fixtureId: RehearsalFixtureId, scenarioId: RehearsalScenarioId, edits: ConfigPropertyEdit[] = []) {
  const response = await simulate(service, fixtureId, scenarioId, edits)
  assert.equal(response.status, "ready", JSON.stringify(response))
  if (response.status !== "ready") throw new Error("unreachable")
  return response.timeline
}

function baseConfig(): Record<string, unknown> {
  return {
    tracker: { adapter: "local-md" },
    forge: { adapter: "github" },
    ci: { adapter: "github-actions" },
    run: {
      local_checks: "on",
      reviewers: ["code"],
      review_gate: "must-fix",
      human_review_point: "before-merge",
      legs: "halt",
      max_dev_turns: 3,
      max_check_fixes: 3,
      ci: { run_on: ["branch", "main"], on_red_main: "fix-forward", max_fix_turns: 3 },
      parallel: { work_items: 1, legs: 1, repos: 1 },
    },
    vcs: { merge: { mode: "local-merge" }, push_branch: true },
    release: { adapter: "none" },
  }
}

describe("rehearsal draft sensitivity and integration", () => {
  it("changes review-gate accounting and rework when run.review_gate changes", async () => {
    const service = workspace(baseConfig()).service()
    const none = await readyTimeline(service, "single-repo", "reviewer-findings", [set("run.review_gate", "none")])
    const mustFix = await readyTimeline(service, "single-repo", "reviewer-findings", [set("run.review_gate", "must-fix")])
    const all = await readyTimeline(service, "single-repo", "reviewer-findings", [set("run.review_gate", "all")])
    assert.deepEqual([none.findings.actionable, mustFix.findings.actionable, all.findings.actionable], [0, 1, 2])
    assert.deepEqual([none.retries.devTurns, mustFix.retries.devTurns, all.retries.devTurns], [0, 1, 1])
    assert.match(all.events.find((event) => event.loopId === "review" && event.status === "rework")!.message, /selects 2 actionable/)
  })

  it("changes stop timing and applicability when budgets, local checks, reviewers and CI targets change", async () => {
    const service = workspace(baseConfig()).service()
    const checkStopped = await readyTimeline(service, "single-repo", "local-checks-fail", [set("run.max_check_fixes", 0)])
    assert.equal(checkStopped.outcome.status, "stopped")
    assert.match(checkStopped.outcome.reason ?? "", /after 0 fix attempts/)
    const checkRecovered = await readyTimeline(service, "single-repo", "local-checks-fail", [set("run.max_check_fixes", 1)])
    assert.equal(checkRecovered.outcome.status, "done")

    const devStopped = await readyTimeline(service, "single-repo", "reviewer-findings", [set("run.max_dev_turns", 1), set("run.review_gate", "all")])
    assert.equal(devStopped.outcome.status, "stopped")
    assert.match(devStopped.outcome.reason ?? "", /development budget is spent/)
    const devRecovered = await readyTimeline(service, "single-repo", "reviewer-findings", [set("run.max_dev_turns", 2), set("run.review_gate", "all")])
    assert.equal(devRecovered.outcome.status, "done")

    const targetStopped = await readyTimeline(service, "single-repo", "target-ci-fail", [set("run.ci.max_fix_turns", 0)])
    assert.equal(targetStopped.outcome.status, "stopped")
    assert.match(targetStopped.outcome.reason ?? "", /0 fix turn\(s\) used/)
    const targetRecovered = await readyTimeline(service, "single-repo", "target-ci-fail", [set("run.ci.max_fix_turns", 1)])
    assert.equal(targetRecovered.outcome.status, "done")

    const catalogWithoutChecks = await catalog(service, [set("run.local_checks", "off")])
    assert.equal(catalogWithoutChecks.scenarios.find((scenario) => scenario.id === "local-checks-fail")!.applicable, false)
    assert.ok(catalogWithoutChecks.scenarios.find((scenario) => scenario.id === "local-checks-fail")!.reasons.some((reason) => reason.settingPath === "run.local_checks"))
    const catalogWithoutReviewers = await catalog(service, [set("run.reviewers", [])])
    assert.equal(catalogWithoutReviewers.scenarios.find((scenario) => scenario.id === "reviewer-findings")!.applicable, false)
    assert.ok(catalogWithoutReviewers.scenarios.find((scenario) => scenario.id === "reviewer-findings")!.reasons.some((reason) => reason.settingPath === "run.reviewers"))
    const catalogWithoutMain = await catalog(service, [set("run.ci.run_on", ["branch"])])
    assert.equal(catalogWithoutMain.scenarios.find((scenario) => scenario.id === "target-ci-fail")!.applicable, false)
    assert.ok(catalogWithoutMain.scenarios.find((scenario) => scenario.id === "target-ci-fail")!.reasons.some((reason) => reason.settingPath === "run.ci.run_on"))
    const catalogWithoutCi = await catalog(service, [set("ci.adapter", "none")])
    assert.equal(catalogWithoutCi.scenarios.find((scenario) => scenario.id === "branch-ci-fail")!.applicable, false)
    assert.equal(catalogWithoutCi.scenarios.find((scenario) => scenario.id === "target-ci-fail")!.applicable, false)
  })

  it("changes approval placement, merge mode, CI recovery policy and push_branch behavior", async () => {
    const service = workspace(baseConfig()).service()
    const neverCatalog = await catalog(service, [set("run.human_review_point", "never")], "single-repo")
    assert.equal(neverCatalog.scenarios.find((scenario) => scenario.id === "approval-stop")!.applicable, false)
    const pushStop = await readyTimeline(service, "single-repo", "approval-stop", [set("run.human_review_point", "before-push")])
    assert.equal(pushStop.outcome.reason, "push not approved by the human")
    const mergeStop = await readyTimeline(service, "single-repo", "approval-stop", [set("run.human_review_point", "before-merge")])
    assert.equal(mergeStop.outcome.reason, "merge not approved by the human")

    const stopPolicy = await readyTimeline(service, "single-repo", "target-ci-fail", [set("run.ci.on_red_main", "stop")])
    assert.match(stopPolicy.outcome.reason ?? "", /on_red_main is stop/)
    const revertPolicy = await readyTimeline(service, "single-repo", "target-ci-fail", [set("run.ci.on_red_main", "revert")])
    assert.match(revertPolicy.outcome.reason ?? "", /on_red_main is revert/)
    const prMode = await readyTimeline(service, "single-repo", "target-ci-fail", [set("vcs.merge.mode", "pull-request")])
    assert.equal(prMode.outcome.status, "stopped")
    assert.match(prMode.outcome.reason ?? "", /Dev-rover will not push/)
    const waiting = await readyTimeline(service, "single-repo", "waiting-manual-pr-merge", [set("vcs.merge.mode", "pull-request")])
    assert.equal(waiting.outcome.status, "waiting")

    // Pull-request mode without publishing or with no PR-capable forge blocks the whole draft.
    const invalidPr = await simulate(service, "single-repo", "happy-path", [set("vcs.merge.mode", "pull-request"), set("vcs.push_branch", false), set("forge.adapter", "none")])
    assert.equal(invalidPr.status, "blocked")
    if (invalidPr.status === "blocked") {
      assert.equal(invalidPr.reason, "invalid-draft")
      assert.ok(invalidPr.issues.some((issue) => issue.path === "vcs.push_branch"))
      assert.ok(invalidPr.issues.some((issue) => /forge\.adapter/.test(issue.message)))
    }
    const unpublished = await catalog(service, [set("vcs.push_branch", false)])
    assert.equal(unpublished.valid, false)
  })

  it("changes route gate placement, leg/repo concurrency and release applicability", async () => {
    const service = workspace(baseConfig()).service()
    const halt = await readyTimeline(service, "multi-leg-after", "happy-path", [set("run.legs", "halt")])
    const nonstop = await readyTimeline(service, "multi-leg-after", "happy-path", [set("run.legs", "nonstop")])
    assert.equal(halt.events.filter((event) => event.step === "checkpoint" && event.status === "gate").length, 4)
    assert.equal(nonstop.events.filter((event) => event.step === "checkpoint" && event.status === "gate").length, 1)
    const haltNeverCatalog = await catalog(service, [set("run.human_review_point", "never"), set("run.legs", "halt")], "multi-leg-after")
    assert.equal(haltNeverCatalog.scenarios.find((scenario) => scenario.id === "approval-stop")!.applicable, true)
    const nonstopNeverCatalog = await catalog(service, [set("run.human_review_point", "never"), set("run.legs", "nonstop")], "multi-leg-after")
    assert.equal(nonstopNeverCatalog.scenarios.find((scenario) => scenario.id === "approval-stop")!.applicable, false)

    const seqLegs = await readyTimeline(service, "multi-leg-after", "happy-path", [set("run.parallel.legs", 1)])
    const parLegs = await readyTimeline(service, "multi-leg-after", "happy-path", [set("run.parallel.legs", 2)])
    const setupTick = (timeline: Awaited<ReturnType<typeof readyTimeline>>, legIndex: number) =>
      timeline.events.find((event) => event.legIndex === legIndex && event.step === "branch")!.tick
    assert.notEqual(setupTick(seqLegs, 1), setupTick(seqLegs, 2))
    assert.equal(setupTick(parLegs, 1), setupTick(parLegs, 2))

    const seqRepos = await readyTimeline(service, "multi-repo-leg", "happy-path", [set("run.parallel.repos", 1)])
    const parRepos = await readyTimeline(service, "multi-repo-leg", "happy-path", [set("run.parallel.repos", 3)])
    assert.equal(new Set(seqRepos.events.filter((event) => event.step === "develop").map((event) => event.tick)).size, 3)
    assert.equal(new Set(parRepos.events.filter((event) => event.step === "develop").map((event) => event.tick)).size, 1)

    const releaseCatalog = await catalog(service, [])
    assert.equal(releaseCatalog.fixtures.find((fixture) => fixture.id === "release-leg")!.applicable, false)
    assert.ok(releaseCatalog.scenarios.every((scenario) => scenario.byFixture["release-leg"]!.applicable === false))
    const releaseReady = await readyTimeline(service, "release-leg", "happy-path", [
      set("release.adapter", "command"),
      set("release.options.publish", "echo release"),
    ])
    assert.equal(releaseReady.outcome.status, "done")
    assert.ok(releaseReady.events.some((event) => event.step === "release" && event.legIndex === 0))
  })

  it("leaves the configuration file and project tree untouched across catalog and simulations", async () => {
    const ws = workspace(baseConfig())
    const service = ws.service()
    const before = snapshot(ws.projectDir)
    await catalog(service, [set("run.max_check_fixes", 1)])
    await simulate(service, "multi-leg-after", "approval-stop", [set("run.parallel.legs", 2)])
    await simulate(service, "multi-repo-leg", "budget-check-fixes")
    await simulate(service, "release-leg", "happy-path", [
      set("release.adapter", "command"),
      set("release.options.publish", "echo release"),
    ])
    assert.deepEqual(snapshot(ws.projectDir), before)
  })
})
