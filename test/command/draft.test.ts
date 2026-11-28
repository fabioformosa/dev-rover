import assert from "node:assert/strict"
import { describe, it } from "node:test"
import {
  analyzeDraft,
  applyFlagValue,
  applyPositionalValue,
  applyReleaseParamValue,
  findDevRoverCommand,
  unsafeReason,
} from "../../src/command/draft.ts"

describe("findDevRoverCommand", () => {
  it("finds one command in a draft and ignores unrelated drafts", () => {
    const found = findDevRoverCommand("please /dev-rover run ABC-1 --yes now")
    assert.equal(found?.subcommand, "run")
    assert.equal(found?.text, "/dev-rover run ABC-1 --yes now")

    assert.equal(findDevRoverCommand("add a README section"), undefined)
    assert.equal(findDevRoverCommand("/dev-roverish run ABC-1"), undefined)
  })

  it("stops at the end of the command's line", () => {
    const found = findDevRoverCommand("/dev-rover status ABC-1\nand then something else")
    assert.equal(found?.text, "/dev-rover status ABC-1")
  })
})

describe("analyzeDraft", () => {
  it("reads a command and its explicit flag values", () => {
    const analysis = analyzeDraft("/dev-rover run ABC-1 --drive-mode cruise --reviewers=code,test")
    assert.equal(analysis.command?.subcommand, "run")
    assert.deepEqual(analysis.explicitFlags, [
      { name: "--drive-mode", value: "cruise" },
      { name: "--reviewers", value: "code,test" },
    ])
    assert.equal(analysis.restriction, undefined)
  })

  it("keeps help available but refuses edits for a draft with a mention", () => {
    const analysis = analyzeDraft("/dev-rover run ABC-1 @src/export.ts")
    assert.equal(analysis.command?.subcommand, "run")
    assert.match(analysis.restriction ?? "", /mention/i)
  })

  it("refuses edits when more than one dev-rover command is present", () => {
    const analysis = analyzeDraft("/dev-rover run ABC-1 /dev-rover status")
    assert.match(analysis.restriction ?? "", /more than one/i)
  })

  it("refuses edits for an unknown subcommand", () => {
    const analysis = analyzeDraft("/dev-rover fly ABC-1")
    assert.equal(analysis.command?.subcommand, "fly")
    assert.match(analysis.restriction ?? "", /unknown subcommand/i)
  })

  it("does nothing for a draft without a command", () => {
    assert.equal(unsafeReason("hello"), "No /dev-rover command found.")
  })
})

describe("applyFlagValue", () => {
  it("adds a flag that is not present, preserving the rest of the draft", () => {
    const result = applyFlagValue("before /dev-rover run ABC-1 after", "--drive-mode", "cruise")
    assert.equal(result.ok, true)
    assert.equal(result.ok && result.text, "before /dev-rover run ABC-1 after --drive-mode cruise")
  })

  it("replaces an inline value without touching another flag", () => {
    const result = applyFlagValue("/dev-rover run ABC-1 --drive-mode=eco --yes", "--drive-mode", "cruise")
    assert.equal(result.ok && result.text, "/dev-rover run ABC-1 --drive-mode=cruise --yes")
  })

  it("replaces a spaced value", () => {
    const result = applyFlagValue("/dev-rover run ABC-1 --reviewers code,test --yes", "--reviewers", "code")
    assert.equal(result.ok && result.text, "/dev-rover run ABC-1 --reviewers code --yes")
  })

  it("refuses a value with a double quote rather than risk the draft", () => {
    const result = applyFlagValue("/dev-rover run ABC-1", "--reviewers", 'code,"test"')
    assert.equal(result.ok, false)
    assert.match(result.ok ? "" : result.reason, /double quote/)
  })

  it("sets a positional value that fills a quoted idea", () => {
    const added = applyPositionalValue("/dev-rover explore new", 1, "Export invoices as CSV")
    assert.equal(added.ok && added.text, `/dev-rover explore new "Export invoices as CSV"`)

    const replaced = applyPositionalValue(`/dev-rover explore new "old idea"`, 1, "new idea")
    assert.equal(replaced.ok && replaced.text, `/dev-rover explore new "new idea"`)

    const unquoted = applyPositionalValue("/dev-rover explore new old idea text", 1, "new idea")
    assert.equal(unquoted.ok && unquoted.text, `/dev-rover explore new "new idea"`)
  })

  it("replaces a task id positional", () => {
    const result = applyPositionalValue("/dev-rover run ABC-1", 0, "ABC-2")
    assert.equal(result.ok && result.text, "/dev-rover run ABC-2")
  })

  it("adds the setup answer value after the subcommand", () => {
    const result = applyPositionalValue("/dev-rover setup answer", 2, "npm run check")
    assert.equal(result.ok && result.text, `/dev-rover setup answer "npm run check"`)

    const fromPlain = applyPositionalValue("/dev-rover setup", 2, "npm run check")
    assert.equal(fromPlain.ok && fromPlain.text, `/dev-rover setup answer "npm run check"`)
  })

  it("rejects an empty value for a value-taking flag", () => {
    const result = applyFlagValue("/dev-rover run ABC-1", "--drive-mode", "  ")
    assert.equal(result.ok, false)
    assert.match(result.ok ? "" : result.reason, /needs a value/)
  })

  it("adds a release parameter using its name", () => {
    const result = applyReleaseParamValue("/dev-rover run ABC-1", "kind", "snapshot")
    assert.equal(result.ok && result.text, "/dev-rover run ABC-1 --release.kind snapshot")
  })

  it("rejects an invalid release parameter name", () => {
    const result = applyReleaseParamValue("/dev-rover run ABC-1", "bad.name", "x")
    assert.equal(result.ok, false)
  })

  it("leaves unsafe drafts untouched and explains why", () => {
    const draft = "/dev-rover run ABC-1 @src/export.ts"
    const result = applyFlagValue(draft, "--drive-mode", "cruise")
    assert.equal(result.ok, false)
    assert.match(result.ok ? "" : result.reason, /mention/i)
  })

  it("refuses to change a command that is not the flag's command", () => {
    const result = applyFlagValue("/dev-rover status", "--drive-mode", "cruise", { commandName: "run" })
    assert.equal(result.ok, false)
  })
})
