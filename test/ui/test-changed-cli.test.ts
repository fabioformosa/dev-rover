import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { mkdirSync, writeFileSync } from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { test } from "node:test"
import { git, gitFixture } from "../support/git.ts"

const CLI = fileURLToPath(new URL("../../scripts/test-changed.ts", import.meta.url))

function cleanEnv(): NodeJS.ProcessEnv {
  const env = { ...process.env }
  delete env.DEV_ROVER_SLOT_TOKEN
  delete env.DEV_ROVER_SLOT_DIR
  delete env.DEV_ROVER_SLOT_BUDGET
  delete env.DEV_ROVER_CACHE_DIR
  delete env.DEV_ROVER_SUITE_TOKEN
  for (const key of Object.keys(env)) if (key.startsWith("NODE_TEST_") || key.startsWith("NODE_CHANNEL_")) delete env[key]
  return env
}

function commit(project: string, files: Record<string, string>, message = "change"): void {
  for (const [file, content] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(project, file)), { recursive: true })
    writeFileSync(path.join(project, file), content)
  }
  git(project, "add", ".")
  git(project, "commit", "--quiet", "-m", message)
}

test("test:changed --dry-run maps web, tooling and test-only changes instead of running the full suite", () => {
  const project = gitFixture("changed-mapped").project
  commit(project, {
    "web/src/api.ts": "export const api = 1\n",
    "web/src/api.test.ts": "export {}\n",
    "scripts/tool.ts": "export const tool = 1\n",
    "test/release/tool.test.ts": "import { tool } from '../../scripts/tool.ts'\nexport { tool }\n",
    "test/only.test.ts": "export {}\n",
  })
  const result = spawnSync(process.execPath, [CLI, "--dry-run"], { cwd: project, env: cleanEnv(), encoding: "utf8", timeout: 60_000 })
  assert.equal(result.status, 0, result.stdout + result.stderr)
  assert.match(result.stdout, /web\/src\/api\.ts -> web\/src\/api\.test\.ts/)
  assert.match(result.stdout, /scripts\/tool\.ts -> test\/release\/tool\.test\.ts/)
  assert.match(result.stdout, /test\/only\.test\.ts -> test\/only\.test\.ts/)
  assert.doesNotMatch(result.stdout, /would run: the full suite/)
})

test("test:changed --dry-run falls back to the full suite for shared changes and runs nothing for docs", () => {
  const shared = gitFixture("changed-shared").project
  commit(shared, { "src/engine/types.ts": "export type X = 1\n" })
  const sharedRun = spawnSync(process.execPath, [CLI, "--dry-run"], { cwd: shared, env: cleanEnv(), encoding: "utf8", timeout: 60_000 })
  assert.equal(sharedRun.status, 0, sharedRun.stdout + sharedRun.stderr)
  assert.match(sharedRun.stdout, /would run: the full suite \(shared change\)/)

  const docs = gitFixture("changed-docs").project
  commit(docs, { "docs/guide.md": "# guide\n", "README.md": "# changed\n" })
  const docsRun = spawnSync(process.execPath, [CLI, "--dry-run"], { cwd: docs, env: cleanEnv(), encoding: "utf8", timeout: 60_000 })
  assert.equal(docsRun.status, 0, docsRun.stdout + docsRun.stderr)
  assert.match(docsRun.stdout, /all documentation: no tests to run/)
})
