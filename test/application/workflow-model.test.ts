import assert from "node:assert/strict"
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import path from "node:path"
import { describe, it } from "node:test"
import { ConfigEditService } from "../../src/application/config-edit-service.ts"
import type { ConfigPreviewRequest, ConfigSaveRequest, CreationShapeId, WorkflowResponse } from "../../src/ui/contracts/index.ts"
import { tempDir } from "../support/temp.ts"

interface Workspace {
  readonly root: string
  readonly home: string
  readonly xdg: string
  readonly projectDir: string
  readonly registryPath: string
  readonly env: Record<string, string>
  readonly projectFile: string
  readonly localFile: string
  write(relative: string, content: unknown): string
  service(): ConfigEditService
}

function workspace(config?: unknown): Workspace {
  const root = tempDir("dev-rover-workflow-model-")
  const home = path.join(root, "home")
  const xdg = path.join(root, "xdg")
  const projectDir = path.join(root, "project")
  mkdirSync(path.join(projectDir, ".git"), { recursive: true })
  mkdirSync(home, { recursive: true })
  const env = { XDG_CONFIG_HOME: xdg }
  const registryPath = path.join(xdg, "dev-rover", "projects.json")
  const write = (relative: string, content: unknown) => {
    const file = path.join(projectDir, relative)
    mkdirSync(path.dirname(file), { recursive: true })
    writeFileSync(file, typeof content === "string" ? content : JSON.stringify(content, null, 2))
    return file
  }
  if (config !== undefined) write(".dev-rover/config.jsonc", config)
  mkdirSync(path.dirname(registryPath), { recursive: true })
  writeFileSync(registryPath, JSON.stringify({
    version: 1,
    activeProjectId: "p_project",
    projects: [{ id: "p_project", name: "project", path: projectDir, kind: "single", metadata: { repositoryCount: 1, maxDepth: 0, hasConfig: config !== undefined } }],
  }))
  return {
    root,
    home,
    xdg,
    projectDir,
    registryPath,
    env,
    projectFile: path.join(projectDir, ".dev-rover", "config.jsonc"),
    localFile: path.join(projectDir, ".dev-rover", "config.local.jsonc"),
    write,
    service: () => new ConfigEditService({ registryPath, env, home }),
  }
}

async function responseOf(service: ConfigEditService, request?: ConfigPreviewRequest): Promise<WorkflowResponse> {
  const outcome = await service.workflow("p_project", undefined, request)
  assert.equal(outcome.kind, "response")
  if (outcome.kind !== "response") throw new Error("unreachable")
  return outcome.response
}

function sortedKeys(value: object): string[] {
  return Object.keys(value).sort((left, right) => left.localeCompare(right))
}

function expectedRootKeys(shapeId: CreationShapeId): string[] {
  if (shapeId === "defaults") return ["$schema", "tracker"]
  if (shapeId === "pull-request") return ["$schema", "forge", "tracker", "vcs"]
  return ["$schema", "tracker", "vcs"]
}

function step(response: WorkflowResponse, tabId: string, stepId: string) {
  const tab = response.model.tabs.find((entry) => entry.id === tabId)
  assert.ok(tab, `tab ${tabId} exists`)
  const found = tab.steps.find((entry) => entry.id === stepId)
  assert.ok(found, `step ${stepId} exists in ${tabId}`)
  return found
}

function loop(response: WorkflowResponse, loopId: string) {
  const found = response.model.tabs.find((tab) => tab.id === "run")?.loops.find((entry) => entry.id === loopId)
  assert.ok(found, `loop ${loopId} exists`)
  return found
}

