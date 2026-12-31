import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { mkdirSync, rmSync, writeFileSync } from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { test } from "node:test"
import {
  discoverChangedFiles,
  missingBasePlan,
  planChangedChecks,
  planChangedChecksFromGit,
  planChangedTests,
} from "../../scripts/test-changed.ts"
import { testFiles } from "../../scripts/test-shards.ts"
import { git, gitFixture } from "../support/git.ts"
import { tempDir } from "../support/temp.ts"

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..")
const TEST_CHANGED = path.join(ROOT, "scripts", "test-changed.ts")

function writeProject(root: string, files: Record<string, string>): void {
  for (const [file, content] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(root, file)), { recursive: true })
    writeFileSync(path.join(root, file), content)
  }
}

function runNodeTest(root: string, file: string): number {
  const env: NodeJS.ProcessEnv = { ...process.env }
  for (const key of Object.keys(env)) if (key.startsWith("NODE_TEST_") || key.startsWith("NODE_CHANNEL_")) delete env[key]
  delete env.DEV_ROVER_SUITE_TOKEN
  const result = spawnSync(process.execPath, ["--test", "--no-warnings", file], { cwd: root, env, encoding: "utf8", timeout: 30_000 })
  return result.status ?? 1
}

test("changing mapping maps web, tooling/support and test-only files to relevant tests with reasons", () => {
  const web = planChangedTests(["web/src/api.ts"], ROOT)
  assert.equal(web.fallback, undefined)
  assert.ok(web.webTests.includes("web/src/api.test.ts"), "the same-name test runs")
  assert.ok(web.webTests.includes("web/src/App.test.tsx"), "reverse web dependents run too")
  assert.ok(web.webTests.length > 1, "central web module maps beyond its own test")
  assert.deepEqual(web.nodeTests, [])
  assert.match(web.entries[0]!.reason, /reverse.*dependency/i)

  const webTest = planChangedTests(["web/src/App.test.tsx"], ROOT)
  assert.deepEqual(webTest.webTests, ["web/src/App.test.tsx"])

  const nodeTest = planChangedTests(["test/command/parse.test.ts"], ROOT)
  assert.deepEqual(nodeTest.nodeTests, ["test/command/parse.test.ts"])

  const support = planChangedTests(["test/support/temp.ts"], ROOT)
  assert.equal(support.fallback, undefined)
  assert.ok(support.nodeTests.includes("test/support/temp.test.ts"), "the support test itself runs")
  assert.ok(support.nodeTests.some((file) => file.startsWith("test/adapters/")), "tests importing the support helper run")
  assert.ok(support.nodeTests.length < testFiles().length, "mapping is narrower than the full suite")

  const fakeLlm = planChangedTests(["test/support/fake-llm.ts"], ROOT)
  assert.equal(fakeLlm.fallback, undefined)
  assert.ok(fakeLlm.nodeTests.some((file) => file.startsWith("test/plugin/")), "transitive dependants of plugin-host run")

  const script = planChangedTests(["scripts/test-shards.ts"], ROOT)
  assert.equal(script.fallback, undefined)
  assert.ok(script.nodeTests.includes("test/release/shards.test.ts"))
  assert.ok(script.nodeTests.includes("test/release/check-config.test.ts"))

  const tooling = planChangedTests(["tooling/sonar/eslint.config.js"], ROOT)
  assert.equal(tooling.fallback, undefined)
  assert.ok(tooling.nodeTests.includes("test/release/check-config.test.ts"))
  const toolingPlan = planChangedChecks(["tooling/sonar/eslint.config.js"], ROOT)
  assert.equal(toolingPlan.checks.lint.mode, "full", "tool configuration forces full lint")
  assert.equal(toolingPlan.checks.typecheck.mode, "full")
})

