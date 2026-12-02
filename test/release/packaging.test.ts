import { test } from "node:test"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"

test("package metadata produces the complete public release", () => {
  const pkg = JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8"))
  assert.equal("private" in pkg, false)
  assert.equal(pkg.repository.url, "git+https://github.com/fabioformosa/dev-rover.git")
  assert.deepEqual(pkg.publishConfig, { access: "public", provenance: true })
  assert.deepEqual(pkg.files, [
    "dist",
    "gui",
    "CHANGELOG.md",
    "docs/reference.md",
    "docs/getting-started.md",
    "docs/integration-presets.md",
  ])
  assert.equal(pkg.main, "./dist/src/index.js")
  assert.deepEqual(pkg.exports, {
    ".": "./dist/src/index.js",
    "./config": "./dist/src/config/index.js",
    "./tui": "./dist/tui.js",
    "./gui-experimental": "./gui/gui-experimental.cjs",
  })
  assert.equal(pkg.scripts.prepack, "npm run build:release")
  assert.equal(pkg.scripts["build:release"], "npm run build && npm run build:gui")
  assert.equal(pkg.scripts["release:version"], "node scripts/release-version.ts")
  const build = readFileSync(new URL("../../scripts/build.ts", import.meta.url), "utf8")
  assert.match(build, /"src\/index\.js"/)
})