describe("workflow model from effective configuration", () => {
  it("renders all five tabs from the default draft with lanes, ordered steps, conditional/off states, loops and real values", async () => {
    const ws = workspace({ tracker: { adapter: "local-md" } })
    const response = await responseOf(ws.service())
    const model = response.model
    assert.equal(model.status, "ok")
    assert.equal(model.validation.valid, true)
    assert.deepEqual(model.tabs.map((tab) => tab.id), ["run", "review", "plan", "capture", "explore"])
    assert.deepEqual(model.tabs.map((tab) => tab.label), ["Run", "PR review", "Plan", "Capture", "Explore"])

    const run = model.tabs.find((tab) => tab.id === "run")!
    assert.deepEqual(run.lanes.map((lane) => lane.id), ["task", "main"])
    const runIds = run.steps.map((step) => step.id)
    for (const id of ["branch", "develop", "checks", "review", "push", "branch-ci", "checkpoint", "merge", "target-push", "target-ci", "release", "cleanup"]) {
      assert.ok(runIds.includes(id), `run has step ${id}`)
    }
    assert.ok(runIds.indexOf("branch") < runIds.indexOf("develop"))
    assert.ok(runIds.indexOf("develop") < runIds.indexOf("checks"))
    assert.ok(runIds.indexOf("checks") < runIds.indexOf("review"))
    assert.ok(runIds.indexOf("review") < runIds.indexOf("push"))
    assert.ok(runIds.indexOf("push") < runIds.indexOf("branch-ci"))
    assert.ok(runIds.indexOf("branch-ci") < runIds.indexOf("checkpoint"))
    assert.ok(runIds.indexOf("checkpoint") < runIds.indexOf("merge"))
    assert.ok(runIds.indexOf("merge") < runIds.indexOf("target-push"))
    assert.ok(runIds.indexOf("target-push") < runIds.indexOf("target-ci"))
    assert.ok(runIds.indexOf("target-ci") < runIds.indexOf("release"))
    assert.ok(runIds.indexOf("release") < runIds.indexOf("cleanup"))
    const expectedLanes: Record<string, string> = {
      branch: "task",
      develop: "task",
      checks: "task",
      review: "task",
      push: "task",
      "branch-ci": "task",
      checkpoint: "main",
      merge: "main",
      "target-push": "main",
      "target-ci": "main",
      release: "main",
      cleanup: "main",
    }
    for (const [id, lane] of Object.entries(expectedLanes)) {
      assert.equal(step(response, "run", id).lane, lane, `step ${id} belongs to lane ${lane}`)
    }

    const develop = step(response, "run", "develop")
    assert.match(develop.summary, /Budget 3 turns/)
    assert.match(develop.summary, /idle 15m/)
    assert.match(develop.summary, /ceiling 6h/)
    assert.match(develop.summary, /drive eco/)
    const checks = step(response, "run", "checks")
    assert.equal(checks.state, "on")
    assert.match(checks.summary, /max fixes 3/)
    assert.match(checks.summary, /timeout 30m/)
    const review = step(response, "run", "review")
    assert.equal(review.state, "on")
    assert.match(review.summary, /3 reviewers \(code, security, test\)/)
    assert.match(review.summary, /gate must-fix/)
    assert.match(step(response, "run", "branch").summary, /dev-rover\/\{id\}-\{slug\}/)
    assert.match(step(response, "run", "branch").summary, /worktrees: \.\.\/worktrees/)
    const branchCi = step(response, "run", "branch-ci")
    assert.equal(branchCi.state, "off")
    assert.match(branchCi.reason ?? "", /No CI adapter configured/)
    const targetCi = step(response, "run", "target-ci")
    assert.equal(targetCi.state, "off")
    assert.match(targetCi.reason ?? "", /No CI adapter configured/)
    const release = step(response, "run", "release")
    assert.equal(release.state, "off")
    assert.match(release.reason ?? "", /No release adapter configured/)
    const cleanup = step(response, "run", "cleanup")
    assert.equal(cleanup.state, "on")
    assert.match(cleanup.summary, /Removes worktree, local-branch, remote-branch/)
    assert.equal(step(response, "run", "merge").label, "Merge")
    assert.match(step(response, "run", "merge").summary, /ff-or-merge/)

    assert.equal(loop(response, "checks").active, true)
    assert.equal(loop(response, "checks").from, "checks")
    assert.equal(loop(response, "checks").to, "develop")
    assert.equal(loop(response, "checks").limit, "max_check_fixes: 3")
    assert.equal(loop(response, "review").active, true)
    assert.equal(loop(response, "review").from, "review")
    assert.equal(loop(response, "review").to, "develop")
    assert.match(loop(response, "review").limit ?? "", /max_dev_turns: 3/)
    assert.equal(loop(response, "branch-ci").active, false)
    assert.equal(loop(response, "branch-ci").to, "develop")
    assert.match(loop(response, "branch-ci").reason ?? "", /No CI adapter configured/)
    assert.equal(loop(response, "target-ci").active, false)
    assert.equal(loop(response, "target-ci").to, null)

    for (const tabId of ["review", "plan", "capture", "explore"]) {
      const tab = model.tabs.find((entry) => entry.id === tabId)!
      assert.ok(tab.lanes.length > 0)
      assert.ok(tab.steps.length > 0)
    }
    const fixed = step(response, "plan", "pl-draft")
    assert.equal(fixed.source, "fixed")
    assert.deepEqual(fixed.keys, [])
    assert.match(fixed.readOnlyExplanation ?? "", /fixed conversation phase/)
    const exploreFixed = step(response, "explore", "ex-talk")
    assert.equal(exploreFixed.source, "fixed")
    assert.deepEqual(exploreFixed.keys, [])
    assert.match(exploreFixed.readOnlyExplanation ?? "", /fixed conversation phase/)

    const propertyPaths = new Set(response.preview.properties.map((property) => property.path))
    for (const tab of model.tabs) {
      for (const entry of tab.steps) {
        for (const key of entry.keys) {
          assert.ok(propertyPaths.has(key), `step ${entry.id} key ${key} is a real property`)
        }
      }
    }
    assert.ok(propertyPaths.has("tracker.options.capture.fields"), "capture fields is exposed as a real key")

    const capture = model.tabs.find((tab) => tab.id === "capture")!
    const captureKeys = new Set(capture.steps.flatMap((entry) => entry.keys))
    for (const key of ["tracker.states", "tracker.states.draft", "tracker.language", "tracker.options.capture.fields", "explore.target_state"]) {
      assert.ok(captureKeys.has(key), `capture covers ${key}`)
    }
    const captureFieldsProperty = response.preview.properties.find((property) => property.path === "tracker.options.capture.fields")!
    assert.equal(captureFieldsProperty.label, "Capture fields")
    assert.equal(captureFieldsProperty.control, "list")
    assert.equal(captureFieldsProperty.redacted, false, "ordinary capture fields stay editable")
  })

  it("reflects merge, CI, release, cleanup and review changes in nodes, off states, loops and constraint messages", async () => {
    const ws = workspace({
      tracker: { adapter: "local-md" },
      vcs: { merge: { mode: "pull-request", strategy: "squash" }, push_branch: true, cleanup: ["worktree"] },
      forge: { adapter: "github" },
      ci: { adapter: "github-actions" },
      release: { adapter: "command", options: { publish: "npm run release" } },
      run: {
        local_checks: "off",
        reviewers: [],
        review_gate: "none",
        max_dev_turns: 7,
        max_check_fixes: 2,
        check_timeout: "45m",
        human_review_point: "before-push",
        ci: { run_on: ["branch", "main"], on_red_main: "revert", max_fix_turns: 4, queue_timeout: "5m", run_timeout: "20m" },
      },
    })
    const response = await responseOf(ws.service())
    assert.equal(response.preview.valid, true, JSON.stringify(response.preview.issues))
    assert.equal(step(response, "run", "merge").label, "Pull request")
    assert.match(step(response, "run", "merge").summary, /Opens a pull request on github/)
    const targetPush = step(response, "run", "target-push")
    assert.equal(targetPush.state, "off")
    assert.match(targetPush.reason ?? "", /Pull-request mode/)
    const checks = step(response, "run", "checks")
    assert.equal(checks.state, "off")
    assert.match(checks.reason ?? "", /run\.local_checks: off/)
    const review = step(response, "run", "review")
    assert.equal(review.state, "off")
    assert.match(review.reason ?? "", /run\.reviewers is empty/)
    const branchCi = step(response, "run", "branch-ci")
    assert.equal(branchCi.state, "on")
    assert.match(branchCi.summary, /github-actions/)
    assert.match(branchCi.summary, /queue 5m/)
    assert.match(branchCi.summary, /run 20m/)
    const targetCi = step(response, "run", "target-ci")
    assert.equal(targetCi.state, "on")
    assert.match(targetCi.summary, /revert/)
    assert.match(targetCi.summary, /max 4 fix turns/)
    const release = step(response, "run", "release")
    assert.equal(release.state, "on")
    assert.match(release.summary, /command/)
    const cleanup = step(response, "run", "cleanup")
    assert.equal(cleanup.state, "conditional")
    assert.match(cleanup.reason ?? "", /Cleanup is partial: local-branch, remote-branch are kept/)

    assert.equal(loop(response, "checks").active, false)
    assert.match(loop(response, "checks").reason ?? "", /Local checks are off/)
    assert.equal(loop(response, "review").active, false)
    assert.match(loop(response, "review").reason ?? "", /No independent reviewers/)
    assert.equal(loop(response, "branch-ci").active, true)
    assert.match(loop(response, "branch-ci").limit ?? "", /max_dev_turns: 7/)
    const targetLoop = loop(response, "target-ci")
    assert.equal(targetLoop.active, true)
    assert.equal(targetLoop.to, null)
    assert.match(targetLoop.label, /revert/)
    assert.equal(step(response, "run", "develop").summary.includes("Budget 7 turns"), true)

    const tabs = response.model.tabs
    for (const key of ["plan.templates", "plan.entry_states", "plan.target_state"]) {
      assert.ok(tabs.find((tab) => tab.id === "plan")!.steps.some((entry) => entry.keys.includes(key)), `plan exposes ${key}`)
    }
    for (const key of ["explore.templates.container", "explore.templates.item", "explore.target_state"]) {
      assert.ok(tabs.find((tab) => tab.id === "explore")!.steps.some((entry) => entry.keys.includes(key)), `explore exposes ${key}`)
    }

    const prReview = tabs.find((tab) => tab.id === "review")!
    assert.equal(prReview.steps.find((entry) => entry.id === "pr-address")!.state, "on")
    assert.equal(prReview.loops.length, 2)
    assert.ok(prReview.loops.every((entry) => entry.active))
  })

  it("shows active branch and target CI loops with destinations and fix-forward recovery limits", async () => {
    const ws = workspace({
      tracker: { adapter: "local-md" },
      ci: { adapter: "github-actions" },
      run: { max_dev_turns: 4, ci: { max_fix_turns: 4 } },
    })
    const response = await responseOf(ws.service())
    assert.equal(response.preview.valid, true, JSON.stringify(response.preview.issues))
    assert.equal(step(response, "run", "branch-ci").state, "on")
    assert.equal(step(response, "run", "target-ci").state, "on")
    const branchCi = loop(response, "branch-ci")
    assert.equal(branchCi.active, true)
    assert.equal(branchCi.from, "branch-ci")
    assert.equal(branchCi.to, "develop")
    assert.equal(branchCi.limit, "max_dev_turns: 4")
    assert.equal(branchCi.budgetKey, "run.max_dev_turns")
    const targetCi = loop(response, "target-ci")
    assert.equal(targetCi.active, true)
    assert.equal(targetCi.from, "target-ci")
    assert.equal(targetCi.to, "develop")
    assert.equal(targetCi.limit, "max_fix_turns: 4")
    assert.equal(targetCi.budgetKey, "run.ci.max_fix_turns")
  })

  it("reflects updated merge strategy, check fix budget, check timeout and turn timeouts in summaries and loops", async () => {
    const ws = workspace({
      tracker: { adapter: "local-md" },
      vcs: { merge: { mode: "local-merge", strategy: "squash" }, push_branch: true },
      run: {
        local_checks: "on",
        max_check_fixes: 5,
        check_timeout: "45m",
        max_dev_turns: 7,
        turn_idle_timeout: "20m",
        turn_ceiling: "8h",
        reviewers: ["code"],
      },
    })
    const response = await responseOf(ws.service())
    assert.equal(response.preview.valid, true, JSON.stringify(response.preview.issues))
    assert.match(step(response, "run", "merge").summary, /Merges with squash into target branch/)
    const checks = step(response, "run", "checks")
    assert.equal(checks.state, "on")
    assert.match(checks.summary, /max fixes 5/)
    assert.match(checks.summary, /timeout 45m/)
    const develop = step(response, "run", "develop")
    assert.match(develop.summary, /Budget 7 turns/)
    assert.match(develop.summary, /idle 20m/)
    assert.match(develop.summary, /ceiling 8h/)
    assert.equal(loop(response, "checks").limit, "max_check_fixes: 5")
    assert.equal(loop(response, "review").limit, "max_dev_turns: 7 · gate: must-fix")
  })

  it("updates the model from draft edits, explains invalid PR and branch CI combinations and blocks saving them", async () => {
    const ws = workspace({ tracker: { adapter: "local-md" } })
    const service = ws.service()
    const invalidPr = await responseOf(service, {
      edits: [
        { kind: "set", layer: "project", path: "vcs.merge.mode", value: "pull-request" },
        { kind: "set", layer: "project", path: "vcs.push_branch", value: false },
        { kind: "set", layer: "project", path: "forge.adapter", value: "none" },
      ],
    })
    assert.equal(invalidPr.preview.valid, false)
    const messages = invalidPr.preview.issues.map((issue) => issue.message)
    assert.ok(messages.some((message) => /pull requests require vcs\.push_branch: true/.test(message)))
    assert.ok(messages.some((message) => /pull-request mode requires a PR-capable forge/.test(message)))
    assert.equal(step(invalidPr, "run", "merge").label, "Pull request")
    const pushStep = step(invalidPr, "run", "push")
    assert.equal(pushStep.state, "off")

    const branchCiInvalid = await responseOf(service, {
      edits: [
        { kind: "set", layer: "project", path: "ci.adapter", value: "github-actions" },
        { kind: "set", layer: "project", path: "vcs.push_branch", value: false },
      ],
    })
    assert.equal(branchCiInvalid.preview.valid, false)
    assert.ok(branchCiInvalid.preview.issues.some((issue) => /branch CI requires vcs\.push_branch: true/.test(issue.message)))
    assert.equal(step(branchCiInvalid, "run", "branch-ci").state, "off")
    assert.match(step(branchCiInvalid, "run", "branch-ci").reason ?? "", /requires vcs\.push_branch: true/)

    const validEdits: ConfigPreviewRequest["edits"] = [
      { kind: "set", layer: "project", path: "vcs.merge.mode", value: "local-merge" },
      { kind: "set", layer: "project", path: "vcs.push_branch", value: true },
      { kind: "set", layer: "project", path: "run.local_checks", value: "off" },
      { kind: "set", layer: "project", path: "run.reviewers", value: ["security"] },
      { kind: "set", layer: "project", path: "run.review_gate", value: "all" },
      { kind: "set", layer: "project", path: "run.max_check_fixes", value: 5 },
    ]
    const draft = await responseOf(service, { edits: validEdits })
    assert.equal(draft.preview.valid, true)
    assert.equal(step(draft, "run", "checks").state, "off")
    assert.equal(step(draft, "run", "review").state, "on")
    assert.match(step(draft, "run", "review").summary, /1 reviewers \(security\) · gate all/)
    assert.equal(loop(draft, "review").active, true)
    assert.match(loop(draft, "review").limit ?? "", /gate: all/)

    const saveRequest = (edits: ConfigPreviewRequest["edits"]): ConfigSaveRequest => ({
      edits,
      expectedRevisions: invalidPr.preview.revisions,
    })
    const blocked = await service.save("p_project", undefined, saveRequest([
      { kind: "set", layer: "project", path: "vcs.merge.mode", value: "pull-request" },
      { kind: "set", layer: "project", path: "vcs.push_branch", value: false },
    ]))
    assert.equal(blocked.kind, "invalid")
    assert.equal(readFileSync(ws.projectFile, "utf8").includes("pull-request"), false, "invalid combination writes nothing")
  })

  it("moves and reflects the human checkpoint from real configuration and multi-leg rules", async () => {
    const ws = workspace({ tracker: { adapter: "local-md" } })
    const service = ws.service()
    const initial = await responseOf(service)
    const checkpoint = initial.model.tabs.find((tab) => tab.id === "run")!.checkpoint!
    assert.equal(checkpoint.value, "before-merge")
    assert.equal(checkpoint.active, true)
    assert.equal(checkpoint.slots.find((slot) => slot.value === "before-merge")!.valid, true)
    assert.equal(checkpoint.slots.find((slot) => slot.value === "before-push")!.valid, true)
    assert.equal(checkpoint.legGates[0]!.leg, "every")
    assert.equal(checkpoint.legGates[0]!.point, "before-merge")
    assert.equal(checkpoint.legGates[0]!.derived, false)
    assert.match(checkpoint.summary, /before merge/)

    const neverHalt = await responseOf(service, {
      edits: [
        { kind: "set", layer: "project", path: "run.human_review_point", value: "never" },
        { kind: "set", layer: "project", path: "run.legs", value: "halt" },
      ],
    })
    const halted = neverHalt.model.tabs.find((tab) => tab.id === "run")!.checkpoint!
    assert.equal(halted.active, false)
    assert.equal(halted.legGates[0]!.point, "before-merge")
    assert.equal(halted.legGates[0]!.derived, true)
    assert.match(halted.explanation, /legs: halt.*before-merge/)
    assert.equal(step(neverHalt, "run", "checkpoint").state, "conditional")

    const nonstop = await responseOf(service, {
      edits: [
        { kind: "set", layer: "project", path: "run.human_review_point", value: "before-push" },
        { kind: "set", layer: "project", path: "run.legs", value: "nonstop" },
      ],
    })
    const nonstopCheckpoint = nonstop.model.tabs.find((tab) => tab.id === "run")!.checkpoint!
    assert.equal(nonstopCheckpoint.value, "before-push")
    assert.equal(nonstopCheckpoint.legGates.find((gate) => gate.leg === "first")!.point, "before-push")
    assert.equal(nonstopCheckpoint.legGates.find((gate) => gate.leg === "later")!.point, "never")
    assert.equal(nonstopCheckpoint.slots.find((slot) => slot.value === "before-push")!.valid, true)

    const pr = await responseOf(service, {
      edits: [
        { kind: "set", layer: "project", path: "vcs.merge.mode", value: "pull-request" },
        { kind: "set", layer: "project", path: "vcs.push_branch", value: true },
        { kind: "set", layer: "project", path: "forge.adapter", value: "github" },
        { kind: "set", layer: "project", path: "ci.adapter", value: "github-actions" },
        { kind: "set", layer: "project", path: "run.reviewers", value: ["code"] },
        { kind: "set", layer: "project", path: "run.review_gate", value: "all" },
      ],
    })
    const prCheckpoint = pr.model.tabs.find((tab) => tab.id === "run")!.checkpoint!
    const pushSlot = prCheckpoint.slots.find((slot) => slot.value === "before-push")!
    const mergeSlot = prCheckpoint.slots.find((slot) => slot.value === "before-merge")!
    assert.equal(pushSlot.valid, false)
    assert.match(pushSlot.reason ?? "", /Pull-request mode has no direct target push/)
    assert.equal(mergeSlot.valid, true)
    assert.equal(mergeSlot.label, "Before opening the pull request")
    assert.match(mergeSlot.description, /1 independent reviewer/)
    assert.match(mergeSlot.description, /Branch CI is watched/)
    assert.ok(prCheckpoint.notes.some((note) => /Merge mode: pull-request; branch publishing: on/.test(note)))
    assert.ok(prCheckpoint.notes.some((note) => /Branch CI: watched on github-actions/.test(note)))
  })

  it("reflects vcs.push_branch: false in checkpoint slots, notes and the before-merge fallback step", async () => {
    const ws = workspace({ tracker: { adapter: "local-md" } })
    const service = ws.service()
    const withReviewers = await responseOf(service, {
      edits: [
        { kind: "set", layer: "project", path: "vcs.push_branch", value: false },
        { kind: "set", layer: "project", path: "run.reviewers", value: ["code"] },
      ],
    })
    assert.equal(withReviewers.preview.valid, true, JSON.stringify(withReviewers.preview.issues))
    const reviewedCheckpoint = withReviewers.model.tabs.find((tab) => tab.id === "run")!.checkpoint!
    const pushSlot = reviewedCheckpoint.slots.find((slot) => slot.value === "before-push")!
    assert.equal(pushSlot.valid, true)
    assert.match(pushSlot.description, /before pushing target branch to origin/)
    assert.match(pushSlot.description, /stays local because vcs\.push_branch is false/)
    assert.ok(reviewedCheckpoint.notes.some((note) => /Merge mode: local-merge; branch publishing: off\./.test(note)))
    assert.equal(reviewedCheckpoint.slots.find((slot) => slot.value === "before-merge")!.afterStepId, "review")
    assert.equal(step(withReviewers, "run", "push").state, "off")

    const withoutReviewers = await responseOf(service, {
      edits: [
        { kind: "set", layer: "project", path: "vcs.push_branch", value: false },
        { kind: "set", layer: "project", path: "run.reviewers", value: [] },
      ],
    })
    const soloCheckpoint = withoutReviewers.model.tabs.find((tab) => tab.id === "run")!.checkpoint!
    assert.equal(soloCheckpoint.slots.find((slot) => slot.value === "before-merge")!.afterStepId, "develop")
  })

  it("derives the provenance lens from server metadata and resetting removes the project override", async () => {
    const ws = workspace({ tracker: { adapter: "local-md" }, run: { max_dev_turns: 5 } })
    writeFileSync(ws.localFile, JSON.stringify({ run: { review_gate: "none" } }))
    ws.write("package.json", JSON.stringify({ name: "demo", scripts: { test: "node --test", build: "tsc -p ." } }))
    const service = ws.service()
    const response = await responseOf(service)
    const origins = new Map(response.model.provenance.map((entry) => [entry.path, entry]))
    const turns = origins.get("run.max_dev_turns")!
    assert.equal(turns.origin, "explicit")
    assert.equal(turns.layer, "project")
    assert.equal(turns.resetAvailable, true)
    assert.equal(origins.get("run.review_gate")!.origin, "inherited")
    assert.equal(origins.get("run.turn_ceiling")!.origin, "default")
    assert.equal(origins.get("checks")!.origin, "detected", "detected checks come from repository detection")
    assert.ok(response.model.lensCounts.explicit > 0)
    assert.ok(response.model.lensCounts.inherited > 0)
    assert.ok(response.model.lensCounts.detected > 0)
    assert.ok(response.model.lensCounts.default > 0)

    const reset = await responseOf(service, {
      edits: [{ kind: "remove", layer: "project", path: "run.max_dev_turns" }],
    })
    const resetEntry = reset.model.provenance.find((entry) => entry.path === "run.max_dev_turns")!
    assert.equal(resetEntry.origin, "default")
    assert.equal(reset.preview.properties.find((property) => property.path === "run.max_dev_turns")!.value, 3)
  })

  it("never returns credential-named capture keys or resolved substitutions in the workflow response", async () => {
    const captureSecret = "resolved-capture-secret-42"
    const summarySecret = "resolved-summary-secret-99"
    const plainCredential = "plain-capture-credential-77"
    const ws = workspace({
      tracker: {
        adapter: "local-md",
        options: {
          capture: {
            fields: [
              { key: "sprint", prompt: "Which sprint is {env:DEV_ROVER_CAPTURE_SECRET}?", token: plainCredential },
              { key: "{env:DEV_ROVER_CAPTURE_SECRET}", prompt: "Who owns it?" },
            ],
          },
        },
        states: { draft: "{env:DEV_ROVER_SUMMARY_SECRET}" },
        language: "{env:DEV_ROVER_SUMMARY_SECRET}",
      },
      vcs: { branch: "{env:DEV_ROVER_SUMMARY_SECRET}" },
      pr: { language: "{env:DEV_ROVER_SUMMARY_SECRET}", "dev-rover-signature": "{env:DEV_ROVER_SUMMARY_SECRET}" },
      plan: { templates: { "*": "{env:DEV_ROVER_SUMMARY_SECRET}" } },
      explore: { templates: { container: "{env:DEV_ROVER_SUMMARY_SECRET}", item: "{env:DEV_ROVER_SUMMARY_SECRET}" } },
    })
    ws.env.DEV_ROVER_CAPTURE_SECRET = captureSecret
    ws.env.DEV_ROVER_SUMMARY_SECRET = summarySecret
    const service = ws.service()
    for (const response of [
      await responseOf(service),
      await responseOf(service, { edits: [{ kind: "set", layer: "project", path: "run.max_dev_turns", value: 4 }] }),
    ]) {
      const serialized = JSON.stringify(response)
      for (const secret of [captureSecret, summarySecret, plainCredential]) {
        assert.equal(serialized.includes(secret), false, `workflow response never exposes ${secret}`)
      }
      assert.match(serialized, /\[redacted\]/)
      const captureFields = response.preview.properties.find((property) => property.path === "tracker.options.capture.fields")!
      assert.deepEqual(captureFields.value, [
        { key: "sprint", prompt: "Which sprint is [redacted]?", token: "[redacted]" },
        { key: "[redacted]", prompt: "Who owns it?" },
      ])
      assert.equal(captureFields.redacted, true, "redacted capture fields cannot be edited in the browser")
      assert.equal(JSON.stringify(captureFields.provenance).includes(plainCredential), false)
      assert.match(step(response, "run", "branch").summary, /\[redacted\]/)
      assert.match(step(response, "review", "pr-reply").summary, /\[redacted\]/)
      assert.match(step(response, "plan", "pl-write").summary, /\[redacted\]/)
      assert.match(step(response, "capture", "cp-fields").summary, /\[redacted\]/)
      assert.match(step(response, "capture", "cp-language").summary, /\[redacted\]/)
      assert.match(step(response, "capture", "cp-mark").summary, /\[redacted\]/)
      assert.match(step(response, "explore", "ex-split").summary, /\[redacted\]/)
    }
  })

  it("keeps non-redacted capture fields editable when another tracker option is redacted", async () => {
    const ws = workspace({
      tracker: {
        adapter: "local-md",
        options: {
          token: "plain-tracker-token-63",
          capture: { fields: [{ key: "sprint", prompt: "Which sprint?" }] },
        },
      },
    })
    const response = await responseOf(ws.service())
    const serialized = JSON.stringify(response)
    assert.equal(serialized.includes("plain-tracker-token-63"), false)
    const captureFields = response.preview.properties.find((property) => property.path === "tracker.options.capture.fields")!
    assert.deepEqual(captureFields.value, [{ key: "sprint", prompt: "Which sprint?" }])
    assert.equal(captureFields.redacted, false)
  })

  it("offers five creation shapes that write only their real keys, defaults leaves values inherited and blank blocks save until tracker.adapter is set", async () => {
    const ws = workspace()
    const service = ws.service()
    const base = await responseOf(service)
    assert.equal(base.model.status, "unconfigured")
    assert.equal(base.model.creation.available, true)
    const shapes = base.model.creation.shapes
    assert.deepEqual(shapes.map((shape) => shape.id), ["local-branch", "pushed-branch", "pull-request", "defaults", "blank"])
    const propertyPaths = new Set(base.preview.properties.map((property) => property.path))
    for (const shape of shapes) {
      for (const edit of shape.edits) {
        assert.ok(propertyPaths.has(edit.path), `shape ${shape.id} edit ${edit.path} is a real key`)
      }
    }
    const byId = new Map(shapes.map((shape) => [shape.id, shape]))
    assert.deepEqual(byId.get("local-branch")!.edits, [
      { kind: "set", layer: "project", path: "vcs.merge.mode", value: "local-merge" },
      { kind: "set", layer: "project", path: "vcs.push_branch", value: false },
    ])
    assert.deepEqual(byId.get("pushed-branch")!.edits, [
      { kind: "set", layer: "project", path: "vcs.merge.mode", value: "local-merge" },
      { kind: "set", layer: "project", path: "vcs.push_branch", value: true },
    ])
    assert.deepEqual(byId.get("pull-request")!.edits, [
      { kind: "set", layer: "project", path: "vcs.merge.mode", value: "pull-request" },
      { kind: "set", layer: "project", path: "vcs.push_branch", value: true },
      { kind: "set", layer: "project", path: "forge.adapter", value: "github" },
    ])
    assert.deepEqual(byId.get("defaults")!.edits, [])
    assert.equal(byId.get("defaults")!.saveable, false)
    assert.match(byId.get("defaults")!.reason ?? "", /tracker\.adapter/)
    assert.deepEqual(byId.get("blank")!.edits, [])
    assert.equal(byId.get("blank")!.saveable, false)
    assert.match(byId.get("blank")!.reason ?? "", /tracker\.adapter/)

    const previewShape = async (shapeId: CreationShapeId, extraEdits: ConfigPreviewRequest["edits"] = []) => {
      const shape = byId.get(shapeId)!
      const request: ConfigPreviewRequest = { edits: [...shape.edits, ...extraEdits], createInitial: true, creationShape: shape.id }
      const response = await responseOf(service, request)
      return { shape, request, response }
    }

    const blank = await previewShape("blank")
    assert.equal(blank.response.preview.valid, false)
    assert.ok(blank.response.preview.issues.some((issue) => issue.path === "tracker.adapter" && /no tracker configured/.test(issue.message)))
    const blankSavedBlocked = await service.save("p_project", undefined, {
      edits: blank.request.edits,
      createInitial: true,
      creationShape: "blank",
      expectedRevisions: blank.response.preview.revisions,
    })
    assert.equal(blankSavedBlocked.kind, "invalid")
    assert.equal(existsSync(ws.projectFile), false, "blocked blank writes nothing")

    const defaults = await previewShape("defaults")
    assert.equal(defaults.response.preview.valid, false)
    assert.ok(defaults.response.preview.issues.some((issue) => issue.path === "tracker.adapter" && /no tracker configured/.test(issue.message)))
    const defaultsSavedBlocked = await service.save("p_project", undefined, {
      edits: defaults.request.edits,
      createInitial: true,
      creationShape: "defaults",
      expectedRevisions: defaults.response.preview.revisions,
    })
    assert.equal(defaultsSavedBlocked.kind, "invalid")
    assert.equal(existsSync(ws.projectFile), false, "blocked defaults writes nothing")

    const blankWithAdapter = await previewShape("blank", [{ kind: "set", layer: "project", path: "tracker.adapter", value: "local-md" }])
    assert.equal(blankWithAdapter.response.preview.valid, true)
    const blankSaved = await service.save("p_project", undefined, {
      edits: blankWithAdapter.request.edits,
      createInitial: true,
      creationShape: "blank",
      expectedRevisions: blankWithAdapter.response.preview.revisions,
    })
    assert.equal(blankSaved.kind, "response")
    const blankOnDisk = JSON.parse(readFileSync(ws.projectFile, "utf8")) as Record<string, unknown>
    assert.deepEqual(sortedKeys(blankOnDisk), ["$schema", "tracker"])
    assert.deepEqual(sortedKeys(blankOnDisk.tracker as object), ["adapter"])
    assert.equal("run" in blankOnDisk, false, "blank never materialises defaults")
  })

  it("previews and saves local, pushed, pull-request and defaults shapes with exact keys and inherited defaults", async () => {
    for (const [shapeId, expectedVcs] of [
      ["local-branch", { mergeMode: "local-merge", pushBranch: false, forge: undefined }],
      ["pushed-branch", { mergeMode: "local-merge", pushBranch: true, forge: undefined }],
      ["pull-request", { mergeMode: "pull-request", pushBranch: true, forge: "github" }],
      ["defaults", { mergeMode: undefined, pushBranch: undefined, forge: undefined }],
    ] as const) {
      const ws = workspace()
      const service = ws.service()
      const base = await responseOf(service)
      const shape = base.model.creation.shapes.find((entry) => entry.id === shapeId)!
      const edits = shapeId === "defaults"
        ? [...shape.edits, { kind: "set" as const, layer: "project" as const, path: "tracker.adapter", value: "local-md" }]
        : shape.edits
      const preview = await responseOf(service, { edits, createInitial: true, creationShape: shape.id as CreationShapeId })
      assert.equal(preview.preview.valid, true, `${shapeId}: ${JSON.stringify(preview.preview.issues)}`)
      assert.equal(preview.preview.affectedFiles.some((file) => file.layer === "project"), true)
      const saved = await service.save("p_project", undefined, {
        edits,
        createInitial: true,
        creationShape: shape.id,
        expectedRevisions: preview.preview.revisions,
      })
      assert.equal(saved.kind, "response")
      if (saved.kind !== "response" || saved.response.status !== "saved") continue
      const onDisk = JSON.parse(readFileSync(ws.projectFile, "utf8")) as Record<string, unknown>
      assert.deepEqual(sortedKeys(onDisk), expectedRootKeys(shapeId))
      assert.equal(onDisk.$schema, "https://raw.githubusercontent.com/fabioformosa/dev-rover/main/schema/config.schema.json")
      assert.equal((onDisk.tracker as { adapter: string }).adapter, "local-md")
      const vcs = onDisk.vcs as { merge?: { mode?: string }; push_branch?: boolean } | undefined
      assert.equal(vcs?.merge?.mode, expectedVcs.mergeMode)
      assert.equal(vcs?.push_branch, expectedVcs.pushBranch)
      if (expectedVcs.forge !== undefined) {
        assert.equal((onDisk.forge as { adapter: string }).adapter, expectedVcs.forge)
      }
      assert.equal("run" in onDisk, false, `${shapeId} writes no workflow overrides`)
      const reloaded = await responseOf(service)
      assert.equal(reloaded.model.status, "ok")
      assert.equal(reloaded.model.validation.valid, true)
      const turns = reloaded.preview.properties.find((property) => property.path === "run.max_dev_turns")!
      assert.equal(turns.value, 3, "inherited default still applies after reload")
      assert.equal(turns.source, "default")
      assert.equal(reloaded.model.creation.available, false)
    }
  })
})
