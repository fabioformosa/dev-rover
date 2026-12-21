import assert from "node:assert/strict"
import { describe, it } from "node:test"
import {
  cardBlock,
  cardTitle,
  commandTitle,
  containerFinished,
  containerStarted,
  formatBlock,
  formatLine,
  liveBlock,
  MONO,
  routeBlock,
  routeNotice,
  STATE,
  VS15,
  VS16,
  withVS15,
  withVS16,
} from "../../src/plugin/format.ts"

const codepoints = (value: string) => [...value].map((char) => char.codePointAt(0)!.toString(16))

describe("the shared message formatter", () => {
  it("writes the grammar: glyph, dev-rover mark, title, dash, fact", () => {
    assert.equal(formatLine(STATE.running, "checks", "running checks: build · test"), "▶️ dev-rover▸ checks - running checks: build · test")
    assert.equal(formatLine("", "t", "f"), " dev-rover▸ t - f")
  })

  it("keeps every line single: newlines and control characters in title or fact collapse to spaces", () => {
    assert.equal(formatLine("x", "ti\ntle", "fa\r\nct\u0007"), "x dev-rover▸ ti tle - fa ct")
    assert.equal(formatBlock("x", "t", "f", "body\nline2"), "x dev-rover▸ t - f\n\nbody\nline2")
  })

  it("keeps a body below the first line, with one blank line between them", () => {
    assert.equal(formatBlock(MONO.flag, "route ABC-1", "1 of 2 legs done · legs: halt", "| Leg |"), `${MONO.flag} dev-rover▸ route ABC-1 - 1 of 2 legs done · legs: halt\n\n| Leg |`)
    assert.equal(formatBlock(MONO.flag, "route ABC-1", "1 of 2 legs done · legs: halt"), `${MONO.flag} dev-rover▸ route ABC-1 - 1 of 2 legs done · legs: halt`)
    assert.equal(cardBlock(STATE.blocked, "stop", "ABC-1 stopped: checks failed", "Next: fix it"), "🟥 dev-rover▸ stop - ABC-1 stopped: checks failed\n\nNext: fix it")
  })

  it("pins the closed state palette, each state emoji at its codepoint and VS16 where needed", () => {
    assert.deepEqual(codepoints(STATE.running), ["25b6", "fe0f"])
    assert.deepEqual(codepoints(STATE.done), ["2705"])
    assert.deepEqual(codepoints(STATE.attention), ["26a0", "fe0f"])
    assert.deepEqual(codepoints(STATE.blocked), ["1f7e5"])
    assert.deepEqual(codepoints(STATE.paused), ["23f8", "fe0f"])
    assert.equal(withVS15("x"), `x${VS15}`)
    assert.equal(withVS16("x"), `x${VS16}`)
  })

  it("pins the closed mono palette, single-width and VS15 on the emoji-capable glyphs", () => {
    assert.deepEqual(codepoints(MONO.ellipsis), ["2026"])
    assert.deepEqual(codepoints(MONO.swap), ["21c4"])
    assert.deepEqual(codepoints(MONO.flag), ["2691", "fe0e"])
    assert.deepEqual(codepoints(MONO.check), ["2713"])
    assert.deepEqual(codepoints(MONO.cross), ["2717"])
    assert.deepEqual(codepoints(MONO.edit), ["270e"])
    assert.deepEqual(codepoints(MONO.diamond), ["25c6"])
    assert.deepEqual(codepoints(MONO.rework), ["21bb", "fe0e"])
    assert.deepEqual(codepoints(MONO.worktree), ["2387"])
    assert.deepEqual(codepoints(MONO.delete), ["232b"])
    assert.deepEqual(codepoints(MONO.up), ["2191"])
    assert.deepEqual(codepoints(MONO.merge), ["2295"])
    assert.deepEqual(codepoints(MONO.landed), ["21a7", "fe0e"])
    assert.deepEqual(codepoints(MONO.wait), ["29d7"])
    assert.deepEqual(codepoints(MONO.release), ["2726"])
    assert.deepEqual(codepoints(MONO.arrow), ["2192"])
    assert.deepEqual(codepoints(MONO.mail), ["2709", "fe0e"])
    assert.deepEqual(codepoints(MONO.reply), ["21a9", "fe0e"])
    assert.deepEqual(codepoints(MONO.replay), ["21ba", "fe0e"])
    assert.deepEqual(codepoints(MONO.square), ["25a0"])
    assert.deepEqual(codepoints(MONO.question), ["3f"])
    assert.deepEqual(codepoints(MONO.parameters), ["2261"])
    assert.deepEqual(codepoints(MONO.run), ["25b8"])
    assert.deepEqual(codepoints(MONO.plan), ["25a4"])
    assert.deepEqual(codepoints(MONO.explore), ["25ce"])
    assert.deepEqual(codepoints(MONO.doctor), ["271a"])
    assert.deepEqual(codepoints(MONO.status), ["25a6"])
    assert.deepEqual(codepoints(MONO.plus), ["2b"])
    assert.ok(!Object.values(MONO).some((glyph) => glyph.includes("⏳")))
  })

  it("derives the command title without /dev-rover or arguments, setup-answer as setup answer", () => {
    assert.equal(commandTitle("/dev-rover plan ABC-1"), "plan")
    assert.equal(commandTitle("/dev-rover explore new A greeting"), "explore")
    assert.equal(commandTitle("/dev-rover setup answer"), "setup answer")
    assert.equal(commandTitle("/dev-rover bot"), "bot")
    assert.equal(commandTitle("/dev-rover"), "dev-rover")
  })

  it("renders the live block and a card title with the same grammar", () => {
    assert.equal(liveBlock("ABC-1 · development, turn 1 of 3", "12 min"), "▶️ ABC-1 · development, turn 1 of 3 · 12 min")
    assert.equal(cardTitle(STATE.done, "DONE", "ABC-1", "Say hello"), "✅ dev-rover▸ DONE - ABC-1 · Say hello")
    assert.equal(cardTitle(STATE.blocked, "DECISION", "ABC-1"), "🟥 dev-rover▸ DECISION - ABC-1")
  })

  it("renders a route block with the flag glyph, the route fact and the unchanged table", () => {
    const board = "**Route of ABC-1**: 1 of 2 legs done · legs: halt\n\n| Leg | Repositories |\n|---|---|\n| 1 | api |"
    assert.equal(
      routeBlock("ABC-1", board),
      `${MONO.flag} dev-rover▸ route ABC-1 - 1 of 2 legs done · legs: halt\n\n| Leg | Repositories |\n|---|---|\n| 1 | api |`,
    )
  })

  it("renders a route notice with the flag glyph, the route fact and the plain-text diagram", () => {
    const notice = "Route of ABC-1: 1 of 2 legs done · legs: halt\n\n[leg 1] api [release] · done: api abc1234\n[leg 2] web · waiting · after [leg 1]"
    assert.equal(
      routeNotice("ABC-1", notice),
      `${MONO.flag} dev-rover▸ route ABC-1 - 1 of 2 legs done · legs: halt\n\n[leg 1] api [release] · done: api abc1234\n[leg 2] web · waiting · after [leg 1]`,
    )
  })

  it("renders container lines with title run <container>▸<child>", () => {
    assert.equal(containerStarted("ABC-12", "ABC-13", false), "▶️ dev-rover▸ run ABC-12▸ABC-13 - starting")
    assert.equal(containerStarted("ABC-12", "ABC-13", true), "▶️ dev-rover▸ run ABC-12▸ABC-13 - resuming")
    assert.equal(containerFinished("ABC-12", "ABC-13", "done"), "✅ dev-rover▸ run ABC-12▸ABC-13 - done")
    assert.equal(containerFinished("ABC-12", "ABC-13", "stopped", "checks failed"), "■ dev-rover▸ run ABC-12▸ABC-13 - stopped: checks failed")
    assert.equal(containerFinished("ABC-12", "ABC-13", "stopped"), "■ dev-rover▸ run ABC-12▸ABC-13 - stopped")
  })
})
