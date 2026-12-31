import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { existsSync, readFileSync, writeFileSync } from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { test } from "node:test"
import { REPOSITORY_CHECKS } from "../../scripts/check-orchestrator.ts"
import { commitFiles, gitFixture } from "../support/git.ts"
import { tempDir } from "../support/temp.ts"

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..")
const ORCHESTRATOR = path.join(ROOT, "scripts", "check-orchestrator.ts")

function cleanEnv(overrides: Record<string, string> = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env }
  for (const key of [
    "DEV_ROVER_SUITE_TOKEN",
    "DEV_ROVER_TESTS_ALLOW_RUN",
    "DEV_ROVER_SLOT_TOKEN",
    "DEV_ROVER_SLOT_BUDGET",
    "DEV_ROVER_SLOT_DIR",
    "DEV_ROVER_CACHE_DIR",
    "DEV_ROVER_FACET",
    "DEV_ROVER_COVERAGE",
    "DEV_ROVER_CHECK_MODE",
    "NODE_TEST_CONTEXT",
  ]) delete env[key]
  for (const key of Object.keys(env)) if (key.startsWith("NODE_TEST_") || key.startsWith("NODE_CHANNEL_")) delete env[key]
  return {
    ...env,
    DEV_ROVER_SLOT_DIR: tempDir("dev-rover-affected-slots-"),
    DEV_ROVER_SLOT_BUDGET: "16",
    DEV_ROVER_CACHE_DIR: tempDir("dev-rover-affected-cache-"),
    ...overrides,
  }
}

function withPrependingPath(env: NodeJS.ProcessEnv, directory: string): NodeJS.ProcessEnv {
  const key = Object.keys(env).find((name) => name.toLowerCase() === "path") ?? "PATH"
  const value = `${directory}${path.delimiter}${env[key] ?? ""}`
  const result = { ...env, [key]: value }
  if (key !== "PATH") result.PATH = value
  if (key !== "Path") result.Path = value
  return result
}

function runNode(cwd: string, args: string[], env: NodeJS.ProcessEnv): { status: number | null; stdout: string; stderr: string } {
  const result = spawnSync(process.execPath, args, { cwd, env, encoding: "utf8", timeout: 60_000, windowsHide: true })
  return { status: result.status, stdout: result.stdout ?? "", stderr: result.stderr ?? "" }
}

function writeAffectedStubProject(name: string): { project: string; marker: string; env: NodeJS.ProcessEnv } {
  const fixture = gitFixture(name, {
    files: {
      ".gitignore": "node_modules/\ncoverage/\n",
      "package.json": JSON.stringify({
        name: `${name}-fixture`,
        private: true,
        type: "module",
        scripts: {
          typecheck: "node stub.mjs typecheck",
          lint: "node stub.mjs lint",
          "test:web": "node stub.mjs test-web",
          "test:e2e:web": "node stub.mjs test-e2e-web",
        },
      }),
      "stub.mjs": [
        'import { appendFileSync } from "node:fs"',
        'appendFileSync(process.env.MARKER, `${process.argv[2]}\\n`)',
        "",
      ].join("\n"),
      "scripts/test-shard.ts": [
        'import { appendFileSync } from "node:fs"',
        'appendFileSync(process.env.MARKER, `test-${process.argv[2]}\\n`)',
        "",
      ].join("\n"),
      "src/engine/verdict.ts": "export const verdict = 1\n",
      "src/engine/types.ts": "export type Shared = 1\n",
      "docs/note.md": "# note\n",
    },
    push: true,
  })
  const markerDir = tempDir(`dev-rover-${name}-marker-`)
  const marker = path.join(markerDir, "runs.log")
  const shimDir = tempDir(`dev-rover-${name}-npm-shim-`)
  const stub = path.join(fixture.project, "stub.mjs")
  if (process.platform === "win32") {
    writeFileSync(path.join(shimDir, "npm.cmd"), [
      "@echo off",
      "set \"id=%~2\"",
      "if \"%id%\"==\"test:web\" set \"id=test-web\"",
      "if \"%id%\"==\"test:e2e:web\" set \"id=test-e2e-web\"",
      `"${process.execPath}" "${stub}" "%id%"`,
      "",
    ].join("\r\n"))
  } else {
    writeFileSync(path.join(shimDir, "npm"), [
      "#!/bin/sh",
      "id=\"$2\"",
      "[ \"$id\" = \"test:web\" ] && id=test-web",
      "[ \"$id\" = \"test:e2e:web\" ] && id=test-e2e-web",
      `exec "${process.execPath}" "${stub}" "$id"`,
      "",
    ].join("\n"), { mode: 0o755 })
  }
  return { project: fixture.project, marker, env: withPrependingPath(cleanEnv({ MARKER: marker }), shimDir) }
}

