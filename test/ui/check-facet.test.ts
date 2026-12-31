import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { copyFileSync, existsSync, mkdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { test } from "node:test"
import { runFacet } from "../../scripts/check-facet.ts"
import { runChecks } from "../../scripts/check-orchestrator.ts"
import { git, gitFixture } from "../support/git.ts"
import { tempDir } from "../support/temp.ts"

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..")
const CHECK_FACET = fileURLToPath(new URL("../../scripts/check-facet.ts", import.meta.url))
const CHECK_FACET_SCRIPT = CHECK_FACET.replaceAll("\\", "/")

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
  return cleanEnv({
    MARKER: marker,
    DEV_ROVER_CACHE_DIR: tempDir("dev-rover-facet-cache-"),
    DEV_ROVER_SLOT_DIR: tempDir("dev-rover-facet-slots-"),
    DEV_ROVER_SLOT_BUDGET: "4",
    ...extra,
  })
}

function markerLines(marker: string): number {
  return existsSync(marker) ? readFileSync(marker, "utf8").trim().split(/\r?\n/).filter(Boolean).length : 0
}

function markerText(marker: string): string {
  return existsSync(marker) ? readFileSync(marker, "utf8") : ""
}

function writeTypecheckStub(project: string, body = 'if (process.argv.includes("web/tsconfig.json")) appendFileSync(process.env.MARKER, "typecheck\\n")'): void {
  mkdirSync(path.join(project, "node_modules", "typescript", "bin"), { recursive: true })
  writeFileSync(path.join(project, "node_modules", "typescript", "bin", "tsc"), [
    'import { appendFileSync } from "node:fs"',
    body,
    "",
  ].join("\n"))
}

/** Prepends a fixture shim directory to PATH without dropping the existing key casing on Windows. */
function withPrependingPath(env: NodeJS.ProcessEnv, directory: string): NodeJS.ProcessEnv {
  if (env.PATH) return { ...env, PATH: `${directory}${path.delimiter}${env.PATH}` }
  if (env.Path) return { ...env, Path: `${directory}${path.delimiter}${env.Path}` }
  return { ...env, PATH: directory }
}

/**
 * A tiny npm shim for timeout fixtures: it writes the marker and hangs immediately, so the
 * simulated check timeout measures the orchestrator's kill and cache behavior instead of npm's
 * startup time under machine load.
 */
function writeNpmShimEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const directory = tempDir("dev-rover-facet-npm-shim-")
  if (process.platform === "win32") {
    writeFileSync(path.join(directory, "npm.cmd"), [
      "@echo off",
      'echo hang>>"%MARKER%"',
      "ping -n 60 127.0.0.1 >nul",
      "",
    ].join("\r\n"))
  } else {
    writeFileSync(path.join(directory, "npm"), "#!/bin/sh\nprintf 'hang\\n' >> \"$MARKER\"\nsleep 60\n", { mode: 0o755 })
  }
  return withPrependingPath(env, directory)
}

function writeScriptProject(name: string, options: { markerBody?: string; packageScripts?: Record<string, string> } = {}) {
  const fixture = gitFixture(name)
  const project = fixture.project
  const marker = path.join(tempDir("dev-rover-facet-marker-"), "runs.log")
  writeFileSync(path.join(project, ".gitignore"), "node_modules/\ncoverage/\n")
  writeTypecheckStub(project, options.markerBody)
  writeFileSync(path.join(project, "package.json"), JSON.stringify({
    name: `${name}-fixture`,
    private: true,
    type: "module",
    scripts: options.packageScripts ?? { typecheck: `node "${CHECK_FACET_SCRIPT}" typecheck` },
  }, null, 2))
  git(project, "add", ".")
  git(project, "commit", "--quiet", "-m", "facet fixture")
  return { project, marker }
}

