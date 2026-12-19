import { test } from "node:test"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"

test("package metadata produces the complete public release", () => {
  const pkg = JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8"))
  const lock = JSON.parse(readFileSync(new URL("../../package-lock.json", import.meta.url), "utf8"))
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
    "./gui-experimental": "./gui/plugin.toml",
  })
  assert.equal(pkg.scripts.prepack, "npm run build")
  assert.equal("build:gui" in pkg.scripts, false)
  assert.equal("build:release" in pkg.scripts, false)
  assert.equal(pkg.scripts["release:version"], "node scripts/release-version.ts")
  assert.equal(pkg.dependencies["@opencode/plugin"], "2.6.4")
  assert.equal(pkg.devDependencies["@opencode/sdk"], "2.6.4")
  assert.equal(lock.packages[""].dependencies["@opencode/plugin"], "2.6.4")
  assert.equal(lock.packages[""].devDependencies["@opencode/sdk"], "2.6.4")
  assert.equal(lock.packages["node_modules/@opencode/plugin"].version, "2.6.4")
  assert.equal(lock.packages["node_modules/@opencode/sdk"].version, "2.6.4")
  const build = readFileSync(new URL("../../scripts/build.ts", import.meta.url), "utf8")
  assert.match(build, /"src\/index\.js"/)
})

test("documents OpenCode 2.6.4 as the minimum supported version and the NEXT-VERSION changelog entries", () => {
  const readme = readFileSync(new URL("../../README.md", import.meta.url), "utf8")
  const gettingStarted = readFileSync(new URL("../../docs/getting-started.md", import.meta.url), "utf8")
  const reference = readFileSync(new URL("../../docs/reference.md", import.meta.url), "utf8")
  assert.match(readme, /minimum supported version: 2\.6\.4/)
  assert.match(gettingStarted, /versione minima supportata: 2\.6\.4/)
  assert.match(reference, /minimum supported version: 2\.6\.4/)

  const changelog = readFileSync(new URL("../../CHANGELOG.md", import.meta.url), "utf8")
  assert.equal(changelog.match(/^## \[NEXT-VERSION\]$/gm)?.length, 1)
  const next = changelog.slice(changelog.indexOf("## [NEXT-VERSION]"), changelog.indexOf("## [0.11.0]"))
  assert.match(next, /OpenCode 2\.6\.4 is the minimum supported version/)
  assert.match(next, /Capture fields open in one native OpenCode form/)
  assert.match(next, /Psychoscript/)
})
