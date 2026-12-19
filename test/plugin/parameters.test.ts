import assert from "node:assert/strict"
import { describe, it } from "node:test"
import { parametersNote } from "../../src/plugin/runtime.ts"
import { testConfig } from "../support/fakes.ts"

describe("the run parameters in the inbox", () => {
  it("lists every active parameter with where it comes from, a few to a line", () => {
    const config = testConfig()
    const note = parametersNote("ABC-1", config, (at) => (at === "run.max_dev_turns" ? "flag --max-dev-turns" : "default"))

    const lines = note.split("\n")
    assert.equal(lines[0], "≡ dev-rover▸ parameters ABC-1 - 16 flags")
    assert.equal(lines[1], "")
    assert.match(note, /`--drive-mode=manual` default/)
    assert.match(note, /`--max-dev-turns=3` flag --max-dev-turns/)
    assert.match(note, /`--reviewers=code,security,test` default/)
    assert.match(note, /`--local-checks=on` default/)
    const active = (lines.slice(2).join(" ").match(/`--/g) ?? []).length
    assert.equal(active, 16, "the header counts the active flag rows")
    for (const line of lines.slice(2)) assert.ok(line.length <= 100, `too wide: ${line}`)
  })

  it("lists --check-timeout with its source", () => {
    const config = testConfig((c) => { c.run.check_timeout = "2h" })
    const note = parametersNote("ABC-1", config, (at) => (at === "run.check_timeout" ? "flag --check-timeout" : "default"))

    assert.match(note, /`--check-timeout=2h` flag --check-timeout/)
  })

  it("says which values a resume keeps from the launch and which its flag sets", () => {
    const config = testConfig((c) => (c.drive_mode.default = "cruise"))
    const note = parametersNote("ABC-1", config, (at) => (at === "drive_mode.default" ? "flag --drive-mode" : "frozen at the launch"))

    assert.match(note, /`--drive-mode=cruise` flag --drive-mode/)
    assert.match(note, /`--human-review-point=before-merge` frozen at the launch/)
  })
})