test("shared/core changes keep the full-suite fallback and docs-only changes run nothing", () => {
  for (const file of ["src/engine/types.ts", "src/index.ts", "schema/repo.schema.json", "package.json", "vite.web.config.ts", "web/tsconfig.json"]) {
    const plan = planChangedTests([file], ROOT)
    assert.equal(plan.fallback, "shared", `${file} is a shared change`)
    assert.ok(plan.fallbackReason, `${file} carries an explicit fallback reason`)
    assert.deepEqual(plan.nodeTests, [])
    assert.deepEqual(plan.webTests, [])
  }
  for (const file of ["skills/dev-rover/SKILL.md", "templates/work-item.md", "presets/jira/preset.jsonc"]) {
    const plan = planChangedTests([file], ROOT)
    assert.equal(plan.fallback, "shared", `${file} is loaded dynamically and must not be treated as docs or ignored`)
    assert.match(plan.fallbackReason ?? "", /shared infrastructure/)
  }
  const mapped = planChangedTests(["src/adapters/local-md.ts"], ROOT)
  assert.equal(mapped.fallback, undefined)
  assert.deepEqual(mapped.nodeTests.includes("test/adapters/local-md.test.ts"), true)
  assert.ok(mapped.nodeTests.includes("test/adapters/registry.test.ts"), "reverse dependencies are included")
  assert.ok(mapped.nodeTests.length < testFiles().length, "selected tests stay narrower than the full suite")
  const mappedPlan = planChangedChecks(["src/adapters/local-md.ts"], ROOT)
  assert.equal(mappedPlan.checks.typecheck.mode, "full")
  assert.equal(mappedPlan.checks.lint.mode, "changed-files")
  assert.deepEqual(mappedPlan.checks.lint.files, ["src/adapters/local-md.ts"])
  assert.equal(mappedPlan.checks.e2e.mode, "full")

  const docs = planChangedTests(["docs/design.md", "README.md", "notes.txt"], ROOT)
  assert.equal(docs.docsOnly, true)
  assert.deepEqual(docs.code, [])
  assert.equal(docs.fallback, undefined)
  assert.deepEqual(docs.nodeTests, [])
  assert.deepEqual(docs.webTests, [])
  const docsPlan = planChangedChecks(["docs/design.md", "README.md", "notes.txt"], ROOT)
  assert.equal(docsPlan.checks.typecheck.mode, "none")
  assert.equal(docsPlan.checks.lint.mode, "none")
  assert.equal(docsPlan.checks.e2e.mode, "none")
  assert.equal(docsPlan.nodeMode, "none")
  assert.equal(docsPlan.webMode, "none")

  for (const file of ["src/config/types.ts", "tsconfig.json", "playwright.config.ts", ".dev-rover/repo.jsonc", "tooling/sonar/tsconfig.json"]) {
    const plan = planChangedTests([file], ROOT)
    assert.equal(plan.fallback, "shared", `${file} is a shared change`)
  }
})

test("changed-test mapping resolves web dependents, unmapped files, empty input and normalized duplicate paths", () => {
  const root = tempDir("dev-rover-changed-mapping-")
  writeProject(root, {
    "web/src/feature.ts": "export const feature = 1\n",
    "web/src/feature-view.test.tsx": 'import { feature } from "./feature"\nexport { feature }\n',
  })
  const webDependent = planChangedTests(["web/src/feature.ts"], root)
  assert.equal(webDependent.fallback, undefined)
  assert.deepEqual(webDependent.webTests, ["web/src/feature-view.test.tsx"])
  assert.equal(webDependent.entries[0]!.file, "web/src/feature.ts")
  assert.deepEqual(webDependent.entries[0]!.targets, ["web/src/feature-view.test.tsx"])
  assert.match(webDependent.entries[0]!.reason, /reverse dependency/)

  const unmapped = planChangedTests(["misc/data.bin"], ROOT)
  assert.equal(unmapped.fallback, "unmapped")
  assert.match(unmapped.fallbackReason ?? "", /unmapped change: no test covers misc\/data.bin/)
  assert.equal(unmapped.entries[0]!.file, "misc/data.bin")
  assert.deepEqual(unmapped.entries[0]!.targets, [])
  assert.deepEqual(unmapped.nodeTests, [])
  assert.deepEqual(unmapped.webTests, [])

  const missingSourceTest = planChangedTests([`src/command/never-referenced-${"anywhere"}.ts`], ROOT)
  assert.equal(missingSourceTest.fallback, "unmapped")
  assert.deepEqual(missingSourceTest.entries[0]!.targets, [])

  // One unmapped file in a batch cannot be silently ignored because another file matched.
  const mixed = planChangedTests(["src/adapters/local-md.ts", "misc/data.bin"], ROOT)
  assert.equal(mixed.fallback, "unmapped")
  assert.match(mixed.fallbackReason ?? "", /misc\/data\.bin/)

  assert.deepEqual(planChangedTests([], ROOT), {
    changed: [],
    code: [],
    docsOnly: false,
    entries: [],
    nodeTests: [],
    webTests: [],
  })

  const normalized = planChangedTests([".\\web\\src\\api.ts", "web/src/api.ts", "./web/src/api.ts"], ROOT)
  assert.deepEqual(normalized.changed, ["web/src/api.ts"])
  assert.ok(normalized.webTests.includes("web/src/api.test.ts"))
  assert.equal(normalized.entries.length, 1)
})

