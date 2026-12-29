import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { existsSync, readFileSync } from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { test } from "node:test"
import { resolveExecutable } from "../../src/adapters/exec.ts"

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..")
const read = (relative: string) => readFileSync(path.join(ROOT, relative), "utf8")

function git(args: string[]): string {
  return execFileSync(resolveExecutable("git"), args, { cwd: ROOT, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim()
}

/**
 * The test-tooling work item is 124: its commits carry the `124:` subject prefix. Checking only
 * those commits keeps the scope guard meaningful after 124 merged onto main, instead of flagging
 * every later work item whose branch changes src/.
 */
function productionSrcChanges(): string[] | undefined {
  let log: string
  try {
    log = git(["log", "--format=%H", "--name-only", "--grep=^124:", "HEAD", "--", "src"])
  } catch {
    return undefined
  }
  const modified = log.split(/\r?\n/).filter((line) => line && !/^[0-9a-f]{40}$/.test(line))
  const untracked = git(["ls-files", "--others", "--exclude-standard", "--", "src"]).split(/\r?\n/).filter(Boolean)
  return [...new Set([...modified, ...untracked])].sort((left, right) => left.localeCompare(right))
}

test("testing docs cover reuse, slots, timing refresh, changed-test mapping and the CI layout", () => {
  const contributing = read("CONTRIBUTING.md")
  const reference = read("docs/reference.md")
  const design = read("docs/design.md")
  for (const [name, text] of [["CONTRIBUTING.md", contributing], ["docs/reference.md", reference], ["docs/design.md", design]] as const) {
    assert.match(text, /reuse/i, `${name} documents green-result reuse`)
    assert.match(text, /slot/i, `${name} documents the machine-wide slot pool`)
    assert.match(text, /test:timings|refresh-shard-timings/i, `${name} documents timing refresh`)
    assert.match(text, /test:changed/, `${name} documents changed-test mapping`)
    assert.match(text, /ci\.yml|CI /, `${name} documents the CI layout`)
  }
  assert.match(contributing, /DEFAULT_WEIGHT_MS/)
  assert.match(reference, /coverage\/web\/lcov\.info/)
  assert.match(design, /coverage merge|coverage artifacts|merges coverage/i)
})

const ALLOWED_SRC_FILES = [
  "src/adapters/checks.ts",
  "src/adapters/containment-launcher.ts",
  "src/adapters/containment-windows-job.ts",
  "src/adapters/containment.ts",
  "src/adapters/exec.ts",
  "src/adapters/invokers.ts",
  "src/adapters/release.ts",
  "src/adapters/worktree-hook.ts",
  "src/application/config-catalog.ts",
  "src/application/integrations/connection-test.ts",
  "src/application/repositories-service.ts",
  "src/config/checks.ts",
  "src/config/defaults.ts",
  "src/config/index.ts",
  "src/config/load.ts",
  "src/config/types.ts",
  "src/config/validate.ts",
  "src/engine/types.ts",
  "src/plugin/setup.ts",
  "src/ui/contracts/index.ts",
  "src/ui/contracts/repositories.ts",
  "src/ui/server/folders.ts",
  "src/ui/server/http.ts",
  "src/ui/server/index.ts",
  "src/ui/server/inspect.ts",
  "src/ui/server/projects.ts",
  "src/ui/server/runtime.ts",
]

test("no production src/ file outside the containment, repository checks mode and UI add-project work items is changed", () => {
  const changed = productionSrcChanges()
  if (changed === undefined) return
  const outside = changed.filter((file) => !ALLOWED_SRC_FILES.includes(file))
  assert.deepEqual(outside, [], `production src files changed outside containment, repository checks mode and UI add-project: ${outside.join(", ")}`)
  assert.equal(existsSync(path.join(ROOT, "src", "index.ts")), true)
})
