import { test } from "node:test"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { bumpPluginVersion, cutSection, parseVersion } from "../../scripts/release-version.ts"

const changelog = [
  "# Changelog",
  "",
  "## [NEXT-VERSION]",
  "",
  "### Added",
  "",
  "- **A feature.** How to use it.",
  "",
  "## [0.9.0] - 2026-12-02",
  "",
  "### Fixed",
  "",
  "- **A bug.** Who was affected.",
  "",
].join("\n")

test("replaces the marker with the version and date", () => {
  const cut = cutSection(changelog, "0.10.0", "2026-12-15")
  assert.match(cut, /^## \[0\.10\.0\] - 2026-12-15$/m)
  assert.doesNotMatch(cut, /NEXT-VERSION/)
  assert.match(cut, /## \[0\.9\.0\] - 2026-12-02/)
  assert.match(cut, /- \*\*A feature\.\*\* How to use it\./)
})

test("keeps CRLF line endings", () => {
  const crlf = changelog.replace(/\n/g, "\r\n")
  const cut = cutSection(crlf, "0.10.0", "2026-12-15")
  assert.equal(cut, crlf.replace("## [NEXT-VERSION]", "## [0.10.0] - 2026-12-15"))
  assert.doesNotMatch(cut.replace(/\r\n/g, ""), /\n/)
})

test("refuses a missing, duplicated or already released section", () => {
  assert.throws(() => cutSection("# Changelog\n", "0.10.0", "2026-12-15"), /no .*NEXT-VERSION/)
  assert.throws(
    () => cutSection(`${changelog}\n## [NEXT-VERSION]\n`, "0.10.0", "2026-12-15"),
    /2 .*NEXT-VERSION.*exactly one/,
  )
  assert.throws(() => cutSection(changelog, "0.9.0", "2026-12-15"), /already has a section/)
})

test("refuses a section with no entries", () => {
  const empty = "# Changelog\n\n## [NEXT-VERSION]\n\n## [0.9.0] - 2026-12-02\n"
  assert.throws(() => cutSection(empty, "0.10.0", "2026-12-15"), /no entries/)

  const comment = "# Changelog\n\n## [NEXT-VERSION]\n\n<!-- notes later -->\n\n## [0.9.0] - 2026-12-02\n"
  assert.throws(() => cutSection(comment, "0.10.0", "2026-12-15"), /no entries/)
})

test("accepts only a stable x.y.z version", () => {
  assert.equal(parseVersion(" 0.10.0 "), "0.10.0")
  for (const input of ["v0.10.0", "0.10", "0.10.0-dev.0", "01.0.0", ""]) {
    assert.throws(() => parseVersion(input), /stable x\.y\.z/)
  }
})

test("rejects a malformed release date", () => {
  assert.throws(() => cutSection(changelog, "0.10.0", "15/12/2026"), /yyyy-mm-dd/)
})

test("bumps the Psychoscript manifest version and keeps the rest of the file", () => {
  const manifest = [
    "#:schema ../node_modules/@opencode/plugin/gui-experimental/plugin.schema.json",
    'id = "dev-rover"',
    'version = "0.9.0"',
    'entry = "init.js"',
  ].join("\n")
  assert.equal(bumpPluginVersion(manifest, "0.10.0"), manifest.replace('version = "0.9.0"', 'version = "0.10.0"'))

  const crlf = manifest.replace(/\n/g, "\r\n")
  assert.equal(bumpPluginVersion(crlf, "0.10.0"), crlf.replace('version = "0.9.0"', 'version = "0.10.0"'))
  assert.throws(() => bumpPluginVersion('id = "dev-rover"\n', "0.10.0"), /no version line/)
  assert.throws(() => bumpPluginVersion(manifest, "v0.10.0"), /stable x\.y\.z/)
})

test("keeps package.json and gui/plugin.toml versions in sync", () => {
  const pkg = JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8")) as { version: string }
  const manifest = readFileSync(new URL("../../gui/plugin.toml", import.meta.url), "utf8")
  const version = /^version\s*=\s*"([^"]+)"\s*$/m.exec(manifest)?.[1]
  assert.equal(version, pkg.version)
})