test("check-facet CLI reports usage and runFacet handles PATH-less environments, empty steps and missing commands", () => {
  const usage = spawnSync(process.execPath, [CHECK_FACET, "unknown-facet"], { encoding: "utf8", timeout: 60_000 })
  assert.equal(usage.status, 2)
  assert.match(usage.stderr, /usage: node scripts\/check-facet\.ts/)

  const project = tempDir("dev-rover-facet-edge-root-")
  const marker = path.join(tempDir("dev-rover-facet-edge-marker-"), "runs.log")
  const worker = path.join(tempDir("dev-rover-facet-edge-worker-"), "worker.mjs")
  writeFileSync(worker, 'import { appendFileSync } from "node:fs"\nappendFileSync(process.env.MARKER, "run\\n")\n')
  const baseEnv: NodeJS.ProcessEnv = {
    MARKER: marker,
    DEV_ROVER_CACHE_DIR: tempDir("dev-rover-facet-edge-cache-"),
    DEV_ROVER_SLOT_DIR: tempDir("dev-rover-facet-edge-slots-"),
    DEV_ROVER_SLOT_BUDGET: "1",
  }
  const systemRoot = process.env.SystemRoot
  if (systemRoot) baseEnv.SystemRoot = systemRoot
  const noPath = runFacet("typecheck", {
    root: project,
    env: baseEnv,
    commands: { typecheck: [[], [process.execPath, worker], []] },
    log: () => {},
    write: () => {},
    writeError: () => {},
  })
  assert.equal(noPath.status, 0)
  assert.equal(markerLines(marker), 1, "empty steps are skipped and the real step runs without PATH")

  const errors: string[] = []
  const missing = runFacet("lint", {
    root: project,
    env: baseEnv,
    commands: { lint: [["definitely-not-a-real-binary-124"], [process.execPath, worker]] },
    log: () => {},
    write: () => {},
    writeError: (text) => errors.push(text),
  })
  assert.equal(missing.status, 1)
  assert.ok(errors.length > 0, "a spawn failure is reported")
  assert.equal(markerLines(marker), 1, "later steps do not run after a failed step")
})

test("runFacet reuses a green result, invalidates on edit, skips coverage and records the reuse line", () => {
  const fixture = gitFixture("facet-unit")
  const project = fixture.project
  const marker = path.join(tempDir("dev-rover-facet-unit-marker-"), "runs.log")
  const worker = path.join(tempDir("dev-rover-facet-unit-worker-"), "worker.mjs")
  writeFileSync(worker, [
    'import { appendFileSync } from "node:fs"',
    'appendFileSync(process.env.MARKER, "typecheck\\n")',
    'process.stdout.write("facet ran\\n")',
    "",
  ].join("\n"))
  const env = isolatedEnv(marker)
  const logs: string[] = []
  const run = (runEnv = env) => runFacet("typecheck", {
    root: project,
    env: runEnv,
    commands: { typecheck: [[process.execPath, worker]] },
    log: (line) => logs.push(line),
    write: () => {},
    writeError: () => {},
  })

  const first = run()
  assert.deepEqual({ status: first.status, reused: first.reused }, { status: 0, reused: false })
  assert.equal(markerLines(marker), 1)
  assert.equal(logs.some((line) => /reused typecheck/.test(line)), false)

  const second = run()
  assert.deepEqual({ status: second.status, reused: second.reused }, { status: 0, reused: true })
  assert.equal(markerLines(marker), 1, "the cached run does not execute the command")
  assert.equal(logs.some((line) => /reused typecheck/.test(line)), true)

  writeFileSync(path.join(project, "edit.txt"), "changed\n")
  const unrelatedEdit = run()
  assert.equal(unrelatedEdit.reused, true, "an unrelated documentation edit keeps the green result reusable")
  assert.equal(markerLines(marker), 1)

  writeFileSync(path.join(project, "package.json"), JSON.stringify({
    name: "facet-unit-fixture",
    private: true,
    type: "module",
    description: "changed configuration",
    scripts: { typecheck: `node "${CHECK_FACET_SCRIPT}" typecheck` },
  }, null, 2))
  const edited = run()
  assert.equal(edited.reused, false, "a configuration edit forces a real run")
  assert.equal(markerLines(marker), 2)
  const afterEdit = run()
  assert.equal(afterEdit.reused, true)
  assert.equal(markerLines(marker), 2)

  const coverage = run({ ...env, DEV_ROVER_COVERAGE: "1" })
  assert.equal(coverage.reused, false)
  assert.equal(markerLines(marker), 3, "a coverage request always runs the facet")
})

test("check-facet CLI spawns fixed argv without a shell, so metacharacter arguments have no side effect", () => {
  const project = gitFixture("facet-injection").project
  const marker = path.join(tempDir("dev-rover-facet-injection-marker-"), "args.log")
  writeFileSync(path.join(project, ".gitignore"), "node_modules/\n")
  mkdirSync(path.join(project, "node_modules", "typescript", "bin"), { recursive: true })
  writeFileSync(path.join(project, "node_modules", "typescript", "bin", "tsc"), [
    'import { appendFileSync } from "node:fs"',
    'appendFileSync(process.env.MARKER, `${JSON.stringify(process.argv.slice(2))}\\n`)',
    "",
  ].join("\n"))
  const env = isolatedEnv(marker)
  const result = spawnSync(process.execPath, [CHECK_FACET, "typecheck", "&whoami>pwned"], {
    cwd: project,
    env,
    encoding: "utf8",
    timeout: 60_000,
  })
  assert.equal(result.status, 0, result.stdout + result.stderr)
  assert.equal(existsSync(path.join(project, "pwned")), false, "shell metacharacters are not interpreted")
  assert.match(markerText(marker), /&whoami>pwned/, "the argument reaches the command verbatim as one argv entry")
})