test("runtime assets, fixtures, web inputs, GUI inputs and uncertain contracts carry explicit reasons", () => {
  const rules = planChangedChecks(["src/comms/rules.md"], ROOT)
  assert.equal(rules.fallback, undefined, "a Markdown runtime asset is content, not documentation")
  assert.ok(rules.nodeTests.length > 0, "tests that import the module loading the asset are selected")
  assert.match(rules.entries[0]!.reason, /runtime asset/)
  assert.equal(rules.checks.typecheck.mode, "none")
  assert.equal(rules.checks.lint.mode, "none")
  assert.equal(rules.checks.e2e.mode, "full")

  const fixture = planChangedChecks(["test/fixtures/jira-issue-html.json"], ROOT)
  assert.equal(fixture.fallback, undefined)
  assert.ok(fixture.nodeTests.includes("test/adapters/presets.test.ts"))
  assert.match(fixture.entries[0]!.reason, /tooling, fixture or support file/)
  assert.equal(fixture.checks.typecheck.mode, "none")
  assert.equal(fixture.checks.lint.mode, "none")

  for (const webInput of ["web/index.html", "web/src/styles.css"]) {
    const plan = planChangedChecks([webInput], ROOT)
    assert.equal(plan.fallback, undefined)
    assert.ok(plan.webTests.includes("web/src/App.test.tsx"), `${webInput} selects web tests`)
    assert.ok(plan.webTests.every((file) => file.startsWith("web/src/") && file.includes(".test.")))
    assert.match(plan.entries[0]!.reason, /web input/)
    assert.equal(plan.checks.e2e.mode, "full")
  }

  const contracts = planChangedChecks(["src/ui/contracts/index.ts"], ROOT)
  assert.equal(contracts.fallback, undefined)
  assert.ok(contracts.nodeTests.includes("test/ui/contracts.test.ts"))
  assert.ok(contracts.webTests.includes("web/src/App.test.tsx"), "web consumers follow the shared contract")

  const manifest = planChangedChecks(["gui/plugin.toml"], ROOT)
  assert.equal(manifest.fallback, "uncertain")
  assert.match(manifest.fallbackReason ?? "", /uncertain contract: desktop manifest/)
  assert.equal(manifest.nodeMode, "full")
  assert.equal(manifest.webMode, "full")
  assert.equal(manifest.checks.lint.mode, "full")
  assert.equal(manifest.checks.e2e.mode, "full")

  const gui = planChangedChecks(["gui/init.js"], ROOT)
  assert.equal(gui.fallback, undefined)
  assert.ok(gui.nodeTests.includes("test/gui/window-plugin.test.ts"))
})

