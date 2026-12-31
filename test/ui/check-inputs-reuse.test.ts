import assert from "node:assert/strict"
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import path from "node:path"
import { describe, test } from "node:test"
import { cacheDirectoryFor, cacheKey, safeSnapshot, type Facet } from "../../scripts/check-cache.ts"
import {
  createTaskInputContext,
  declaredEnvironmentKeys,
  lookupTaskFacet,
  recordTaskFacet,
  taskScope,
  TASK_COMMANDS,
  type TaskInputContext,
} from "../../scripts/check-inputs.ts"
import { runChecks } from "../../scripts/check-orchestrator.ts"
import { runFacet } from "../../scripts/check-facet.ts"
import { git, gitFixture } from "../support/git.ts"
import { tempDir } from "../support/temp.ts"

function cleanEnv(overrides: Record<string, string> = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env }
  for (const key of [
    "DEV_ROVER_SUITE_TOKEN",
    "DEV_ROVER_COVERAGE",
    "DEV_ROVER_COVERAGE_FILE",
    "DEV_ROVER_TESTS_ALLOW_RUN",
    "DEV_ROVER_FACET",
    "DEV_ROVER_SLOT_TOKEN",
    "DEV_ROVER_SLOT_BUDGET",
    "DEV_ROVER_CACHE_DIR",
    "DEV_ROVER_CACHE_FLAGS",
    "DEV_ROVER_SLOT_DIR",
    "DEV_ROVER_TEST_CONCURRENCY",
    "NODE_ENV",
    "NODE_OPTIONS",
  ]) delete env[key]
  for (const key of Object.keys(env)) if (key.startsWith("NODE_TEST_") || key.startsWith("NODE_CHANNEL_")) delete env[key]
  return { ...env, ...overrides }
}

function isolatedEnv(overrides: Record<string, string> = {}): NodeJS.ProcessEnv {
  return cleanEnv({
    DEV_ROVER_CACHE_DIR: tempDir("dev-rover-inputs-cache-"),
    DEV_ROVER_SLOT_DIR: tempDir("dev-rover-inputs-slots-"),
    DEV_ROVER_SLOT_BUDGET: "4",
    ...overrides,
  })
}

const BASE_FILES: Record<string, string> = {
  ".gitignore": "node_modules/\ncoverage/\nignored.txt\n",
  "package.json": JSON.stringify({
    name: "inputs-fixture",
    private: true,
    type: "module",
    scripts: { typecheck: "node stub.mjs" },
  }, null, 2),
  "package-lock.json": JSON.stringify({ name: "inputs-fixture", lockfileVersion: 3, packages: {} }),
  "tsconfig.json": "{}\n",
  "stub.mjs": 'import { appendFileSync, existsSync, writeFileSync } from "node:fs"\nappendFileSync(process.env.MARKER, "typecheck\\n")\nif (process.env.STARTED) writeFileSync(process.env.STARTED, String(Date.now()))\nwhile (process.env.WAIT_FOR && !existsSync(process.env.WAIT_FOR)) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10)\n',
  "src/dep.ts": "export const dep = 1\n",
  "src/feature.ts": "import { dep } from './dep.ts'\nexport const feature = dep + 1\n",
  "src/other.ts": "export const other = 1\n",
  "test/feature.test.ts": "import { feature } from '../src/feature.ts'\nexport { feature }\n",
  "test/other.test.ts": "import { other } from '../src/other.ts'\nexport { other }\n",
  "web/src/App.ts": "export const app = 1\n",
  "web/src/App.test.ts": "import { app } from './App.ts'\nexport { app }\n",
  "docs/guide.md": "# guide\n",
  "README.md": "# fixture\n",
}

function baselineFixture(name: string, overrides: Record<string, string> = {}) {
  const fixture = gitFixture(name, { files: { ...BASE_FILES, ...overrides }, message: "baseline" })
  const head = git(fixture.project, "rev-parse", "HEAD")
  git(fixture.project, "update-ref", "refs/remotes/origin/main", head)
  return fixture
}

function contextFor(project: string): TaskInputContext {
  const snapshot = safeSnapshot(project)
  assert.ok(snapshot, "fixture is a git checkout")
  const context = createTaskInputContext(project, snapshot)
  assert.ok(context, "task input context is built")
  return context
}

