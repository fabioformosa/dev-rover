import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { test } from "node:test"
import { cacheDirectoryFor, fingerprintTree } from "../../scripts/check-cache.ts"
import { formatSummary, runChecks } from "../../scripts/check-orchestrator.ts"
import { tempDir } from "../support/temp.ts"
import { git, gitFixture } from "../support/git.ts"

const TEST_SUITE = fileURLToPath(new URL("../../scripts/test-suite.ts", import.meta.url))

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
  ]) delete env[key]
  for (const key of Object.keys(env)) if (key.startsWith("NODE_TEST_") || key.startsWith("NODE_CHANNEL_")) delete env[key]
  return { ...env, ...overrides }
}

function isolatedEnv(marker: string, extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  const isolatedTemp = tempDir("dev-rover-child-tmp-")
  const cacheDir = path.join(isolatedTemp, "cache")
  const slotDir = path.join(isolatedTemp, "slots")
  mkdirSync(cacheDir, { recursive: true, mode: 0o700 })
  mkdirSync(slotDir, { recursive: true, mode: 0o700 })
  return cleanEnv({
    MARKER: marker,
    DEV_ROVER_CACHE_DIR: cacheDir,
    DEV_ROVER_SLOT_DIR: slotDir,
    DEV_ROVER_SLOT_BUDGET: "4",
    TEMP: isolatedTemp,
    TMP: isolatedTemp,
    TMPDIR: isolatedTemp,
    ...extra,
  })
}

function passingFixture(name: string, body = '  appendFileSync(process.env.MARKER!, "run\\n")'): { project: string; marker: string } {
  const fixture = gitFixture(name)
  const project = fixture.project
  const marker = path.join(tempDir("dev-rover-marker-"), "runs.log")
  writeFileSync(path.join(project, ".gitignore"), "coverage/\nignored.txt\n")
  mkdirSync(path.join(project, "test"), { recursive: true })
  writeFileSync(path.join(project, "test", "fixture.test.ts"), [
    'import assert from "node:assert/strict"',
    'import { appendFileSync, writeFileSync } from "node:fs"',
    'import { test } from "node:test"',
    'test("fixture passes", () => {',
    body,
    '  assert.equal(1, 1)',
    "})",
    "",
  ].join("\n"))
  return { project, marker }
}

function markerLines(marker: string): number {
  return existsSync(marker) ? readFileSync(marker, "utf8").trim().split(/\r?\n/).filter(Boolean).length : 0
}

function runSuite(project: string, env: NodeJS.ProcessEnv, globs = ["test/**/*.test.ts"]) {
  return spawnSync(process.execPath, [TEST_SUITE, "--force", "--reporter=tap", ...globs], { cwd: project, env, encoding: "utf8", timeout: 60_000 })
}

function cacheFiles(project: string, env: NodeJS.ProcessEnv): string[] {
  const directory = cacheDirectoryFor(project, env)
  if (!existsSync(directory)) return []
  return readdirSync(directory).filter((name) => name.endsWith(".json"))
}

test("content fingerprint changes for non-ignored edits and untracked files, not ignored files", () => {
  const fixture = gitFixture("cache-fingerprint")
  const project = fixture.project
  writeFileSync(path.join(project, ".gitignore"), "ignored.txt\n")
  writeFileSync(path.join(project, "tracked.txt"), "one\n")
  git(project, "add", ".")
  git(project, "commit", "--quiet", "-m", "fingerprint fixture")
  const first = fingerprintTree(project)
  assert.ok(first)

  writeFileSync(path.join(project, "ignored.txt"), "ignored\n")
  assert.equal(fingerprintTree(project), first, "ignored files do not invalidate")

  writeFileSync(path.join(project, "untracked.txt"), "new\n")
  const withUntracked = fingerprintTree(project)
  assert.notEqual(withUntracked, first, "a new non-ignored file invalidates")

  writeFileSync(path.join(project, "tracked.txt"), "two\n")
  const edited = fingerprintTree(project)
  assert.notEqual(edited, withUntracked, "a tracked file edit invalidates")

  writeFileSync(path.join(project, "tracked.txt"), "one\n")
  assert.equal(fingerprintTree(project), withUntracked, "restoring the content restores the fingerprint")
})