test("affected CLI reports selected and deferred checks, falls back on shared changes and honors the full rollback switch", () => {
  const docsFixture = writeAffectedStubProject("affected-docs")
  commitFiles(docsFixture.project, { "docs/note.md": "# changed note\n" })
  const docsReport = path.join(tempDir("dev-rover-affected-docs-report-"), "report.json")
  const docsRun = runNode(docsFixture.project, [ORCHESTRATOR, "--affected", "--report", docsReport], docsFixture.env)
  assert.equal(docsRun.status, 0, docsRun.stdout + docsRun.stderr)
  assert.match(docsRun.stdout, /local gate: affected plan/)
  assert.match(docsRun.stdout, /local gate: selected checks: none/)
  assert.match(docsRun.stdout, /local gate: deferred checks: typecheck/)
  assert.match(docsRun.stdout, /local gate: selected green is not full green/)
  assert.match(docsRun.stdout, /all 0 checks passed/)
  assert.match(docsRun.stdout, /ran: none/)
  assert.match(docsRun.stdout, /reused: none/)
  assert.equal(existsSync(docsFixture.marker), false, "docs-only affected gate runs no command")
  const docsParsed = JSON.parse(readFileSync(docsReport, "utf8")) as {
    deferred: Array<{ id: string }>
    results: unknown[]
    localGate: { mode: string; scope: string; deferred: Array<{ id: string }> }
  }
  assert.equal(docsParsed.localGate.mode, "affected")
  assert.equal(docsParsed.localGate.scope, "selected")
  assert.deepEqual(docsParsed.deferred.map((check) => check.id), REPOSITORY_CHECKS.map((check) => check.id))
  assert.deepEqual(docsParsed.results, [])

  const sharedFixture = writeAffectedStubProject("affected-shared")
  commitFiles(sharedFixture.project, { "src/engine/types.ts": "export type Shared = 2\n" })
  const sharedRun = runNode(sharedFixture.project, [ORCHESTRATOR, "--affected"], sharedFixture.env)
  assert.equal(sharedRun.status, 0, sharedRun.stdout + sharedRun.stderr)
  assert.match(sharedRun.stdout, /local gate: affected plan fell back to the complete check plan \(full fallback \(shared\)/)
  assert.match(sharedRun.stdout, /all 7 checks passed/)
  assert.match(sharedRun.stdout, /deferred: none/)
  const sharedRuns = readFileSync(sharedFixture.marker, "utf8").trim().split(/\r?\n/).sort((left, right) => left.localeCompare(right))
  assert.deepEqual(sharedRuns, ["lint", "test-contract", "test-e2e-web", "test-plugin", "test-rest", "test-web", "typecheck"])

  const rollbackFixture = writeAffectedStubProject("affected-rollback")
  commitFiles(rollbackFixture.project, { "docs/note.md": "# rollback note\n" })
  const rollbackReport = path.join(tempDir("dev-rover-affected-rollback-report-"), "report.json")
  const rollbackRun = runNode(rollbackFixture.project, [ORCHESTRATOR, "--affected", "--report", rollbackReport], {
    ...rollbackFixture.env,
    DEV_ROVER_CHECK_MODE: "full",
  })
  assert.equal(rollbackRun.status, 0, rollbackRun.stdout + rollbackRun.stderr)
  assert.doesNotMatch(rollbackRun.stdout, /local gate: affected plan/)
  assert.match(rollbackRun.stdout, /all 7 checks passed/)
  assert.match(rollbackRun.stdout, /deferred: none/)
  const rollbackRuns = readFileSync(rollbackFixture.marker, "utf8").trim().split(/\r?\n/).sort((left, right) => left.localeCompare(right))
  assert.deepEqual(rollbackRuns, ["lint", "test-contract", "test-e2e-web", "test-plugin", "test-rest", "test-web", "typecheck"])
  const rollbackParsed = JSON.parse(readFileSync(rollbackReport, "utf8")) as { localGate: { mode: string; scope: string; deferred: unknown[] } }
  assert.equal(rollbackParsed.localGate.mode, "full")
  assert.equal(rollbackParsed.localGate.scope, "complete")
  assert.deepEqual(rollbackParsed.localGate.deferred, [])
})