test("documented script facet and orchestrator reuse each other's green results in both directions", async () => {
  const { project, marker } = writeScriptProject("facet-orchestrator-reuse")
  const env = isolatedEnv(marker)
  const check = [{ id: "typecheck", run: "npm run typecheck" }]

  const scriptFirst = spawnSync(process.execPath, [CHECK_FACET, "typecheck"], { cwd: project, env, encoding: "utf8", timeout: 60_000 })
  assert.equal(scriptFirst.status, 0, scriptFirst.stdout + scriptFirst.stderr)
  assert.equal(markerLines(marker), 1)

  const orchestratorSecond = await runChecks(check, { root: project, env, tempRoot: tempDir("dev-rover-facet-check-") })
  assert.equal(orchestratorSecond.ok, true)
  assert.equal(orchestratorSecond.results[0]!.reused, true, "the orchestrator reuses the script's green facet")
  assert.equal(markerLines(marker), 1)

  writeFileSync(path.join(project, "edit.txt"), "edit\n")
  const orchestratorEdited = await runChecks(check, { root: project, env, tempRoot: tempDir("dev-rover-facet-check-") })
  assert.equal(orchestratorEdited.results[0]!.reused, false)
  assert.equal(markerLines(marker), 2)

  const scriptReuse = spawnSync(process.execPath, [CHECK_FACET, "typecheck"], { cwd: project, env, encoding: "utf8", timeout: 60_000 })
  assert.equal(scriptReuse.status, 0, scriptReuse.stdout + scriptReuse.stderr)
  assert.match(scriptReuse.stdout, /reused typecheck/, "the documented script reuses the orchestrator's green facet")
  assert.equal(markerLines(marker), 2)
  assert.equal(existsSync(path.join(project, "edit.txt")), true)
})

test("the orchestrator never caches a failing or timed-out canonical check", async () => {
  const failingFixture = gitFixture("facet-red")
  const failingProject = failingFixture.project
  const failingMarker = path.join(tempDir("dev-rover-facet-red-marker-"), "runs.log")
  writeFileSync(path.join(failingProject, ".gitignore"), "node_modules/\ncoverage/\n")
  writeFileSync(path.join(failingProject, "fail.mjs"), [
    'import { appendFileSync } from "node:fs"',
    'appendFileSync(process.env.MARKER, "red\\n")',
    "process.exit(1)",
    "",
  ].join("\n"))
  writeFileSync(path.join(failingProject, "package.json"), JSON.stringify({
    name: "facet-red-fixture",
    private: true,
    type: "module",
    scripts: { typecheck: "node fail.mjs" },
  }))
  const failingEnv = isolatedEnv(failingMarker)
  const failingCheck = [{ id: "typecheck", run: "npm run typecheck" }]
  const redFirst = await runChecks(failingCheck, { root: failingProject, env: failingEnv, tempRoot: tempDir("dev-rover-facet-check-") })
  assert.equal(redFirst.ok, false)
  assert.equal(redFirst.results[0]!.status, "failed")
  assert.equal(redFirst.results[0]!.reused, false)
  assert.equal(markerLines(failingMarker), 1)
  const redSecond = await runChecks(failingCheck, { root: failingProject, env: failingEnv, tempRoot: tempDir("dev-rover-facet-check-") })
  assert.equal(redSecond.results[0]!.reused, false, "a red result is never reused")
  assert.equal(markerLines(failingMarker), 2)

  const hangFixture = gitFixture("facet-timeout")
  const hangProject = hangFixture.project
  const hangMarker = path.join(tempDir("dev-rover-facet-timeout-marker-"), "runs.log")
  writeFileSync(path.join(hangProject, ".gitignore"), "node_modules/\ncoverage/\n")
  writeFileSync(path.join(hangProject, "hang.mjs"), [
    'import { appendFileSync } from "node:fs"',
    'appendFileSync(process.env.MARKER, "hang\\n")',
    "setInterval(() => {}, 1000)",
    "",
  ].join("\n"))
  writeFileSync(path.join(hangProject, "package.json"), JSON.stringify({
    name: "facet-timeout-fixture",
    private: true,
    type: "module",
    scripts: { typecheck: "node hang.mjs" },
  }))
  const hangEnv = writeNpmShimEnv(isolatedEnv(hangMarker))
  const hangCheck = [{ id: "typecheck", run: "npm run typecheck", timeoutMs: 2_000 }]
  const timeoutFirst = await runChecks(hangCheck, { root: hangProject, env: hangEnv, tempRoot: tempDir("dev-rover-facet-check-") })
  assert.equal(timeoutFirst.ok, false)
  assert.equal(timeoutFirst.results[0]!.status, "timed-out")
  assert.equal(timeoutFirst.results[0]!.reused, false)
  assert.equal(markerLines(hangMarker), 1)
  const timeoutSecond = await runChecks(hangCheck, { root: hangProject, env: hangEnv, tempRoot: tempDir("dev-rover-facet-check-") })
  assert.equal(timeoutSecond.results[0]!.status, "timed-out")
  assert.equal(timeoutSecond.results[0]!.reused, false, "a timed-out result is never reused")
  assert.equal(markerLines(hangMarker), 2)
})