test("documented full suite reuses green results, invalidates on edit, ignores corrupt entries and runs coverage", () => {
  const fixture = passingFixture("cache-suite")
  const env = isolatedEnv(fixture.marker)
  const first = runSuite(fixture.project, env)
  assert.equal(first.status, 0, first.stdout + first.stderr)
  assert.doesNotMatch(first.stdout, /reused/)
  assert.equal(markerLines(fixture.marker), 1)

  const cacheDir = cacheDirectoryFor(fixture.project, env)
  for (const file of cacheFiles(fixture.project, env)) writeFileSync(path.join(cacheDir, file), "corrupt")
  const afterCorrupt = runSuite(fixture.project, env)
  assert.equal(afterCorrupt.status, 0, afterCorrupt.stdout + afterCorrupt.stderr)
  assert.doesNotMatch(afterCorrupt.stdout, /reused/)
  assert.equal(markerLines(fixture.marker), 2, "a corrupt entry falls back to execution")

  const reused = runSuite(fixture.project, env)
  assert.equal(reused.status, 0, reused.stdout + reused.stderr)
  assert.match(reused.stdout, /reused test-node/)
  assert.equal(markerLines(fixture.marker), 2)

  // Editing the test changes the content fingerprint: the run is real and red results are never reused.
  writeFileSync(path.join(fixture.project, "test", "fixture.test.ts"), [
    'import { appendFileSync } from "node:fs"',
    'import { test } from "node:test"',
    'test("fixture fails", () => {',
    '  appendFileSync(process.env.MARKER!, "run\\n")',
    "  if (1 !== 2) throw new Error('red')",
    "})",
    "",
  ].join("\n"))
  const red = runSuite(fixture.project, env)
  assert.notEqual(red.status, 0)
  assert.doesNotMatch(red.stdout, /reused/)
  const markerAfterRed = markerLines(fixture.marker)
  const redAgain = runSuite(fixture.project, env)
  assert.notEqual(redAgain.status, 0)
  assert.equal(markerLines(fixture.marker), markerAfterRed + 1, "a red result is not reused")
  assert.doesNotMatch(redAgain.stdout, /reused/)
})

test("runs that modify the tree are never cached, and coverage requests are never skipped", () => {
  const modifying = passingFixture("cache-modifies", '  appendFileSync(process.env.MARKER!, "run\\n")\n  writeFileSync("generated.txt", "generated\\n")')
  const modifyingEnv = isolatedEnv(modifying.marker)
  const first = runSuite(modifying.project, modifyingEnv)
  assert.equal(first.status, 0, first.stdout + first.stderr)
  const second = runSuite(modifying.project, modifyingEnv)
  assert.equal(second.status, 0, second.stdout + second.stderr)
  assert.doesNotMatch(second.stdout, /reused/)
  assert.equal(markerLines(modifying.marker), 2, "a tree-modifying run is not reused")
  assert.deepEqual(cacheFiles(modifying.project, modifyingEnv), [])

  const coverageFixture = passingFixture("cache-coverage")
  mkdirSync(path.join(coverageFixture.project, "scripts"), { recursive: true })
  writeFileSync(path.join(coverageFixture.project, "scripts", "test-probe.ts"), "export const probe = (): number => 1\n")
  writeFileSync(path.join(coverageFixture.project, "test", "fixture.test.ts"), [
    'import assert from "node:assert/strict"',
    'import { appendFileSync } from "node:fs"',
    'import { test } from "node:test"',
    'import { probe } from "../scripts/test-probe.ts"',
    'test("fixture passes", () => {',
    '  appendFileSync(process.env.MARKER!, "run\\n")',
    "  assert.equal(probe(), 1)",
    "})",
    "",
  ].join("\n"))
  const coverageEnv = isolatedEnv(coverageFixture.marker, { DEV_ROVER_COVERAGE: "1" })
  const coverageFirst = runSuite(coverageFixture.project, coverageEnv)
  assert.equal(coverageFirst.status, 0, coverageFirst.stdout + coverageFirst.stderr)
  const coveragePath = path.join(coverageFixture.project, "coverage", "lcov.info")
  assert.equal(existsSync(coveragePath), true)
  const lcov = readFileSync(coveragePath, "utf8")
  assert.match(lcov, /SF:scripts[\\/]test-probe\.ts/, "a test-prefixed tooling script is included in the coverage report")
  assert.doesNotMatch(lcov, /SF:test[\\/]fixture\.test\.ts/, "test files stay out of the coverage report")
  const coverageSecond = runSuite(coverageFixture.project, coverageEnv)
  assert.equal(coverageSecond.status, 0, coverageSecond.stdout + coverageSecond.stderr)
  assert.doesNotMatch(coverageSecond.stdout, /reused/)
  assert.equal(markerLines(coverageFixture.marker), 2, "coverage runs always execute")
  assert.equal(existsSync(coveragePath), true)
})