test("git discovery covers merge base, staged, unstaged, deleted, moved and untracked files", () => {
  const project = gitFixture("selection-git", {
    files: {
      "src/feature.ts": "export const feature = 1\n",
      "test/feature.test.ts": "import { feature } from '../../src/feature.ts'\nexport { feature }\n",
      "src/helper.ts": "export const helper = 1\n",
      "test/helper.test.ts": "import { helper } from '../../src/helper.ts'\nexport { helper }\n",
      "src/moved.ts": "export const moved = 1\n",
      "test/moved.test.ts": "import { moved } from '../../src/moved.ts'\nexport { moved }\n",
      "src/removed.ts": "export const removed = 1\n",
      "test/removed.test.ts": "import { removed } from '../../src/removed.ts'\nexport { removed }\n",
      "docs/guide.md": "# guide\n",
    },
    push: true,
  }).project
  git(project, "checkout", "--quiet", "-b", "feature")
  writeFileSync(path.join(project, "src", "feature.ts"), "export const feature = 2\n")
  git(project, "add", "src/feature.ts")
  git(project, "commit", "--quiet", "-m", "change feature")
  writeFileSync(path.join(project, "src", "helper.ts"), "export const helper = 2\n")
  writeFileSync(path.join(project, "src", "untracked.ts"), "export const untracked = 1\n")
  writeProject(project, { "test/untracked.test.ts": "import { untracked } from '../src/untracked.ts'\nexport { untracked }\n" })
  rmSync(path.join(project, "src", "removed.ts"))
  git(project, "mv", "src/moved.ts", "src/moved-new.ts")
  git(project, "mv", "test/moved.test.ts", "test/moved-new.test.ts")

  const discovered = discoverChangedFiles(project)
  assert.equal(discovered.missingBase, false)
  assert.ok(discovered.base)
  const byFile = new Map(discovered.changes.map((change) => [change.file, change]))
  assert.equal(byFile.get("src/feature.ts")?.status, "modified")
  assert.equal(byFile.get("src/helper.ts")?.status, "modified")
  assert.equal(byFile.get("src/untracked.ts")?.status, "added")
  assert.equal(byFile.get("test/untracked.test.ts")?.status, "added")
  assert.equal(byFile.get("src/removed.ts")?.status, "deleted")
  assert.equal(byFile.get("src/moved.ts")?.status, "deleted")
  assert.equal(byFile.get("src/moved.ts")?.movedTo, "src/moved-new.ts")
  assert.equal(byFile.get("src/moved-new.ts")?.status, "renamed")
  assert.equal(byFile.get("src/moved-new.ts")?.from, "src/moved.ts")
  assert.equal(byFile.get("test/moved-new.test.ts")?.status, "renamed")
  assert.equal(discovered.files.includes("src/helper.ts"), true)

  const plan = planChangedChecks(discovered.files, project, discovered.changes)
  assert.equal(plan.fallback, undefined, "staged, unstaged, deleted, moved and untracked changes are all planned")
  assert.equal(plan.nodeMode, "selected")
  for (const expected of [
    "test/feature.test.ts",
    "test/helper.test.ts",
    "test/untracked.test.ts",
    "test/removed.test.ts",
    "test/moved-new.test.ts",
  ]) assert.ok(plan.nodeTests.includes(expected), `plan includes ${expected}`)
  assert.ok(plan.entries.some((entry) => entry.file === "src/moved-new.ts" && entry.reason.startsWith("moved from src/moved.ts")))
  assert.ok(plan.entries.some((entry) => entry.file === "src/removed.ts" && entry.reason.startsWith("deleted file")))
  assert.equal(plan.checks.typecheck.mode, "full")
  assert.equal(plan.checks.lint.mode, "changed-files")
  assert.ok(plan.checks.lint.files.includes("src/feature.ts"))
  assert.ok(plan.checks.lint.files.includes("src/helper.ts"))
  assert.ok(!plan.checks.lint.files.includes("src/removed.ts"), "deleted files are not linted")
})

test("a missing merge base and an uncertain contract fall back to the complete plan explicitly", () => {
  const repo = tempDir("dev-rover-no-base-")
  git(repo, "init", "--quiet", "--initial-branch=work")
  writeFileSync(path.join(repo, "work.txt"), "content\n")
  git(repo, "add", ".")
  git(repo, "commit", "--quiet", "-m", "initial")
  const discovered = discoverChangedFiles(repo)
  assert.equal(discovered.missingBase, true)
  assert.equal(discovered.files.length, 0)
  const outcome = planChangedChecksFromGit(repo)
  assert.equal(outcome.plan.fallback, "missing-base")
  assert.match(outcome.plan.fallbackReason ?? "", /missing merge base/)
  assert.equal(outcome.plan.nodeMode, "full")
  assert.equal(outcome.plan.webMode, "full")
  assert.equal(outcome.plan.checks.typecheck.mode, "full")
  assert.equal(outcome.plan.checks.lint.mode, "full")
  assert.equal(outcome.plan.checks.e2e.mode, "full")
  const fallback = missingBasePlan()
  assert.equal(fallback.fallback, "missing-base")
  assert.equal(fallback.checks.e2e.mode, "full")

  const dryRun = spawnSync(process.execPath, [TEST_CHANGED, "--dry-run"], { cwd: repo, encoding: "utf8", timeout: 60_000 })
  assert.equal(dryRun.status, 0, dryRun.stdout + dryRun.stderr)
  assert.match(dryRun.stdout, /would run: the full suite \(missing base\)/)
})