test("test:web reuse is gated on the lcov artifact existing, and a deleted artifact forces a real run", () => {
  const fixture = gitFixture("facet-web-artifact")
  const project = fixture.project
  const marker = path.join(tempDir("dev-rover-facet-web-marker-"), "runs.log")
  writeFileSync(path.join(project, ".gitignore"), "node_modules/\ncoverage/\n")
  mkdirSync(path.join(project, "node_modules", "vitest"), { recursive: true })
  writeFileSync(path.join(project, "node_modules", "vitest", "vitest.mjs"), [
    'import { appendFileSync, mkdirSync, writeFileSync } from "node:fs"',
    'appendFileSync(process.env.MARKER, "test-web\\n")',
    'mkdirSync("coverage/web", { recursive: true })',
    'writeFileSync("coverage/web/lcov.info", "TN:\\nSF:web/src/App.tsx\\nend_of_record\\n")',
    "",
  ].join("\n"))
  writeFileSync(path.join(project, "package.json"), JSON.stringify({
    name: "facet-web-fixture",
    private: true,
    type: "module",
    scripts: { "test:web": `node "${CHECK_FACET_SCRIPT}" test-web` },
  }))
  git(project, "add", ".")
  git(project, "commit", "--quiet", "-m", "web fixture")
  const env = isolatedEnv(marker)
  const artifact = path.join(project, "coverage", "web", "lcov.info")
  const run = () => spawnSync(process.execPath, [CHECK_FACET, "test-web"], { cwd: project, env, encoding: "utf8", timeout: 60_000 })

  const first = run()
  assert.equal(first.status, 0, first.stdout + first.stderr)
  assert.equal(existsSync(artifact), true)
  assert.equal(markerLines(marker), 1)
  const cached = run()
  assert.equal(cached.status, 0, cached.stdout + cached.stderr)
  assert.match(cached.stdout, /reused test-web/)
  assert.equal(markerLines(marker), 1)

  rmSync(artifact, { force: true })
  const afterDelete = run()
  assert.equal(afterDelete.status, 0, afterDelete.stdout + afterDelete.stderr)
  assert.doesNotMatch(afterDelete.stdout, /reused test-web/)
  assert.equal(markerLines(marker), 2, "a missing lcov artifact forces a real web test run")
  assert.equal(existsSync(artifact), true)
  const cachedAgain = run()
  assert.equal(cachedAgain.status, 0, cachedAgain.stdout + cachedAgain.stderr)
  assert.match(cachedAgain.stdout, /reused test-web/)
  assert.equal(markerLines(marker), 2)

  // Real vitest with the repository's own web config writes coverage/web/lcov.info.
  const fixtureRoot = realpathSync.native(tempDir("dev-rover-web-coverage-"))
  mkdirSync(path.join(fixtureRoot, "web", "src"), { recursive: true })
  copyFileSync(path.join(ROOT, "vitest.web.config.ts"), path.join(fixtureRoot, "vitest.web.config.ts"))
  copyFileSync(path.join(ROOT, "web", "src", "test-setup.ts"), path.join(fixtureRoot, "web", "src", "test-setup.ts"))
  writeFileSync(path.join(fixtureRoot, "web", "src", "smoke.ts"), "export const smokeValue = 1\n")
  writeFileSync(path.join(fixtureRoot, "web", "src", "smoke.test.ts"), [
    'import { expect, it } from "vitest"',
    'import { smokeValue } from "./smoke"',
    'it("smoke", () => expect(smokeValue).toBe(1))',
    "",
  ].join("\n"))
  symlinkSync(path.join(ROOT, "node_modules"), path.join(fixtureRoot, "node_modules"), process.platform === "win32" ? "junction" : "dir")
  assert.equal(existsSync(path.join(fixtureRoot, "web", "src", "test-setup.ts")), true)
  const vitestRun = spawnSync(process.execPath, [path.join(ROOT, "node_modules", "vitest", "vitest.mjs"), "run", "--config", "vitest.web.config.ts"], {
    cwd: fixtureRoot,
    env: cleanEnv(),
    encoding: "utf8",
    timeout: 120_000,
  })
  assert.equal(vitestRun.status, 0, vitestRun.stdout + vitestRun.stderr)
  const realArtifact = path.join(fixtureRoot, "coverage", "web", "lcov.info")
  assert.equal(existsSync(realArtifact), true, "vitest with vitest.web.config.ts produces coverage/web/lcov.info")
  assert.ok(statSync(realArtifact).size > 0)
})