test("the orchestrator reuses a green canonical facet and reruns on edit or coverage", async () => {
  const fixture = gitFixture("cache-orchestrator")
  const project = fixture.project
  const marker = path.join(tempDir("dev-rover-marker-"), "runs.log")
  writeFileSync(path.join(project, "stub.mjs"), [
    'import { appendFileSync } from "node:fs"',
    'appendFileSync(process.env.MARKER, "typecheck\\n")',
    "",
  ].join("\n"))
  writeFileSync(path.join(project, "package.json"), JSON.stringify({
    name: "cache-orchestrator-fixture",
    private: true,
    type: "module",
    scripts: { typecheck: "node stub.mjs" },
  }))
  const env = isolatedEnv(marker)
  const check = [{ id: "typecheck", run: "npm run typecheck" }]

  const first = await runChecks(check, { root: project, env, tempRoot: tempDir("dev-rover-check-") })
  assert.equal(first.ok, true)
  assert.equal(first.results[0]!.reused, false)
  assert.equal(markerLines(marker), 1)

  const second = await runChecks(check, { root: project, env, tempRoot: tempDir("dev-rover-check-") })
  assert.equal(second.ok, true)
  assert.equal(second.results[0]!.reused, true)
  assert.match(formatSummary(second), /REUSE\s+typecheck/)
  assert.equal(markerLines(marker), 1)

  writeFileSync(path.join(project, "stub.mjs"), `${readFileSync(path.join(project, "stub.mjs"), "utf8")}\n// edit\n`)
  const edited = await runChecks(check, { root: project, env, tempRoot: tempDir("dev-rover-check-") })
  assert.equal(edited.results[0]!.reused, false)
  assert.equal(markerLines(marker), 2)

  const coverage = await runChecks(check, { root: project, env: { ...env, DEV_ROVER_COVERAGE: "1" }, tempRoot: tempDir("dev-rover-check-") })
  assert.equal(coverage.results[0]!.reused, false)
  assert.equal(markerLines(marker), 3)
  git(project, "status")
})

test("with default env the cache lives in the OS temp folder and leaves the checkout clean", () => {
  const fixture = passingFixture("cache-default-root")
  const project = fixture.project
  git(project, "add", ".")
  git(project, "commit", "--quiet", "-m", "cache fixture")
  const isolatedTemp = tempDir("dev-rover-child-tmp-")
  const env = cleanEnv({
    MARKER: fixture.marker,
    TEMP: isolatedTemp,
    TMP: isolatedTemp,
    TMPDIR: isolatedTemp,
  })
  const result = runSuite(project, env)
  assert.equal(result.status, 0, result.stdout + result.stderr)
  assert.equal(markerLines(fixture.marker), 1)

  const cacheRoots = readdirSync(isolatedTemp).filter((name) => name.startsWith("dev-rover-check-cache-"))
  assert.equal(cacheRoots.length, 1, `expected one default cache root in ${isolatedTemp}, got ${cacheRoots.join(", ")}`)
  const cacheRoot = path.join(isolatedTemp, cacheRoots[0]!)
  assert.match(path.relative(project, cacheRoot), /^\.\.(?:[\\/]|$)/, "the cache is outside the checkout")
  const entries = readdirSync(cacheRoot).flatMap((dir) => {
    const directory = path.join(cacheRoot, dir)
    return readdirSync(directory).map((name) => path.join(directory, name))
  })
  assert.ok(entries.some((file) => file.endsWith(".json")), "the green result is stored in the default cache")
  assert.equal(git(project, "status", "--porcelain"), "", "no cache state appears in the tracked worktree")
})

test("a run that rewrites an existing file with identical bytes is not cached or reused", () => {
  const fixture = gitFixture("cache-same-bytes")
  const project = fixture.project
  const marker = path.join(tempDir("dev-rover-marker-"), "runs.log")
  writeFileSync(path.join(project, ".gitignore"), "coverage/\nignored.txt\n")
  writeFileSync(path.join(project, "stub.txt"), "same\n")
  mkdirSync(path.join(project, "test"), { recursive: true })
  writeFileSync(path.join(project, "test", "fixture.test.ts"), [
    'import assert from "node:assert/strict"',
    'import { appendFileSync, writeFileSync } from "node:fs"',
    'import { test } from "node:test"',
    'test("rewrites same bytes", () => {',
    '  appendFileSync(process.env.MARKER!, "run\\n")',
    "  const end = Date.now() + 30",
    "  while (Date.now() < end) {}",
    '  writeFileSync("stub.txt", "same\\n")',
    "  assert.equal(1, 1)",
    "})",
    "",
  ].join("\n"))
  git(project, "add", ".")
  git(project, "commit", "--quiet", "-m", "same bytes fixture")
  const env = isolatedEnv(marker)
  const first = runSuite(project, env)
  assert.equal(first.status, 0, first.stdout + first.stderr)
  assert.equal(markerLines(marker), 1)
  const second = runSuite(project, env)
  assert.equal(second.status, 0, second.stdout + second.stderr)
  assert.doesNotMatch(second.stdout, /reused/)
  assert.equal(markerLines(marker), 2, "a same-bytes rewrite changes the modification snapshot and is not reused")
  assert.deepEqual(cacheFiles(project, env), [])
})