test("seeded failing tests are selected for same-name, reverse dependency, fixture, runtime asset and web input changes", () => {
  const root = tempDir("dev-rover-seeded-failures-")
  writeProject(root, {
    "src/calc.ts": "export const calc = (): number => 2\n",
    "test/calc.test.ts": "import assert from 'node:assert/strict'\nimport { test } from 'node:test'\nimport { calc } from '../src/calc.ts'\ntest('calc', () => assert.equal(calc(), 1))\n",
    "src/helper.ts": "export const value = 10\n",
    "src/consumer.ts": "import { value } from './helper.ts'\nexport const result = value + 1\n",
    "test/consumer.test.ts": "import assert from 'node:assert/strict'\nimport { test } from 'node:test'\nimport { result } from '../src/consumer.ts'\ntest('consumer', () => assert.equal(result, 2))\n",
    "test/fixtures/data.json": "\"new\"\n",

    "test/reader.test.ts": "import assert from 'node:assert/strict'\nimport { readFileSync } from 'node:fs'\nimport { test } from 'node:test'\ntest('fixture', () => assert.equal(JSON.parse(readFileSync(new URL('./fixtures/data.json', import.meta.url), 'utf8')), 'old'))\n",
    "src/comms/rules.md": "new rules\n",
    "src/comms/index.ts": "export const rulesUrl = new URL('./rules.md', import.meta.url)\n",
    "test/comms.test.ts": "import assert from 'node:assert/strict'\nimport { readFileSync } from 'node:fs'\nimport { test } from 'node:test'\nimport { rulesUrl } from '../src/comms/index.ts'\ntest('rules', () => assert.equal(readFileSync(rulesUrl, 'utf8'), 'old rules\\n'))\n",
    "web/src/styles.css": "body { color: red; }\n",
    "web/src/App.test.tsx": "export {}\n",
    "web/src/feature.ts": "export const feature = 1\n",
    "web/src/feature.test.ts": "import { feature } from './feature'\nexport { feature }\n",
  })

  const sameName = planChangedChecks(["src/calc.ts"], root)
  assert.deepEqual(sameName.nodeTests, ["test/calc.test.ts"])
  assert.equal(runNodeTest(root, sameName.nodeTests[0]!), 1, "the seeded same-name regression fails when the selected test runs")

  const reverse = planChangedChecks(["src/helper.ts"], root)
  assert.ok(reverse.nodeTests.includes("test/consumer.test.ts"), "the reverse dependent test is selected")
  assert.equal(runNodeTest(root, "test/consumer.test.ts"), 1, "the seeded reverse-dependency regression fails when the selected test runs")

  const fixture = planChangedChecks(["test/fixtures/data.json"], root)
  assert.ok(fixture.nodeTests.includes("test/reader.test.ts"), "the fixture reader is selected")
  assert.equal(runNodeTest(root, "test/reader.test.ts"), 1, "the seeded fixture regression fails when the selected test runs")

  const runtime = planChangedChecks(["src/comms/rules.md"], root)
  assert.ok(runtime.nodeTests.includes("test/comms.test.ts"), "the runtime asset importer is selected")
  assert.equal(runNodeTest(root, "test/comms.test.ts"), 1, "the seeded runtime-asset regression fails when the selected test runs")

  const web = planChangedChecks(["web/src/styles.css"], root)
  assert.ok(web.webTests.includes("web/src/App.test.tsx"), "web input selects the web suite")
  const webSource = planChangedChecks(["web/src/feature.ts"], root)
  assert.ok(webSource.webTests.includes("web/src/feature.test.ts"))

  const dynamic = planChangedChecks(["skills/dev-rover/SKILL.md"], root)
  assert.equal(dynamic.fallback, "shared")
  assert.equal(dynamic.nodeMode, "full")
  assert.equal(dynamic.webMode, "full")
  const unmapped = planChangedChecks(["misc/data.bin"], root)
  assert.equal(unmapped.fallback, "unmapped")
  assert.equal(unmapped.checks.e2e.mode, "full")
})
