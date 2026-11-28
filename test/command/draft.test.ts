import assert from "node:assert/strict"
import { describe, it } from "node:test"
import {
  analyzeDraft,
  applyFlagValue,
  applyPositionalValue,
  applyReleaseParamValue,
  findDevRoverCommand,
  unsafeReason,
  type EditResult,
} from "../../src/command/draft.ts"
import { parseCommand } from "../../src/command/parse.ts"

/** The command line of an edit result, without the `/dev-rover` prefix. */
function commandBody(text: string): string {
  const found = findDevRoverCommand(text)
  assert.ok(found, `no /dev-rover command in ${JSON.stringify(text)}`)
  return found.text.slice("/dev-rover".length).trim()
}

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
    const result = applyFlagValue("before /dev-rover run ABC-1\nafter", "--drive-mode", "cruise")
    assert.equal(result.ok, true)
    assert.equal(result.ok && result.text, "before /dev-rover run ABC-1 --drive-mode cruise\nafter")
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

  it("refuses a flag value that starts with -- instead of writing an invalid draft", () => {
    const result = applyFlagValue("/dev-rover run ABC-1", "--release.kind", "--foo")
    assert.equal(result.ok, false)
    assert.match(result.ok ? "" : result.reason, /--/)
    assert.doesNotThrow(() => parseCommand("run ABC-1 --release.kind snapshot"))
  })

  it("refuses a non-integer value for an integer flag", () => {
    const result = applyFlagValue("/dev-rover run ABC-1", "--max-dev-turns", "many")
    assert.equal(result.ok, false)
  })

  it("does not change an already-present valueless flag", () => {
    const result = applyFlagValue("/dev-rover run ABC-1 --yes", "--yes", "")
    assert.equal(result.ok, true)
    assert.equal(result.ok && result.text, "/dev-rover run ABC-1 --yes")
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

  it("refuses to change explore's first positional while the draft is in new form", () => {
    const draft = "/dev-rover explore new fix login"
    const result = applyPositionalValue(draft, 0, "ABC-1")
    assert.equal(result.ok, false)
    assert.match(result.ok ? "" : result.reason, /explore takes one work item/)
  })

  it("only reports an edit as applied when the result parses", () => {
    const drafts = [
      "/dev-rover explore ABC-1",
      "/dev-rover explore new",
      `/dev-rover explore new "an idea"`,
      "/dev-rover plan ABC-1",
      "/dev-rover run ABC-1",
      "/dev-rover run ABC-1 --yes",
      "/dev-rover resume ABC-1",
      "/dev-rover status",
      "/dev-rover stop ABC-1",
      "/dev-rover setup",
      "/dev-rover setup answer",
      "/dev-rover init",
      "/dev-rover doctor",
      "/dev-rover config",
      "/dev-rover help",
    ]
    const edits: (() => EditResult)[] = drafts.flatMap((draft) => [
      () => applyPositionalValue(draft, 0, "ABC-9"),
      () => applyPositionalValue(draft, 1, "an idea"),
      () => applyPositionalValue(draft, 2, "npm run check"),
      () => applyFlagValue(draft, "--drive-mode", "cruise"),
      () => applyFlagValue(draft, "--yes", ""),
      () => applyFlagValue(draft, "--release.kind", "snapshot"),
      () => applyReleaseParamValue(draft, "kind", "snapshot"),
    ])

    for (const edit of edits) {
      const result = edit()
      if (!result.ok) continue
      assert.doesNotThrow(() => parseCommand(commandBody(result.text)), result.text)
    }
  })

  it("adds the setup answer value raw, so the wizard receives the text not the quotes", () => {
    const result = applyPositionalValue("/dev-rover setup answer", 2, "npm run check")
    assert.equal(result.ok && result.text, "/dev-rover setup answer npm run check")
    assert.deepEqual(parseCommand(commandBody(result.ok ? result.text : "")), { kind: "setup-answer", answer: "npm run check" })

    const fromPlain = applyPositionalValue("/dev-rover setup", 2, "npm run check")
    assert.equal(fromPlain.ok && fromPlain.text, "/dev-rover setup answer npm run check")
  })

  it("replaces an existing setup answer with the raw text too", () => {
    const result = applyPositionalValue(`/dev-rover setup answer "old answer"`, 2, "new answer")
    assert.equal(result.ok && result.text, "/dev-rover setup answer new answer")
    assert.equal(result.ok ? (parseCommand(commandBody(result.text)) as { answer?: string }).answer : undefined, "new answer")
  })

  it("rejects an empty or multi-line setup answer instead of writing it", () => {
    const empty = applyPositionalValue("/dev-rover setup answer", 2, "   ")
    assert.equal(empty.ok, false)

    const multiLine = applyPositionalValue("/dev-rover setup answer", 2, "one\ntwo")
    assert.equal(multiLine.ok, false)
    assert.match(multiLine.ok ? "" : multiLine.reason, /line/)
  })

  it("rejects an empty value for a value-taking flag", () => {
    const result = applyFlagValue("/dev-rover run ABC-1", "--drive-mode", "  ")
    assert.equal(result.ok, false)
    assert.match(result.ok ? "" : result.reason, /needs a value/)
  })

  it("refuses a single-value flag outside its accepted set and keeps the draft", () => {
    const draft = "/dev-rover run ABC-1"
    const result = applyFlagValue(draft, "--drive-mode", "turbo")
    assert.equal(result.ok, false)
    assert.match(result.ok ? "" : result.reason, /turbo/)
    assert.match(result.ok ? "" : result.reason, /cruise/)
  })

  it("writes a single-value flag that is in its accepted set", () => {
    const result = applyFlagValue("/dev-rover run ABC-1", "--drive-mode", "cruise")
    assert.equal(result.ok && result.text, "/dev-rover run ABC-1 --drive-mode cruise")
    assert.doesNotThrow(() => parseCommand(commandBody(result.ok ? result.text : "")))
  })

  it("refuses a list flag when one comma-separated item is outside its set", () => {
    const draft = "/dev-rover run ABC-1"
    const result = applyFlagValue(draft, "--reviewers", "code,evil")
    assert.equal(result.ok, false)
    assert.match(result.ok ? "" : result.reason, /evil/)
  })

  it("writes a list flag when every comma-separated item is accepted", () => {
    const result = applyFlagValue("/dev-rover run ABC-1", "--reviewers", "code,security")
    assert.equal(result.ok && result.text, "/dev-rover run ABC-1 --reviewers code,security")
  })

  it("marks an already-present valueless flag present without a validation failure", () => {
    const result = applyFlagValue("/dev-rover run ABC-1 --yes", "--yes", "")
    assert.equal(result.ok, true)
    assert.equal(result.ok && result.text, "/dev-rover run ABC-1 --yes")
  })

  it("refuses a value with a line break or a control character", () => {
    const newline = applyFlagValue("/dev-rover run ABC-1", "--reviewers", "code\nsecurity")
    assert.equal(newline.ok, false)
    assert.match(newline.ok ? "" : newline.reason, /line/i)

    const control = applyFlagValue("/dev-rover run ABC-1", "--reviewers", "code\u0001security")
    assert.equal(control.ok, false)
    assert.match(control.ok ? "" : control.reason, /control/i)
  })

  it("inserts an appended flag before a trailing CR, keeping the CRLF draft intact", () => {
    const result = applyFlagValue("/dev-rover run ABC-1\r\nnext", "--drive-mode", "cruise")
    assert.equal(result.ok && result.text, "/dev-rover run ABC-1 --drive-mode cruise\r\nnext")
    assert.doesNotThrow(() => parseCommand(commandBody(result.ok ? result.text : "")))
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