function recordGreen(project: string, facet: Facet, context: TaskInputContext, env: NodeJS.ProcessEnv): void {
  assert.equal(recordTaskFacet({ root: project, facet, context, durationMs: 25, outputTail: `${facet} green output tail`, env }), true)
}

function lookup(project: string, facet: Facet, context: TaskInputContext, env: NodeJS.ProcessEnv) {
  return lookupTaskFacet({ root: project, facet, context, env })
}

describe("verified task inputs", { concurrency: false }, () => {
test("identity includes task, command, transitive sources, configuration, toolchain, locks and declared environment without persisting secrets", () => {
  const fixture = baselineFixture("inputs-identity")
  const project = fixture.project
  const env = isolatedEnv({ NODE_ENV: "staging-secret-value", UNDECLARED_SECRET: "super-secret-token" })
  const context = contextFor(project)
  const scope = taskScope(context, "test-node", { env })
  assert.equal(scope.identity.task, "test-node")
  assert.equal(scope.identity.command, TASK_COMMANDS["test-node"])
  assert.equal(scope.identity.scope, "task")
  for (const field of ["inputs", "configuration", "toolchain", "locks", "environment"] as const) {
    assert.match(scope.identity[field], /^[0-9a-f]{64}$/, `${field} is a digest`)
  }
  assert.ok(scope.files.includes("test/feature.test.ts"))
  assert.ok(scope.files.includes("src/feature.ts"))
  assert.ok(scope.files.includes("src/dep.ts"), "transitive imports are in the input closure")
  assert.ok(!scope.files.includes("web/src/App.ts"), "an unrelated module is outside the closure")
  assert.ok(!scope.files.includes("docs/guide.md"), "documentation is not a runtime input")

  // Undeclared secrets and per-run tokens are not part of the identity; declared environment is.
  const keys = declaredEnvironmentKeys("test-node")
  assert.ok(keys.includes("NODE_ENV"))
  assert.ok(!keys.includes("UNDECLARED_SECRET"))
  assert.ok(!keys.includes("DEV_ROVER_SUITE_TOKEN"))
  assert.ok(!keys.includes("DEV_ROVER_SLOT_TOKEN"))
  const withOtherSecret = taskScope(context, "test-node", { env: { ...env, UNDECLARED_SECRET: "different-secret", DEV_ROVER_SUITE_TOKEN: "suite-token", DEV_ROVER_SLOT_TOKEN: "slot-token" } })
  assert.deepEqual(withOtherSecret.identity, scope.identity, "undeclared secrets and run tokens do not change the identity")
  const withDeclaredChange = taskScope(context, "test-node", { env: { ...env, NODE_ENV: "production" } })
  assert.notEqual(withDeclaredChange.identity.environment, scope.identity.environment)
  assert.notEqual(cacheKey(withDeclaredChange.identity, "test-node"), cacheKey(scope.identity, "test-node"))

  // Task and command, including facet arguments, are part of the identity.
  const typecheck = taskScope(context, "typecheck", { env })
  const typecheckWithArgs = taskScope(context, "typecheck", { env, args: ["--pretty"] })
  const lint = taskScope(context, "lint", { env })
  assert.notEqual(typecheck.identity.task, lint.identity.task)
  assert.notEqual(typecheck.identity.command, lint.identity.command)
  assert.notEqual(cacheKey(typecheck.identity, "typecheck"), cacheKey(lint.identity, "lint"))
  assert.match(typecheckWithArgs.identity.command, /--pretty/)
  assert.notEqual(cacheKey(typecheckWithArgs.identity, "typecheck"), cacheKey(typecheck.identity, "typecheck"))

  // Delivered inputs, configuration, lock inputs and toolchain each change the identity.
  const emptyShard = taskScope(context, "test-rest", { env })
  assert.equal(emptyShard.identity.scope, "repository")
  assert.match(emptyShard.uncertainty ?? "", /no test files to declare/)

  const changedSource = baselineFixture("inputs-identity-source", { "src/dep.ts": "export const dep = 2\n" })
  const changedSourceScope = taskScope(contextFor(changedSource.project), "test-node", { env })
  assert.notEqual(changedSourceScope.identity.inputs, scope.identity.inputs)
  assert.notEqual(cacheKey(changedSourceScope.identity, "test-node"), cacheKey(scope.identity, "test-node"))
  assert.equal(changedSourceScope.identity.configuration, scope.identity.configuration)
  assert.equal(changedSourceScope.identity.locks, scope.identity.locks)

  const changedConfig = baselineFixture("inputs-identity-config", { "package.json": JSON.stringify({ ...JSON.parse(BASE_FILES["package.json"]!), description: "changed configuration" }, null, 2) })
  const changedConfigScope = taskScope(contextFor(changedConfig.project), "test-node", { env })
  assert.notEqual(changedConfigScope.identity.configuration, scope.identity.configuration)
  assert.equal(changedConfigScope.identity.inputs, scope.identity.inputs)

  const changedLocks = baselineFixture("inputs-identity-locks", { "package-lock.json": JSON.stringify({ name: "inputs-fixture", lockfileVersion: 3, packages: { a: "1.0.0" } }) })
  const changedLocksScope = taskScope(contextFor(changedLocks.project), "test-node", { env })
  assert.notEqual(changedLocksScope.identity.locks, scope.identity.locks)
  assert.equal(changedLocksScope.identity.configuration, scope.identity.configuration)

  const toolRoot = path.join(project, "node_modules", "typescript")
  mkdirSync(toolRoot, { recursive: true })
  writeFileSync(path.join(toolRoot, "package.json"), JSON.stringify({ name: "typescript", version: "1.0.0" }))
  const toolBefore = taskScope(context, "test-node", { env })
  const snapshotBefore = safeSnapshot(project)
  assert.ok(snapshotBefore)
  assert.equal(snapshotBefore.content, context.snapshotContent, "node_modules is ignored by the checkout snapshot")
  writeFileSync(path.join(toolRoot, "package.json"), JSON.stringify({ name: "typescript", version: "2.0.0" }))
  const toolAfter = taskScope(context, "test-node", { env })
  assert.notEqual(toolAfter.identity.toolchain, toolBefore.identity.toolchain, "a resolved toolchain version change is part of the identity")
  assert.notEqual(cacheKey(toolAfter.identity, "test-node"), cacheKey(toolBefore.identity, "test-node"))

  // Recording persists only metadata and digests: declared and undeclared env values never appear, and
  // changing an undeclared secret still hits.
  assert.equal(recordTaskFacet({ root: project, facet: "test-node", context, durationMs: 30, outputTail: "green tail", env }), true)
  const cacheDir = cacheDirectoryFor(project, env)
  const entries = readdirSync(cacheDir).filter((name) => name.endsWith(".json"))
  assert.ok(entries.length > 0)
  const raw = entries.map((name) => readFileSync(path.join(cacheDir, name), "utf8")).join("\n")
  assert.doesNotMatch(raw, /staging-secret-value/)
  assert.doesNotMatch(raw, /super-secret-token/)
  assert.match(raw, /"outcome":"passed"/)
  assert.ok(lookup(project, "test-node", context, { ...env, UNDECLARED_SECRET: "rotated-secret" }))
  assert.equal(lookup(project, "test-node", context, { ...env, NODE_ENV: "production" }), undefined)
  writeFileSync(path.join(toolRoot, "package.json"), JSON.stringify({ name: "typescript", version: "3.0.0" }))
  assert.equal(lookup(project, "test-node", context, env), undefined, "a toolchain change misses the recorded entry")
  writeFileSync(path.join(toolRoot, "package.json"), JSON.stringify({ name: "typescript", version: "2.0.0" }))
  assert.ok(lookup(project, "test-node", context, env), "restoring the toolchain identity hits again")
})

test("unrelated edits hit while dependency and dirty snapshots miss, and selector uncertainty falls back to full invalidation", () => {
  const fixture = baselineFixture("inputs-scoped")
  const project = fixture.project
  const env = isolatedEnv()
  mkdirSync(path.join(project, "coverage", "web"), { recursive: true })
  writeFileSync(path.join(project, "coverage", "web", "lcov.info"), "TN:\nSF:web/src/App.ts\nend_of_record\n")
  const baseline = contextFor(project)
  for (const facet of ["test-node", "typecheck", "test-web"] as const) recordGreen(project, facet, baseline, env)
  for (const facet of ["test-node", "typecheck", "test-web"] as const) {
    const hit = lookup(project, facet, baseline, env)
    assert.ok(hit, `${facet} hits on the baseline`)
    assert.equal(hit.entry.outputTail, `${facet} green output tail`)
  }

  // Docs and ignored build/output files are not in these task inputs: all three green results stay reusable.
  writeFileSync(path.join(project, "docs", "guide.md"), "# changed guide\n")
  writeFileSync(path.join(project, "ignored.txt"), "ignored output\n")
  const afterDocs = contextFor(project)
  for (const facet of ["test-node", "typecheck", "test-web"] as const) assert.ok(lookup(project, facet, afterDocs, env), `${facet} hits after an unrelated docs edit`)
  writeFileSync(path.join(project, "docs", "guide.md"), "# guide\n")

  // An unrelated mapped source file invalidates the full Node suite and typecheck, while test-web
  // (which does not depend on it) keeps its green result.
  writeFileSync(path.join(project, "src", "other.ts"), "export const other = 2\n")
  const afterUnrelatedSource = contextFor(project)
  assert.equal(lookup(project, "test-node", afterUnrelatedSource, env), undefined)
  assert.equal(lookup(project, "typecheck", afterUnrelatedSource, env), undefined)
  assert.ok(lookup(project, "test-web", afterUnrelatedSource, env), "test-web hits after an unrelated source edit")
  writeFileSync(path.join(project, "src", "other.ts"), "export const other = 1\n")

  // A transitive dependency change and a dirty snapshot of that dependency invalidate the affected tasks.
  writeFileSync(path.join(project, "src", "dep.ts"), "export const dep = 2\n")
  const afterDependency = contextFor(project)
  assert.equal(lookup(project, "test-node", afterDependency, env), undefined, "dependency change misses")
  assert.equal(lookup(project, "typecheck", afterDependency, env), undefined, "dirty snapshot content misses")
  assert.ok(lookup(project, "test-web", afterDependency, env), "test-web is unrelated to the node dependency")
  writeFileSync(path.join(project, "src", "dep.ts"), "export const dep = 1\n")

  // A selector fallback (unmapped change) scopes every task to the whole checkout: even an unrelated
  // docs edit cannot reuse the entry recorded under that uncertainty.
  const misc = path.join(project, "misc")
  mkdirSync(misc, { recursive: true })
  writeFileSync(path.join(misc, "data.bin"), "unknown input\n")
  const uncertainContext = contextFor(project)
  const uncertainScope = taskScope(uncertainContext, "typecheck", { env })
  assert.equal(uncertainScope.identity.scope, "repository")
  assert.match(uncertainScope.uncertainty ?? "", /full invalidation: unmapped/)
  assert.equal(lookup(project, "typecheck", uncertainContext, env), undefined, "scoped baseline entry is bypassed on uncertainty")
  recordGreen(project, "typecheck", uncertainContext, env)
  writeFileSync(path.join(project, "docs", "guide.md"), "# unrelated while uncertain\n")
  const stillUncertain = contextFor(project)
  assert.equal(taskScope(stillUncertain, "typecheck", { env }).identity.scope, "repository")
  assert.equal(lookup(project, "typecheck", stillUncertain, env), undefined, "repository scope invalidates on any edit")
  rmSync(misc, { recursive: true, force: true })
  writeFileSync(path.join(project, "docs", "guide.md"), "# guide\n")
  const restored = contextFor(project)
  assert.ok(lookup(project, "typecheck", restored, env), "the baseline scoped entry is reusable again when the tree is restored")
  assert.ok(lookup(project, "test-node", restored, env))
})

test("coverage runs bypass reuse and failed, aborted or incomplete runs are never cached", () => {
  const fixture = baselineFixture("inputs-results")
  const project = fixture.project
  const marker = path.join(tempDir("dev-rover-inputs-marker-"), "runs.log")
  const worker = path.join(tempDir("dev-rover-inputs-worker-"), "worker.mjs")
  writeFileSync(worker, [
    'import { appendFileSync } from "node:fs"',
    'appendFileSync(process.env.MARKER, "run\\n")',
    'if (process.argv.includes("abort")) process.kill(process.pid, "SIGKILL")',
    'if (process.argv.includes("fail")) process.exit(1)',
    "",
  ].join("\n"))
  const markerLines = () => (existsSync(marker) ? readFileSync(marker, "utf8").trim().split(/\r?\n/).filter(Boolean).length : 0)
  const env = isolatedEnv({ MARKER: marker })
  const run = (runEnv: NodeJS.ProcessEnv, ...extra: string[]) => runFacet("typecheck", {
    root: project,
    env: runEnv,
    args: extra,
    commands: { typecheck: [[process.execPath, worker]] },
    log: () => {},
    write: () => {},
    writeError: () => {},
  })

  const first = run(env)
  assert.deepEqual({ status: first.status, reused: first.reused }, { status: 0, reused: false })
  assert.equal(markerLines(), 1)
  const cached = run(env)
  assert.equal(cached.reused, true)
  assert.equal(markerLines(), 1)
  const coverage = run({ ...env, DEV_ROVER_COVERAGE: "1" })
  assert.deepEqual({ status: coverage.status, reused: coverage.reused }, { status: 0, reused: false }, "coverage runs always execute")
  assert.equal(markerLines(), 2)

  const failing = run(env, "fail")
  assert.deepEqual({ status: failing.status, reused: failing.reused }, { status: 1, reused: false })
  const failingAgain = run(env, "fail")
  assert.equal(failingAgain.reused, false, "a failed run is never reused")
  assert.equal(markerLines(), 4)

  const aborted = run(env, "abort")
  assert.notEqual(aborted.status, 0)
  assert.equal(aborted.reused, false)
  const abortedAgain = run(env, "abort")
  assert.equal(abortedAgain.reused, false, "a cancelled run is never reused")
  assert.equal(markerLines(), 6)
})

test("two worktrees keep separate cache identities, preserve concurrency, and a concurrent edit is not cached", async () => {
  const fixture = baselineFixture("inputs-worktrees")
  const main = fixture.project
  const worktree = path.join(fixture.root, "worktree-b")
  git(main, "worktree", "add", "--quiet", "-b", "dev-rover/132-other-worktree", worktree)

  const markerMain = path.join(tempDir("dev-rover-worktree-main-"), "runs.log")
  const markerOther = path.join(tempDir("dev-rover-worktree-other-"), "runs.log")
  const sharedCache = tempDir("dev-rover-worktree-cache-")
  const sharedSlots = tempDir("dev-rover-worktree-slots-")
  const envFor = (marker: string): NodeJS.ProcessEnv => cleanEnv({
    MARKER: marker,
    DEV_ROVER_CACHE_DIR: sharedCache,
    DEV_ROVER_SLOT_DIR: sharedSlots,
    DEV_ROVER_SLOT_BUDGET: "1",
  })
  const markerLines = (marker: string) => (existsSync(marker) ? readFileSync(marker, "utf8").trim().split(/\r?\n/).filter(Boolean).length : 0)
  const checks = [{ id: "typecheck", run: "npm run typecheck" }]

  const [firstMain, firstOther] = await Promise.all([
    runChecks(checks, { root: main, env: envFor(markerMain), tempRoot: tempDir("dev-rover-worktree-check-a-"), concurrency: 1 }),
    runChecks(checks, { root: worktree, env: envFor(markerOther), tempRoot: tempDir("dev-rover-worktree-check-b-"), concurrency: 1 }),
  ])
  assert.equal(firstMain.ok, true)
  assert.equal(firstOther.ok, true)
  assert.equal(firstMain.results[0]!.reused, false)
  assert.equal(firstOther.results[0]!.reused, false, "each worktree has its own checkout cache")
  assert.equal(markerLines(markerMain), 1)
  assert.equal(markerLines(markerOther), 1)
  assert.notEqual(cacheDirectoryFor(main, envFor(markerMain)), cacheDirectoryFor(worktree, envFor(markerOther)))

  const secondMain = await runChecks(checks, { root: main, env: envFor(markerMain), tempRoot: tempDir("dev-rover-worktree-check-a-"), concurrency: 1 })
  const secondOther = await runChecks(checks, { root: worktree, env: envFor(markerOther), tempRoot: tempDir("dev-rover-worktree-check-b-"), concurrency: 1 })
  assert.equal(secondMain.results[0]!.reused, true)
  assert.equal(secondOther.results[0]!.reused, true)
  assert.equal(markerLines(markerMain), 1)
  assert.equal(markerLines(markerOther), 1)

  // A docs edit in the other worktree hits; a dependency edit there misses only there.
  writeFileSync(path.join(worktree, "docs", "guide.md"), "# other worktree guide\n")
  const otherDocs = await runChecks(checks, { root: worktree, env: envFor(markerOther), tempRoot: tempDir("dev-rover-worktree-check-b-"), concurrency: 1 })
  assert.equal(otherDocs.results[0]!.reused, true)
  assert.equal(markerLines(markerOther), 1)
  writeFileSync(path.join(worktree, "src", "feature.ts"), "export const feature = 99\n")
  const otherChanged = await runChecks(checks, { root: worktree, env: envFor(markerOther), tempRoot: tempDir("dev-rover-worktree-check-b-"), concurrency: 1 })
  assert.equal(otherChanged.results[0]!.reused, false, "an input edit in one worktree invalidates that worktree")
  assert.equal(markerLines(markerOther), 2)
  const mainStillCached = await runChecks(checks, { root: main, env: envFor(markerMain), tempRoot: tempDir("dev-rover-worktree-check-a-"), concurrency: 1 })
  assert.equal(mainStillCached.results[0]!.reused, true, "the other worktree stays cached")
  assert.equal(markerLines(markerMain), 1)

  // Concurrent edit during a check: the command finishes green, but the tree changed, so the result
  // is not recorded and the next run executes again.
  writeFileSync(path.join(main, "src", "feature.ts"), "export const feature = 7\n")
  const markerEdit = path.join(tempDir("dev-rover-concurrent-marker-"), "runs.log")
  const started = path.join(tempDir("dev-rover-concurrent-started-"), "started")
  const gate = path.join(tempDir("dev-rover-concurrent-gate-"), "go")
  const concurrentEnv = cleanEnv({
    MARKER: markerEdit,
    DEV_ROVER_CACHE_DIR: tempDir("dev-rover-concurrent-cache-"),
    DEV_ROVER_SLOT_DIR: tempDir("dev-rover-concurrent-slots-"),
    DEV_ROVER_SLOT_BUDGET: "2",
    STARTED: started,
    WAIT_FOR: gate,
  })
  const concurrentRun = runChecks(checks, { root: main, env: concurrentEnv, tempRoot: tempDir("dev-rover-concurrent-check-"), concurrency: 1 })
  const deadline = Date.now() + 20_000
  while (!existsSync(started) && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 25))
  assert.equal(existsSync(started), true, "the check started before the concurrent edit")
  writeFileSync(path.join(main, "src", "feature.ts"), "export const feature = 8\n")
  writeFileSync(gate, "go\n")
  const concurrent = await concurrentRun
  assert.equal(concurrent.ok, true)
  assert.equal(concurrent.results[0]!.reused, false)
  assert.equal(markerLines(markerEdit), 1)

  const afterConcurrent = await runChecks(checks, { root: main, env: concurrentEnv, tempRoot: tempDir("dev-rover-concurrent-check-"), concurrency: 1 })
  assert.equal(afterConcurrent.ok, true)
  assert.equal(afterConcurrent.results[0]!.reused, false, "a run whose tree changed concurrently is not reused")
  assert.equal(markerLines(markerEdit), 2)
  const recorded = await runChecks(checks, { root: main, env: concurrentEnv, tempRoot: tempDir("dev-rover-concurrent-check-"), concurrency: 1 })
  assert.equal(recorded.results[0]!.reused, true, "a later stable green run is recorded")
  assert.equal(markerLines(markerEdit), 2)
})
})
