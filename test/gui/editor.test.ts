import assert from "node:assert/strict"
import { describe, it } from "node:test"
import {
  applyHelpTarget,
  helpPillVisible,
  type DraftComposer,
  type HelpEditTarget,
} from "../../src/gui/editor.ts"

function fakeComposer(initial: string): DraftComposer & { written: string[] } {
  let text = initial
  const written: string[] = []
  return {
    text: () => text,
    setText: (next: string) => {
      written.push(next)
      text = next
    },
    written,
  }
}

interface SpyComposer extends DraftComposer {
  send: () => void
  submit: () => void
  written: string[]
  calls: { send: number; submit: number }
}

/** A composer whose send and submit actions are observable, as a real composer would expose them. */
function spyComposer(initial: string): SpyComposer {
  let text = initial
  const written: string[] = []
  const calls = { send: 0, submit: 0 }
  return {
    text: () => text,
    setText: (next: string) => {
      written.push(next)
      text = next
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
  it("shows only for drafts that contain a dev-rover command", () => {
    assert.equal(helpPillVisible("/dev-rover run ABC-1"), true)
    assert.equal(helpPillVisible("please /dev-rover status"), true)
    assert.equal(helpPillVisible("write a README section"), false)
    assert.equal(helpPillVisible("/dev-roverish is not a command"), false)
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
