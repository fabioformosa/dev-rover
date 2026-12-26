import assert from "node:assert/strict"
import { mkdirSync, writeFileSync } from "node:fs"
import path from "node:path"
import { describe, it } from "node:test"
import { resolveWorktreeChecks, type CheckConfig, type ConfigIssue } from "../../src/config/index.ts"
import { normalizeCommand } from "../../src/engine/ledger.ts"
import { resumeRun, startRun } from "../../src/engine/engine.ts"
import type { WorkerRole } from "../../src/engine/types.ts"
import { done, go, harness, testConfig } from "../support/fakes.ts"
import { tempDir } from "../support/temp.ts"

const REVIEW_ROLES: WorkerRole[] = ["reviewer.code", "reviewer.security", "reviewer.test", "coordinator"]

const FIVE: CheckConfig[] = [
  { id: "test", run: "npm test" },
  { id: "build", run: "npm run build" },
  { id: "typecheck", run: "npm run typecheck" },
  { id: "lint", run: "npm run lint" },
  { id: "docs", run: "npm run docs" },
]

const SEVEN: CheckConfig[] = [
  ...FIVE,
  { id: "e2e", run: "npm run e2e" },
  { id: "audit", run: "npm run audit" },
]

const SIX = SEVEN.filter((check) => check.id !== "audit")

/** The task worktree of the default repository as the fake git creates it under a real root. */
function worktreeDir(root: string): string {
  return path.join(root, "ABC-1", "app")
}

function writeWorktreeFile(root: string, file: string, contents: string): void {
  const target = path.join(worktreeDir(root), file)
  mkdirSync(path.dirname(target), { recursive: true })
  writeFileSync(target, contents)
}

function writeWorktreeChecks(root: string, checks: CheckConfig[]): void {
  writeWorktreeFile(root, path.join(".dev-rover", "repo.jsonc"), JSON.stringify({ checks }, null, 2))
}

function pairs(checks: CheckConfig[]): Array<[string, string]> {
  return checks.map((check) => [check.id, check.run])
}

function warningMessages(h: ReturnType<typeof harness>): string[] {
  return h.events.flatMap((event) => (event.type === "warning" ? [event.message] : []))
}

