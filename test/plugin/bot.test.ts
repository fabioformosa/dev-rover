import assert from "node:assert/strict"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { describe, it } from "node:test"
import {
  DOCUMENTS,
  packageRoot,
  parseChangelog,
  readDocument,
  readPackageVersion,
  renderGreeting,
  whatsNew,
} from "../../src/plugin/bot.ts"

const CHANGELOG = `# Changelog

## [0.2.0] - 2026-12-01
### Added
- the second release

## [0.1.2] - 2026-11-29
### Added
- the first release

## [0.1.1] - 2026-11-20
### Fixed
- a hotfix
`

describe("changelog", () => {
  it("parses one section per released version, newest first", () => {
    const sections = parseChangelog(CHANGELOG)

    assert.deepEqual(sections.map((section) => section.version), ["0.2.0", "0.1.2", "0.1.1"])
    assert.equal(sections[1]?.date, "2026-11-29")
    assert.match(sections[1]?.body ?? "", /the first release/)
    assert.doesNotMatch(sections[1]?.body ?? "", /the second release/)
  })

  it("keeps the text of a section until the next released version", () => {
    const sections = parseChangelog(CHANGELOG)

    assert.doesNotMatch(sections[0]?.body ?? "", /\[0\.1\.2\]/)
    assert.match(sections[2]?.body ?? "", /a hotfix/)
  })

  it("reads a word before the first version, such as Unreleased or NEXT-VERSION, as no released version", () => {
    const sections = parseChangelog(`# Changelog\n\n## [NEXT-VERSION]\n\n- still in progress\n\n## [Unreleased]\n\n- also in progress\n\n## [0.1.2] - 2026-11-29\n\n- first\n`)

    assert.deepEqual(sections.map((section) => section.version), ["0.1.2"])
  })
})

describe("what is new", () => {
  const sections = parseChangelog(CHANGELOG)

  it("announces only the installed version's section on a first bot", () => {
    const news = whatsNew(sections, "0.1.2", undefined)

    assert.equal(news.kind, "first")
    assert.deepEqual(news.kind === "first" && news.sections.map((section) => section.version), ["0.1.2"])
  })

  it("announces every section after an older last-seen, newest first", () => {
    const news = whatsNew(sections, "0.2.0", "0.1.0")

    assert.equal(news.kind, "updates")
    assert.deepEqual(news.kind === "updates" && news.sections.map((section) => section.version), ["0.2.0", "0.1.2", "0.1.1"])
  })

  it("says nothing changed when last-seen is the installed version", () => {
    assert.deepEqual(whatsNew(sections, "0.1.2", "0.1.2"), { kind: "unchanged", version: "0.1.2" })
  })

  it("announces nothing on a downgrade", () => {
    assert.deepEqual(whatsNew(sections, "0.1.2", "0.2.0"), { kind: "downgrade", version: "0.1.2", lastSeen: "0.2.0" })
  })

  it("treats an installed version without a section as unavailable", () => {
    assert.deepEqual(whatsNew(sections, "0.3.0-dev.0", undefined), { kind: "unavailable", version: "0.3.0-dev.0", reason: "no-section" })
  })

  it("treats a missing changelog as unavailable", () => {
    assert.deepEqual(whatsNew(undefined, "0.1.2", undefined), { kind: "unavailable", version: "0.1.2", reason: "missing-changelog" })
  })

  it("orders a release after its prerelease", () => {
    const releases = parseChangelog("## [1.0.0] - 2026-12-01\n\n- stable\n\n## [1.0.0-dev.0] - 2026-11-01\n\n- dev\n")
    const news = whatsNew(releases, "1.0.0", "1.0.0-dev.0")

    assert.equal(news.kind, "updates")
    assert.deepEqual(news.kind === "updates" && news.sections.map((section) => section.version), ["1.0.0"])
  })
})

describe("greeting", () => {
  const sections = parseChangelog(CHANGELOG)

  it("names the installed version and the first section", () => {
    const text = renderGreeting(whatsNew(sections, "0.1.2", undefined))

    assert.match(text, /Installed version: \*\*0\.1\.2\*\*/)
    assert.match(text, /the first release/)
    assert.doesNotMatch(text, /the second release/)
  })

  it("renders an update newest first and says last-seen advances", () => {
    const text = renderGreeting(whatsNew(sections, "0.2.0", "0.1.0"))
    const first = text.indexOf("[0.2.0]")
    const second = text.indexOf("[0.1.2]")

    assert.ok(first !== -1 && second !== -1 && first < second, text)
    assert.match(text, /last seen \*\*0\.1\.0\*\*/i)
  })

  it("says in one line that nothing changed since the installed version", () => {
    const text = renderGreeting(whatsNew(sections, "0.1.2", "0.1.2"))

    assert.match(text, /Nothing changed since \*\*0\.1\.2\*\*/)
  })

  it("says a downgrade announces nothing and resets last-seen", () => {
    const text = renderGreeting(whatsNew(sections, "0.1.2", "0.2.0"))

    assert.match(text, /newer than the installed version/)
    assert.match(text, /resets? .*0\.1\.2|0\.1\.2.*reset/i)
  })

  it("says what is new is unavailable, without inventing a section", () => {
    const missing = renderGreeting(whatsNew(sections, "0.3.0-dev.0", undefined))
    const absent = renderGreeting(whatsNew(undefined, "0.1.2", undefined))

    assert.match(missing, /unavailable/i)
    assert.match(missing, /0\.3\.0-dev\.0/)
    assert.match(absent, /unavailable/i)
    assert.match(absent, /changelog/i)
  })
})

describe("shipped documents", () => {
  it("reads the installed version from the package root", () => {
    const version = JSON.parse(readFileSync(path.join(packageRoot(), "package.json"), "utf8")) as { version: string }

    assert.equal(readPackageVersion(), version.version)
  })

  it("reads every document shipped with the package", () => {
    for (const name of DOCUMENTS) {
      const result = readDocument(name)
      assert.equal(result.ok, true, name)
      assert.ok(result.ok && result.text.length > 100, name)
    }
  })

  it("refuses a name that is not one of the shipped documents", () => {
    const result = readDocument("../package.json")

    assert.equal(result.ok, false)
    assert.match(result.ok ? "" : result.message, /README\.md.*CHANGELOG\.md.*docs\/reference\.md/)
  })

  it("reports a document that the installed package does not contain", () => {
    const root = mkdtempSync(path.join(tmpdir(), "dev-rover-docs-"))
    try {
      writeFileSync(path.join(root, "README.md"), "# Readme\n")
      const result = readDocument("docs/reference.md", root)

      assert.equal(result.ok, false)
      assert.match(result.ok ? "" : result.message, /not available/i)
      assert.match(result.ok ? "" : result.message, /docs\/reference\.md/)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it("ships the changelog and the documents in the npm package", () => {
    const pkg = JSON.parse(readFileSync(path.join(packageRoot(), "package.json"), "utf8")) as { files: string[] }

    for (const file of ["CHANGELOG.md", "docs/reference.md", "docs/getting-started.md", "docs/integration-presets.md"]) {
      assert.ok(pkg.files.includes(file), file)
    }
  })
})
