import assert from "node:assert/strict"
import { readdirSync, readFileSync } from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { test } from "node:test"
import { e2eOutDir, e2eWorkers } from "../../scripts/e2e-config.ts"

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..")
const read = (relative: string) => readFileSync(path.join(ROOT, relative), "utf8")

test("E2E runs Playwright with more than one bounded worker and full parallelism", () => {
  assert.equal(e2eWorkers(1), 2)
  assert.equal(e2eWorkers(2), 2)
  assert.equal(e2eWorkers(12), 4)
  const config = read("playwright.config.ts")
  assert.match(config, /fullyParallel: true/)
  assert.match(config, /workers: e2eWorkers\(\)/)
})

test("E2E builds one minimal isolated artifact instead of running the full build into dist/", () => {
  const pkg = JSON.parse(read("package.json")) as { scripts: Record<string, string> }
  assert.equal(pkg.scripts["test:e2e:web"], "node scripts/e2e-build.ts && playwright test --config playwright.config.ts")
  const build = read("scripts/e2e-build.ts")
  assert.doesNotMatch(build, /["']scripts\/build\.ts["']|vite\.tui\.config/)
  assert.doesNotMatch(pkg.scripts["test:e2e:web"]!, /npm run build/)
  assert.match(build, /vite\.web\.config\.ts/)
  assert.match(build, /verifyBuildOutput/)
  assert.match(build, /e2eOutDir/)
  const out = e2eOutDir(ROOT, {})
  assert.equal(path.basename(out), "dist-e2e")
  assert.notEqual(path.resolve(out), path.resolve(ROOT, "dist"))
  assert.match(read(".gitignore"), /^dist-e2e\/$/m)
  const vite = read("vite.web.config.ts")
  assert.match(vite, /DEV_ROVER_UI_OUT \?\? path\.join\(ROOT, "dist", "ui"\)/)
})

test("every Playwright spec reads the isolated artifact and owns its temporary fixture", () => {
  const dir = path.join(ROOT, "test", "e2e")
  const specs = readdirSync(dir).filter((name) => name.endsWith(".spec.ts"))
  assert.ok(specs.length >= 6)
  for (const spec of specs) {
    const source = readFileSync(path.join(dir, spec), "utf8")
    assert.match(source, /from "\.\/support\.ts"/, `${spec} imports the shared isolated artifact paths`)
    assert.doesNotMatch(source, /"dist",\s*"src",\s*"ui"/, `${spec} must not read the full build's dist/`)
    assert.doesNotMatch(source, /"dist",\s*"ui"/, `${spec} must not read the full build's dist/ui`)
    assert.doesNotMatch(source, /npm run build/, `${spec} must not trigger the full build`)
  }
})