describe("run — declared checks come from the worktree", () => {
  it("runs the seven checks the worktree declares, not the five of main, and gives every reviewer and the coordinator one verified entry each", async () => {
    const root = tempDir("dev-rover-worktree-checks-")
    writeWorktreeChecks(root, SEVEN)
    const h = harness({ workspaceRoot: root, config: testConfig((config) => { config.checks = FIVE }) })

    const state = await startRun(h.deps, "ABC-1")

    assert.equal(state.status, "done")
    assert.equal(h.checks.calls, 1)
    assert.deepEqual(pairs(h.checks.lists[0]!), pairs(SEVEN))
    for (const role of REVIEW_ROLES) {
      const verified = h.worker.callsOf(role)[0]!.brief.verified!
      assert.equal(verified.length, 7, role)
      assert.deepEqual(pairs(verified.map((entry) => ({ id: entry.check, run: entry.command }))), pairs(SEVEN), role)
      assert.ok(verified.every((entry) => entry.fingerprint === "edit1"), role)
    }
  })

  it("stops running a removed check after an alignment merge, prunes its green and drops it from verified", async () => {
    const root = tempDir("dev-rover-worktree-checks-")
    writeWorktreeChecks(root, SEVEN)
    const h = harness({ workspaceRoot: root, config: testConfig((config) => { config.checks = FIVE }) })
    h.git.mergeQueue = [{ kind: "conflict", files: ["src/export.ts"], base: "main0" }, { kind: "merge-commit", sha: "mc1" }]
    h.worker.script("dev", done(), () => {
      writeWorktreeChecks(root, SIX)
      return done()
    })

    const state = await startRun(h.deps, "ABC-1")

    assert.equal(state.status, "done")
    assert.equal(h.checks.calls, 3, "the gate ran before and after the alignment, and the post-merge check ran the new list")
    assert.deepEqual(pairs(h.checks.lists[0]!), pairs(SEVEN))
    assert.deepEqual(pairs(h.checks.lists[1]!), pairs(SIX))
    assert.deepEqual(pairs(h.checks.lists[2]!), pairs(SIX))
    const removed = normalizeCommand("npm run audit")
    assert.equal(state.greens?.["."]?.[removed], undefined, "the removed check left no green behind")
    assert.ok(!Object.keys(state.greens?.["."] ?? {}).includes(removed))
    assert.deepEqual(Object.keys(state.greens?.["."] ?? {}).toSorted((left, right) => left.localeCompare(right)), SIX.map((check) => normalizeCommand(check.run)).toSorted((left, right) => left.localeCompare(right)))
    const verified = h.worker.callsOf("reviewer.code")[1]!.brief.verified!
    assert.deepEqual(pairs(verified.map((entry) => ({ id: entry.check, run: entry.command }))), pairs(SIX))
    assert.ok(!verified.some((entry) => entry.command === "npm run audit"))
  })

  it("runs a modified check after an alignment merge, prunes the old command and reports the new id and command as verified", async () => {
    const root = tempDir("dev-rover-worktree-checks-")
    writeWorktreeChecks(root, SEVEN)
    const h = harness({ workspaceRoot: root, config: testConfig((config) => { config.checks = FIVE }) })
    h.git.mergeQueue = [{ kind: "conflict", files: ["src/export.ts"], base: "main0" }, { kind: "merge-commit", sha: "mc1" }]
    const modified = SEVEN.map((check) => (check.id === "lint" ? { id: "lint-strict", run: "npm run lint:strict" } : check))
    h.worker.script("dev", done(), () => {
      writeWorktreeChecks(root, modified)
      return done()
    })

    const state = await startRun(h.deps, "ABC-1")

    assert.equal(state.status, "done")
    assert.equal(h.checks.calls, 3, "the gate ran before and after the alignment, and the post-merge check ran the new list")
    assert.ok(h.checks.lists[0]!.some((check) => check.id === "lint" && check.run === "npm run lint"))
    assert.ok(h.checks.lists[1]!.some((check) => check.id === "lint-strict" && check.run === "npm run lint:strict"))
    assert.ok(!h.checks.lists[1]!.some((check) => check.run === "npm run lint"))
    assert.ok(h.checks.lists[2]!.some((check) => check.id === "lint-strict" && check.run === "npm run lint:strict"))
    assert.ok(!h.checks.lists[2]!.some((check) => check.run === "npm run lint"))
    const oldCommand = normalizeCommand("npm run lint")
    assert.equal(state.greens?.["."]?.[oldCommand], undefined, "the old command's green is pruned")
    assert.ok(state.greens?.["."]?.[normalizeCommand("npm run lint:strict")], "the new command is recorded")
    const verified = h.worker.callsOf("reviewer.code")[1]!.brief.verified!
    const lint = verified.find((entry) => entry.check === "lint-strict")
    assert.ok(lint, "verified reports the new check id")
    assert.equal(lint.command, "npm run lint:strict")
    assert.equal(lint.fingerprint, "edit2")
    assert.ok(!verified.some((entry) => entry.check === "lint" || entry.command === "npm run lint"))
  })

  it("stops before any check or reviewer when the worktree check file is invalid, naming repository, file and issues", async () => {
    const root = tempDir("dev-rover-worktree-checks-")
    writeWorktreeFile(root, path.join(".dev-rover", "repo.jsonc"), JSON.stringify({ checks: [{ id: "test" }] }, null, 2))
    const h = harness({ workspaceRoot: root, config: testConfig((config) => { config.checks = FIVE }) })

    const state = await startRun(h.deps, "ABC-1")

    assert.equal(state.status, "stopped")
    assert.equal(h.checks.calls, 0, "no check ran")
    assert.equal(h.worker.callsOf("reviewer.code").length, 0, "no reviewer was called")
    assert.equal(h.worker.callsOf("coordinator").length, 0, "no coordinator was called")
    const reason = state.stopReason ?? ""
    assert.match(reason, /^the project \(\.\): the worktree check file .*\.dev-rover[\\/]repo\.jsonc is invalid: /)
    assert.match(reason, /checks\.0\.run|run/)
  })

  it("stops before any check or reviewer when the worktree check file is malformed JSONC", async () => {
    const root = tempDir("dev-rover-worktree-checks-")
    writeWorktreeFile(root, path.join(".dev-rover", "repo.jsonc"), "{ \"checks\": [ ")
    const h = harness({ workspaceRoot: root, config: testConfig((config) => { config.checks = FIVE }) })

    const state = await startRun(h.deps, "ABC-1")

    assert.equal(state.status, "stopped")
    assert.equal(h.checks.calls, 0)
    assert.equal(h.worker.callsOf("reviewer.code").length, 0)
    assert.match(state.stopReason ?? "", /\.dev-rover[\\/]repo\.jsonc/)
    assert.match(state.stopReason ?? "", /invalid JSONC/)
  })

  it("stops before any check or reviewer when the worktree check file is unreadable", async () => {
    const root = tempDir("dev-rover-worktree-checks-")
    mkdirSync(path.join(worktreeDir(root), ".dev-rover", "repo.jsonc"), { recursive: true })
    const h = harness({ workspaceRoot: root, config: testConfig((config) => { config.checks = FIVE }) })

    const state = await startRun(h.deps, "ABC-1")

    assert.equal(state.status, "stopped")
    assert.equal(h.checks.calls, 0)
    assert.equal(h.worker.callsOf("reviewer.code").length, 0)
    assert.match(state.stopReason ?? "", /\.dev-rover[\\/]repo\.jsonc/)
    assert.match(state.stopReason ?? "", /cannot read|EISDIR/)
  })

  it("never leaks resolved env secrets or outside file contents into the stop reason or tracker comment when the worktree check file is invalid", async () => {
    const root = tempDir("dev-rover-worktree-checks-")
    const secret = "super-secret-env-value-120-".repeat(4)
    const outsideContent = "outside-file-secret-content-120"
    const outsideFile = path.join(root, "outside-secret.txt")
    writeFileSync(outsideFile, outsideContent)
    const projectDir = path.join(root, "main")
    mkdirSync(path.join(projectDir, ".dev-rover"), { recursive: true })
    writeFileSync(path.join(projectDir, ".dev-rover", "config.jsonc"), JSON.stringify({ tracker: { adapter: "local-md" } }, null, 2))
    writeWorktreeFile(root, path.join(".dev-rover", "repo.jsonc"), JSON.stringify({
      checks: [
        { id: "test", run: "npm test", timeout: "{env:SOME_SECRET}" },
        { id: "build", run: "npm run build", timeout: `{file:${outsideFile}}` },
      ],
    }, null, 2))
    const seen: string[] = []
    const h = harness({
      workspaceRoot: root,
      config: testConfig((config) => { config.checks = FIVE }),
      worktreeChecks: (_repo, worktree) => resolveWorktreeChecks({
        projectDir,
        worktree,
        env: { SOME_SECRET: secret },
        userConfigPath: path.join(projectDir, "no-user-config.jsonc"),
        onSubstitution: (value) => seen.push(value),
      }),
    })

    const state = await startRun(h.deps, "ABC-1")

    assert.equal(state.status, "stopped")
    assert.equal(h.checks.calls, 0, "no check ran")
    assert.equal(h.worker.callsOf("reviewer.code").length, 0, "no reviewer was called")
    assert.equal(h.worker.callsOf("coordinator").length, 0, "no coordinator was called")
    assert.ok(seen.includes(secret), "the caller's onSubstitution still receives resolved values")
    assert.equal(seen.includes(outsideContent), false, "the file outside the worktree was never read")
    const reason = state.stopReason ?? ""
    assert.match(reason, /^the project \(\.\): the worktree check file .*\.dev-rover[\\/]repo\.jsonc is invalid: /)
    assert.match(reason, /checks\.0\.timeout/)
    assert.match(reason, /checks\.1\.timeout/)
    assert.equal(reason.includes(secret), false, `the stop reason leaked the env secret: ${reason}`)
    assert.equal(reason.includes(secret.slice(0, 80)), false, `the stop reason leaked the truncated env secret: ${reason}`)
    assert.equal(reason.includes(outsideContent), false, `the stop reason leaked the outside file content: ${reason}`)
    const stopped = h.tracker.comments.filter((comment) => comment.marker === "Stopped").map((comment) => comment.body).join("\n")
    assert.match(stopped, /the worktree check file/)
    assert.equal(stopped.includes(secret), false, `the tracker comment leaked the env secret: ${stopped}`)
    assert.equal(stopped.includes(secret.slice(0, 80)), false, `the tracker comment leaked the truncated env secret: ${stopped}`)
    assert.equal(stopped.includes(outsideContent), false, `the tracker comment leaked the outside file content: ${stopped}`)
  })

  it("keeps a secret used as a check id out of the issues, stop reason and tracker comment when its timeout exceeds the ceiling", async () => {
    const root = tempDir("dev-rover-worktree-checks-")
    const secret = "abc123secret456deadbeef7890"
    const projectDir = path.join(root, "main")
    mkdirSync(path.join(projectDir, ".dev-rover"), { recursive: true })
    writeFileSync(path.join(projectDir, ".dev-rover", "config.jsonc"), JSON.stringify({
      tracker: { adapter: "local-md" },
      limits: { "run.check_timeout": { max: "1h" } },
    }, null, 2))
    writeWorktreeFile(root, path.join(".dev-rover", "repo.jsonc"), JSON.stringify({
      checks: [{ id: "{env:CHECK_SECRET}", run: "npm test", timeout: "99h" }],
    }, null, 2))
    let issues: ConfigIssue[] = []
    const h = harness({
      workspaceRoot: root,
      config: testConfig((config) => { config.checks = FIVE }),
      worktreeChecks: (_repo, worktree) => {
        const resolved = resolveWorktreeChecks({
          projectDir,
          worktree,
          env: { CHECK_SECRET: secret },
          userConfigPath: path.join(projectDir, "no-user-config.jsonc"),
        })
        if (!resolved.ok) issues = resolved.issues
        return resolved
      },
    })

    const state = await startRun(h.deps, "ABC-1")

    assert.equal(state.status, "stopped")
    assert.equal(h.checks.calls, 0, "no check ran")
    assert.equal(h.worker.callsOf("reviewer.code").length, 0, "no reviewer was called")
    assert.ok(issues.some((issue) => /not allowed by the project limits/.test(issue.message)), `issues: ${JSON.stringify(issues)}`)
    assert.equal(JSON.stringify(issues).includes(secret), false, `the returned issues leaked the secret: ${JSON.stringify(issues)}`)
    const reason = state.stopReason ?? ""
    assert.match(reason, /the worktree check file .*\.dev-rover[\\/]repo\.jsonc is invalid: /)
    assert.match(reason, /not allowed by the project limits/)
    assert.equal(reason.includes(secret), false, `the stop reason leaked the secret: ${reason}`)
    const stopped = h.tracker.comments.filter((comment) => comment.marker === "Stopped").map((comment) => comment.body).join("\n")
    assert.match(stopped, /the worktree check file/)
    assert.equal(stopped.includes(secret), false, `the tracker comment leaked the secret: ${stopped}`)
  })

  it("accepts a worktree without a check file through the normal layering and runs checks derived from the worktree", async () => {
    const root = tempDir("dev-rover-worktree-checks-")
    writeWorktreeFile(root, "package.json", JSON.stringify({ scripts: { test: "vitest" } }, null, 2))
    const h = harness({ workspaceRoot: root, config: testConfig((config) => { config.checks = [] }) })

    const state = await startRun(h.deps, "ABC-1")

    assert.equal(state.status, "done")
    assert.deepEqual(pairs(h.checks.lists[0]!), [["test", "npm test"]])
    assert.deepEqual(pairs(h.worker.callsOf("reviewer.code")[0]!.brief.verified!.map((entry) => ({ id: entry.check, run: entry.command }))), [["test", "npm test"]])
  })

  it("uses the worktree list over launch answers and warns that the answers were ignored", async () => {
    const root = tempDir("dev-rover-worktree-checks-")
    writeWorktreeChecks(root, SEVEN)
    const h = harness({ workspaceRoot: root, config: testConfig((config) => { config.checks = FIVE }) })

    const state = await startRun(h.deps, "ABC-1", { answers: { ".": { checks: FIVE } } })

    assert.equal(state.status, "done")
    assert.deepEqual(pairs(h.checks.lists[0]!), pairs(SEVEN))
    const warnings = warningMessages(h)
    assert.ok(
      warnings.some((message) =>
        message.startsWith("the project (.): the checks in ") &&
        /\.dev-rover[\\/]repo\.jsonc/.test(message) &&
        message.includes("superseded the checks answered at launch") &&
        message.includes("the launch answers were ignored")),
      `expected a precedence warning naming the repository, got: ${JSON.stringify(warnings)}`,
    )
  })

  it("uses launch answers when the worktree has no check file at all", async () => {
    const root = tempDir("dev-rover-worktree-checks-")
    const lint = { id: "lint", run: "make lint" }
    const h = harness({ workspaceRoot: root, config: testConfig((config) => { config.checks = [] }) })

    const state = await startRun(h.deps, "ABC-1", { answers: { ".": { checks: [lint] } } })

    assert.equal(state.status, "done")
    assert.deepEqual(h.checks.lists[0], [lint])
    assert.ok(!warningMessages(h).some((message) => /launch answers/i.test(message)))
  })

  it("keeps the worktree checks across a stop right after the checks step and resumes without re-running green checks", async () => {
    const root = tempDir("dev-rover-worktree-checks-")
    writeWorktreeChecks(root, SEVEN)
    const h = harness({ workspaceRoot: root, config: testConfig((config) => { config.checks = FIVE }) })
    const controller = new AbortController()
    const run = h.checks.run.bind(h.checks)
    h.checks.run = async (workspace, checks, timeouts) => {
      const results = await run(workspace, checks, timeouts)
      controller.abort()
      return results
    }

    const stopped = await startRun({ ...h.deps, signal: controller.signal }, "ABC-1")

    assert.equal(stopped.status, "stopped")
    assert.equal(stopped.step, "review")
    assert.equal(h.checks.calls, 1)
    assert.equal(stopped.reviews, undefined)

    const resumed = await resumeRun(h.deps, "ABC-1")

    assert.equal(resumed.status, "done")
    assert.equal(h.checks.calls, 1, "the green checks were not run again")
    assert.equal(h.worker.callsOf("reviewer.code").length, 1)
    const verified = h.worker.callsOf("reviewer.code")[0]!.brief.verified!
    assert.deepEqual(pairs(verified.map((entry) => ({ id: entry.check, run: entry.command }))), pairs(SEVEN))
    assert.ok(verified.every((entry) => entry.fingerprint === "edit1"))
  })

  it("keeps identical verified entries on resume and never re-runs a green check", async () => {
    const root = tempDir("dev-rover-worktree-checks-")
    writeWorktreeChecks(root, SEVEN)
    const h = harness({ workspaceRoot: root, config: testConfig((config) => { config.checks = FIVE }) })
    h.worker.script("coordinator", { status: "BLOCKED", summary: "a decision is missing", blocker: "which format?", action: "decide the format" }, go())

    const stopped = await startRun(h.deps, "ABC-1")
    assert.equal(stopped.status, "stopped")
    const before = h.worker.callsOf("coordinator")[0]!.brief.verified!
    assert.equal(before.length, 7)
    assert.equal(stopped.reviews?.repos?.["."]?.checks?.length, 7)

    const resumed = await resumeRun(h.deps, "ABC-1")

    assert.equal(resumed.status, "done")
    assert.equal(h.checks.calls, 1, "the green checks were not run again")
    assert.equal(h.worker.callsOf("reviewer.code").length, 1, "the reviewers that answered were not asked again")
    const after = h.worker.callsOf("coordinator")[1]!.brief.verified!
    assert.deepEqual(after, before)
    assert.equal(resumed.reviews?.repos?.["."]?.checks?.length, 7)
  })

  it("resolves the worktree checks again on a merge commit and runs the list the merge brought", async () => {
    const root = tempDir("dev-rover-worktree-checks-")
    writeWorktreeChecks(root, SEVEN)
    const h = harness({ workspaceRoot: root, config: testConfig((config) => { config.checks = FIVE }) })
    h.git.mergeQueue = [{ kind: "merge-commit", sha: "mc1" }]
    const modified = SEVEN.map((check) => (check.id === "lint" ? { id: "lint-strict", run: "npm run lint:strict" } : check))
    const merge = h.git.merge.bind(h.git)
    h.git.merge = async (workspace, mainBranch) => {
      const result = await merge(workspace, mainBranch)
      if (result.kind === "merge-commit") writeWorktreeChecks(root, modified)
      return result
    }

    const state = await startRun(h.deps, "ABC-1")

    assert.equal(state.status, "done", state.stopReason ?? "")
    assert.equal(h.checks.calls, 2)
    assert.deepEqual(pairs(h.checks.lists[0]!), pairs(SEVEN))
    assert.deepEqual(pairs(h.checks.lists[1]!), pairs(modified))
    assert.equal(state.greens?.["."]?.[normalizeCommand("npm run lint")], undefined, "the old command's green is pruned at the merge")
    assert.ok(state.greens?.["."]?.[normalizeCommand("npm run lint:strict")], "the new command is recorded at the merge")
  })

  it("stops before running any post-merge check when the merge brings an invalid worktree check file", async () => {
    const root = tempDir("dev-rover-worktree-checks-")
    writeWorktreeChecks(root, SEVEN)
    const h = harness({ workspaceRoot: root, config: testConfig((config) => { config.checks = FIVE }) })
    h.git.mergeQueue = [{ kind: "merge-commit", sha: "mc1" }]
    const merge = h.git.merge.bind(h.git)
    h.git.merge = async (workspace, mainBranch) => {
      const result = await merge(workspace, mainBranch)
      if (result.kind === "merge-commit") {
        writeWorktreeFile(root, path.join(".dev-rover", "repo.jsonc"), JSON.stringify({ checks: [{ id: "test" }] }, null, 2))
      }
      return result
    }

    const state = await startRun(h.deps, "ABC-1")

    assert.equal(state.status, "stopped")
    assert.equal(h.checks.calls, 1, "only the pre-merge checks ran")
    assert.equal(h.git.pushes.length, 0, "nothing was pushed")
    const reason = state.stopReason ?? ""
    assert.match(reason, /^the project \(\.\): the worktree check file .*\.dev-rover[\\/]repo\.jsonc is invalid: /)
    assert.match(reason, /checks\.0\.run|run/)
  })
})

describe("run — preflight stays on the main checkout", () => {
  it("stops on a blocking readiness before creating the worktree, whatever the worktree check file would declare", async () => {
    const root = tempDir("dev-rover-worktree-checks-")
    writeWorktreeChecks(root, SEVEN)
    const h = harness({
      workspaceRoot: root,
      config: testConfig((config) => { config.checks = FIVE }),
      readiness: (repo) => ({ repo, status: "missing", checks: [], derived: [], source: "default", blocking: true, message: "no check in the main checkout" }),
    })

    const state = await startRun(h.deps, "ABC-1")

    assert.equal(state.status, "stopped")
    assert.match(state.stopReason ?? "", /no check in the main checkout/)
    assert.equal(h.git.workspaces, 0, "no worktree was created")
    assert.equal(h.checks.calls, 0)
    assert.equal(h.worker.callsOf("reviewer.code").length, 0)
  })
})
