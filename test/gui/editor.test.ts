import assert from "node:assert/strict"
import { describe, it } from "node:test"
import {
  applyHelpTarget,
  helpPillView,
  helpPillVisible,
  type DraftComposer,
  type HelpEditTarget,
} from "../../src/gui/editor.ts"

function fakeComposer(initial: string, quotable = true): DraftComposer & { written: string[] } {
  let text = initial
  const written: string[] = []
  return {
    text: () => text,
    setText: (next: string) => {
      written.push(next)
      text = next
    },
    quotable: () => quotable,
    written,
  }
}

interface SpyComposer extends DraftComposer {
  send: () => void
  submit: () => void
  written: string[]
  calls: { send: number; submit: number }
  setQuotable: (value: boolean) => void
}

/** A composer whose send and submit actions are observable, as a real composer would expose them. */
function spyComposer(initial: string, quotable = true): SpyComposer {
  let text = initial
  let canQuote = quotable
  const written: string[] = []
  const calls = { send: 0, submit: 0 }
  return {
    text: () => text,
    setText: (next: string) => {
      written.push(next)
      text = next
    },
    quotable: () => canQuote,
    setQuotable: (value: boolean) => {
      canQuote = value
    },
    send: () => {
      calls.send++
    },
    submit: () => {
      calls.submit++
    },
    written,
    calls,
  }
}

describe("helpPillVisible", () => {
  it("shows only for prompt-mode drafts that contain a dev-rover command", () => {
    assert.equal(helpPillVisible("/dev-rover run ABC-1", true), true)
    assert.equal(helpPillVisible("please /dev-rover status", true), true)
    assert.equal(helpPillVisible("write a README section", true), false)
    assert.equal(helpPillVisible("/dev-roverish is not a command", true), false)
    assert.equal(helpPillVisible("echo /dev-rover run ABC-1", false), false)
  })
})

describe("helpPillView", () => {
  it("returns undefined for a shell-mode draft even when the text holds a command", () => {
    const composer = spyComposer("echo /dev-rover run ABC-1", false)
    assert.equal(helpPillView({ composer }), undefined)

    const result = applyHelpTarget(composer, { type: "flag", name: "--drive-mode" }, "cruise")
    assert.equal(result.ok, false)
    assert.deepEqual(composer.written, [])
    assert.equal(composer.calls.send, 0)
    assert.equal(composer.calls.submit, 0)
  })

  it("shows the pill for a prompt-mode draft with a command", () => {
    const composer = fakeComposer("/dev-rover run ABC-1")
    assert.deepEqual(helpPillView({ composer }), {
      label: "dev-rover help",
      icon: "help",
      title: "Help for /dev-rover run",
    })
  })
})

describe("applyHelpTarget", () => {
  it("writes the chosen flag value and keeps the rest of the safe draft", () => {
    const composer = fakeComposer("/dev-rover run ABC-1")
    const result = applyHelpTarget(composer, { type: "flag", name: "--drive-mode" }, "cruise")
    assert.equal(result.ok, true)
    assert.equal(composer.text(), "/dev-rover run ABC-1 --drive-mode cruise")
    assert.deepEqual(composer.written, ["/dev-rover run ABC-1 --drive-mode cruise"])
  })

  it("writes a chosen positional value", () => {
    const composer = fakeComposer("/dev-rover plan ABC-1")
    const result = applyHelpTarget(composer, { type: "positional", slot: 0 }, "ABC-2")
    assert.equal(result.ok, true)
    assert.equal(composer.text(), "/dev-rover plan ABC-2")
  })

  it("writes a chosen release parameter value", () => {
    const composer = fakeComposer("/dev-rover run ABC-1")
    const result = applyHelpTarget(composer, { type: "release", name: "kind" }, "snapshot")
    assert.equal(result.ok, true)
    assert.equal(composer.text(), "/dev-rover run ABC-1 --release.kind snapshot")
  })

  it("does not touch an unrelated draft", () => {
    const composer = fakeComposer("write a README section")
    const result = applyHelpTarget(composer, { type: "flag", name: "--drive-mode" }, "cruise")
    assert.equal(result.ok, false)
    assert.equal(composer.text(), "write a README section")
    assert.deepEqual(composer.written, [])
  })

  it("never touches the draft when the edit is unsafe", () => {
    const draft = "/dev-rover run ABC-1 @src/export.ts"
    const composer = fakeComposer(draft)
    const target: HelpEditTarget = { type: "flag", name: "--drive-mode" }
    const result = applyHelpTarget(composer, target, "cruise")
    assert.equal(result.ok, false)
    assert.equal(composer.text(), draft)
    assert.deepEqual(composer.written, [])
  })

  it("refuses to write when the composer switched to shell mode while the popover was open", () => {
    const draft = "/dev-rover run ABC-1"
    const composer = spyComposer(draft)
    composer.setQuotable(false)
    const result = applyHelpTarget(composer, { type: "flag", name: "--drive-mode" }, "cruise")
    assert.equal(result.ok, false)
    assert.match(result.ok ? "" : result.reason, /shell|prompt/i)
    assert.equal(composer.text(), draft)
    assert.deepEqual(composer.written, [])
    assert.equal(composer.calls.send, 0)
    assert.equal(composer.calls.submit, 0)
  })

  it("writes the change through setText and never calls send or submit", () => {
    const composer = spyComposer("/dev-rover run ABC-1")
    const result = applyHelpTarget(composer, { type: "flag", name: "--yes" }, "")
    assert.equal(result.ok, true)
    assert.deepEqual(composer.written, ["/dev-rover run ABC-1 --yes"])
    assert.equal(composer.calls.send, 0)
    assert.equal(composer.calls.submit, 0)
  })

  it("does not rewrite the draft when the chosen value is already present", () => {
    const composer = spyComposer("/dev-rover run ABC-1 --yes")
    const result = applyHelpTarget(composer, { type: "flag", name: "--yes" }, "")
    assert.equal(result.ok, true)
    assert.deepEqual(composer.written, [])
    assert.equal(composer.calls.send, 0)
  })
})
